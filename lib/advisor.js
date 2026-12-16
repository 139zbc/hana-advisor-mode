// 调顾问模型：流式事件解析、超时、取消。
// 入参里永远没有 tools 字段：顾问不挂任何工具。

import crypto from "node:crypto";

const ADVISOR_MAX_TOKENS = 1200;
const ADVISOR_TEMPERATURE = 0.2;

/**
 * @param sdk   defineApp 给的 SDK
 * @param cfg   normalizeConfig 的结果（用到 timeoutMs、advisorThinkingLevel）
 * @param model { provider, model }，原样透传
 * @param signal 外部取消信号（钩子的 signal）
 * @returns { text, usage, stopReason, elapsedMs, model }
 */
export async function askAdvisor(sdk, { cfg, model, systemPrompt, prompt, signal }) {
  const requestId = crypto.randomUUID();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const startedAt = Date.now();

  let streamed = "";
  let completed = "";
  let usage;
  let stopReason;

  try {
    for await (const event of sdk.models.streamEvents(
      {
        requestId,
        provider: model.provider,
        model: model.model,
        systemPrompt,
        messages: [{ role: "user", content: prompt }],
        temperature: ADVISOR_TEMPERATURE,
        maxTokens: ADVISOR_MAX_TOKENS,
        ...(cfg.advisorThinkingLevel ? { reasoningEffort: cfg.advisorThinkingLevel } : {}),
      },
      { signal: controller.signal },
    )) {
      if (event.type === "text-delta") {
        streamed += event.delta || "";
      } else if (event.type === "done") {
        const parts = Array.isArray(event.assistant?.content) ? event.assistant.content : [];
        completed = parts
          .filter((part) => part?.type === "text")
          .map((part) => part.text || "")
          .join("");
        usage = event.usage;
        stopReason = event.stopReason;
      } else if (event.type === "error") {
        throw new Error(event.message || event.code || "模型返回错误");
      }
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(signal?.aborted ? "顾问请求被取消" : `顾问超时（${cfg.timeoutMs} 毫秒）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }

  const text = (completed || streamed).trim();
  if (!text) throw new Error("顾问没有返回内容");
  return {
    text,
    usage,
    stopReason,
    elapsedMs: Date.now() - startedAt,
    model: `${model.provider}/${model.model}`,
  };
}
