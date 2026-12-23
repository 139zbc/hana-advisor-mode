// 原生审阅通道（agent/review-after-tools / agent/review-before-delivery）载荷与结果适配（从 index.js 拆出）。
// 只做纯数据形状转换与裁剪，不依赖宿主 SDK 或 App 状态。
import { NATIVE_REVIEW_CONTENT_MAX } from "./config.js";
import { safeSlice } from "./text.js";

/** 原生通道不声明 reviewPolicy；用它统一 lastHostPolicy 与预算分支。 */
export const NO_HOST_POLICY = Object.freeze({ declared: false, valid: false, policy: null, error: null });

/** 原生审阅载荷的会话身份：直接给 sessionId（会话清单里的 sess_ id）与 sessionPath，没有 session 对象。 */
export function nativeSessionRef(invocation) {
  const sessionId = typeof invocation?.sessionId === "string" && invocation.sessionId ? invocation.sessionId : null;
  const sessionPath = typeof invocation?.sessionPath === "string" && invocation.sessionPath ? invocation.sessionPath : null;
  if (!sessionId && !sessionPath) return null;
  return { sessionId, sessionPath };
}

export function nativeRoundOf(invocation) {
  const revision = invocation?.revision;
  return Number.isInteger(revision) && revision >= 0 ? revision : 0;
}

/**
 * 原生 toolResults 是扁平的 { toolCallId, toolName, text, isError }，不是 Pi 的 toolResult 消息（没有 content parts、
 * 没有 details）。这里转成现有投影与 withTurnMessages 认识的形状，text 放进单个 text 块。
 * 代价：桥接的 tool_call（details.bridgedTool）无法与普通工具区分，本 App 的 advisor 桥接调用在原生通道下会计数。
 */
export function nativeToolResultMessage(row) {
  const toolName = typeof row?.toolName === "string" && row.toolName ? row.toolName : "?";
  const text = typeof row?.text === "string" ? row.text : "";
  return {
    role: "toolResult",
    toolName,
    ...(typeof row?.toolCallId === "string" && row.toolCallId ? { toolCallId: row.toolCallId } : {}),
    isError: row?.isError === true,
    content: [{ type: "text", text }],
  };
}

/**
 * 宿主 RUr.decide 把调用数据摊平在顶层：`{ toolResults, sessionId, runId, reviewId, revision, deadlineMs, signal }`
 * 或 `{ answer, sessionId, ... }`，并没有 `input` 包层（计划文档里写的 `input.toolResults` 与 1.6.75 实现不符）。
 * 这里以顶层字段为准，同时兼容 `input.*` 包层。
 */
export function nativeReviewInput(invocation) {
  const input = invocation?.input && typeof invocation.input === "object" ? invocation.input : null;
  return {
    toolResults: Array.isArray(invocation?.toolResults)
      ? invocation.toolResults
      : Array.isArray(input?.toolResults)
        ? input.toolResults
        : [],
    answer:
      typeof invocation?.answer === "string"
        ? invocation.answer
        : typeof input?.answer === "string"
          ? input.answer
          : "",
  };
}

/** 原生 agent/review-after-tools 载荷 → 内部统一同步请求（旧通道字段形状，加 source 标记）。 */
export function nativeAfterToolsInvocation(invocation) {
  const session = nativeSessionRef(invocation);
  if (!session) return null;
  const rows = nativeReviewInput(invocation).toolResults;
  return {
    session,
    toolResults: rows.map(nativeToolResultMessage),
    message: null,
    round: nativeRoundOf(invocation),
    deadlineMs: Number.isFinite(invocation?.deadlineMs) ? invocation.deadlineMs : null,
    signal: invocation?.signal ?? null,
    source: "native",
  };
}

/** 原生 agent/review-before-delivery 载荷 → 内部统一同步请求；answer 包成现有逻辑认识的 assistant 消息。 */
export function nativeBeforeDeliveryInvocation(invocation) {
  const session = nativeSessionRef(invocation);
  if (!session) return null;
  const answer = nativeReviewInput(invocation).answer;
  if (!answer.trim()) return null;
  return {
    session,
    toolResults: [],
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }] },
    round: nativeRoundOf(invocation),
    deadlineMs: Number.isFinite(invocation?.deadlineMs) ? invocation.deadlineMs : null,
    signal: invocation?.signal ?? null,
    source: "native",
  };
}

/** 裁剪原生审阅正文到宿主上限（16384 个 UTF-16 码元），不切断代理对。 */
export function clipNativeReviewContent(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (!text.trim()) return "";
  if (text.length <= NATIVE_REVIEW_CONTENT_MAX) return text;
  const marker = "\n[顾问建议过长，已按宿主 16384 码元上限截断]";
  const cut = Math.max(0, NATIVE_REVIEW_CONTENT_MAX - marker.length);
  return `${safeSlice(text, cut)}${marker}`;
}

/**
 * 内部同步结果 → 宿主原生审阅结果。
 * 原生宿主只认 pass / append（after-tools）/ revise（before-delivery）；content 非空且 ≤ 16384 码元，
 * display 只能是 hidden / visible / collapsed。fail / cancel / undefined 一律返回 undefined，
 * 让宿主记为未通过（skipped 或 cancelled），不冒充 pass，也不把 entries 泄露给宿主。
 */
export function toNativeReviewResult(result, phase) {
  if (!result || typeof result !== "object") return undefined;
  if (result.action === "pass") return { action: "pass" };
  const expected = phase === "delivery" ? "revise" : "append";
  if (result.action !== expected) return undefined;
  const entry = Array.isArray(result.entries) ? result.entries[0] : null;
  const content = clipNativeReviewContent(typeof entry?.content === "string" ? entry.content : "");
  if (!content) return undefined;
  return { action: expected, content, display: entry?.display === false ? "hidden" : "visible" };
}
