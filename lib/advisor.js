// 调顾问模型：流式事件解析、超时、取消、统一结局。
// 入参里永远没有 tools 字段：顾问不挂任何工具。
// 所有失败都归一成结构化结算对象，不抛异常；调用方据 outcome 决定提示、统计与是否重试。

import crypto from "node:crypto";
import { computeOutputBudget } from "./context.js";

export const ADVISOR_OUTCOMES = Object.freeze([
  "advice",
  "truncated",
  "no_concerns",
  "timed_out",
  "cancelled",
  "steered",
  "model_unavailable",
  "context_overflow",
  "provider_error",
  "unknown",
]);

const ANSWERED = new Set(["advice", "truncated", "no_concerns"]);
const NON_FAILURE = new Set(["advice", "truncated", "no_concerns", "cancelled", "steered"]);

/** 拿到正文（即使被截断）的结局算“已返回”；其余是失败尝试。 */
export function isAnsweredOutcome(outcome) {
  return ANSWERED.has(outcome) || outcome === "ok" || outcome === "silent";
}

/** 技术失败或可重试失败。取消/打断是预期行为，不算技术失败。 */
export function isFailureOutcome(outcome) {
  if (!outcome || outcome === "pending") return true;
  if (NON_FAILURE.has(outcome) || outcome === "ok" || outcome === "silent") return false;
  return true;
}

const MODEL_UNAVAILABLE_CODES = new Set([
  "APP_MODEL_NOT_FOUND",
  "APP_MODEL_UNAVAILABLE",
  "APP_MODEL_DISABLED",
  "MODEL_NOT_FOUND",
  "MODEL_UNAVAILABLE",
]);
const CONTEXT_OVERFLOW_CODES = new Set([
  "APP_MODEL_CONTEXT_OVERFLOW",
  "APP_MODEL_CONTEXT_LENGTH",
  "CONTEXT_OVERFLOW",
  "CONTEXT_LENGTH_EXCEEDED",
  "CONTEXT_WINDOW_EXCEEDED",
]);
const TIMEOUT_CODES = new Set(["APP_MODEL_TIMEOUT", "MODEL_TIMEOUT", "TIMEOUT"]);

function trimMessage(message) {
  const value = String(message ?? "未知错误");
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}

/** 只按结构化 code / category 归类；不靠任意错误文本强猜。 */
export function classifyAdvisorError(error) {
  const code = typeof error?.code === "string" ? error.code.toUpperCase() : "";
  const category = typeof error?.category === "string" ? error.category.toLowerCase() : "";
  const message = trimMessage(error?.message || String(error ?? "未知错误"));
  if (code) {
    if (MODEL_UNAVAILABLE_CODES.has(code)) return { outcome: "model_unavailable", error: message, code };
    if (CONTEXT_OVERFLOW_CODES.has(code)) return { outcome: "context_overflow", error: message, code };
    if (TIMEOUT_CODES.has(code)) return { outcome: "timed_out", error: message, code };
    if (code === "RPC_ABORTED" || code === "ABORTED") return { outcome: "cancelled", error: message, code };
  }
  if (error?.name === "AbortError") return { outcome: "cancelled", error: message, code: code || null };
  // provider_error 类别、其他结构化错误与未知异常都保留为 provider_error/unknown 的可解释归类。
  if (category === "invalid_request" || category === "provider_error" || category === "auth_failed" || category === "rate_limited" || category === "upstream_unavailable") {
    return { outcome: "provider_error", error: message, code: code || null, category };
  }
  return { outcome: code || error?.message ? "provider_error" : "unknown", error: message, code: code || null, category: category || null };
}

function outcomeFromSignal(signal) {
  const reason = signal?.reason;
  if (reason && typeof reason === "object" && typeof reason.outcome === "string") {
    if (reason.outcome === "steered" || reason.outcome === "cancelled" || reason.outcome === "timed_out") return reason.outcome;
  }
  if (reason === "steered") return "steered";
  return "cancelled";
}

function outcomeErrorMessage(outcome, cfg, fallback) {
  if (outcome === "timed_out") return `顾问超时（${cfg?.timeoutMs ?? "?"} 毫秒）`;
  if (outcome === "cancelled") return "顾问请求被取消";
  if (outcome === "steered") return "顾问请求被用户新消息打断";
  return fallback || "顾问调用失败";
}

/**
 * 调用顾问模型，永不抛异常。返回：
 * { outcome, text, usage, usageKnown, stopReason, elapsedMs, model, error, maxTokens, requestId }
 * @param config cfg normalizeConfig 结果（timeoutMs、advisorThinkingLevel、maxWords）
 * @param model { provider, model, info }
 * @param images [{ type:"image", data:base64, mimeType }]
 * @param signal 外部取消信号（请求级控制器；reason 可带 outcome: steered/cancelled）
 * @param callToken 按需咨询走模型循环时的短命调用令牌（绑定归属，不记录）
 */
export async function askAdvisor(sdk, { cfg, model, systemPrompt, prompt, images = [], signal, callToken, maxTokens } = {}) {
  const requestId = crypto.randomUUID();
  const controller = new AbortController();
  let timedOut = false;
  let externalOutcome = null;

  const abortFromExternal = () => {
    externalOutcome = outcomeFromSignal(signal);
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) {
      externalOutcome = outcomeFromSignal(signal);
      controller.abort();
    } else {
      signal.addEventListener("abort", abortFromExternal, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, positiveInt(cfg?.timeoutMs) ?? 45000));
  const startedAt = Date.now();

  const output = computeOutputBudget(cfg?.maxWords ?? 300, model?.info);
  const modelMax = positiveInt(model?.info?.maxTokens);
  let resolvedMaxTokens = output.maxTokens;
  const requestedMax = positiveInt(maxTokens);
  if (requestedMax) resolvedMaxTokens = modelMax ? Math.min(requestedMax, modelMax) : requestedMax;

  const imageList = Array.isArray(images) ? images.filter((img) => img && typeof img.data === "string" && img.mimeType) : [];
  const userContent = imageList.length
    ? [
        { type: "text", text: prompt },
        ...imageList.map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType })),
      ]
    : prompt;

  const request = {
    requestId,
    provider: model?.provider,
    model: model?.model,
    systemPrompt,
    messages: [{ role: "user", content: userContent }],
    temperature: 0.2,
    maxTokens: resolvedMaxTokens,
    ...(cfg?.advisorThinkingLevel ? { reasoningEffort: cfg.advisorThinkingLevel } : {}),
    ...(typeof callToken === "string" && callToken ? { callToken } : {}),
  };

  // 无首包的超时也可能已产生费用。只有明确的流前拒绝才能排除这次尝试。
  let modelStarted = false;
  let receivedEvent = false;
  const finish = (outcome, extra = {}) => ({
    outcome,
    text: extra.text ?? "",
    usage: extra.usage ?? null,
    usageKnown: extra.usageKnown === true,
    stopReason: extra.stopReason ?? null,
    elapsedMs: Date.now() - startedAt,
    model: typeof model?.model === "string" ? `${model.provider}/${model.model}` : "",
    error: extra.error ?? null,
    maxTokens: resolvedMaxTokens,
    requestId,
    started: extra.started === true ? true : modelStarted,
  });

  let streamed = "";
  let completed = "";
  let usage = null;
  let stopReason = null;
  const ABORTED = Symbol("aborted");
  let resolveAbort = () => {};
  const abortPromise = new Promise((resolve) => {
    resolveAbort = () => resolve(ABORTED);
  });
  if (controller.signal.aborted) resolveAbort();
  else controller.signal.addEventListener("abort", resolveAbort, { once: true });

  // 已预先中止（预取消或已超时）：不创建模型流，零模型调用直接结算。
  if (controller.signal.aborted) {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", resolveAbort);
    if (signal) signal.removeEventListener("abort", abortFromExternal);
    const outcome = timedOut ? "timed_out" : externalOutcome || "cancelled";
    return finish(outcome, { error: outcomeErrorMessage(outcome, cfg) });
  }

  try {
    modelStarted = true;
    const iterator = sdk.models.streamEvents(request, { signal: controller.signal })[Symbol.asyncIterator]();
    while (true) {
      const step = await Promise.race([iterator.next(), abortPromise]);
      if (step === ABORTED) {
        // 即使底层流对 abort 反应迟缓，也在超时/取消点立即结算。
        try {
          void Promise.resolve(iterator.return?.()).catch(() => {});
        } catch {
          // 释放迭代器失败不影响结算。
        }
        throw new Error("aborted");
      }
      if (step.done) break;
      const event = step.value;
      if (event && event.type !== "error") receivedEvent = true;
      if (event?.type === "text-delta") {
        streamed += event.delta || "";
      } else if (event?.type === "done") {
        const parts = Array.isArray(event.assistant?.content) ? event.assistant.content : [];
        completed = parts
          .filter((part) => part?.type === "text")
          .map((part) => part.text || "")
          .join("");
        usage = event.usage && typeof event.usage === "object" ? event.usage : null;
        stopReason = event.stopReason ?? null;
      } else if (event?.type === "error") {
        const streamError = new Error(event.message || event.code || "模型返回错误");
        streamError.code = event.code;
        streamError.category = event.category;
        throw streamError;
      }
    }
  } catch (error) {
    if (controller.signal.aborted) {
      const outcome = timedOut ? "timed_out" : externalOutcome || "cancelled";
      return finish(outcome, { error: outcomeErrorMessage(outcome, cfg), usage: null, usageKnown: false });
    }
    const classified = classifyAdvisorError(error);
    if (!receivedEvent && classified.code === "APP_MODEL_INVALID_REQUEST") {
      modelStarted = false;
      return finish("model_unavailable", { error: `宿主拒绝了顾问请求参数（${classified.error}）` });
    }
    return finish(classified.outcome, { error: classified.error, usage, usageKnown: Boolean(usage) });
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", resolveAbort);
    if (signal) signal.removeEventListener("abort", abortFromExternal);
  }

  let text = (completed || streamed).trim();
  if (!text) {
    return finish("provider_error", {
      error: stopReason === "length" ? "顾问回复达到输出上限且没有正文" : "顾问没有返回内容",
      usage,
      usageKnown: Boolean(usage),
      stopReason,
    });
  }
  const truncated = stopReason === "length";
  if (truncated) {
    text = `${text}\n\n[顾问回复达到输出上限，已截断]`;
  }
  return finish(truncated ? "truncated" : "advice", {
    text,
    usage,
    usageKnown: Boolean(usage),
    stopReason,
  });
}

function positiveInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}
