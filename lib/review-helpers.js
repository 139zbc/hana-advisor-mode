// 审阅与工具入口共用的纯辅助函数（从 index.js 顶层拆出）。
// 不依赖 App 闭包状态；需要宿主或做题状态的工具不在这里。
import { IMAGE_PROBE_TOOL_NAME } from "./image-probe.js";
import { releaseReviewAttempt, settleReviewAttempt } from "./review-policy.js";
import { escapeQuotedText } from "./quote-escape.js";

const APP_ID = "hana-advisor-mode";

export const KEEP_GOING = "继续按你的判断推进。";
/** 子代理（subagent-sessions / workflow-sessions）调用本 App 工具时的统一拒绝文案，不泄露内部细节。 */
export const SUBAGENT_REJECT_TEXT = "子代理会话不使用顾问模式，本次调用已拒绝：未读取设置、未记录统计、未请求模型。";

export function textResult(text, details) {
  return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

/** content 的两种合法形状：部件数组或字符串。其他形状返回 null。 */
export function contentShape(content) {
  if (typeof content === "string") return { kind: "string", text: content };
  if (Array.isArray(content)) return { kind: "array", parts: content.slice() };
  return null;
}

export function shapeName(content) {
  if (content === null) return "null";
  if (Array.isArray(content)) return "array";
  return typeof content;
}

/** 把这次还没落盘的工具结果补进送审投影。 */
export function toolResultMessage(invocation) {
  return {
    role: "toolResult",
    toolName: typeof invocation?.toolName === "string" && invocation.toolName ? invocation.toolName : "?",
    isError: invocation?.isError === true,
    content: invocation?.content,
  };
}

/** 主模型经 tool_call 调本 App 的 advisor 工具时，外层工具名是 tool_call，详情里带 bridgedTool。 */
export function isOwnToolInvocation(invocation) {
  if (invocation?.toolName === "advisor" || invocation?.toolName === "advisorToggle" || invocation?.toolName === IMAGE_PROBE_TOOL_NAME) return true;
  const bridged = invocation?.details?.bridgedTool;
  return Boolean(bridged && typeof bridged === "object" && bridged.server === APP_ID);
}

/**
 * 钩子只给 { sessionId, sessionPath }，没有会话类型标志。宿主把主会话和 session 工具的子对话都写在
 * agents/<agent>/sessions/ 下，agent 工具的子代理写在 agents/<agent>/subagent-sessions/ 下，
 * workflow 子代理写在 agents/<agent>/workflow-sessions/ 下（宿主清单里三者分别记为
 * domain: desktop / subagent / subagent）。所以按路径里有没有这两段来区分。
 * 拿不到路径时按主会话处理。
 */
export function isSubagentSession(sessionPath) {
  if (typeof sessionPath !== "string" || !sessionPath) return false;
  return /(^|[\\/])(subagent-sessions|workflow-sessions)([\\/]|$)/i.test(sessionPath);
}

/** 模型目录的 input 是否声明支持图片；不在代码里硬编码模型名单。 */
export function modelSupportsVision(modelInfo) {
  return Boolean(modelInfo && Array.isArray(modelInfo.input) && modelInfo.input.includes("image"));
}

export function failureText(outcome, settlement) {
  if (outcome === "timed_out") return settlement?.error || "顾问超时";
  if (outcome === "cancelled") return settlement?.error || "顾问请求被取消";
  if (outcome === "steered") return settlement?.error || "顾问请求被用户新消息打断";
  if (outcome === "context_overflow") return `对话超出顾问模型上下文窗口（${settlement?.error || "context_overflow"}）`;
  if (outcome === "model_unavailable") return settlement?.error || "顾问模型不可用";
  return settlement?.error || "顾问调用失败";
}

export function sessionKeyOf(session) {
  if (!session) return null;
  return session.sessionPath || session.sessionId || null;
}

/**
 * 顾问正文按不可信源正文转义；但 askAdvisor 附在截断正文末尾的固定标记由本应用生成，
 * 单独拆出来保留 ASCII，不把应用标记也转成全角。
 */
const TRUNCATED_MARKER = "\n\n[顾问回复达到输出上限，已截断]";
export function escapeAdvisorBody(text) {
  const raw = String(text ?? "");
  if (raw.endsWith(TRUNCATED_MARKER)) {
    return `${escapeQuotedText(raw.slice(0, raw.length - TRUNCATED_MARKER.length))}${TRUNCATED_MARKER}`;
  }
  return escapeQuotedText(raw);
}

/**
 * 结算本次策略尝试：必须带回本次 decideReviewAttempt 返回的 claim。
 * 旧轮、已结算/释放、或同 key 重入后新占用的 pending 因 claim 不匹配不会被改动。
 */
export function settleOwnAttempt(st, { turn, kind, contextHash, claim }, outcome, error = null) {
  if (!claim) return { settled: false, status: "unclaimed" };
  return settleReviewAttempt(st.policy, { turn, kind, contextHash, claim, outcome, error });
}

/** 发起后未真正调用模型（配置失效、早退、调用前异常）：按取消退回，不消耗尝试次数，同样只认自己的 claim。 */
export function releaseOwnAttempt(st, { turn, kind, contextHash, claim }, error = null) {
  if (!claim) return { settled: false, status: "unclaimed" };
  return releaseReviewAttempt(st.policy, { turn, kind, contextHash, claim, error });
}

/**
 * 同步钩子等待被中止时的原因。
 * steered 来自插话轮询（pendingMessageCount > 0），可以明确说用户插话；
 * 宿主的 invocation.signal 是 callback 级的（取消、权限撤销/停用、超时都会 abort，接口无法区分），
 * 所以只写「宿主取消等待」，不冒充用户 Stop，也不把钩子正常回包的清理当成取消（后台路径不接这个 signal）。
 */
export function syncWaitAbortReason(outcome) {
  if (outcome === "steered") return "等待期间用户插话（检测到排队消息）";
  if (outcome === "cancelled") return "等待回调被宿主取消（停止、权限变更或超时，接口无法区分）";
  return "等待被取消";
}
