import crypto from "node:crypto";
import { defineApp } from "./sdk/app-contract/server-client.js";
import { askAdvisor, isAnsweredOutcome, isFailureOutcome } from "./lib/advisor.js";
import { createConfigReader, effectiveHookTimeoutMs, isValidAdvisorProvider, NATIVE_REVIEW_CONTENT_MAX, NATIVE_REVIEW_MAX_REVISIONS, NATIVE_REVIEW_TIMEOUT_MAX_MS, normalizeReviewPolicy, reasonOf, resolveHookBudget, SESSION_TOKEN_BUDGET_MAX, THINKING_LEVELS, TIMEOUT_SEC_MAX, TIMEOUT_SEC_MIN, TURN_TOKEN_BUDGET_MAX } from "./lib/config.js";
import {
  analyzeDeliveryBranch,
  assistantTextOf,
  buildAdvisorPrompt,
  collectImages,
  deliveryObjectKey,
  dropResolvedImage,
  hashText,
  isFinalAssistantMessage,
  linearizeEntries,
  normalizeImageRecords,
  partsOf,
  projectMessage,
  requestTarget,
  withFinalMessage,
} from "./lib/context.js";
import { acceptancePrompt, buildDeliveryText, buildPatrolText, deliveryPrompt, isSilent, patrolPrompt } from "./lib/prompts.js";
import { IMAGE_PROBE_DESCRIPTION, IMAGE_PROBE_TOOL_NAME, runImageProbe, strictBranchSnapshot } from "./lib/image-probe.js";
import { prepareAdvisorImageInfo } from "./lib/image-attach.js";
import {
  DECISION_STATUSES,
  buildDecision,
  canApprove,
  coverageSummaryOf,
  decideDelivery,
  describeResultCompact,
  fitReviewEntry,
} from "./lib/review-decision.js";
import { buildCostSnapshot, createUsageTracker, formatCostSummary, RECENT_SESSIONS, summarizeLedger } from "./lib/cost.js";
import { createConcurrencyGate, createSessionState, markSessionAdvisorUsageUnknown, recordSessionAdvisorUsage, resetDeliveryRequest, startTurn } from "./lib/state.js";
import {
  buildStructuredResult,
  buildUnreviewedNotice,
  decideReviewAttempt,
  describeStructuredResult,
  describeTokenBudget,
  evaluateTokenBudget,
  fingerprintRequest,
  outcomeLabel,
  releaseReviewAttempt,
  settleReviewAttempt,
  skipReasonLabel,
} from "./lib/review-policy.js";
import { createStatsStore } from "./lib/stats-store.js";
import { escapeQuotedText } from "./lib/quote-escape.js";

import { createSessionControl, pathKeyOf } from "./lib/session-control.js";

export const name = "hana-advisor-mode";

const APP_ID = "hana-advisor-mode";
const CARD_ROUTE = "/advisor-card.html";
const CARD_TITLE = "顾问建议";
const ADVICE_LATEST_KEY = "advice:latest";
const ADVICE_ITEM_PREFIX = "advice:item:";
const ADVICE_INDEX_KEY = "advice:index";
const ADVICE_KEEP = 20;
const DELIVERY_CUSTOM_TYPE = "delivery-review";
const PATROL_CUSTOM_TYPE = "patrol-review";
const TRUSTED_DELIVERY_CUSTOM_TYPE = `app:${APP_ID}/${DELIVERY_CUSTOM_TYPE}`;
const TRUSTED_PATROL_CUSTOM_TYPE = `app:${APP_ID}/${PATROL_CUSTOM_TYPE}`;
/** 等待顾问时显示在输入栏的状态 id。 */
const WAITING_STATUS_ID = "advisor-review";
/** 等待期间多久查一次会话是否来了用户插话。 */
const WAITING_POLL_MS = 1000;
/** 交付前审阅在同一次执行内最多修订几轮（旧同步通道与热补丁宿主计数器上限一致）。 */
const EARLY_DELIVERY_MAX_ROUNDS = 3;
/** 宿主原生审阅通道的两个词与它们各自的读授权；写授权另算（append / revise）。 */
const NATIVE_REVIEW_WORDS = Object.freeze({ review: "agent/review-after-tools", delivery: "agent/review-before-delivery" });
const LEGACY_REVIEW_WORDS = Object.freeze({ review: "agent/pre-request", delivery: "agent/before-delivery" });
const NATIVE_APPEND_CAPABILITY = "app/hooks.review-append";
const NATIVE_REVISE_CAPABILITY = "app/hooks.review-revise";
/** 原生通道每个阶段需要的授权：读阶段词 + 写回。revise 另需 review-revise。 */
const NATIVE_PHASE_CAPABILITIES = Object.freeze({
  review: Object.freeze(["app/hooks.review-after-tools", NATIVE_APPEND_CAPABILITY]),
  delivery: Object.freeze(["app/hooks.review-before-delivery", NATIVE_APPEND_CAPABILITY, NATIVE_REVISE_CAPABILITY]),
});
/** 旧同步通道两个词都映射到 app/hooks.agent-pre-step（热补丁约定）。 */
const LEGACY_PHASE_CAPABILITIES = Object.freeze({
  review: Object.freeze(["app/hooks.agent-pre-step"]),
  delivery: Object.freeze(["app/hooks.agent-pre-step"]),
});
/** 单条追加消息正文上限（宿主建议 32 KiB，这里留余量）。 */
const ENTRY_TEXT_MAX = 30000;
const DELIVERY_FOCUS = "主模型刚给出最终答复（投影最后一条 [助手]），请对照用户的原始需求与后续更正审阅这份交付。";
/** 每个用户请求最多 2 次有效审阅：首次 + 有新实质工具步骤的一次修订复审。 */
const DELIVERY_MAX_REVIEWS = 2;
/** 同一对象技术失败后允许一次有界重试的最短退避间隔（不启动定时器，等下一次钩子）。 */
const DELIVERY_RETRY_BACKOFF_MS = 5000;
/** advisor 工具可见性对账间隔：设置变更不推送，轮询发现（按需咨询注册，其余模式不注册）。 */
const TOOL_SYNC_INTERVAL_MS = 5000;
/** 原生按需 after-tools 的到点标记有效期：过期未消费的标记作废，不再挡住全局句柄摘除（与 15 分钟兜底定时器同口径）。 */
const NATIVE_REVIEW_DUE_TTL_MS = 15 * 60 * 1000;
/** 原生 after-tools 回调返回后的摘除宽限：让宿主先拿到结果并完成校验，此期间不因其它会话换轮立即摘除。 */
const NATIVE_REVIEW_DISARM_GRACE_MS = 300;
/** 同步审阅钩子依赖的授权词（热补丁里 agent/pre-request 与 agent/before-delivery 都映射到它）。 */
const SYNC_REVIEW_CAPABILITY = "app/hooks.agent-pre-step";
/** 审阅计数口径：一次工具执行算一步（错误结果也算；纯 assistant 消息不算）。 */
const COUNTER_UNIT = "tool-execution";
/** 成本看板：给看板页的快照键（storage.global）、账本每次读多少条、多久重读一次。 */
const COST_SNAPSHOT_KEY = "cost:snapshot";
const LEDGER_LIMIT = 500;
const LEDGER_TTL_MS = 60_000;
/** 总线处理器还没挂上的暂时失败最多容忍几次（每 5 秒一次），过了才当错误显示。 */
const TRANSIENT_RETRIES = 3;
const adviceSessionKey = (sessionId) => `advice:session:${sessionId}`;
const adviceRoute = (id) => `${CARD_ROUTE}?advice=${encodeURIComponent(id)}`;

const TOOL_DESCRIPTION = [
  "仅在按需咨询模式且本工具可用时，向更强的顾问模型问诊。顾问没有工具，读取会话投影及当前关注点并返回纠偏建议；主模型最终请求视图尚未核实。",
  "在四个时机调用：",
  "1) 完成前期摸底、准备正式动手前；",
  "2) 排障反复受阻、同一思路失败两次以上；",
  "3) 准备放弃当前方案、切换路线前；",
  "4) 认为任务完成、准备交付前（若产物是网页或图表，先看最新渲染截图再问）。",
  "不要用它做搜索、读文件或执行操作。",
  "定期审阅模式不提供本工具：自动巡检在后台执行，或在同步阶段可用时等待顾问后继续下一步；定期模式还包含交付前审阅。收到 [顾问建议｜自动巡检] 时直接处理，不要重复咨询。关闭模式不调用顾问；切换模式后遗留的工具句柄也不会执行咨询。",
  "子代理与 workflow 子会话不使用顾问模式：宿主工具目录全宿主共享，无法按会话注销本工具，但子代理调用会在执行入口被拒绝，不读取设置、不记录统计、不请求模型。",
].join("\n");

const KEEP_GOING = "继续按你的判断推进。";
/** 子代理（subagent-sessions / workflow-sessions）调用本 App 工具时的统一拒绝文案，不泄露内部细节。 */
const SUBAGENT_REJECT_TEXT = "子代理会话不使用顾问模式，本次调用已拒绝：未读取设置、未记录统计、未请求模型。";

function textResult(text, details) {
  return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

/** content 的两种合法形状：部件数组或字符串。其他形状返回 null。 */
function contentShape(content) {
  if (typeof content === "string") return { kind: "string", text: content };
  if (Array.isArray(content)) return { kind: "array", parts: content.slice() };
  return null;
}

function shapeName(content) {
  if (content === null) return "null";
  if (Array.isArray(content)) return "array";
  return typeof content;
}

/** 把这次还没落盘的工具结果补进送审投影。 */
function toolResultMessage(invocation) {
  return {
    role: "toolResult",
    toolName: typeof invocation?.toolName === "string" && invocation.toolName ? invocation.toolName : "?",
    isError: invocation?.isError === true,
    content: invocation?.content,
  };
}

/** 主模型经 tool_call 调本 App 的 advisor 工具时，外层工具名是 tool_call，详情里带 bridgedTool。 */
function isOwnToolInvocation(invocation) {
  if (invocation?.toolName === "advisor" || invocation?.toolName === "advisorToggle" || invocation?.toolName === IMAGE_PROBE_TOOL_NAME) return true;
  const bridged = invocation?.details?.bridgedTool;
  return Boolean(bridged && typeof bridged === "object" && bridged.server === APP_ID);
}

/** 原生通道不声明 reviewPolicy；用它统一 lastHostPolicy 与预算分支。 */
const NO_HOST_POLICY = Object.freeze({ declared: false, valid: false, policy: null, error: null });

/** 原生审阅载荷的会话身份：直接给 sessionId（会话清单里的 sess_ id）与 sessionPath，没有 session 对象。 */
function nativeSessionRef(invocation) {
  const sessionId = typeof invocation?.sessionId === "string" && invocation.sessionId ? invocation.sessionId : null;
  const sessionPath = typeof invocation?.sessionPath === "string" && invocation.sessionPath ? invocation.sessionPath : null;
  if (!sessionId && !sessionPath) return null;
  return { sessionId, sessionPath };
}

function nativeRoundOf(invocation) {
  const revision = invocation?.revision;
  return Number.isInteger(revision) && revision >= 0 ? revision : 0;
}

/**
 * 原生 toolResults 是扁平的 { toolCallId, toolName, text, isError }，不是 Pi 的 toolResult 消息（没有 content parts、
 * 没有 details）。这里转成现有投影与 withTurnMessages 认识的形状，text 放进单个 text 块。
 * 代价：桥接的 tool_call（details.bridgedTool）无法与普通工具区分，本 App 的 advisor 桥接调用在原生通道下会计数。
 */
function nativeToolResultMessage(row) {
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
function nativeReviewInput(invocation) {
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
function nativeAfterToolsInvocation(invocation) {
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
function nativeBeforeDeliveryInvocation(invocation) {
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
function clipNativeReviewContent(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (!text.trim()) return "";
  if (text.length <= NATIVE_REVIEW_CONTENT_MAX) return text;
  const marker = "\n[顾问建议过长，已按宿主 16384 码元上限截断]";
  let cut = Math.max(0, NATIVE_REVIEW_CONTENT_MAX - marker.length);
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}${marker}`;
}

/**
 * 内部同步结果 → 宿主原生审阅结果。
 * 原生宿主只认 pass / append（after-tools）/ revise（before-delivery）；content 非空且 ≤ 16384 码元，
 * display 只能是 hidden / visible / collapsed。fail / cancel / undefined 一律返回 undefined，
 * 让宿主记为未通过（skipped 或 cancelled），不冒充 pass，也不把 entries 泄露给宿主。
 */
function toNativeReviewResult(result, phase) {
  if (!result || typeof result !== "object") return undefined;
  if (result.action === "pass") return { action: "pass" };
  const expected = phase === "delivery" ? "revise" : "append";
  if (result.action !== expected) return undefined;
  const entry = Array.isArray(result.entries) ? result.entries[0] : null;
  const content = clipNativeReviewContent(typeof entry?.content === "string" ? entry.content : "");
  if (!content) return undefined;
  return { action: expected, content, display: entry?.display === false ? "hidden" : "visible" };
}

/** 释放一条 hook 注册（原生/旧通道半套注册回滚、按需注册摘除共用）；失败不影响后续回退。 */
async function disposeHookRegistration(registration) {
  try {
    if (typeof registration?.disposeAsync === "function") await registration.disposeAsync();
    else if (typeof registration === "function") await registration();
    else if (typeof registration?.dispose === "function") await registration.dispose();
  } catch {
    // 回滚失败只影响旧注册对象的释放，不掩盖原注册错误。
  }
}
/**
 * 钩子只给 { sessionId, sessionPath }，没有会话类型标志。宿主把主会话和 session 工具的子对话都写在
 * agents/<agent>/sessions/ 下，agent 工具的子代理写在 agents/<agent>/subagent-sessions/ 下，
 * workflow 子代理写在 agents/<agent>/workflow-sessions/ 下（宿主清单里三者分别记为
 * domain: desktop / subagent / subagent）。所以按路径里有没有这两段来区分。
 * 拿不到路径时按主会话处理。
 */
function isSubagentSession(sessionPath) {
  if (typeof sessionPath !== "string" || !sessionPath) return false;
  return /(^|[\\/])(subagent-sessions|workflow-sessions)([\\/]|$)/i.test(sessionPath);
}

/** 模型目录的 input 是否声明支持图片；不在代码里硬编码模型名单。 */
function modelSupportsVision(modelInfo) {
  return Boolean(modelInfo && Array.isArray(modelInfo.input) && modelInfo.input.includes("image"));
}

function failureText(outcome, settlement) {
  if (outcome === "timed_out") return settlement?.error || "顾问超时";
  if (outcome === "cancelled") return settlement?.error || "顾问请求被取消";
  if (outcome === "steered") return settlement?.error || "顾问请求被用户新消息打断";
  if (outcome === "context_overflow") return `对话超出顾问模型上下文窗口（${settlement?.error || "context_overflow"}）`;
  if (outcome === "model_unavailable") return settlement?.error || "顾问模型不可用";
  return settlement?.error || "顾问调用失败";
}

function sessionKeyOf(session) {
  if (!session) return null;
  return session.sessionPath || session.sessionId || null;
}

/**
 * 顾问正文按不可信源正文转义；但 askAdvisor 附在截断正文末尾的固定标记由本应用生成，
 * 单独拆出来保留 ASCII，不把应用标记也转成全角。
 */
const TRUNCATED_MARKER = "\n\n[顾问回复达到输出上限，已截断]";
function escapeAdvisorBody(text) {
  const raw = String(text ?? "");
  if (raw.endsWith(TRUNCATED_MARKER)) {
    return `${escapeQuotedText(raw.slice(0, raw.length - TRUNCATED_MARKER.length))}${TRUNCATED_MARKER}`;
  }
  return escapeQuotedText(raw);
}

/** 中止信号对应的结局：timed_out / steered / cancelled。 */
function abortOutcomeOf(signal) {
  const reason = signal?.reason;
  if (reason && typeof reason === "object" && typeof reason.outcome === "string") {
    if (reason.outcome === "timed_out" || reason.outcome === "steered" || reason.outcome === "cancelled") return reason.outcome;
  }
  if (reason === "steered") return "steered";
  return "cancelled";
}

/** 生命周期中止时的可读原因（超时带总时限毫秒数，与 askAdvisor 同一文案口径）。 */
function outcomeReasonText(outcome, deadlineMs) {
  if (outcome === "timed_out") return `顾问超时（${deadlineMs} 毫秒）`;
  if (outcome === "steered") return "顾问请求被用户新消息打断";
  if (outcome === "cancelled") return "顾问请求被取消";
  return "顾问调用失败";
}

/**
 * 结算本次策略尝试：必须带回本次 decideReviewAttempt 返回的 claim。
 * 旧轮、已结算/释放、或同 key 重入后新占用的 pending 因 claim 不匹配不会被改动。
 */
function settleOwnAttempt(st, { turn, kind, contextHash, claim }, outcome, error = null) {
  if (!claim) return { settled: false, status: "unclaimed" };
  return settleReviewAttempt(st.policy, { turn, kind, contextHash, claim, outcome, error });
}

/** 发起后未真正调用模型（配置失效、早退、调用前异常）：按取消退回，不消耗尝试次数，同样只认自己的 claim。 */
function releaseOwnAttempt(st, { turn, kind, contextHash, claim }, error = null) {
  if (!claim) return { settled: false, status: "unclaimed" };
  return releaseReviewAttempt(st.policy, { turn, kind, contextHash, claim, error });
}

/**
 * 同步钩子等待被中止时的原因。
 * steered 来自插话轮询（pendingMessageCount > 0），可以明确说用户插话；
 * 宿主的 invocation.signal 是 callback 级的（取消、权限撤销/停用、超时都会 abort，接口无法区分），
 * 所以只写「宿主取消等待」，不冒充用户 Stop，也不把钩子正常回包的清理当成取消（后台路径不接这个 signal）。
 */
function syncWaitAbortReason(outcome) {
  if (outcome === "steered") return "等待期间用户插话（检测到排队消息）";
  if (outcome === "cancelled") return "等待回调被宿主取消（停止、权限变更或超时，接口无法区分）";
  return "等待被取消";
}

/**
 * 统一请求生命周期：模型解析、读会话与顾问调用共用一个总时限与一组取消信号。
 * - 总时限到点 → abort reason {outcome:"timed_out"}；外部信号 → 沿用其 outcome（steered/cancelled）。
 * - guard() 等待一步；中止先到就返回 {aborted:true, outcome}，迟到结果被丢弃；未中止时返回 {value} 或 {error}。
 * - controller 可登记到 activeRequests，供新一轮开始 / 关闭模式时取消整个请求。
 * 按需咨询的工具执行上下文没有宿主 signal（bundled SDK 无此字段），只能靠总时限、轮次取消与提交前校验。
 */
function createLifecycle({ deadlineMs, signals = [] } = {}) {
  const controller = new AbortController();
  const limit = typeof deadlineMs === "number" && Number.isFinite(deadlineMs) && deadlineMs > 0 ? Math.floor(deadlineMs) : 45000;
  let timedOut = false;
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    timedOut = true;
    controller.abort({ outcome: "timed_out" });
  }, Math.max(1, limit));
  timer.unref?.();
  const links = [];
  for (const signal of signals) {
    if (!signal) continue;
    const onAbort = () => {
      if (controller.signal.aborted) return;
      controller.abort(signal.reason ?? { outcome: "cancelled" });
    };
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      links.push([signal, onAbort]);
    }
  }
  const outcome = () => (timedOut ? "timed_out" : abortOutcomeOf(controller.signal));
  const aborted = () => controller.signal.aborted;
  function guard(promise) {
    if (controller.signal.aborted) {
      void Promise.resolve(promise).catch(() => {});
      return Promise.resolve({ aborted: true, outcome: outcome() });
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        controller.signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => finish({ aborted: true, outcome: outcome() });
      controller.signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => finish(controller.signal.aborted ? { aborted: true, outcome: outcome() } : { aborted: false, value }),
        (error) => finish(controller.signal.aborted ? { aborted: true, outcome: outcome() } : { aborted: false, error }),
      );
    });
  }
  function clearDeadline() {
    clearTimeout(timer);
  }
  function dispose() {
    clearTimeout(timer);
    for (const [signal, listener] of links) signal.removeEventListener("abort", listener);
    links.length = 0;
  }
  return { controller, signal: controller.signal, guard, outcome, aborted, clearDeadline, dispose, deadlineMs: limit };
}

export default defineApp(async (sdk) => {
  const config = createConfigReader(sdk);
  const state = createSessionState();
  const gate = createConcurrencyGate(6);
  const usage = createUsageTracker();
  /** 在途顾问请求：按会话键保存请求级 AbortController，换轮时取消旧请求（不绑定已返回钩子的生命周期 signal）。 */
  const activeRequests = new Map();
  /** 输入栏状态队列与等待/开关状态归属：按会话归类，会话控制记录被淘汰时一并清理。 */
  const uiQueues = new Map();
  const waitingOwners = new Map();
  const toggleOwners = new Map();
  /** 每个会话控制记录上一次已刷新的代际；全局配置未变且代际未变时不重复刷新输入栏开关。 */
  const toggleSynced = new WeakMap();
  const control = createSessionControl(sdk, config, (record) => {
    cancelSessionRequests(record.key, "cancelled");
    const st = state.for(record.key);
    st.pendingAdvice = null;
    st.pendingNotice = null;
    for (const [key, entry] of Object.entries(st.policy?.entries || {})) {
      if (entry.status === "pending") delete st.policy.entries[key];
    }
    st.reviewing = false;
    st.deliveryReviewing = false;
    st.reviewOwner = null;
    st.deliveryOwner = null;
    // 只清本会话的原生到点标记；其他会话还要用时全局 after-tools 句柄保留。
    st.nativeReviewDue = false;
    st.nativeReviewDueAt = 0;
    clearSessionWaiting(record.id);
    void disarmNativeAfterToolsReviewerIfIdle();
  }, (pathKey) => pathKey ? state.snapshot().find((row) => pathKeyOf(row.sessionKey) === pathKey)?.sessionKey : null, {
    maxSessions: 200,
    onEvict: (record) => {
      waitingOwners.delete(record.id);
      toggleOwners.delete(record.id);
    },
  });
  const validateConfig = (cfg) => control.validate(cfg);
  const controlStale = (cfg) => control.stale(cfg);
  const keyFor = (cfg) => cfg?.control?.record.key;
  const disabledResult = () => ({ action: "pass" });
  // 同步审阅通道状态与原生注册句柄（值在下方声明，函数内引用）
  /** 同步审阅通道：native（原生 agent/review-*，1.6.75+）优先，旧热补丁通道回退；none 表示两者都注册失败。 */
  let syncChannel = "none";
  /** 原生通道注册时传给宿主的选项（maxRevisions / timeoutMs）；旧通道为 null。 */
  let syncOptions = null;
  /** 原生 after-tools 的注册模式：always（常驻）/ on-demand（到审阅点才注册）/ none。 */
  let nativeAfterToolsMode = "none";
  let nativeDisarmTimer = null;
  /** 原生 after-tools 回调在途数：决定全局句柄能否安全摘除（摘除会 abort 在途回调）。 */
  let nativeAfterToolsInFlight = 0;
  /** 最近一次原生 after-tools 回调结束时刻：300ms 摘除宽限，避免别的会话换轮立即摘掉刚返回的结果句柄。 */
  let nativeAfterToolsLastDoneAt = 0;
  /** 当前原生 after-tools / before-delivery 注册句柄；用于按需注册与设置变更时摘除。 */
  let nativeAfterToolsHandle = null;
  let nativeAfterToolsArming = null;
  let nativeDeliveryHandle = null;
  /** 启动时探测到的 app/hooks.tools-post-execute 授权：true 已授权 / false 明确未授权 / null 未确认（台账读不到或缺行）。
   *  只有 true 才能用 post-execute 计数驱动原生按需注册；null 保守不挂，但不冒充 denied。 */
  let nativePostExecAuthorized = null;
  /** tools/post-execute 钩子是否注册成功：途中定期审阅的同步计数与后台计数共用这个钩子。 */
  let postExecuteAvailable = false;
  /** 原生通道注册选项：传给宿主 RUr.decide 的 extras（maxRevisions 上限 2，timeoutMs 上限 180s）。 */
  const nativeSyncOptions = { maxRevisions: NATIVE_REVIEW_MAX_REVISIONS, timeoutMs: NATIVE_REVIEW_TIMEOUT_MAX_MS };
  /** 最近一次实际生效的预算来源：native-deadline / host-declared / default-estimate / env-estimate。 */
  let lastBudgetSource = null;
  /** 最近一次从钩子载荷里实收到的宿主审阅策略声明（V3.0 不传，V3.0.1 计划由宿主显式传入）。 */
  let lastHostPolicy = { declared: false, valid: false, policy: null, error: null };

  /**
   * 读宿主在本次钩子载荷里声明的审阅策略（只读）。
   * V3.0 的载荷净化与 bus.decide 都不传这个字段，所以缺失是正常情况：
   * 返回未声明，预算按估算走，界面显示「宿主策略未声明」。声明非法时记日志并按未声明处理。
   */
  function readHostPolicy(invocation, phase) {
    const raw = invocation?.reviewPolicy ?? invocation?.policy ?? null;
    const normalized = normalizeReviewPolicy(raw);
    lastHostPolicy = normalized;
    if (normalized.declared && !normalized.valid) {
      void log(`hana-advisor-mode: ${phase} 收到非法宿主审阅策略，按未声明处理：${normalized.error}`);
    }
    return normalized;
  }

  /**
   * 读一次宿主权限台账（app:capabilities）：响应形状 { capabilities: [{ capability, status, enforcement }] }。
   * review hook 的派发只查 App 全局持久层：always 表示已授权，denied / not_asked 表示未授权。
   * session 不能证明全局授权，不传猜测的会话 ID。响应形状不认识时返回 rows: null。
   */
  async function readCapabilityRows() {
    if (typeof sdk.capabilities?.get !== "function") return { rows: null, reason: "capabilities.get unavailable" };
    let response;
    try {
      response = await sdk.capabilities.get({});
    } catch (error) {
      return { rows: null, reason: reasonOf(error) };
    }
    const rows = Array.isArray(response?.capabilities) ? response.capabilities : null;
    if (!rows) return { rows: null, reason: "unexpected response shape" };
    return { rows, reason: null };
  }

  /** 从已读到的能力行里取某一项的授权判定；缺行、形状不认识一律未知（不把注册成功当已授权）。 */
  function probeRow(rows, capability, fallbackReason) {
    if (!rows) {
      return { known: false, authorized: null, status: "unknown", enforcement: null, reason: fallbackReason || "capability ledger unavailable" };
    }
    const row = rows.find((item) => item && item.capability === capability);
    if (!row) {
      return { known: false, authorized: null, status: "unknown", enforcement: null, reason: "capability row missing" };
    }
    const status = typeof row.status === "string" ? row.status : "unknown";
    let authorized = null;
    if (status === "always") authorized = true;
    else if (status === "denied" || status === "not_asked") authorized = false;
    if (authorized === null) {
      return { known: false, authorized: null, status, enforcement: null, reason: "unrecognized capability status" };
    }
    return {
      known: true,
      authorized,
      status,
      enforcement: typeof row.enforcement === "string" ? row.enforcement : null,
      reason: null,
    };
  }

  /**
   * 阶段级可读原因（供设置页与统计展示）：
   * - tools/post-execute 同时驱动同步按需注册与后台定期计数，缺少它时不能把同步不可用说成「退回后台」；
   * - 授权未确认只说不宣称生效、不贸然启用后台补审以避免重复。
   */
  function phaseReasonText(phase, reason, postExecOk) {
    switch (reason) {
      case "post-execute-unavailable":
        return "缺少 tools/post-execute 钩子（注册失败）：同步计数与后台计数共用这个钩子，当前途中定期审阅不可用；检查权限后重载App";
      case "post-execute-not-authorized":
        return "未获 app/hooks.tools-post-execute 授权：同步计数与后台审阅共用该钩子，当前同步与后台途中审阅都不可用；检查权限后重载App";
      case "post-execute-unconfirmed":
        return "app/hooks.tools-post-execute 授权未确认：暂不注册途中审阅；后台是否可用取决于实际授权；检查权限后重载App";
      case "hooks-not-registered":
        if (phase === "delivery") return "同步钩子未注册，最终答复改试后台交付审阅（仍需 messages/post-assistant 钩子可用）";
        return postExecOk === true ? "同步钩子未注册，途中审阅改试后台路径（仍需 tools/post-execute 可用且已授权）" : "同步钩子未注册且 tools/post-execute 不可用：当前途中定期审阅不可用";
      case "delivery-not-registered":
        if (phase === "review") return "原生交付前审阅注册未挂上：途中轮次守卫依赖它，途中审阅改试后台路径（仍需 tools/post-execute 可用且已授权）";
        return "原生交付前审阅未挂上，最终答复改试后台交付审阅（仍需 messages/post-assistant 钩子可用）";
      case "not-authorized":
        if (phase === "delivery") return "同步钩子未授权，最终答复改试后台交付审阅（仍需 messages/post-assistant 钩子可用）";
        return postExecOk === true ? "同步钩子未授权，途中审阅改试后台路径（仍需 tools/post-execute 可用且已授权）" : "同步钩子未授权且 tools/post-execute 不可用：当前途中定期审阅不可用";
      case "capability-unconfirmed":
        return "授权未确认：不宣称已生效，也不贸然启用后台补审以避免重复；后续事件会重新探测，本次可能未经审阅";
      case "no-sync-phase":
        return "当前没有可由同步通道接管的阶段";
      default:
        return null;
    }
  }

  /**
   * 审阅运行时统一判定（同步/后台路径、stats、设置页共用）：
   * - 注册成功（syncHooksRegistered）只说明钩子挂上了，不说明用户授了权；
   * - 按启用阶段分别判定：原生通道定期审阅看 review-after-tools + review-append，交付前审阅再加
   *   review-before-delivery + review-revise；旧通道两个词都看 app/hooks.agent-pre-step；
   * - 启用阶段全部已授权 → active；任一必需项明确未授权 → fallback；读不到 / 缺行 → unconfirmed，
   *   不宣称生效，也不贸然退回后台（避免与真实在跑的同步钩子重复审阅）；
   * - 每个阶段另给 status（off / active / fallback / unconfirmed）、reason 与可读 reasonText，供设置页按阶段展示；
   *   整体 syncStatus 只为兼容保留，不能用一个阶段的结果代表全部后台。
   */
  async function resolveReviewRuntime(cfg) {
    const channel = syncChannel;
    const registered = channel !== "none";
    const periodic = cfg?.mode === "periodic";
    const syncEnabled = periodic;
    // 原生通道的定期审阅只在 after-tools 能静默按需注册时由同步通道接管（需开启交付前审阅与 tools/post-execute 授权）；
    // 否则不注册 after-tools，定期审阅阶段交回后台路径（否则每步都会冒一条「已跳过审阅」）。
    const nativeReviewReady = channel !== "native" || nativeAfterToolsMode !== "none";
    // claimEnabled 必须同时要求“通道真的注册上了”：channel=none 时两阶段都不得宣称由同步接管，
    // 否则后台 handlePostExecute / handlePostAssistant 会被误挡。
    const claimBase = periodic && registered;
    const phaseDefs = [
      { phase: "review", policyEnabled: periodic, claimEnabled: claimBase && nativeReviewReady },
      { phase: "delivery", policyEnabled: periodic, claimEnabled: claimBase && (channel !== "native" || nativeDeliveryHandle !== null) },
    ];
    // 原生定期审阅未启用而交回后台的原因（只对已注册的原生通道有意义；channel=none 走 hooks-not-registered）。
    const nativeReviewBlocked = channel === "native" && periodic && !nativeReviewReady;
    const phaseCaps = channel === "native" ? NATIVE_PHASE_CAPABILITIES : LEGACY_PHASE_CAPABILITIES;
    const needed = new Set();
    for (const def of phaseDefs) if (def.claimEnabled) for (const cap of phaseCaps[def.phase]) needed.add(cap);

    let rows = null;
    let probeFallbackReason = "hooks-not-registered";
    if (registered && needed.size) {
      const read = await readCapabilityRows();
      rows = read.rows;
      probeFallbackReason = read.reason || "capability ledger unavailable";
    } else if (registered && syncEnabled) {
      probeFallbackReason = "no-enabled-review-phase";
    } else if (registered) {
      probeFallbackReason = "sync-review-disabled";
    }

    const probes = {};
    for (const cap of needed) probes[cap] = probeRow(rows, cap, probeFallbackReason);

    const phases = {};
    for (const def of phaseDefs) {
      const caps = phaseCaps[def.phase];
      if (!def.policyEnabled) {
        phases[def.phase] = { policyEnabled: false, enabled: false, claimed: false, denied: false, authorized: null, capabilities: caps, status: "off", reason: null, reasonText: null };
        continue;
      }
      // 同步通道不接管该阶段时：策略仍启用，但阶段状态是 fallback，并给出具体原因。
      if (!def.claimEnabled) {
        const reason = (nativeReviewBlocked && def.phase === "review" && nativeReviewBlockReason(cfg))
          || (!registered ? "hooks-not-registered" : channel === "native" && def.phase === "delivery" ? "delivery-not-registered" : "no-sync-phase");
        phases[def.phase] = {
          policyEnabled: true, enabled: false, claimed: false, denied: false, authorized: null, capabilities: caps,
          status: "fallback", reason, reasonText: phaseReasonText(def.phase, reason, postExecuteAvailable),
        };
        continue;
      }
      const list = caps.map((cap) => probes[cap]);
      const unknown = list.some((p) => p.authorized === null);
      const denied = list.some((p) => p.authorized === false);
      const authorized = denied ? false : unknown ? null : true;
      const status = denied ? "fallback" : unknown ? "unconfirmed" : "active";
      const reason = denied ? "not-authorized" : unknown ? "capability-unconfirmed" : null;
      phases[def.phase] = {
        policyEnabled: true, enabled: true, claimed: authorized !== false, denied, authorized, capabilities: caps,
        status, reason, reasonText: reason ? phaseReasonText(def.phase, reason, postExecuteAvailable) : null,
      };
    }

    const enabledPhases = phaseDefs.filter((def) => def.claimEnabled).map((def) => phases[def.phase]);
    const anyDenied = enabledPhases.some((p) => p.denied === true);
    const anyUnknown = enabledPhases.some((p) => p.authorized === null);

    let syncStatus = "off";
    let fallbackReason = null;
    if (syncEnabled) {
      if (!registered) {
        syncStatus = "fallback";
        fallbackReason = "hooks-not-registered";
      } else if (anyDenied) {
        syncStatus = "fallback";
        fallbackReason = "not-authorized";
      } else if (anyUnknown) {
        syncStatus = "unconfirmed";
      } else if (enabledPhases.length === 0) {
        // 没有可接管的同步阶段：原生定期审阅因此不启用，退回后台定期审阅。
        syncStatus = "fallback";
        fallbackReason =
          (nativeReviewBlocked && nativeReviewBlockReason(cfg)) ||
          (channel === "native" ? "native-review-not-applicable" : "no-sync-phase");
      } else {
        syncStatus = "active";
      }
    }
    const reviewBlockReason = nativeReviewBlocked ? nativeReviewBlockReason(cfg) : null;

    const requiredProbes = [...needed].map((cap) => probes[cap]).filter(Boolean);
    let syncAuthorization = "unknown";
    if (requiredProbes.length === 0) syncAuthorization = registered && syncEnabled ? "always" : "unknown";
    else if (anyDenied) syncAuthorization = requiredProbes.find((p) => p.authorized === false)?.status || "unknown";
    else if (requiredProbes.every((p) => p.authorized === true)) syncAuthorization = "always";
    const syncAuthorized = requiredProbes.length === 0 ? (registered && syncEnabled ? true : null) : anyDenied ? false : anyUnknown ? null : true;
    const syncEnforcement = requiredProbes.find((p) => p.enforcement)?.enforcement ?? null;
    const unknownProbe = requiredProbes.find((p) => p.authorized === null);
    const syncProbeReason = unknownProbe?.reason || (requiredProbes.length === 0 ? probeFallbackReason : null);

    const anyUnconfirmed = Object.values(phases).some((p) => p.status === "unconfirmed");
    const reviewMayBeSkipped = anyUnconfirmed;
    if (reviewMayBeSkipped) {
      await log(`hana-advisor-mode: 同步审阅权限探测未确认（${syncProbeReason || syncAuthorization}）；本次可能未经审阅。为避免重复暂不启用后台补审；后续事件重新探测，可检查应用权限或切换介入方式结束周期审阅。`);
    }
    return {
      counterUnit: COUNTER_UNIT,
      syncReview: syncEnabled,
      /** 当前生效的同步通道：native（宿主原生审阅）/ legacy（旧热补丁通道）/ none。 */
      syncChannel: channel,
      /** 原生 after-tools 的注册模式：on-demand（到阈值才注册）/ none（不注册，定期审阅走后台）；旧通道/未注册时为 none。 */
      afterToolsRegistration: channel === "native" ? nativeAfterToolsMode : "none",
      /** 原生定期审阅未启用而改走后台的原因：post-execute-unavailable / post-execute-not-authorized；其他情况 null。 */
      reviewBlockReason,
      /** tools/post-execute 钩子是否注册成功：途中定期审阅的同步计数与后台计数共用它。 */
      postExecuteRegistered: postExecuteAvailable === true,
      syncHooksRegistered: registered,
      /** 主授权词：原生看 app/hooks.review-after-tools，旧通道看 app/hooks.agent-pre-step。 */
      syncCapability: channel === "native" ? "app/hooks.review-after-tools" : SYNC_REVIEW_CAPABILITY,
      syncCapabilities: [...needed],
      syncAuthorization,
      syncAuthorized,
      syncEnforcement,
      syncStatus,
      fallbackReason,
      syncProbeReason,
      reviewMayBeSkipped,
      authorizationScope: "app-global",
      recovery: reviewMayBeSkipped ? "reprobe-next-event-or-change-mode" : null,
      /** 分阶段登记：status（off / active / fallback / unconfirmed）+ reason / reasonText；claimed 表示该阶段由同步通道接管（含未确认），denied 表示明确未授权。 */
      syncPhases: phases,
      /** 只保留同步路径归属以避免双审；unknown 不保证宿主实际派发或本次已审阅。 */
      syncClaimed: syncEnabled && registered && enabledPhases.some((p) => p.claimed === true),
      /** 任一启用阶段明确未授权（供调用入口拒绝执行）。 */
      syncDenied: anyDenied,
    };
  }

  function trackRequest(sessionKey, controller) {
    if (!sessionKey) return () => {};
    let set = activeRequests.get(sessionKey);
    if (!set) {
      set = new Set();
      activeRequests.set(sessionKey, set);
    }
    set.add(controller);
    return () => {
      const current = activeRequests.get(sessionKey);
      if (!current) return;
      current.delete(controller);
      if (!current.size) activeRequests.delete(sessionKey);
    };
  }

  /** 取消某会话在途顾问请求；outcome 写入 AbortSignal.reason，供 askAdvisor 归一结局。 */
  function cancelSessionRequests(sessionKey, outcome = "steered") {
    const set = activeRequests.get(sessionKey);
    if (!set || !set.size) return 0;
    let count = 0;
    for (const controller of [...set]) {
      if (controller.signal.aborted) continue;
      controller.abort({ outcome });
      count += 1;
    }
    return count;
  }

  /** 取消全部在途顾问请求（设置切到关闭时调用）。 */
  function cancelAllRequests(outcome = "cancelled") {
    let count = 0;
    for (const key of [...activeRequests.keys()]) count += cancelSessionRequests(key, outcome);
    return count;
  }

  /** Global off is authoritative immediately after its write succeeds; discard queued review payloads before any later re-enable. */
  function clearAllPendingReviews() {
    for (const record of control.records()) {
      const st = state.peek(record.key);
      if (st) {
        if (st.pendingAdvice) st.stats.dropped += 1;
        if (st.pendingNotice) st.stats.dropped += 1;
        st.pendingAdvice = null;
        st.pendingNotice = null;
        st.nativeReviewDue = false;
        st.nativeReviewDueAt = 0;
        st.reviewOwner = null;
        st.deliveryOwner = null;
        st.reviewing = false;
        st.deliveryReviewing = false;
      }
      clearSessionWaiting(record.id);
    }
  }

  async function runAdvisor({ st, phase, cfg, target, systemPrompt, prompt, images = [], callToken, signal }) {
    // 捕获发起时的轮次，迟到的请求只更新原轮和会话累计。
    const buckets = { advisorUsage: st.advisorUsage, turnUsage: st.turnUsage };
    const result = await askAdvisor(sdk, {
      cfg,
      model: target,
      systemPrompt,
      prompt,
      images,
      signal,
      callToken,
    });
    if (result.started) {
      if (result.usageKnown || isAnsweredOutcome(result.outcome)) {
        recordSessionAdvisorUsage(buckets, result.usage, result.elapsedMs, { unknown: !result.usageKnown });
      } else {
        markSessionAdvisorUsageUnknown(buckets, result.elapsedMs);
      }
      result.budget = evaluateBudget(buckets, cfg);
      result.budget.currentUsageKnown = result.usageKnown;
      await noteBudget(st, result.budget, phase);
    }
    return result;
  }

  /**
   * 组装一次送审输入：图片转发会话条目的内联 base64 图片，以及按需咨询传入的已校验 resolved 引用图片；
   * 模型 input 不含 image 时不转发，改用明确的无图提示词；投影里的图片占位写明附带或省略原因。
   * finalMessage / requestTargetId 只用于生成待审对象级覆盖证据（终稿与用户请求是否完整送审）。
   */
  function buildAdvisorInput(messages, { cfg, target, focus, promptFn, requestView = null, finalMessage = null, requestTargetId = null, imageInfo: imageInfoOverride = null }) {
    const supportsVision = modelSupportsVision(target?.info);
    let imageInfo = imageInfoOverride ?? collectImages(messages);
    const assemble = (info) => {
      const images = supportsVision ? info.images : [];
      const seesImages = images.length > 0;
      const imageRecords = normalizeImageRecords(info.imageRecords, {
        imageMode: supportsVision ? null : "omitted-unsupported",
      });
      const resolution = info?.resolution && typeof info.resolution === "object" ? info.resolution : null;
      const resolutionReason = resolution && resolution.attempted === true && resolution.attached !== true && typeof resolution.reason === "string" && resolution.reason
        ? resolution.reason
        : null;
      const resolutionCoverage = resolution
        ? { attempted: resolution.attempted === true, attached: resolution.attached === true, reason: resolutionReason }
        : null;
      const imagesCoverage = {
        total: info.total,
        included: images.length,
        omitted: info.total - images.length,
        supported: supportsVision,
        imageRecords,
        references: info.reasons.reference || 0,
        reason:
          info.total === 0
            ? null
            : !supportsVision
              ? "unsupported"
              : images.length === 0
                ? resolutionReason ||
                  ((info.reasons.reference || 0) >= info.total
                    ? "reference-only"
                    : (info.reasons.compacted || 0) >= info.total
                      ? "compacted"
                      : "unavailable-or-limit")
                : images.length < info.total
                  ? "partial"
                  : null,
        reasons: info.reasons,
        resolution: resolutionCoverage,
      };
      let imageMode = null;
      if (info.total > 0) {
        if (!supportsVision) imageMode = "omitted-unsupported";
        else if (images.length === 0) {
          imageMode = (resolutionReason || (info.reasons.reference || 0) >= info.total) ? "omitted-reference" : "omitted-limit";
        } else if (images.length < info.total) imageMode = "mixed";
        else imageMode = "attached";
      }
      const systemPrompt = promptFn(cfg.maxWords, { images: seesImages });
      const projection = buildAdvisorPrompt(messages, {
        ...cfg,
        focus,
        modelInfo: target?.info,
        systemPrompt,
        imageMode,
        imagesCoverage,
        ...(requestView ? { requestView } : {}),
        ...(finalMessage ? { finalMessage } : {}),
        ...(requestTargetId ? { requestTargetId } : {}),
      });
      return { images, seesImages, imagesCoverage, imageMode, systemPrompt, projection };
    };
    let assembled = assemble(imageInfo);
    // 新 resolved 图片只在承载它的消息真实进入投影且未被裁剪时才随请求附带；
    // 否则降级该记录并只重建一次 prompt，不为了附图扩充历史预算。旧 inline 行为不动。
    if (supportsVision && Array.isArray(imageInfo?.imageRecords)) {
      const resolvedRecord = imageInfo.imageRecords.find(
        (record) => record?.resolved === true && record.included === true && Number.isInteger(record.messageIndex),
      );
      if (resolvedRecord) {
        const blocks = Array.isArray(assembled.projection?.blocks) ? assembled.projection.blocks : [];
        const block = blocks.find((item) => item?.messageIndex === resolvedRecord.messageIndex);
        let orphanReason = null;
        if (!block || block.omitted === true) orphanReason = "projection-omitted";
        else if (block.partClipped === true || block.budgetClipped === true) orphanReason = "projection-clipped";
        if (orphanReason) {
          const downgraded = dropResolvedImage(imageInfo, resolvedRecord.messageIndex, orphanReason);
          if (downgraded) {
            imageInfo = downgraded;
            assembled = assemble(imageInfo);
          }
        }
      }
    }
    const { images, seesImages, imagesCoverage, imageMode, systemPrompt, projection } = assembled;
    if (requestView) {
      // 请求视图的来源信息由投影默认 requestView 承接：只给来源/叶子等定位字段，不带 callToken、system 提示。
      const projected = projection.coverage?.requestView || {};
      projection.coverage = {
        ...projection.coverage,
        requestView: {
          toolName: projected.toolName ?? (requestView.toolName || ""),
          focus: projected.focus ?? (requestView.focus || ""),
          source: requestView.source || "session-entries",
          leafId: requestView.leafId ?? null,
        },
      };
    }
    // 证据不足：只看真正的视觉证据。
    // 图片采集层（collectImages / projectMessage）已把工具结果、助手正文里的 [attached_image: …] 字面量视为数据，
    // 只有用户消息的正文标记、hanaImage 元数据与内联图片块会生成图片记录；所以这里看记录本身即可。
    // 当前请求范围（最后一条用户消息及其之后）内有缺失 → 不发回执；
    // 跨轮依赖：当前请求文字在要图（上图/截图/这张图…）而会话里存在缺失的视觉证据时，无法判断依赖关系，保守不发回执。
    if (projection.coverage && projection.coverage.evidenceIncomplete === false) {
      const list = Array.isArray(messages) ? messages : [];
      let lastUserIndex = -1;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i]?.role === "user") {
          lastUserIndex = i;
          break;
        }
      }
      const records = Array.isArray(imageInfo.imageRecords) ? imageInfo.imageRecords : [];
      const missing = (record) => Boolean(record) && record.included !== true;
      // 找不到用户消息时保守地按整段评估。
      const inRequestScope = (record) => lastUserIndex < 0 || (typeof record.messageIndex === "number" && record.messageIndex >= lastUserIndex);
      const missingInRequest = records.some((record) => missing(record) && inRequestScope(record));
      const requestText = lastUserIndex >= 0
        ? partsOf(list[lastUserIndex].content)
            .filter((part) => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("\n")
        : "";
      const mentionsImage = /(截图|上图|这张图|那张图|图中|图里|看图|照片|画面|screenshot|attached_image|image\b)/i.test(requestText);
      const missingAnywhere = records.some(missing);
      if (missingInRequest || (mentionsImage && missingAnywhere)) projection.coverage.evidenceIncomplete = true;
    }
    return { images, seesImages, imagesCoverage, imageMode, systemPrompt, projection };
  }

  async function log(message) {
    try {
      await sdk.logger.warn(message);
    } catch {
      // 日志失败不影响主流程。
    }
  }

  /** 保存一次结构化审阅结果（含失败/取消/策略跳过），供统计、成本快照与状态展示。 */
  function structuredResult(st, kind, data, expectedTurn = st?.turn, { persist = true } = {}) {
    if (st && st.turn !== expectedTurn) return null;
    const record = buildStructuredResult({ kind, ...data });
    if (st) {
      if (!st.lastResults || typeof st.lastResults !== "object") st.lastResults = { consult: null, review: null, delivery: null };
      st.lastResults[kind] = record;
    }
    // 结构化先落盘（stats:v1）再发布看板快照：快照与落盘结果同属这一笔。
    if (persist) persistBeforePublish();
    return record;
  }

  /** 串行：stats 写回完成（或失败）后再发布成本快照，避免快照提前于落盘结果。 */
  function persistBeforePublish() {
    const persist = store.save();
    void Promise.resolve(persist)
      .catch(() => {})
      .then(() => publishCostSnapshot());
  }

  /** 当前会话（累计 + 本轮）的 token 软预算评估；未知用量不当 0。 */
  function evaluateBudget(st, cfg) {
    return evaluateTokenBudget({
      turnTokens: st?.turnUsage?.totalTokens || 0,
      turnUnknownCalls: st?.turnUsage?.unknownUsageCalls || 0,
      turnBudgetUnknownCalls: st?.turnUsage?.budgetUnknownCalls || 0,
      sessionTokens: st?.advisorUsage?.totalTokens || 0,
      sessionUnknownCalls: st?.advisorUsage?.unknownUsageCalls || 0,
      sessionBudgetUnknownCalls: st?.advisorUsage?.budgetUnknownCalls || 0,
      turnBudget: cfg?.turnTokenBudget,
      sessionBudget: cfg?.sessionTokenBudget,
    });
  }

  /**
   * 预算告警/未知只记录与提示，不跳过任何审阅（含按需人工咨询）。
   * 口径：每个实际发起模型流的送审尝试各计一次（技术失败后的重试也计）；策略跳过不调用模型，不计；
   * 调用前已中止/配置失效而未发起模型流（assistant.started=false）也不计。
   */
  async function noteBudget(st, budget, phase) {
    if (!st || !budget) return;
    try {
      if (budget.status === "warning") {
        st.stats.budgetWarnings += 1;
        await log(`hana-advisor-mode: token 软预算告警（${phase}）：${describeTokenBudget(budget)}；只告警，不跳过本次审阅`);
      } else if (budget.status === "unknown" && !budget.currentUsageKnown) {
        st.stats.budgetUnknown += 1;
        await log(`hana-advisor-mode: token 预算用量未知（${phase}）：${describeTokenBudget(budget)}；不当 0 也不当作通过`);
      }
    } catch (error) {
      // 预算提示是辅助信息：记不进统计也不影响审阅结算与结果返回。
      await log(`hana-advisor-mode: 记录预算告警失败（${phase}）：${reasonOf(error)}`);
    }
  }

  /** 策略跳过（重复/重试上限/未触发）的统计与结果保存；不冒充失败。 */
  function recordPolicySkip(st, kind, decision, { elapsedMs, model = "", budget = null } = {}) {
    if (st) {
      if (decision.outcome === "skipped_duplicate" || decision.outcome === "retry_exhausted") st.stats.duplicates += 1;
      else st.stats.notTriggered += 1;
      st.stats.lastAt = Date.now();
      structuredResult(st, kind, { outcome: decision.outcome, elapsedMs, model, error: null, reason: decision.reason, budget });
    }
    void persistBeforePublish();
  }

  async function readConfirmedConfig(phase, session, ticket = control.ticket()) {
    const cfg = await control.read(session, ticket);
    if (cfg && validateConfig(cfg)) return cfg;
    await log(`hana-advisor-mode: ${phase} 暂停：设置或会话身份未确认`);
    return null;
  }

  function configChangedResult() {
    return { action: "fail", reason: "设置未确认或已变更，暂停审阅" };
  }

  /** A confirmed global off is a policy skip: release the sync hook without treating it as a host Stop. */
  async function invalidConfigHookResult(cfg) {
    if (controlStale(cfg)) return disabledResult();
    const latest = await config.read({ fresh: true });
    if (config.validate(latest) && latest.mode === "off") return disabledResult();
    return configChangedResult();
  }

  async function note(message) {
    try {
      await sdk.logger.info(message);
    } catch {
      // 日志失败不影响主流程。
    }
  }

  /**
   * 子代理（agent 工具子对话、workflow 子会话）不使用顾问模式。宿主工具目录全宿主共享，App 进程无法按会话
   * 注销目录项，所以 advisor / advisor_image_probe / advisorToggle 的执行入口统一 fail-closed：只看会话路径，
   * 命中即返回统一安全文案，不读配置、不建状态、不读资源、不发模型。
   */
  function rejectSubagentCall(sessionPath, toolName) {
    if (!isSubagentSession(sessionPath)) return null;
    void log(`hana-advisor-mode debug: tool=${toolName} skipped reason=subagent`);
    return SUBAGENT_REJECT_TEXT;
  }

  // 统计持久化：启动时从存储恢复，状态变了之后调一次 store.save()，写回在后台做。
  const store = createStatsStore({ storage: sdk.storage.global, state, usage, log });
  const restored = await store.load();
  if (restored) await note(`hana-advisor-mode: 已从存储恢复 ${restored} 个会话的统计`);

  /** advice:index 的读-改-写串行化：多会话并发保存建议时不互相覆盖索引，避免遗留孤儿建议键。 */
  let adviceIndexWrites = Promise.resolve();

  /**
   * 保存一次建议的快照，返回卡片路线（带 advice=<id>）与记录 id；任何一步失败返回 null。
   * 每次建议一个独立快照，旧卡重挂时不会被同一会话或全局最新建议覆盖。
   * `advice:session:<id>` 与 `advice:latest` 保留为无 route 参数时的退回来源。
   */
  async function rememberAdvice({ sessionId, text, model, meta = null }) {
    const id = crypto.randomUUID();
    const record = { id, text, model, createdAt: Date.now(), sessionId: sessionId || null, ...(meta || {}) };
    try {
      await sdk.storage.global.set(`${ADVICE_ITEM_PREFIX}${id}`, record);
      if (sessionId) await sdk.storage.global.set(adviceSessionKey(sessionId), record);
      await sdk.storage.global.set(ADVICE_LATEST_KEY, record);
      const indexTask = adviceIndexWrites.then(async () => {
        const previous = await sdk.storage.global.get(ADVICE_INDEX_KEY, []);
        const list = Array.isArray(previous) ? previous.filter((item) => typeof item === "string") : [];
        list.push(id);
        while (list.length > ADVICE_KEEP) {
          const oldest = list.shift();
          if (oldest) await sdk.storage.global.delete(`${ADVICE_ITEM_PREFIX}${oldest}`);
        }
        await sdk.storage.global.set(ADVICE_INDEX_KEY, list);
      });
      adviceIndexWrites = indexTask.catch(() => {});
      await indexTask;
      return { id, route: adviceRoute(id) };
    } catch (error) {
      await log(`hana-advisor-mode: 保存卡片数据失败：${reasonOf(error)}`);
      return null;
    }
  }

  // ── 按需咨询：主模型自己在四个路口调用 ──────────────────────────────
  // 工具可见性：只有介入方式为「按需咨询」时注册 advisor 工具（主模型可见可调）；定期审阅与关闭时不注册。
  // 宿主在延后目录（catalog）模式下没有按会话隐藏单个 App 工具的手段（session:set-active-tools 只改直接
  // 工具名单，advisor 是目录行，名字不在活跃名单里），所以走动态注册 / 注销；注册表是全宿主共享的。
  // 设置变更不会推给 App，靠定时对账（TOOL_SYNC_INTERVAL_MS）和各钩子里的对账发现。
  function advisorToolSpec() {
    return {
      name: "advisor",
      description: TOOL_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          focus: { type: "string", description: "你希望顾问重点看什么，一两句话。可省略。" },
        },
      },
      sessionPermission: { readOnly: true },
      execute: async (args) => {
        const startedAt = Date.now();
        const context = args?.context;
        if (!context?.sessionId && !context?.sessionPath) return textResult(`顾问暂不可用：无法定位会话。${KEEP_GOING}`);
        // 子代理会话尽早拒绝：无路径的主会话保持兼容，路径明确命中 subagent/workflow 就不读配置、不建状态、不发模型。
        const subagentReject = rejectSubagentCall(context?.sessionPath, "advisor");
        if (subagentReject) return textResult(`${subagentReject}${KEEP_GOING}`);
        const ticket = control.ticket();
        const cfg = await readConfirmedConfig("advisor", args?.context, ticket);
        if (!cfg) return textResult(`顾问暂不可用：读取设置或会话身份失败，当前状态未确认。${KEEP_GOING}`);
        // 入口按最新设置对账：宿主可能还握着切模式前的旧工具句柄，先同步 wanted 与可见性。
        setToolWanted(cfg);
        void syncAdvisorTool();
        void syncProbeTool();
        if (!validateConfig(cfg)) {
          return textResult(`顾问暂不可用：读取设置失败，当前状态未确认。${KEEP_GOING}`);
        }
        if (cfg.sessionAdvisor === "off") return textResult(`本会话顾问已关闭。${KEEP_GOING}`);
        if (cfg.mode !== "ondemand") {
          if (cfg.mode === "off") return textResult(`顾问模式已关闭（设置 → 顾问模式 → 介入方式）。${KEEP_GOING}`);
          return textResult(`当前介入方式不是按需咨询，顾问未执行（设置 → 顾问模式 → 介入方式）。${KEEP_GOING}`);
        }

        const sessionId = args?.context?.sessionId || null;
        const sessionPath = args?.context?.sessionPath || null;
        if (!sessionId && !sessionPath) {
          return textResult(`顾问暂不可用：无法定位会话。${KEEP_GOING}`);
        }
        const sessionKey = keyFor(cfg);
        const st = state.for(sessionKey);
        const turn = st.turn;
        // 工具执行上下文没有宿主 signal（bundled SDK 的 HanaPluginToolExecuteContextV2 无 signal 字段）：
        // 按需咨询拿不到宿主 Stop 信号；复用等待控制（不接宿主 signal），以总时限、插话轮询与会话取消中止整个请求。
        const wait = createWaitControl(null, { sessionId, sessionPath });
        const lifecycle = createLifecycle({ deadlineMs: cfg.timeoutMs, signals: [wait.signal] });
        const untrack = trackRequest(sessionKey, lifecycle.controller);
        const stopPoll = () => wait.dispose();
        let claim = null;
        let contextHash = "";
        let budget = null;
        let advisorCalled = false;
        let result = null;
        let settled = false;
        let settledOutcome = null;
        let saved = null;

        const fail = async (outcome, reason, settlement = null, budget = null) => {
          st.stats.errors += 1;
          st.stats.lastAt = Date.now();
          if (outcome === "timed_out") st.stats.timeouts += 1;
          if (outcome === "cancelled" || outcome === "steered") st.stats.cancelled += 1;
          const record = settlement || {
            outcome,
            text: "",
            usage: null,
            usageKnown: false,
            elapsedMs: Date.now() - startedAt,
            model: "",
            error: reason,
          };
          recordAdvisorCall("consult", record, outcome, { persist: false });
          structuredResult(st, "consult", { outcome, elapsedMs: record.elapsedMs, model: record.model || "", error: reason, budget }, turn);
          void store.save();
          await log(`hana-advisor-mode: 按需咨询失败（${outcome}）：${reason}`);
          // 失败原因可能带提供方/宿主错误文本（不可信）：正文按源正文转义，避免伪造转录标签；details 保留原文供排障。
          return textResult(`顾问暂不可用：${escapeQuotedText(reason)}。${KEEP_GOING}`, { error: reason, outcome, elapsedMs: record.elapsedMs, ...(budget ? { budget } : {}) });
        };

        /** 只结算本次自己的 claim；最多生效一次，之后本地 claim 清空。 */
        const finishClaim = (outcome, error = null) => {
          settled = true;
          settledOutcome = outcome;
          if (!claim) return;
          const own = claim;
          claim = null;
          settleOwnAttempt(st, { turn, kind: "consult", contextHash, claim: own }, outcome, error);
        };
        /** 未实际发起模型流前的早退/异常：释放本次名额，不妨碍同上下文再次发起。 */
        const dropClaim = (error = null) => {
          settled = true;
          settledOutcome = "cancelled";
          if (!claim) return;
          const own = claim;
          claim = null;
          releaseOwnAttempt(st, { turn, kind: "consult", contextHash, claim: own }, error);
        };

        try {
          const targetStep = await lifecycle.guard(config.resolveModel(cfg));
          if (targetStep.aborted) return fail(targetStep.outcome, outcomeReasonText(targetStep.outcome, lifecycle.deadlineMs));
          if (targetStep.error) return fail("provider_error", reasonOf(targetStep.error));
          const target = targetStep.value;
          if (target.error) return fail("model_unavailable", target.error);

          const ref = { sessionId: cfg.control.record.id };
          const readStep = await lifecycle.guard(sdk.sessions.entries({ ...ref, scope: "all" }));
          if (readStep.aborted) return fail(readStep.outcome, outcomeReasonText(readStep.outcome, lifecycle.deadlineMs));
          if (readStep.error) return fail("unknown", `读取会话失败（${reasonOf(readStep.error)}）`);
          const read = readStep.value;
          const leafId = typeof read?.leafId === "string" ? read.leafId : null;
          let messages = linearizeEntries(read?.entries, leafId);
          let hasSessionContent = messages.some((message) => projectMessage(message).length > 0);
          // 仅按需咨询在模型支持视觉且宿主提供正式资源接口时，尝试解析当前分支最近 1 张可信引用图。
          // 图片失败只影响附图；配置/会话/分支守卫失效则不发任何模型请求。
          // 压缩点之后一个 hanaImage 引用都没有时完全不进入图片路径：不额外读会话、不哈希、不做最终守卫。
          const hasImageReference = (() => {
            let from = 0;
            for (let i = messages.length - 1; i >= 0; i -= 1) {
              if (messages[i]?.role === "compactionSummary") { from = i + 1; break; }
            }
            for (let i = from; i < messages.length; i += 1) {
              const message = messages[i];
              if (!message || typeof message !== "object") continue;
              const parts = partsOf(message.content);
              if (parts.some((part) => part?.type === "text" && part.hanaImage && typeof part.hanaImage === "object")) return true;
            }
            return false;
          })();
          const imageAttempt = hasSessionContent &&
            hasImageReference &&
            modelSupportsVision(target?.info) &&
            typeof sdk.resources?.stat === "function" &&
            typeof sdk.resources?.read === "function";
          // 入口 read 的严格分支快照：后续 helper 二次 read 与最终模型前 guard 都必须与之完全同份。
          let initialFingerprint = null;
          if (imageAttempt) {
            const initialBranch = strictBranchSnapshot(read?.entries, leafId);
            if (!initialBranch.ok) {
              return fail("cancelled", "会话分支无法确认，本次顾问调用取消", null, budget);
            }
            initialFingerprint = initialBranch.fingerprint;
            messages = initialBranch.messages;
            hasSessionContent = messages.some((message) => projectMessage(message).length > 0);
          }
          const requestView = hasSessionContent
            ? { toolName: "advisor", focus: args?.focus, source: "session-entries", leafId }
            : null;
          // 最近一条用户消息的稳定条目 id；定位不唯一或缺失时为 null（由投影按三态记为未核实）。
          const requestTargetId = requestTarget(messages)?.id ?? null;
          let imageInfoOverride = null;
          if (imageAttempt) {
            if (!validateConfig(cfg)) {
              return fail("cancelled", "顾问设置已变更，本次顾问调用取消", null, budget);
            }
            const prepStep = await lifecycle.guard(prepareAdvisorImageInfo({
              sdk,
              messages,
              sessionId: cfg.control.record.id,
              sessionPath,
              callToken: args?.context?.callToken,
              control,
              ticket,
              validateConfig,
              confirmConfig: (session, tk) => readConfirmedConfig("advisor", session, tk),
              turnOf: (current) => state.peek(keyFor(current))?.turn ?? 0,
              expectedFingerprint: initialFingerprint,
            }));
            if (prepStep.aborted) {
              const abortedOutcome = prepStep.outcome;
              return fail(abortedOutcome, outcomeReasonText(abortedOutcome, lifecycle.deadlineMs), null, budget);
            }
            if (prepStep.error) {
              return fail("unknown", "图片读取准备失败，未调用顾问模型", null, budget);
            }
            const prep = prepStep.value;
            if (prep?.outcome?.fatal) {
              const outcome = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : "cancelled";
              const guardReason = prep.outcome.reason;
              const configGuard = guardReason === "config-changed" || guardReason === "config-unconfirmed" ||
                guardReason === "mode-off" || guardReason === "mode-not-ondemand" ||
                guardReason === "session-off" || guardReason === "session-mismatch" ||
                guardReason === "call-token-invalid";
              const reason = outcome === "steered" || outcome === "timed_out"
                ? outcomeReasonText(outcome, lifecycle.deadlineMs)
                : configGuard
                  ? "顾问设置已变更，本次顾问调用取消"
                  : "会话分支已变更，本次顾问调用取消";
              return fail(outcome, reason, null, budget);
            }
            if (prep?.imageInfo) imageInfoOverride = prep.imageInfo;
            // 无论附图成功还是资源失败后继续文字咨询，模型前都再做正式配置确认 + entries 快照复核；
            // 最后一个 await 是 entries，之后只做同步校验再启动模型流。
            // 没有任何图片候选（no-image）时准备器没有触碰资源接口，无需再做一次全量 entries 复核。
            const finalGuard = prep?.outcome?.reason === "no-image" ? null : async () => {
              const latestCfg = await readConfirmedConfig("advisor", { sessionId: cfg.control.record.id, sessionPath }, ticket);
              if (!latestCfg || !validateConfig(latestCfg) || !validateConfig(cfg)) {
                return { ok: false, reason: "config-changed" };
              }
              let latest;
              try {
                latest = await sdk.sessions.entries({ sessionId: cfg.control.record.id, scope: "all" });
              } catch {
                return { ok: false, reason: "session-changed" };
              }
              if (!latest || !Array.isArray(latest.entries) || latest.sessionId !== cfg.control.record.id) {
                return { ok: false, reason: "session-changed" };
              }
              const snapshot = strictBranchSnapshot(latest.entries, latest.leafId);
              if (!snapshot.ok || snapshot.fingerprint !== initialFingerprint) {
                return { ok: false, reason: "session-changed" };
              }
              if (!validateConfig(cfg)) return { ok: false, reason: "config-changed" };
              if (st.turn !== turn) return { ok: false, reason: "session-changed" };
              return { ok: true };
            };
            if (finalGuard) {
              const guardStep = await lifecycle.guard(finalGuard());
              if (guardStep.aborted) {
                const abortedOutcome = guardStep.outcome;
                return fail(abortedOutcome, outcomeReasonText(abortedOutcome, lifecycle.deadlineMs), null, budget);
              }
              if (guardStep.error) {
                return fail("unknown", "图片读取后守卫失败，未调用顾问模型", null, budget);
              }
              if (!guardStep.value?.ok) {
                const outcome = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : "cancelled";
                const guardReason = guardStep.value?.reason;
                const reason = outcome === "steered" || outcome === "timed_out"
                  ? outcomeReasonText(outcome, lifecycle.deadlineMs)
                  : guardReason === "config-changed"
                    ? "顾问设置已变更，本次顾问调用取消"
                    : "会话分支已变更，本次顾问调用取消";
                return fail(outcome, reason, null, budget);
              }
              if (!validateConfig(cfg)) {
                return fail("cancelled", "顾问设置已变更，本次顾问调用取消", null, budget);
              }
            }
          }
          const input = buildAdvisorInput(messages, {
            cfg,
            target,
            focus: args?.focus,
            requestView,
            requestTargetId,
            promptFn: acceptancePrompt,
            ...(imageInfoOverride ? { imageInfo: imageInfoOverride } : {}),
          });
          const projection = input.projection;
          if (!hasSessionContent || !projection.count) {
            return fail("unknown", "会话里还没有可审阅的记录");
          }

          // 同一轮次内相同送审上下文（含模型与思考档次）+ 类型只成功一次；技术失败最多重试 1 次；取消不缓存。
          contextHash = fingerprintRequest({
            systemPrompt: input.systemPrompt,
            prompt: projection.text,
            images: input.images,
            model: `${target.provider}/${target.model}`,
            thinkingLevel: cfg.advisorThinkingLevel || "",
          });
          const decision = decideReviewAttempt(st.policy, { turn, kind: "consult", contextHash });
          if (!decision.allowed) {
            const elapsedMs = Date.now() - startedAt;
            recordPolicySkip(st, "consult", decision, { elapsedMs, model: "" });
            await log(`hana-advisor-mode: 按需咨询跳过（${decision.outcome}/${decision.reason}）：未调用顾问模型`);
            if (decision.outcome === "retry_exhausted") {
              return textResult(`顾问暂不可用：相同上下文在本轮已连续两次未完成，不再重复调用（未审）。${KEEP_GOING}`, {
                outcome: "retry_exhausted",
                skipReason: decision.reason,
                elapsedMs,
              });
            }
            return textResult(`顾问未重复调用：${skipReasonLabel(decision.reason)}。请参考上一次的顾问结论，或推进对话提供新证据后再咨询。${KEEP_GOING}`, {
              outcome: "skipped_duplicate",
              skipReason: decision.reason,
              elapsedMs,
            });
          }
          claim = decision.claim;
          // 总时限/换轮可能在读会话或评估预算期间已经到点：调用前再查一次，避免超时后仍发起模型调用。
          if (lifecycle.aborted()) {
            const abortedOutcome = lifecycle.outcome();
            const abortedReason = outcomeReasonText(abortedOutcome, lifecycle.deadlineMs);
            finishClaim(abortedOutcome, abortedReason);
            return fail(abortedOutcome, abortedReason, null, budget);
          }
          if (!validateConfig(cfg)) {
            dropClaim("设置未确认或已变更，暂停审阅");
            return fail("unknown", "设置未确认或已变更，暂停审阅", null, budget);
          }

          advisorCalled = true;
          result = await runAdvisor({
            st, phase: "按需咨询",
            target,
            cfg,
            systemPrompt: input.systemPrompt,
            prompt: projection.text,
            images: input.images,
            callToken: args?.context?.callToken,
            signal: lifecycle.signal,
          });
          budget = result.budget ?? null;

          if (!validateConfig(cfg)) {
            const outcome = lifecycle.aborted() ? lifecycle.outcome() : "cancelled";
            finishClaim(outcome);
            return fail(outcome, "顾问设置已变更，本次顾问调用取消，建议作废", result, budget);
          }
          const rawOutcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
          // 迟到/过期结果不提交：生命周期已中止，或新一轮已开始。
          const lateOutcome = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : null;
          const outcome = lateOutcome || rawOutcome;
          if (!isAnsweredOutcome(outcome)) {
            finishClaim(outcome, outcome === rawOutcome ? result.error : outcomeReasonText(outcome, lifecycle.deadlineMs));
            return fail(outcome, lateOutcome ? outcomeReasonText(outcome, lifecycle.deadlineMs) : failureText(outcome, result), result, budget);
          }

          // 先写卡片快照，再在提交前复查轮次/信号：存储等待期间换轮或中止时，迟到建议不返回给主模型。
          // 按需咨询不是终稿审阅：没有待审终稿，也不签发回执，不记录送审结论；统计里用结局标签。
          saved = await rememberAdvice({
            sessionId,
            text: result.text,
            model: result.model,
            meta: {
              outcome,
              elapsedMs: result.elapsedMs,
              truncated: outcome === "truncated" || projection.truncated,
              coverage: projection.coverage,
              images: input.imagesCoverage,
            },
          });
          if (!validateConfig(cfg)) return textResult(`顾问设置已变更，本次顾问调用取消，建议作废。${KEEP_GOING}`);
          const lateAfterStorage = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : null;
          const finalOutcome = lateAfterStorage || outcome;
          finishClaim(finalOutcome, lateAfterStorage ? outcomeReasonText(finalOutcome, lifecycle.deadlineMs) : null);
          if (lateAfterStorage) {
            return fail(finalOutcome, outcomeReasonText(finalOutcome, lifecycle.deadlineMs), result, budget);
          }

          st.stats.consults += 1;
          st.stats.lastAt = Date.now();
          if (finalOutcome === "truncated") st.stats.truncated += 1;
          recordAdvisorCall("consult", result, finalOutcome, { persist: false });
          structuredResult(st, "consult", {
            outcome: finalOutcome,
            elapsedMs: result.elapsedMs,
            model: result.model || "",
            error: null,
            budget,
          }, turn);
          const budgetLine = budget.status === "warning" || budget.status === "unknown" ? `\n\n[${describeTokenBudget(budget)}]` : "";
          // 顾问输出按不可信源正文转义；包裹头 [顾问建议] 只由本应用生成、只出现这一次。卡片快照仍存原文。
          const adviceBody = escapeAdvisorBody(result.text);
          return textResult(`[顾问建议]\n${adviceBody}${budgetLine}`, {
            model: result.model,
            ...(result.usageKnown && result.usage ? { usage: result.usage } : {}),
            elapsedMs: result.elapsedMs,
            outcome: finalOutcome,
            truncated: finalOutcome === "truncated",
            budget,
            budgetWarning: budget.status === "warning",
            messages: projection.count,
            kept: projection.kept,
            dropped: projection.dropped,
            coverage: projection.coverage,
            images: input.imagesCoverage,
            ...(saved ? { card: { route: saved.route, title: CARD_TITLE } } : {}),
          });
        } catch (error) {
          const reason = reasonOf(error);
          if (!settled) {
            const called = advisorCalled;
            // 先看是否已中止/换轮：取消类结局优先于把异常当成技术失败，避免取消路径异常误耗重试。
            const late = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : null;
            if (late) finishClaim(late, outcomeReasonText(late, lifecycle.deadlineMs));
            else if (called) finishClaim("provider_error", reason);
            else dropClaim(reason);
            const outcome = late || (called ? "provider_error" : "unknown");
            const failReason = late ? outcomeReasonText(late, lifecycle.deadlineMs) : `顾问执行异常：${reason}`;
            try {
              return await fail(outcome, failReason, result && called ? result : null, budget);
            } catch {
              return textResult(`顾问暂不可用：${escapeQuotedText(failReason)}。${KEEP_GOING}`, {
                error: failReason,
                outcome,
                elapsedMs: Date.now() - startedAt,
              });
            }
          }
          // 名额已结算（claim 已清空）：不二次结算、不重复记调用；尽量按已结算结局安全返回。
          if (isAnsweredOutcome(settledOutcome) && result && validateConfig(cfg)) {
            const budgetLine = budget && (budget.status === "warning" || budget.status === "unknown") ? `\n\n[${describeTokenBudget(budget)}]` : "";
            return textResult(`[顾问建议]\n${escapeAdvisorBody(result.text)}${budgetLine}`, {
              model: result.model,
              ...(result.usageKnown && result.usage ? { usage: result.usage } : {}),
              elapsedMs: result.elapsedMs,
              outcome: settledOutcome,
              truncated: settledOutcome === "truncated",
              ...(budget ? { budget, budgetWarning: budget.status === "warning" } : {}),
              ...(saved ? { card: { route: saved.route, title: CARD_TITLE } } : {}),
            });
          }
          return textResult(`顾问暂不可用：${escapeQuotedText(reason)}。${KEEP_GOING}`, {
            error: reason,
            outcome: settledOutcome || "unknown",
            elapsedMs: Date.now() - startedAt,
          });
        } finally {
          // 兜底：保存卡片等后续步骤发现配置失效时早退，遗留的 pending 名额必须退回，避免同上下文被锁死为 in_flight。
          if (claim) {
            const own = claim;
            claim = null;
            releaseOwnAttempt(st, { turn, kind: "consult", contextHash, claim: own }, "unsettled-exit");
          }
          stopPoll();
          untrack();
          lifecycle.dispose();
        }
      },
    };
  }

  function imageProbeToolSpec() {
    return {
      name: IMAGE_PROBE_TOOL_NAME,
      description: IMAGE_PROBE_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      sessionPermission: { readOnly: true },
      execute: async (args) => {
        // 子代理会话同样拒绝：不校验参数、不确认配置、不读资源。
        if (rejectSubagentCall(args?.context?.sessionPath, IMAGE_PROBE_TOOL_NAME)) {
          return {
            content: [{ type: "text", text: `图片读取诊断：未通过（subagent-session）。${SUBAGENT_REJECT_TEXT}` }],
            details: { success: false, status: "rejected", readable: false, hashMatched: false, reason: "subagent-session" },
          };
        }
        return runImageProbe({
          sdk,
          args,
          control,
          validateConfig,
          confirmConfig: (session, ticket) => readConfirmedConfig("advisor_image_probe", session, ticket),
          turnOf: (cfg) => state.peek(keyFor(cfg))?.turn ?? 0,
          onConfigConfirmed: (cfg) => {
            setToolWanted(cfg);
            void syncAdvisorTool();
            void syncProbeTool();
          },
        });
      },
    };
  }

  let toolVisible = false;
  let toolWanted = false;
  let toolReceipt = null;
  let toolSyncing = false;
  /** advisor_image_probe 只有宿主提供正式 resources.stat/read 时才注册；单独对账，注册失败不影响 advisor。 */
  const probeSupported = typeof sdk.resources?.stat === "function" && typeof sdk.resources?.read === "function";
  let probeVisible = false;
  let probeWanted = false;
  let probeReceipt = null;
  let probeSyncing = false;

  /** 把工具注册状态对到 toolWanted；并发调用只跑一份，后到的靠已运行的那份循环收敛。 */
  async function syncAdvisorTool() {
    if (toolSyncing) return;
    toolSyncing = true;
    try {
      while (toolWanted !== toolVisible) {
        const desired = toolWanted;
        if (desired) {
          const receipt = await sdk.tools.register(advisorToolSpec());
          toolReceipt = receipt;
          toolVisible = true;
        } else {
          const receipt = toolReceipt;
          if (receipt && typeof receipt.disposeAsync === "function") await receipt.disposeAsync();
          toolReceipt = null;
          toolVisible = false;
        }
        await note(
          desired
            ? "hana-advisor-mode: 按需咨询模式，advisor 工具对主模型可见"
            : "hana-advisor-mode: 非按需咨询模式，advisor 工具已对主模型隐藏",
        );
      }
    } catch (error) {
      // 注册或注销失败时保持当前状态，下一次对账再试。
      await log(`hana-advisor-mode: 切换 advisor 工具可见性失败：${reasonOf(error)}`);
    } finally {
      toolSyncing = false;
    }
  }

  async function syncProbeTool() {
    if (!probeSupported || probeSyncing) return;
    probeSyncing = true;
    try {
      while (probeWanted !== probeVisible) {
        const desired = probeWanted;
        if (desired) {
          const receipt = await sdk.tools.register(imageProbeToolSpec());
          probeReceipt = receipt;
          probeVisible = true;
        } else {
          const receipt = probeReceipt;
          if (receipt && typeof receipt.disposeAsync === "function") await receipt.disposeAsync();
          else if (receipt && typeof receipt.dispose === "function") await receipt.dispose();
          probeReceipt = null;
          probeVisible = false;
        }
      }
    } catch (error) {
      // 诊断工具注册或注销失败不改变 advisor 的现有状态，下一次对账再重试。
      await log(`hana-advisor-mode: 切换 advisor_image_probe 工具可见性失败：${reasonOf(error)}`);
    } finally {
      probeSyncing = false;
    }
  }

  function setToolWanted(cfg) {
    toolWanted = (cfg?.globalMode ?? cfg?.mode) === "ondemand";
    probeWanted = toolWanted && probeSupported;
  }

  /** 重读设置（跳过缓存）后对一次工具可见性；返回已确认的配置（未确认时为 null）。 */
  async function reconcileAdvisorTool() {
    const cfg = await config.read({ fresh: true });
    setToolWanted(validateConfig(cfg) ? cfg : null);
    await syncAdvisorTool();
    await syncProbeTool();
    if (validateConfig(cfg)) {
      await syncNativeRegistrations(cfg);
    }
    if (validateConfig(cfg) && cfg.mode === "off") {
      cancelAllRequests("cancelled");
      clearAllPendingReviews();
    }
    return validateConfig(cfg) ? cfg : null;
  }

  // 启动时先对一次（此时应用设置表可能还没登记，读到默认值按需咨询；之后定时对账与钩子会纠正）。
  await reconcileAdvisorTool();
  await note(`hana-advisor-mode: advisor 工具${toolVisible ? "对主模型可见" : "对主模型隐藏"}`);

  // ── 自定义设置页的后端（sdk.routes）：读/写本 App 的设置块 ─────────────
  // 设置页页面（ui/settings.html）用 hana.api.fetch 调这两个接口；改一个字段就立即存活并刷新缓存。
  const SETTING_KEYS = [
    "mode",
    "advisorProvider",
    "advisorModel",
    "advisorThinkingLevel",
    "reviewEverySteps",
    "maxWords",
    "timeoutSec",
    "contextCharBudget",
    "toolResultMaxChars",
    "keepRecentMessages",
    "debug",
    "turnTokenBudget",
    "sessionTokenBudget",
  ];
  const NUMBER_RANGES = {
    reviewEverySteps: [1, 500],
    maxWords: [50, 2000],
    timeoutSec: [TIMEOUT_SEC_MIN, TIMEOUT_SEC_MAX],
    contextCharBudget: [2000, 400000],
    toolResultMaxChars: [200, 50000],
    keepRecentMessages: [5, 500],
    turnTokenBudget: [0, TURN_TOKEN_BUDGET_MAX],
    sessionTokenBudget: [0, SESSION_TOKEN_BUDGET_MAX],
  };

  /** 模型目录里能安全给设置页看的字段（不带凭据/秘密）。 */
  function publicModel(model) {
    const levels = Array.isArray(model.thinkingLevels) ? model.thinkingLevels.filter((v) => typeof v === "string") : [];
    return {
      provider: String(model.provider ?? ""),
      id: String(model.id ?? ""),
      name: typeof model.name === "string" ? model.name : "",
      isCurrent: model.isCurrent === true,
      reasoning: model.reasoning === true,
      thinkingLevels: levels,
      defaultThinkingLevel: typeof model.defaultThinkingLevel === "string" ? model.defaultThinkingLevel : "",
      contextWindow: typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) ? model.contextWindow : null,
      maxTokens: typeof model.maxTokens === "number" && Number.isFinite(model.maxTokens) ? model.maxTokens : null,
      input: Array.isArray(model.input) ? model.input.filter((value) => value === "text" || value === "image") : null,
    };
  }

  async function settingsState() {
    const cfg = await config.read({ fresh: true });
    if (!validateConfig(cfg)) throw new Error(`读取设置失败，状态未确认：${config.status().error}`);
    const runtime = await resolveReviewRuntime(cfg);
    let models = [];
    let modelsError = null;
    try {
      models = (await config.listModels()).map(publicModel).filter((model) => model.provider && model.id);
    } catch (error) {
      modelsError = reasonOf(error);
    }
    return {
      config: {
        mode: cfg.mode,
        advisorProvider: cfg.advisorProvider,
        advisorModel: cfg.advisorModel,
        advisorThinkingLevel: cfg.advisorThinkingLevel,
        reviewEverySteps: cfg.reviewEverySteps,
        maxWords: cfg.maxWords,
        timeoutSec: cfg.timeoutSec,
        contextCharBudget: cfg.contextCharBudget,
        toolResultMaxChars: cfg.toolResultMaxChars,
        keepRecentMessages: cfg.keepRecentMessages,
        debug: cfg.debug,
        turnTokenBudget: cfg.turnTokenBudget,
        sessionTokenBudget: cfg.sessionTokenBudget,
      },
      runtime: {
        counterUnit: runtime.counterUnit,
        syncChannel: runtime.syncChannel,
        afterToolsRegistration: runtime.afterToolsRegistration,
        reviewBlockReason: runtime.reviewBlockReason,
        /** tools/post-execute 钩子是否注册成功：途中定期审阅的同步计数与后台计数共用它。 */
        postExecuteRegistered: runtime.postExecuteRegistered,
        syncHooksRegistered: runtime.syncHooksRegistered,
        syncStatus: runtime.syncStatus,
        syncCapability: runtime.syncCapability,
        syncCapabilities: runtime.syncCapabilities,
        syncAuthorization: runtime.syncAuthorization,
        syncAuthorized: runtime.syncAuthorized,
        syncPhases: {
          review: { ...runtime.syncPhases.review },
          delivery: { ...runtime.syncPhases.delivery },
        },
        syncOptions: syncOptions ? { ...syncOptions } : null,
        fallbackReason: runtime.fallbackReason,
        syncProbeReason: runtime.syncProbeReason,
        reviewMayBeSkipped: runtime.reviewMayBeSkipped,
        authorizationScope: runtime.authorizationScope,
        recovery: runtime.recovery,
        /** 最近一次实际生效的预算来源：native-deadline / host-declared / default-estimate / env-estimate。 */
        budgetSource: lastBudgetSource,
        /** 本次宿主策略：只在实收声明后才有值；V2/V3.0 未声明时 declared 为 false。 */
        hostPolicy: {
          declared: lastHostPolicy.declared === true,
          valid: lastHostPolicy.valid === true,
          protocol: lastHostPolicy.policy?.protocol ?? null,
          quality: lastHostPolicy.policy?.quality ?? null,
          timeoutMs: lastHostPolicy.policy?.timeoutMs ?? null,
          maxRevisions: lastHostPolicy.policy?.maxRevisions ?? null,
          error: lastHostPolicy.error ?? null,
        },
      },
      models,
      modelsError,
      thinkingLevels: THINKING_LEVELS,
      toolVisible,
    };
  }

  /** 把设置页发来的片段收敛成可写入的 patch；任何非法值整单拒绝。 */
  function sanitizeSettingPatch(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "请求体必须是对象" };
    const patch = {};
    for (const key of SETTING_KEYS) {
      if (!(key in input)) continue;
      const value = input[key];
      if (key === "mode") {
        if (!["off", "ondemand", "periodic"].includes(value)) return { error: "介入方式取值非法" };
        patch.mode = value;
      } else if (key === "advisorProvider" || key === "advisorModel") {
        if (typeof value !== "string") return { error: `${key} 必须是字符串` };
        patch[key] = value.trim().slice(0, 300);
      } else if (key === "advisorThinkingLevel") {
        if (value !== "" && !THINKING_LEVELS.includes(value)) return { error: "思考档次取值非法" };
        patch.advisorThinkingLevel = value;
      } else if (key === "debug") {
        if (typeof value !== "boolean") return { error: `${key} 必须是布尔值` };
        patch[key] = value;
      } else {
        const [min, max] = NUMBER_RANGES[key];
        const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
        if (!Number.isFinite(parsed)) return { error: `${key} 必须是数字` };
        patch[key] = Math.min(max, Math.max(min, Math.round(parsed)));
      }
    }
    return { patch };
  }

  /** 写入设置并立即让本进程的新鲜读与工具可见性生效。 */
  let settingWrites = Promise.resolve();
  function applySettingPatch(patch) {
    const task = settingWrites.then(async () => {
      config.beginUpdate();
      try {
        await sdk.config.setMany(patch);
        // 明确关闭一旦写成功就取消，不依赖随后的读取/对账是否成功。
        if (patch.mode === "off") {
          const cancelled = cancelAllRequests("cancelled");
          clearAllPendingReviews();
          if (cancelled > 0) await log(`hana-advisor-mode: 介入方式已关闭，取消 ${cancelled} 个在途顾问请求`);
        }
      } finally {
        config.endUpdate();
      }
      const cfg = await config.read({ fresh: true });
      setToolWanted(cfg);
      await syncAdvisorTool();
      await syncProbeTool();
      if (!validateConfig(cfg)) throw new Error("读取设置失败，状态未确认");
      await syncNativeRegistrations(cfg);
      if (cfg.mode === "off") {
        cancelAllRequests("cancelled");
        clearAllPendingReviews();
      }
    });
    settingWrites = task.catch(() => {});
    return task;
  }

  if (typeof sdk.routes?.register === "function") {
    try {
      await sdk.routes.register((app) => {
        app.get("/settings", async (c) => {
          try {
            return c.json(await settingsState());
          } catch (error) {
            await log(`hana-advisor-mode: 设置页读取失败：${reasonOf(error)}`);
            return c.json({ error: `读取失败：${reasonOf(error)}` }, 500);
          }
        });
        app.post("/settings", async (c) => {
          let body;
          try {
            body = await c.req.json();
          } catch {
            return c.json({ error: "请求体不是合法 JSON" }, 400);
          }
          const result = sanitizeSettingPatch(body);
          if (result.error) return c.json({ error: result.error }, 400);
          try {
            await applySettingPatch(result.patch);
          } catch (error) {
            await log(`hana-advisor-mode: 设置页保存失败：${reasonOf(error)}`);
            return c.json({ error: `保存失败：${reasonOf(error)}` }, 500);
          }
          try {
            return c.json({ ...(await settingsState()), saved: Object.keys(result.patch) });
          } catch (error) {
            await log(`hana-advisor-mode: 设置已写入但回读失败：${reasonOf(error)}`);
            return c.json({ error: `已保存，但回读设置失败：${reasonOf(error)}` }, 500);
          }
        });
      });
    } catch (error) {
      await log(`hana-advisor-mode: 设置页接口不可用（路由注册失败）：${reasonOf(error)}`);
    }
  }

  // ── 成本看板：顾问用量本地累计 + 宿主用量账本里最近 5 个会话的对比 ──────────
  // 账本里读不到「哪个 App 花的」（usage:list 投影剥掉了 pluginId），所以顾问用量在本地记；
  // 主模型 / 宿主辅助 / 子代理的 token 从账本按会话路径聚合。
  let ledgerState = { status: "idle", error: null, fetchedAt: 0, sessions: {}, limit: LEDGER_LIMIT };
  let ledgerRefreshing = false;
  let ledgerTransientFailures = 0;
  let snapshotFailing = false;
  let snapshotWriting = null;
  let snapshotDirty = false;

  /** 记录全局尝试结局并刷新看板。会话预算已在模型流返回时结算一次。 */
  function recordAdvisorCall(kind, result, outcome = "advice", { persist = true } = {}) {
    const answered = isAnsweredOutcome(outcome);
    const usageKnown = result?.usageKnown === true && result?.usage && typeof result.usage === "object";
    usage.record({
      kind,
      model: result?.model || "",
      usage: answered && usageKnown ? result.usage : null,
      elapsedMs: result?.elapsedMs,
      outcome,
    });
    // 同一次结算里紧接着会写结构化结果时，传入 persist:false 合并成一次落盘。
    if (persist) void persistBeforePublish();
    // 账本还没拉过（启动时没有会话，或上次被拒后没重试）：趁这次调用把对比数字补上。
    if (ledgerState.status === "idle") void refreshLedger({ force: true });
  }

  /**
   * 发布看板快照。串行合并写入：短时间多次触发（先记用量，再记结构化结果）只写最新的那一份，
   * 不会因乱序完成让旧快照覆盖新结果；同步审阅失败时宿主不把 reason 送给主模型，状态/成本页靠这里可靠可见。
   */
  function publishCostSnapshot() {
    snapshotDirty = true;
    if (snapshotWriting) return snapshotWriting;
    const task = (async () => {
      while (snapshotDirty) {
        snapshotDirty = false;
        try {
          const snapshot = buildCostSnapshot({ usage: usage.snapshot(), rows: state.snapshot(), ledger: ledgerState });
          await sdk.storage.global.set(COST_SNAPSHOT_KEY, snapshot);
          snapshotFailing = false;
        } catch (error) {
          if (!snapshotFailing) {
            snapshotFailing = true;
            await log(`hana-advisor-mode: 写入成本快照失败：${reasonOf(error)}`);
          }
        }
      }
    })().finally(() => {
      snapshotWriting = null;
      if (snapshotDirty) void publishCostSnapshot();
    });
    snapshotWriting = task;
    return task;
  }

  function isUsagePermissionError(error) {
    const text = `${error?.code || ""} ${error?.message || String(error ?? "")}`;
    return /APP_CAPABILITY_DENIED|not authorized to call usage:list|app\/usage\.read/.test(text);
  }

  /** 宿主刚重启、总线处理器还没挂上时的暂时失败（实测：App 比 server listening 早几百毫秒启动）。 */
  function isTransientBusError(error) {
    const text = `${error?.code || ""} ${error?.message || String(error ?? "")}`;
    return /No handler registered|NO_HANDLER|not ready|starting/i.test(text);
  }

  /**
   * 按会话路径去账本拉最近 LEDGER_LIMIT 条用量，归成主模型 / 宿主辅助 / 子代理 / 其他。
   * 默认 60 秒一次（定时对账里顺手调），force 时立刻重读；未授权时不再自动重试，等 /advisor_cost 或重启。
   * 暂时失败（总线处理器还没挂上）不写错误快照，下一次 5 秒对账重试；连续失败 TRANSIENT_RETRIES 次才当错误。
   */
  async function refreshLedger({ force = false } = {}) {
    if (ledgerRefreshing) return;
    const now = Date.now();
    if (!force && ledgerState.fetchedAt && now - ledgerState.fetchedAt < LEDGER_TTL_MS) return;
    if (!force && ledgerState.status === "denied") return;
    const rows = state.snapshot().slice(-RECENT_SESSIONS).reverse();
    if (!rows.length) {
      ledgerState = { status: "idle", error: null, fetchedAt: now, sessions: {}, limit: LEDGER_LIMIT };
      return;
    }
    // 会话键可能是磁盘路径，也可能是无路径时的 sess_ 清单 id；从会话控制表取真实路径，
    // 不把 sess_ id 当 sessionPath 传给宿主账本接口；实在没有路径时按 sessionId 查询。
    const recordsByKey = new Map(control.records().map((record) => [record.key, record]));
    ledgerRefreshing = true;
    const next = { status: "ok", error: null, fetchedAt: now, sessions: {}, limit: LEDGER_LIMIT };
    let transient = false;
    try {
      for (const row of rows) {
        const key = row.sessionKey;
        const record = recordsByKey.get(key) || null;
        const fallbackPath = typeof key === "string" && key && !key.startsWith("sess_") ? key : null;
        const sessionPath = record?.sessionPath || fallbackPath;
        const sessionId = record?.id || (typeof key === "string" && key.startsWith("sess_") ? key : null);
        try {
          const filter = { ...(sessionPath ? { sessionPath } : sessionId ? { sessionId } : {}), limit: LEDGER_LIMIT };
          const result = await sdk.usage.list(filter);
          const entries = Array.isArray(result?.entries) ? result.entries : [];
          next.sessions[key] = { ...summarizeLedger(entries), truncated: entries.length >= LEDGER_LIMIT };
        } catch (error) {
          next.sessions[key] = { error: reasonOf(error) };
          if (isUsagePermissionError(error)) {
            next.status = "denied";
            next.error = reasonOf(error);
            break;
          }
          if (isTransientBusError(error)) transient = true;
          next.status = "error";
          next.error = next.error || reasonOf(error);
        }
      }
    } finally {
      ledgerRefreshing = false;
    }
    if (next.status === "error" && transient) {
      ledgerTransientFailures += 1;
      if (ledgerTransientFailures < TRANSIENT_RETRIES) {
        // 不发布错误快照，也不更新 fetchedAt：下一次 5 秒对账马上再试。
        if (!ledgerState.fetchedAt) ledgerState = { ...ledgerState, status: "idle" };
        return;
      }
    } else {
      ledgerTransientFailures = 0;
    }
    ledgerState = next;
    await publishCostSnapshot();
  }

  await publishCostSnapshot();
  void refreshLedger({ force: true });

  /**
   * 读会话条目。钩子给的 session.sessionId 是 Pi 的会话 id（会话文件头里的 UUID），
   * 不是会话清单的 sess_ id；session:entries 的解析器认后者。所以优先用 sessionPath，
   * 失败再退回 sessionId。
   */
  async function readSessionEntries(session) {
    const refs = [];
    if (session?.sessionPath) refs.push({ sessionPath: session.sessionPath });
    if (session?.sessionId) refs.push({ sessionId: session.sessionId });
    let lastError;
    for (const ref of refs) {
      try {
        const { entries, leafId } = await sdk.sessions.entries({ ...ref, scope: "all" });
        return { entries, leafId };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("无法定位会话");
  }

  /**
   * 后台发起一次定期审阅。不阻塞钩子：顾问在 App 进程里自己跑，超时用设置里的 timeoutMs。
   * 有实质建议时存进 st.pendingAdvice，由下一次工具结果的钩子追加；静默就只记一次「静默」。
   * 审阅认领发起时的轮次（st.turn）和当时的用户消息条数：审完发现轮次变了，或者追加前
   * 发现用户消息变多了，都算上一轮的建议，作废。
   */
  function startReview({ sessionKey, st, invocation, cfg }) {
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      void store.save();
      return;
    }
    const reviewOwner = Symbol("review");
    st.reviewOwner = reviewOwner;
    st.reviewing = true;
    const turn = st.turn;
    const startedAt = Date.now();
    const targetModel = (target) => (target && target.model ? `${target.provider}/${target.model}` : "");
    // 统一生命周期：模型解析 + 读会话 + 顾问调用共用一个总时限；会话取消（新轮/关闭）可中止整个请求。
    // 后台定期审阅不接 callback 级 invocation.signal；复用等待控制（无宿主 signal）做插话轮询（pendingMessageCount）。
    const wait = createWaitControl(null, invocation.session);
    const lifecycle = createLifecycle({ deadlineMs: cfg.timeoutMs, signals: [wait.signal] });
    const untrack = trackRequest(sessionKey, lifecycle.controller);
    const stopPoll = () => wait.dispose();
    void (async () => {
      let userCount = null;
      let requestKey = null;
      let advisorCalled = false;
      let target = null;
      let claim = null;
      let contextHash = "";
      let budget = null;
      let result = null;
      let settled = false;
      let settledOutcome = null;
      /** 只结算本次自己的 claim；最多生效一次。 */
      const finishClaim = (outcome, error = null) => {
        settled = true;
        settledOutcome = outcome;
        if (!claim) return;
        const own = claim;
        claim = null;
        settleOwnAttempt(st, { turn, kind: "review", contextHash, claim: own }, outcome, error);
      };
      /** 未实际发起模型流前的早退/异常：释放本次名额。 */
      const dropClaim = (error = null) => {
        settled = true;
        settledOutcome = "cancelled";
        if (!claim) return;
        const own = claim;
        claim = null;
        releaseOwnAttempt(st, { turn, kind: "review", contextHash, claim: own }, error);
      };
      const recordFailure = async (outcome, reason, settlement = null, target = null, budget = null) => {
        if (outcome === "timed_out") st.stats.timeouts += 1;
        if (outcome === "cancelled" || outcome === "steered") {
          st.stats.cancelled += 1;
          st.stats.dropped += 1;
        } else {
          st.stats.errors += 1;
        }
        const record = settlement || {
          outcome,
          text: "",
          usage: null,
          usageKnown: false,
          elapsedMs: Date.now() - startedAt,
          model: targetModel(target),
          error: reason,
        };
        recordAdvisorCall("review", record, outcome, { persist: false });
        structuredResult(st, "review", { outcome, elapsedMs: record.elapsedMs, model: record.model || targetModel(target), error: reason, budget }, turn);
        // 安全回传主模型未审状态：技术失败/超时（非取消、非打断）且仍属同一轮时，下一次工具结果附未完成提示。
        if (validateConfig(cfg) && outcome !== "cancelled" && outcome !== "steered" && st.turn === turn) {
          st.pendingNotice = {
            text: buildUnreviewedNotice({ outcome, error: reason }),
            at: Date.now(),
            turn,
            userCount,
            requestKey,
            outcome,
          };
        }
        if (outcome === "cancelled" || outcome === "steered") {
          await log(`hana-advisor-mode: 定期审阅已取消：${reason}`);
        } else {
          await log(`hana-advisor-mode: 定期审阅失败，放行：${reason}`);
        }
      };
      try {
        if (!validateConfig(cfg)) return;
        const targetStep = await lifecycle.guard(config.resolveModel(cfg));
        if (targetStep.aborted) {
          await recordFailure(targetStep.outcome, outcomeReasonText(targetStep.outcome, lifecycle.deadlineMs), null, null);
          return;
        }
        if (targetStep.error) {
          await recordFailure("provider_error", reasonOf(targetStep.error), null, null);
          return;
        }
        if (!validateConfig(cfg)) return;
        target = targetStep.value;
        if (target.error) {
          await recordFailure("model_unavailable", target.error, null, target);
          return;
        }

        const readStep = await lifecycle.guard(readSessionEntries(invocation.session));
        if (readStep.aborted) {
          await recordFailure(readStep.outcome, outcomeReasonText(readStep.outcome, lifecycle.deadlineMs), null, target);
          return;
        }
        if (readStep.error) {
          await recordFailure("unknown", `读取会话失败（${reasonOf(readStep.error)}）`, null, target);
          return;
        }
        if (!validateConfig(cfg)) return;
        let messages = linearizeEntries(readStep.value.entries, readStep.value.leafId);
        messages = [...messages, toolResultMessage(invocation)];
        // 待发建议/未审提示的归属：用户消息条数 + 最后用户条目标识（分支切换/同数换请求也能辨别）。
        const branch = analyzeDeliveryBranch(messages);
        userCount = branch.userCount;
        requestKey = branch.requestKey;

        const input = buildAdvisorInput(messages, { cfg, target, promptFn: patrolPrompt });
        const projection = input.projection;
        if (!projection.count) {
          await recordFailure("unknown", "没有可审阅的记录", null, target);
          return;
        }

        // 同一轮内相同送审上下文（含模型与思考档次）+ 类型去重：成功最多 1 次；技术失败可重试 1 次（总尝试 2）；取消不缓存。
        contextHash = fingerprintRequest({
          systemPrompt: input.systemPrompt,
          prompt: projection.text,
          images: input.images,
          model: `${target.provider}/${target.model}`,
          thinkingLevel: cfg.advisorThinkingLevel || "",
        });
        const decision = decideReviewAttempt(st.policy, { turn, kind: "review", contextHash });
        if (!decision.allowed) {
          const elapsedMs = Date.now() - startedAt;
          recordPolicySkip(st, "review", decision, { elapsedMs, model: targetModel(target) });
          await log(`hana-advisor-mode: 定期审阅跳过（${decision.outcome}/${decision.reason}）：相同上下文本轮已有结论或在途，不重复调用顾问`);
          return;
        }
        claim = decision.claim;

        if (!validateConfig(cfg)) {
          dropClaim("设置未确认或已变更，暂停审阅");
          return;
        }
        advisorCalled = true;
        result = await runAdvisor({
          st, phase: "定期审阅",
          target,
          cfg,
          systemPrompt: input.systemPrompt,
          prompt: projection.text,
          images: input.images,
          signal: lifecycle.signal,
        });
        budget = result.budget ?? null;
        const rawOutcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
        const lateOutcome = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : null;
        const outcome = lateOutcome || rawOutcome;
        finishClaim(outcome, outcome === rawOutcome ? result.error : outcomeReasonText(outcome, lifecycle.deadlineMs));
        if (!isAnsweredOutcome(outcome)) {
          const reason = lateOutcome ? outcomeReasonText(lateOutcome, lifecycle.deadlineMs) : failureText(outcome, result);
          await recordFailure(outcome, reason, { ...result, outcome }, target, budget);
          return;
        }

        st.stats.reviews += 1;
        st.stats.lastAt = Date.now();
        if (outcome === "truncated") {
          st.stats.truncated += 1;
          await log("hana-advisor-mode: 顾问回复被输出上限截断，可调大 maxWords 或换模型");
        }
        recordAdvisorCall("review", result, outcome, { persist: false });
        structuredResult(st, "review", { outcome, elapsedMs: result.elapsedMs, model: result.model || targetModel(target), error: null, budget }, turn);
        // 后续审阅已完成：之前一次失败留下的未审提示不再回传（已过时）。
        if (st.pendingNotice) st.pendingNotice = null;

        if (outcome === "no_concerns") {
          st.stats.silent += 1;
          return;
        }
        if (st.turn !== turn || lifecycle.aborted()) {
          st.stats.dropped += 1;
          structuredResult(st, "review", { outcome: "steered", elapsedMs: result.elapsedMs, model: result.model || targetModel(target), error: "审阅结束时已开始新一轮，这次建议作废", budget }, turn);
          await log("hana-advisor-mode: 审阅期间开始了新一轮，这次建议作废");
          return;
        }
        if (!validateConfig(cfg)) return;
        // 只留最新一条；上一条还没送出去就丢弃并记一次 dropped。
        if (st.pendingAdvice) st.stats.dropped += 1;
        st.pendingAdvice = { text: result.text, at: Date.now(), userCount, requestKey, turn };
      } catch (error) {
        const reason = reasonOf(error);
        try {
          if (!settled) {
            const called = advisorCalled;
            // 先看是否已中止/换轮：取消类结局优先于把异常当技术失败，避免取消路径异常误耗重试。
            const late = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : null;
            if (late) finishClaim(late, outcomeReasonText(late, lifecycle.deadlineMs));
            else if (called) finishClaim("provider_error", reason);
            else dropClaim(reason);
            const caughtOutcome = late || (called ? "provider_error" : "unknown");
            const caughtReason = late ? outcomeReasonText(late, lifecycle.deadlineMs) : reason;
            const cancelled = caughtOutcome === "cancelled" || caughtOutcome === "steered";
            if (cancelled) {
              st.stats.cancelled += 1;
              st.stats.dropped += 1;
            } else {
              st.stats.errors += 1;
              if (caughtOutcome === "timed_out") st.stats.timeouts += 1;
            }
            recordAdvisorCall(
              "review",
              { outcome: caughtOutcome, text: "", usage: null, usageKnown: false, elapsedMs: Date.now() - startedAt, model: targetModel(target), error: caughtReason },
              caughtOutcome,
              { persist: false },
            );
            structuredResult(st, "review", { outcome: caughtOutcome, elapsedMs: Date.now() - startedAt, model: targetModel(target), error: caughtReason, budget }, turn);
            if (validateConfig(cfg) && !cancelled && st.turn === turn) {
              st.pendingNotice = {
                text: buildUnreviewedNotice({ outcome: caughtOutcome, error: caughtReason }),
                at: Date.now(),
                turn,
                userCount,
                requestKey,
                outcome: caughtOutcome,
              };
            }
            await log(`hana-advisor-mode: 定期审阅${cancelled ? "已取消" : "失败，放行"}：${caughtReason}`);
          } else {
            // 名额已结算（claim 已清空）：不二次结算、不重复记调用；只记一条日志。
            await log(`hana-advisor-mode: 定期审阅已结算后出现异常（不再记失败）：${reason}`);
          }
        } catch {
          // 异常兜底本身再出错也不向后台 Promise 泄露未处理拒绝。
        }
      } finally {
        if (claim) {
          const own = claim;
          claim = null;
          releaseOwnAttempt(st, { turn, kind: "review", contextHash, claim: own }, "unsettled-exit");
        }
        stopPoll();
        untrack();
        lifecycle.dispose();
        if (st.reviewOwner === reviewOwner) st.reviewing = false;
        gate.release();
        void store.save();
      }
    })();
  }

  /**
   * 待发建议/未审提示是不是上一轮留下的。审阅开始时记下了当时的用户消息条数与当前请求标识
   * （最后用户条目 id 或计数+文本哈希）；追加前再读一次会话，条数变了、或同计数但换了请求
   * （分支切换）都算过期。无法确认（缺字段、读会话失败）一律 fail-closed 按已过期处理。
   */
  async function isStaleAdvice(advice, session) {
    if (typeof advice?.userCount !== "number" || typeof advice?.requestKey !== "string" || !advice.requestKey) return true;
    try {
      const { entries, leafId } = await readSessionEntries(session);
      const branch = analyzeDeliveryBranch(linearizeEntries(entries, leafId));
      if (branch.userCount !== advice.userCount || branch.requestKey !== advice.requestKey) return true;
      // 待发结果完成后用户可能已排队但尚未落盘：有排队消息直接作废；查询失败或 pendingMessageCount 不是数字 0 也 fail-closed。
      const status = await sdk.sessions.context({
        ...(session?.sessionPath ? { sessionPath: session.sessionPath } : { sessionId: session?.sessionId }),
        scope: "all",
      });
      if (typeof status?.pendingMessageCount !== "number" || status.pendingMessageCount !== 0) {
        await log(`hana-advisor-mode: 追加前发现会话有排队消息或无法确认（pending=${status?.pendingMessageCount ?? "unknown"}），待发结果作废`);
        return true;
      }
      return false;
    } catch (error) {
      await log(`hana-advisor-mode: 核对建议是否过期时读会话失败，按已过期处理（fail-closed），不追加：${reasonOf(error)}`);
      return true;
    }
  }

  // ── 定期审阅：后台发起，下一次工具结果顺手追加（随工具结果落盘） ──
  async function handlePostExecute(invocation) {
    const toolName = typeof invocation?.toolName === "string" && invocation.toolName ? invocation.toolName : "?";
    const sessionPath = invocation?.session?.sessionPath || null;
    // 子代理会话在最早入口跳过，避免读取配置、同步工具可见性、计数或触发定期审阅。
    if (isSubagentSession(sessionPath)) return undefined;
    const cfg = await readConfirmedConfig("tools/post-execute", invocation?.session);
    if (!cfg) return undefined;
    // 顺手对一次工具可见性（设置变更不推送，钩子是最早能感知的时机）。
    setToolWanted(cfg);
    void syncAdvisorTool();
    void syncProbeTool();

    // 本 App 自己的 advisor 调用（含 tool_call 桥接）不计工具执行次数，也不触发审阅。
    if (isOwnToolInvocation(invocation)) {
      if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} skipped=own-advisor count=unchanged`);
      return undefined;
    }

    const sessionId = invocation?.session?.sessionId || null;
    if (!sessionId && !sessionPath) return undefined;

    const shape = contentShape(invocation?.content);
    if (!shape) {
      await log(`hana-advisor-mode: 工具结果 content 形状不认识（${shapeName(invocation?.content)}），跳过`);
      return undefined;
    }

    // Early 同步审阅接管时（该阶段已注册且未被可靠判定为未授权），旧的后台审阅路径不再计数、不再发起。
    // 例外：原生通道的按需模式，由这里的 tools/post-execute 负责计数并在到点时注册 after-tools reviewer。
    const runtime = cfg.mode === "periodic" ? await resolveReviewRuntime(cfg) : null;
    const onDemandNative =
      syncChannel === "native" &&
      nativeAfterToolsMode === "on-demand" &&
      runtime?.syncChannel === "native" &&
      runtime?.syncPhases?.review?.claimed === true;
    if (runtime?.syncPhases?.review?.claimed && !onDemandNative) {
      if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} skipped=sync-review status=${runtime.syncStatus} count=unchanged`);
      return undefined;
    }
    if (cfg.mode !== "periodic") {
      if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} skipped=mode-${cfg.mode} count=unchanged`);
      return undefined;
    }

    if (!validateConfig(cfg) || cfg.sessionAdvisor === "off") return undefined;
    const key = keyFor(cfg);
    const st = state.for(key);
    // 计数和统计都在这个 try 里改；离开前统一排一次写回，写回不等它。
    try {
      // 每次工具执行计 1（含错误结果 isError）；纯 assistant 消息不会走到这个钩子。
      st.toolCount += 1;
      if (cfg.debug) {
        await log(
          `hana-advisor-mode debug: tool=${toolName} counted=1 count=${st.toolCount} every=${cfg.reviewEverySteps} error=${invocation?.isError === true}`,
        );
      }

      // 原生按需模式：到达审阅点才把 after-tools reviewer 注册到宿主，平时不注册（宿主也就不会每步发 skipped）。
      if (onDemandNative) {
        const every = cfg.reviewEverySteps;
        const crossed = Math.floor(st.toolCount / every) > Math.floor((st.toolCount - 1) / every);
        if (crossed && !st.reviewing) {
          st.nativeReviewDue = true;
          st.nativeReviewDueAt = Date.now();
          await armNativeAfterToolsReviewer();
          scheduleNativeDisarmForPending();
          if (cfg.debug) await log(`hana-advisor-mode debug: native after-tools armed count=${st.toolCount} every=${every}`);
        } else if (cfg.debug) {
          await log(`hana-advisor-mode debug: native after-tools waiting count=${st.toolCount} every=${every}${st.reviewing ? " reviewing" : ""}`);
        }
        return undefined;
      }

      // 1) 把上一次后台审阅的战果送出去。先读一次会话核对它是不是上一轮留下的，不等顾问，不碰宿主 30 秒钩子上限。
      if (st.pendingAdvice) {
        const advice = st.pendingAdvice;
        st.pendingAdvice = null;
        const stale =
          (typeof advice.turn === "number" && advice.turn !== st.turn) || (await isStaleAdvice(advice, invocation.session));
        if (!validateConfig(cfg)) {
          return undefined;
        }
        if (stale) {
          st.stats.dropped += 1;
          await log("hana-advisor-mode: 待发建议来自上一轮，已作废");
        } else {
          const adviceText = buildPatrolText(advice.text, { first: !st.notified });
          st.notified = true;
          st.stats.injected += 1;
          if (cfg.debug) {
            await log(`hana-advisor-mode debug: tool=${toolName} appended=true count=${st.toolCount} every=${cfg.reviewEverySteps}`);
          }
          if (!validateConfig(cfg)) return undefined;
          if (shape.kind === "array") {
            return { content: [...shape.parts, { type: "text", text: adviceText }] };
          }
          const separator = shape.text.length === 0 || shape.text.endsWith("\n") ? "" : "\n\n";
          return { content: `${shape.text}${separator}${adviceText}` };
        }
      }

      // 1b) 上一次后台审阅技术失败/超时（非取消、非打断）：把未审状态安全回传给主模型。
      if (st.pendingNotice) {
        const notice = st.pendingNotice;
        st.pendingNotice = null;
        const stale =
          (typeof notice.turn === "number" && notice.turn !== st.turn) || (await isStaleAdvice(notice, invocation.session));
        if (!validateConfig(cfg)) {
          return undefined;
        }
        if (stale || (typeof notice.turn === "number" && notice.turn !== st.turn)) {
          st.stats.dropped += 1;
          await log("hana-advisor-mode: 待回传的未审提示无法确认身份或已过期（fail-closed），不追加");
          if (cfg.debug) await log("hana-advisor-mode debug: pending unreviewed notice dropped stale");
        } else {
          st.stats.notices += 1;
          if (cfg.debug) {
            await log(`hana-advisor-mode debug: tool=${toolName} appended=true notice=${notice.outcome} count=${st.toolCount} every=${cfg.reviewEverySteps}`);
          }
          if (!validateConfig(cfg)) return undefined;
          if (shape.kind === "array") {
            return { content: [...shape.parts, { type: "text", text: notice.text }] };
          }
          const separator = shape.text.length === 0 || shape.text.endsWith("\n") ? "" : "\n\n";
          return { content: `${shape.text}${separator}${notice.text}` };
        }
      }

      // 2) 到点就在后台发起下一次审阅，不等结果。
      if (st.toolCount % cfg.reviewEverySteps === 0 && !st.reviewing) {
        if (cfg.debug) {
          await log(`hana-advisor-mode debug: review triggered count=${st.toolCount} every=${cfg.reviewEverySteps} threshold=${st.toolCount / cfg.reviewEverySteps}`);
        }
        startReview({ sessionKey: key, st, invocation: { ...invocation, toolName }, cfg });
      } else if (cfg.debug) {
        const reason = st.reviewing ? "reviewing" : "below-threshold";
        await log(`hana-advisor-mode debug: review skipped reason=${reason} count=${st.toolCount} every=${cfg.reviewEverySteps}`);
      }

      if (cfg.debug) {
        await log(`hana-advisor-mode debug: tool=${toolName} appended=false count=${st.toolCount} every=${cfg.reviewEverySteps}`);
      }
      return undefined;
    } finally {
      void store.save();
    }
  }

  // ── 交付前审阅：主模型给出最终答复（没有工具调用的消息）时，后台请顾问审一遍 ──
  // 有实质意见就以 custom 消息（display: true）发回会话并起一个回合，让主模型修正或说明。
  // 状态机：按稳定用户条目 + 工作进展（旧工具步骤数/最后工具结果条目）+ 答复哈希去重；
  // 每个用户请求最多 2 次有效审阅（首次 + 有新工具步骤的修订复审）；同一对象失败最多一次有界重试（退避）。
  // 送之前确认用户没发新消息、会话空闲、会话里还没有同内容顾问消息（防重复投递）。
  function startDeliveryReview({ st, message, invocation, cfg }) {
    if (st.deliveryReviewing) return;
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      void store.save();
      return;
    }
    const deliveryOwner = Symbol("delivery");
    st.deliveryOwner = deliveryOwner;
    st.deliveryReviewing = true;
    const session = invocation.session;
    const sessionKey = keyFor(cfg);
    const startedAt = Date.now();
    const turn = st.turn;
    // 统一请求生命周期：读会话、解析模型与顾问调用都在同一个总时限内；会话取消可中止整个请求。
    // 不接 callback 级 invocation.signal；复用等待控制（无宿主 signal）做插话轮询。
    const wait = createWaitControl(null, session);
    const lifecycle = createLifecycle({ deadlineMs: cfg.timeoutMs, signals: [wait.signal] });
    const untrack = sessionKey ? trackRequest(sessionKey, lifecycle.controller) : () => {};
    const stopPoll = () => wait.dispose();
    void (async () => {
      let budget = null;
      const failDelivery = async (outcome, reason, { model = "", budget = null, record = null } = {}) => {
        if (outcome === "timed_out") st.stats.timeouts += 1;
        if (outcome === "cancelled" || outcome === "steered") {
          st.stats.cancelled += 1;
          st.stats.dropped += 1;
        } else {
          st.stats.errors += 1;
        }
        const elapsedMs = record?.elapsedMs ?? Date.now() - startedAt;
        const call = record || { outcome, text: "", model, usage: null, usageKnown: false, elapsedMs, error: reason };
        recordAdvisorCall("delivery", call, outcome, { persist: false });
        st.delivery.lastOutcome = outcome;
        structuredResult(st, "delivery", { outcome, elapsedMs: call.elapsedMs ?? elapsedMs, model: call.model || model, error: reason, budget }, turn);
        if (outcome === "cancelled" || outcome === "steered") {
          await log(`hana-advisor-mode: 交付前审阅已取消：${reason}`);
        } else {
          await log(`hana-advisor-mode: 交付前审阅失败，放行：${reason}`);
        }
      };
      try {
        let messages;
        try {
          if (!validateConfig(cfg)) return;
          const readStep = await lifecycle.guard(readSessionEntries(session));
          if (readStep.aborted) {
            await failDelivery(readStep.outcome, outcomeReasonText(readStep.outcome, lifecycle.deadlineMs));
            return;
          }
          if (readStep.error) throw readStep.error;
          messages = linearizeEntries(readStep.value.entries, readStep.value.leafId);
        } catch (error) {
          const reason = `读取会话失败（${reasonOf(error)}）`;
          await failDelivery("unknown", reason);
          return;
        }

        if (!validateConfig(cfg)) return;
        const branch = deliveryObjectKey(messages, message);
        if (branch.userCount === 0) return;

        // 0.10.4 旧存档只有 deliveryUserCount：不重复审同一用户消息范围，保守标记为已审过。
        if (
          !st.delivery.requestKey &&
          st.delivery.reviews === 0 &&
          typeof st.deliveryUserCount === "number" &&
          st.deliveryUserCount > 0 &&
          branch.userCount <= st.deliveryUserCount
        ) {
          st.delivery.requestKey = branch.requestKey;
          st.delivery.reviews = DELIVERY_MAX_REVIEWS;
          st.delivery.lastToolSteps = branch.toolSteps;
          st.delivery.lastProgressKey = branch.progressKey;
          st.delivery.lastObjectKey = branch.objectKey;
          st.delivery.lastOutcome = "legacy_reviewed";
          st.stats.notTriggered += 1;
          structuredResult(st, "delivery", { outcome: "not_triggered", elapsedMs: Date.now() - startedAt, reason: "legacy_reviewed", error: null }, turn);
          void store.save();
          if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped legacy userCount=${branch.userCount}`);
          return;
        }

        if (st.delivery.requestKey !== branch.requestKey) {
          resetDeliveryRequest(st, branch.requestKey);
        }
        const d = st.delivery;

        if (d.lastObjectKey === branch.objectKey) {
          st.stats.duplicates += 1;
          structuredResult(st, "delivery", { outcome: "skipped_duplicate", elapsedMs: Date.now() - startedAt, reason: "already_reviewed", error: null }, turn);
          void store.save();
          if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped duplicate object=${branch.objectKey}`);
          return;
        }
        if (d.reviews >= DELIVERY_MAX_REVIEWS) {
          st.stats.notTriggered += 1;
          structuredResult(st, "delivery", { outcome: "not_triggered", elapsedMs: Date.now() - startedAt, reason: "max_reviews", error: null }, turn);
          void store.save();
          if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped maxReviews=${d.reviews}`);
          return;
        }
        const sameObjectRetry = d.lastAttemptKey === branch.objectKey && isFailureOutcome(d.lastOutcome);
        if (sameObjectRetry) {
          if (Date.now() - d.lastAttemptAt < DELIVERY_RETRY_BACKOFF_MS) {
            st.stats.notTriggered += 1;
            structuredResult(st, "delivery", { outcome: "not_triggered", elapsedMs: Date.now() - startedAt, reason: "retry_backoff", error: null }, turn);
            void store.save();
            if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped retryBackoff object=${branch.objectKey}`);
            return;
          }
        } else if (d.reviews >= 1) {
          // 修订复审：只有出现新的实质工具步骤才允许；纯重述不复审。
          if (!(branch.toolSteps > d.lastToolSteps)) {
            st.stats.notTriggered += 1;
            structuredResult(st, "delivery", { outcome: "not_triggered", elapsedMs: Date.now() - startedAt, reason: "no_new_steps", error: null }, turn);
            void store.save();
            if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped noNewSteps reviews=${d.reviews}`);
            return;
          }
        }

        const targetStep = await lifecycle.guard(config.resolveModel(cfg));
        if (!validateConfig(cfg)) return;
        if (targetStep.aborted) {
          await failDelivery(targetStep.outcome, outcomeReasonText(targetStep.outcome, lifecycle.deadlineMs));
          return;
        }
        if (targetStep.error) throw targetStep.error;
        const target = targetStep.value;
        // 模型不可用或没有可审阅内容不消耗每个请求的审阅配额（DELIVERY_MAX_REVIEWS），也不留 pending。
        if (target.error) {
          await failDelivery("model_unavailable", target.error, { model: "" });
          return;
        }

        const withFinal = withFinalMessage(messages, message);
        const input = buildAdvisorInput(withFinal, { cfg, target, focus: DELIVERY_FOCUS, promptFn: deliveryPrompt });
        const projection = input.projection;
        if (!projection.count) {
          await failDelivery("unknown", "没有可审阅的记录", { model: `${target.provider}/${target.model}` });
          return;
        }

        if (!validateConfig(cfg)) return;
        // 即将发起顾问调用才认领配额与尝试标记；配置在调用前/调用后失效时回滚，不保留 pending 也不消耗次数。
        const claimSnapshot = {
          reviews: d.reviews,
          lastAttemptKey: d.lastAttemptKey,
          lastAttemptAt: d.lastAttemptAt,
          lastOutcome: d.lastOutcome,
          lastToolSteps: d.lastToolSteps,
          lastProgressKey: d.lastProgressKey,
          deliveryUserCount: st.deliveryUserCount,
        };
        const rollbackClaim = () => {
          d.reviews = claimSnapshot.reviews;
          d.lastAttemptKey = claimSnapshot.lastAttemptKey;
          d.lastAttemptAt = claimSnapshot.lastAttemptAt;
          d.lastOutcome = claimSnapshot.lastOutcome;
          d.lastToolSteps = claimSnapshot.lastToolSteps;
          d.lastProgressKey = claimSnapshot.lastProgressKey;
          st.deliveryUserCount = claimSnapshot.deliveryUserCount;
        };
        d.reviews += 1;
        d.lastAttemptKey = branch.objectKey;
        d.lastAttemptAt = Date.now();
        d.lastOutcome = "pending";
        d.lastToolSteps = branch.toolSteps;
        d.lastProgressKey = branch.progressKey;
        st.deliveryUserCount = branch.userCount;
        void store.save();

        const result = await runAdvisor({
          st, phase: "交付前审阅",
          target,
          cfg,
          systemPrompt: input.systemPrompt,
          prompt: projection.text,
          images: input.images,
          signal: lifecycle.signal,
        });
        budget = result.budget ?? null;
        if (!validateConfig(cfg)) {
          rollbackClaim();
          return;
        }
        if (!isAnsweredOutcome(result.outcome)) {
          const failureReason = failureText(result.outcome, result);
          await failDelivery(result.outcome, failureReason, { budget, record: result });
          return;
        }

        const outcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
        st.stats.deliveries += 1;
        st.stats.lastAt = Date.now();
        if (outcome === "truncated") {
          st.stats.truncated += 1;
          await log("hana-advisor-mode: 顾问回复被输出上限截断，可调大 maxWords 或换模型");
        }
        recordAdvisorCall("delivery", result, outcome, { persist: false });
        d.lastOutcome = outcome;
        structuredResult(st, "delivery", { outcome, elapsedMs: result.elapsedMs, model: result.model || "", error: null, budget }, turn);

        if (outcome === "no_concerns") {
          st.stats.silent += 1;
          d.lastObjectKey = branch.objectKey;
          if (cfg.debug) await log("hana-advisor-mode debug: delivery silent");
          return;
        }

        // 送之前再确认一次：用户请求没有变（稳定条目 + 用户消息条数）。
        const preReadStep = await lifecycle.guard(readSessionEntries(session));
        if (preReadStep.aborted) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", { outcome: preReadStep.outcome, elapsedMs: Date.now() - startedAt, model: result.model || "", error: outcomeReasonText(preReadStep.outcome, lifecycle.deadlineMs), budget }, turn);
          await log(`hana-advisor-mode: 交付前建议送出前请求中止（${preReadStep.outcome}），这次建议作废`);
          return;
        }
        if (preReadStep.error) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", { outcome: "unknown", elapsedMs: Date.now() - startedAt, model: result.model || "", error: `送出前读会话失败（${reasonOf(preReadStep.error)}）`, budget }, turn);
          await log(`hana-advisor-mode: 交付前建议送出前读会话失败，这次建议作废：${reasonOf(preReadStep.error)}`);
          return;
        }
        const nowBranch = analyzeDeliveryBranch(linearizeEntries(preReadStep.value.entries, preReadStep.value.leafId));
        if (nowBranch.userCount !== branch.userCount || nowBranch.requestKey !== branch.requestKey) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", { outcome: "skipped_duplicate", elapsedMs: Date.now() - startedAt, model: result.model || "", reason: "stale_request", error: null, budget }, turn);
          await log("hana-advisor-mode: 交付前审阅期间用户发了新消息，这次建议作废");
          return;
        }

        // 会话不空闲时不送：流式中 send-custom 会被排成 followUp 进当前回合，新消息会起新回合，都不是「让主模型修订刚给出的答复」。
        const statusStep = await lifecycle.guard(
          sdk.sessions.context({
            ...(session.sessionPath ? { sessionPath: session.sessionPath } : { sessionId: session.sessionId }),
            scope: "all",
          }),
        );
        if (statusStep.aborted) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", { outcome: statusStep.outcome, elapsedMs: Date.now() - startedAt, model: result.model || "", error: outcomeReasonText(statusStep.outcome, lifecycle.deadlineMs), budget }, turn);
          await log(`hana-advisor-mode: 核对会话状态时请求中止（${statusStep.outcome}），交付前建议没有送出`);
          return;
        }
        if (statusStep.error) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", { outcome: "unknown", elapsedMs: Date.now() - startedAt, model: result.model || "", error: `核对会话状态失败（${reasonOf(statusStep.error)}）`, budget }, turn);
          await log(`hana-advisor-mode: 核对会话状态失败，交付前建议没有送出：${reasonOf(statusStep.error)}`);
          return;
        }
        const status = statusStep.value;
        const queued = typeof status?.pendingMessageCount === "number" && status.pendingMessageCount > 0;
        if (status?.isStreaming !== false || status?.isCompacting === true || queued) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", { outcome: "not_triggered", elapsedMs: Date.now() - startedAt, model: result.model || "", reason: "session_busy", error: null, budget }, turn);
          await log(`hana-advisor-mode: 会话不空闲（streaming=${status?.isStreaming} compacting=${status?.isCompacting === true} pending=${queued}），交付前建议没有送出`);
          return;
        }

        // 发送前回读：同一内容已经在本分支里（例如上次回包超时但已落盘、分支回退后重现），不重复投递。
        const content = buildDeliveryText(result.text);
        if (await deliveryLanded(session, content)) {
          st.stats.delivered += 1;
          d.lastOutcome = "delivered_existing";
          d.lastObjectKey = branch.objectKey;
          await log("hana-advisor-mode: 会话里已有这条交付前顾问消息，按已回传计，不重复投递");
          return;
        }

        // 已中止（新一轮 / 关闭设置）就不再提交建议；时限在发送前解除，发送后的回读恢复逻辑照旧。
        if (!validateConfig(cfg)) return;
        if (lifecycle.aborted()) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", { outcome: lifecycle.outcome(), elapsedMs: Date.now() - startedAt, model: result.model || "", error: outcomeReasonText(lifecycle.outcome(), lifecycle.deadlineMs), budget }, turn);
          await log(`hana-advisor-mode: 交付前建议发送前请求已中止（${lifecycle.outcome()}），这次建议作废`);
          return;
        }
        lifecycle.clearDeadline();

        const payload = {
          ...(session.sessionPath ? { sessionPath: session.sessionPath } : { sessionId: session.sessionId }),
          scope: "all",
          customType: DELIVERY_CUSTOM_TYPE,
          content,
          display: true,
          triggerTurn: true,
        };
        let sent = null;
        try {
          sent = await sdk.sessions.sendCustom(payload);
        } catch (error) {
          // 空闲 + triggerTurn 的 send-custom 在宿主里会等新回合跑完才回包；回合超过 App 侧 30 秒 RPC 上限时
          // 调用先报超时，但消息通常已经落盘并起了回合。回读会话确认，落盘了就算已回传。
          if (await deliveryLanded(session, payload.content)) {
            st.stats.delivered += 1;
            d.lastOutcome = "delivered_existing";
            d.lastObjectKey = branch.objectKey;
            await log(`hana-advisor-mode: send-custom 回包失败（${reasonOf(error)}），但会话里已有这条顾问消息，按已回传计`);
            sent = { ok: true, mode: null, entryId: null, recovered: true };
          } else {
            throw error;
          }
        }
        if (sent?.ok) {
          if (!sent.recovered) st.stats.delivered += 1;
          d.lastObjectKey = branch.objectKey;
          if (!sent.recovered) d.lastOutcome = "advised";
          if (sent.mode && sent.mode !== "triggerTurn") {
            // 核对空闲到真正写回之间会话又忙起来了：宿主的 send-custom 会把它排成 followUp/steer 进当前回合。
            await log(`hana-advisor-mode: 会话在核对后转为忙碌，交付前建议以 ${sent.mode} 方式进入当前回合`);
          }
          if (cfg.debug) await log(`hana-advisor-mode debug: delivery sent mode=${sent.mode ?? "?"}`);
        } else {
          st.stats.dropped += 1;
          d.lastObjectKey = branch.objectKey;
          d.lastOutcome = "dropped";
          await log(`hana-advisor-mode: 交付前建议没有送进会话（mode=${sent?.mode ?? "?"}）`);
        }
      } catch (error) {
        if (!validateConfig(cfg)) return;
        // 与其它失败路径同一收敛点：统计、尝试记录、结构化结果与日志只维护一份。
        await failDelivery("provider_error", reasonOf(error));
      } finally {
        stopPoll();
        untrack();
        lifecycle.dispose();
        if (st.deliveryOwner === deliveryOwner) st.deliveryReviewing = false;
        gate.release();
        void store.save();
      }
    })();
  }

  /** 回读会话，看这条顾问消息是否已经在本分支落盘（只认本 App 可信来源的 custom_message）。 */
  async function deliveryLanded(session, content) {
    try {
      const { entries, leafId } = await readSessionEntries(session);
      const messages = linearizeEntries(entries, leafId);
      return messages.some(
        (message) =>
          message?.role === "advisorReview" &&
          message.customType === `app:${APP_ID}/${DELIVERY_CUSTOM_TYPE}` &&
          message.content === content,
      );
    } catch {
      return false;
    }
  }

  /**
   * 宿主在每条 assistant 消息定稿时调用（Pi 的 message_end）。只接最终答复：
   * 没有工具调用、有非空文本、不是报错或中断的消息。后台发起，钩子立即返回 undefined。
   */
  async function handlePostAssistant(invocation) {
    if (!isFinalAssistantMessage(invocation?.message)) return undefined;

    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const cfg = await readConfirmedConfig("messages/post-assistant", invocation?.session);
    if (!cfg) return undefined;
    setToolWanted(cfg);
    void syncAdvisorTool();
    void syncProbeTool();
    // Early 同步审阅接管时（该阶段已注册且未被可靠判定为未授权），不再走后台交付审阅（避免与同步通道重复审）。
    if (cfg.mode === "periodic") {
      const runtime = await resolveReviewRuntime(cfg);
      if (runtime.syncPhases?.delivery?.claimed) return undefined;
    }
    if (cfg.mode !== "periodic") return undefined;

    if (!validateConfig(cfg) || cfg.sessionAdvisor === "off") return undefined;
    const st = state.for(keyFor(cfg));
    startDeliveryReview({ st, message: invocation.message, invocation, cfg });
    return undefined;
  }

  // ── Early 同步审阅：agent/pre-request 与 agent/before-delivery（热补丁宿主） ──
  // 热补丁在 Pi 的 turn_end boundary 里调用这两个钩子：
  // - 本轮有工具结果 → agent/pre-request；按审阅间隔同步等顾问，返回 append 由宿主持久追加；
  // - 本轮无工具调用且不是 error/aborted → agent/before-delivery；有意见返回 revise，同一次执行内继续修订。
  // 钩子回调的宿主等待上限由 HANA_APP_HOOK_TIMEOUT_MS 控制（默认 180 秒），顾问超时取配置与预算的较小值。

  /** 把本次 turn_end 的 assistant 消息与工具结果补进线性消息序列（会话读取落后时用）。 */
  function withTurnMessages(messages, invocation) {
    const list = Array.isArray(messages) ? messages.slice() : [];
    const results = Array.isArray(invocation?.toolResults) ? invocation.toolResults : [];
    const lastResult = results[results.length - 1];
    const last = list[list.length - 1];
    const persisted =
      results.length > 0 &&
      last?.role === "toolResult" &&
      (!lastResult?.toolCallId || last.toolCallId === lastResult.toolCallId);
    if (persisted) return list;
    const message = invocation?.message;
    if (message && message.role === "assistant") list.push(message);
    for (const result of results) list.push(result);
    return list;
  }

  /**
   * 一条要交给宿主持久追加的 custom_message 草稿。
   * 正文按 V3 字节预算收敛（原始与规范化后的整个 entries 都不超过 131072 字节）并带截断标识；
   * 收敛后仍不合法时返回 { ok:false }，调用方必须 fail，不写无效条目。
   */
  function reviewEntry({ customType, content, phase, round, meta = {} }) {
    let text = String(content ?? "");
    if (text.length > ENTRY_TEXT_MAX) {
      text = `${text.slice(0, ENTRY_TEXT_MAX)}\n[顾问建议过长，已截断 ${text.length - ENTRY_TEXT_MAX} 字符]`;
    }
    const draft = {
      type: "custom_message",
      customType,
      content: text,
      display: true,
      details: {
        source: { kind: "app", appId: APP_ID },
        phase,
        round,
        ...meta,
      },
    };
    const fitted = fitReviewEntry(draft, { appId: APP_ID });
    if (!fitted.ok) return { ok: false, reason: fitted.reason, bytes: fitted.bytes, entry: null, truncated: fitted.truncated };
    return { ok: true, reason: null, bytes: fitted.bytes, entry: fitted.entry, truncated: fitted.truncated };
  }

  /** 输入栏等待状态：等顾问时显示文案，结束时隐藏；任何失败都静默跳过，不影响审阅。 */
  // 宿主只认清单 contributes.ui.inputStatus 里声明过的 id，且 sessionId 必须是会话清单的 sess_ id；
  // 钩子给的 session.sessionId 是 Pi 的会话 UUID，拿它去 set 会被拒（Input status target session is unavailable），
  // 所以按 sessionPath 问 session:context 要清单里的 sessionId 并缓存。
  function queueStatus(sessionId, id, owner, owners, patch) {
    const key = sessionId + ":" + id;
    const previous = uiQueues.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      if (owners.get(sessionId) !== owner) return;
      try { await sdk.inputStatus.set({ sessionId, id, ...patch }); }
      catch (error) { await log(`hana-advisor-mode: 输入栏状态设置失败：${reasonOf(error)}`); }
    });
    uiQueues.set(key, task);
    void task.finally(() => { if (uiQueues.get(key) === task) uiQueues.delete(key); });
    return task;
  }
  function clearSessionWaiting(id) {
    const old = waitingOwners.get(id);
    old?.stop?.();
    const owner = {};
    waitingOwners.set(id, owner);
    return queueStatus(id, WAITING_STATUS_ID, owner, waitingOwners, { visible: false });
  }
  async function setInputStatus(session, text, visible) {
    const record = await control.resolve(session);
    if (!record) return false;
    if (!visible) await clearSessionWaiting(record.id);
    return true;
  }
  async function refreshToggle(session, ticket = control.ticket(), globalCfg = null) {
    const cfg = await control.read(session, ticket, globalCfg ? { globalCfg } : undefined);
    if (!cfg) return null;
    const id = cfg.control.record.id;
    const owner = {};
    toggleOwners.set(id, owner);
    toggleSynced.set(cfg.control.record, cfg.control.generation);
    const text = cfg.globalMode === "off" ? "顾问：关（全局关闭）" : cfg.sessionAdvisor === "off" ? "顾问：关（本会话）" : "顾问：开（跟随全局）";
    await queueStatus(id, "advisor-toggle", owner, toggleOwners, { text, visible: true });
    return cfg;
  }
  async function beginWaitingStatus(session, text, lifecycle, cfg) {
    // The caller already resolved identity. Claim before the first await so late RPCs cannot own newer waits.
    const record = cfg.control.record;
    if (!record || lifecycle.aborted() || !validateConfig(cfg)) return null;
    const id = record.id;
    waitingOwners.get(id)?.stop?.();
    const owner = {};
    waitingOwners.set(id, owner);
    const startedAt = Date.now();
    let timer = null;
    let stopped = false;
    const update = () => queueStatus(id, WAITING_STATUS_ID, owner, waitingOwners, {
      visible: true,
      text: (text + " · " + Math.floor((Date.now() - startedAt) / 1000) + "秒 · " + (cfg.advisorModel || "顾问模型").slice(0, 40) + ((Date.now() - startedAt) >= 15000 ? " · 可插话继续" : "")).slice(0, 80),
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      lifecycle.signal.removeEventListener("abort", stop);
      if (waitingOwners.get(id) === owner) void clearSessionWaiting(id);
    };
    owner.stop = () => { stopped = true; if (timer) clearInterval(timer); lifecycle.signal.removeEventListener("abort", stop); };
    lifecycle.signal.addEventListener("abort", stop, { once: true });
    const pending = update();
    timer = setInterval(() => { if (!stopped) void update(); }, 1000);
    timer.unref?.();
    const step = await lifecycle.guard(pending);
    if (step.aborted || step.error) stop();
    return async () => { stop(); await (uiQueues.get(id + ":" + WAITING_STATUS_ID) || Promise.resolve()); };
  }

  await sdk.tools.register({
    name: "advisorToggle",
    description: "输入栏：切换本会话顾问；模型调用被拒绝；子代理会话拒绝。",
    parameters: { type: "object", properties: {} },
    execute: async (args) => {
      const context = args?.context;
      // 子代理会话拒绝，不读也不写 per-session 设置。
      if (rejectSubagentCall(context?.sessionPath, "advisorToggle")) return textResult(`${SUBAGENT_REJECT_TEXT}未更改设置。`);
      if (!context || Object.hasOwn(context, "callToken") || context.messageId !== null || context.messageText !== null ||
          ["agentId", "document", "selectionText"].some((key) => Object.hasOwn(context, key)) ||
          typeof context.sessionId !== "string" || !context.sessionId.startsWith("sess_") || !context.sessionPath) {
        return textResult("顾问开关只接受输入栏会话操作，未更改设置。");
      }
      const ticket = control.ticket();
      const cfg = await control.read(context, ticket);
      if (!cfg || !validateConfig(cfg)) return textResult("顾问状态未确认，未更改设置。");
      if (cfg.globalMode === "off") {
        await refreshToggle(context);
        return textResult("顾问：关（全局关闭）；请先在全局设置开启。");
      }
      try {
        await control.set(cfg.control.record, cfg.sessionAdvisor === "off" ? "inherit" : "off");
      } catch (error) {
        await log(`hana-advisor-mode: 会话设置写入失败：${reasonOf(error)}`);
        await refreshToggle(context);
        return textResult("会话顾问设置保存失败，未确认生效。");
      }
      const next = await refreshToggle(context);
      return textResult(next ? next.sessionAdvisor === "off" ? "本会话顾问已关闭。" : "本会话顾问已恢复跟随全局，仅后续步骤生效。" : "设置已保存，但状态尚未确认。");
    },
  });

  /**
   * 等待控制：宿主 signal（停止/停用/撤权）会中止等待；等待期间每秒查一次会话，
   * 有排队消息（用户插话）就以 steered 中止等待，迟到的顾问结果不落盘。
   */
  function createWaitControl(invocation, sessionRef) {
    const controller = new AbortController();
    const hostSignal = invocation?.signal;
    const onHostAbort = () => {
      if (!controller.signal.aborted) controller.abort({ outcome: "cancelled" });
    };
    if (hostSignal) {
      if (hostSignal.aborted) onHostAbort();
      else hostSignal.addEventListener("abort", onHostAbort, { once: true });
    }
    let timer = null;
    let polling = false;
    if (sessionRef?.sessionId || sessionRef?.sessionPath) {
      timer = setInterval(async () => {
        if (controller.signal.aborted || polling) return;
        polling = true;
        try {
          const status = await sdk.sessions.context({
            ...(sessionRef.sessionPath ? { sessionPath: sessionRef.sessionPath } : { sessionId: sessionRef.sessionId }),
            scope: "all",
          });
          const queued = typeof status?.pendingMessageCount === "number" && status.pendingMessageCount > 0;
          if (queued && !controller.signal.aborted) controller.abort({ outcome: "steered" });
        } catch {
          // 查询失败按没有插话处理，继续等顾问。
        } finally {
          polling = false;
        }
      }, WAITING_POLL_MS);
      timer.unref?.();
    }
    return {
      controller,
      signal: controller.signal,
      dispose() {
        if (timer) clearInterval(timer);
        hostSignal?.removeEventListener?.("abort", onHostAbort);
      },
    };
  }

  /** 同步审阅失败/取消的记账与日志（不抛异常）；同时保存结构化结果与送审结论（失败/取消一律不签发回执）。 */
  async function recordSyncFailure(st, kind, outcome, reason, startedAt, target = null, budget = null, expectedTurn = st.turn) {
    if (outcome === "timed_out") st.stats.timeouts += 1;
    if (outcome === "cancelled" || outcome === "steered") {
      st.stats.cancelled += 1;
      st.stats.dropped += 1;
    } else {
      st.stats.errors += 1;
    }
    const elapsedMs = Date.now() - startedAt;
    const model = target?.model ? `${target.provider}/${target.model}` : "";
    recordAdvisorCall(
      kind,
      { outcome, text: "", usage: null, usageKnown: false, elapsedMs, model, error: reason },
      outcome,
      { persist: false },
    );
    const cancelled = outcome === "cancelled" || outcome === "steered";
    structuredResult(st, kind, {
      outcome,
      elapsedMs,
      model,
      error: reason,
      budget,
      decision: buildDecision({
        status: cancelled ? DECISION_STATUSES.CANCELLED : DECISION_STATUSES.FAILED,
        reason: cancelled ? "review_cancelled" : "review_failed",
        coverage: null,
      }),
    }, expectedTurn);
    if (cancelled) {
      await log(`hana-advisor-mode: 同步审阅已取消（${outcome}）：${reason}`);
    } else {
      await log(`hana-advisor-mode: 同步审阅失败，放行：${reason}`);
    }
  }

  /**
   * agent/pre-request（旧热补丁通道）与 agent/review-after-tools（宿主原生通道）：
   * 工具步骤到点后同步等顾问，由宿主交付追加并继续下一步。两条通道共用本函数，只有输入来源与返回形状不同。
   */
  async function handlePreRequest(invocation, options = {}) {
    if (syncChannel === "none") return undefined;
    const source = options.source === "native" ? "native" : "legacy";
    // 会话级关闭：原生通道返回 undefined（宿主记 skipped，不会说成“审阅通过”）；旧通道保持 pass。
    const disabled = () => (source === "native" ? undefined : disabledResult());
    const phase = source === "native" ? NATIVE_REVIEW_WORDS.review : LEGACY_REVIEW_WORDS.review;
    const tag = source === "native" ? "sync after-tools" : "sync pre-request";
    const receivedAt = Date.now();
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const ticket = control.ticket();
    const cfg = await readConfirmedConfig(phase, invocation?.session, ticket);
    if (!cfg && ticket !== control.ticket()) return disabledResult();
    if (!cfg) return controlStale(cfg) ? disabledResult() : configChangedResult();
    setToolWanted(cfg);
    void syncAdvisorTool();
    void syncProbeTool();
    if (cfg.sessionAdvisor === "off") return disabled();
    if (cfg.mode !== "periodic") {
      if (cfg.debug) await log(`hana-advisor-mode debug: ${tag} skipped reason=config mode=${cfg.mode}`);
      return undefined;
    }

    // 注册成功不等于已授权：该阶段能可靠读到授权且未授权时交给后台路径接管（不在这里计数）。
    const runtime = await resolveReviewRuntime(cfg);
    if (runtime.syncPhases?.review?.denied) {
      if (cfg.debug) await log(`hana-advisor-mode debug: ${tag} skipped reason=not-authorized count=unchanged`);
      return undefined;
    }
    // 宿主策略只在实收声明后使用；原生通道不传 reviewPolicy，改用载荷里的绝对 deadlineMs。
    const hostPolicy = source === "native" ? NO_HOST_POLICY : readHostPolicy(invocation, phase);
    if (source === "native") lastHostPolicy = NO_HOST_POLICY;
    const nativeDeadlineMs = source === "native" && Number.isFinite(invocation?.deadlineMs) ? invocation.deadlineMs : null;

    if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
    if (cfg.sessionAdvisor === "off") return disabled();
    const results = Array.isArray(invocation?.toolResults) ? invocation.toolResults : [];
    // 本 App 自己的 advisor 结果（含 tool_call 桥接）不计入批次；纯 assistant 消息（无工具结果）也不计。
    const countedResults = results.filter((result) => !isOwnToolInvocation(result));
    if (countedResults.length === 0) {
      if (cfg.debug) {
        await log(`hana-advisor-mode debug: ${tag} batch=0 raw=${results.length} skipped=no-counted-tool-results`);
      }
      return undefined;
    }

    const key = keyFor(cfg);
    const st = state.for(key);
    const every = cfg.reviewEverySteps;
    // 原生按需模式：计数已由 tools/post-execute 完成，这里只消费到点标记（nativeReviewDue），不再重复计数。
    const nativeOnDemand = source === "native" && nativeAfterToolsMode === "on-demand";
    let after;
    if (nativeOnDemand) {
      if (!st.nativeReviewDue) {
        if (cfg.debug) await log(`hana-advisor-mode debug: ${tag} skipped reason=not-due count=${st.toolCount} every=${every}`);
        return undefined;
      }
      st.nativeReviewDue = false;
      st.nativeReviewDueAt = 0;
      after = st.toolCount;
      if (cfg.debug) {
        await log(`hana-advisor-mode debug: ${tag} armed batch=${countedResults.length} raw=${results.length} count=${after} every=${every}`);
      }
      void store.save();
    } else {
      const before = st.toolCount;
      after = before + countedResults.length;
      st.toolCount = after;
      const crossed = Math.floor(after / every) > Math.floor(before / every);
      if (cfg.debug) {
        await log(
          `hana-advisor-mode debug: ${tag} batch=${countedResults.length} raw=${results.length} count=${before}->${after} every=${every} crossed=${crossed} error=${countedResults.some((result) => result?.isError === true)}`,
        );
      }
      void store.save();
      if (!crossed) return undefined;
    }

    if (st.reviewing) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      if (cfg.debug) await log(`hana-advisor-mode debug: ${tag} skipped reason=reviewing count=${after} every=${every}`);
      void store.save();
      return undefined;
    }
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      if (cfg.debug) await log(`hana-advisor-mode debug: ${tag} skipped reason=concurrency count=${after} every=${every}`);
      void store.save();
      return undefined;
    }
    if (cfg.debug) {
      await log(`hana-advisor-mode debug: ${tag} triggered count=${after} every=${every} threshold=${Math.floor(after / every)}`);
    }

    const reviewOwner = Symbol("review");
    st.reviewOwner = reviewOwner;
    st.reviewing = true;
    const turn = st.turn;
    const startedAt = Date.now();
    const sessionRef = { sessionId, sessionPath };
    // 共用预算函数：旧通道从收到事件开始计时、扣除配置与权限探测耗时；原生通道用宿主给的绝对 deadlineMs；
    // 宿主声明 reviewPolicy 时优先用宿主上限。
    const hookBudget = resolveHookBudget({ cfgTimeoutMs: cfg.timeoutMs, elapsedMs: Date.now() - receivedAt, hostPolicy, nativeDeadlineMs });
    lastBudgetSource = hookBudget.source;
    if (!hookBudget.sufficient) {
      // 剩余预算不足最低调用预算：不启动模型，记 insufficient_budget，按未完成放行。
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      if (st.reviewOwner === reviewOwner) {
        st.reviewing = false;
        st.reviewOwner = null;
      }
      gate.release();
      structuredResult(st, "review", {
        outcome: "not_triggered",
        elapsedMs: Date.now() - startedAt,
        reason: "insufficient_budget",
        error: null,
        decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "insufficient_budget", coverage: null }),
      }, turn);
      await log(`hana-advisor-mode: 同步定期审阅跳过（insufficient_budget）：剩余 ${hookBudget.remainingMs}ms，来源 ${hookBudget.source}`);
      void store.save();
      return { action: "fail", reason: `顾问审阅未完成（insufficient_budget）：剩余预算 ${hookBudget.remainingMs} 毫秒不足最低调用预算` };
    }
    const effectiveTimeoutMs = hookBudget.remainingMs;
    const effectiveCfg = { ...cfg, timeoutMs: effectiveTimeoutMs };
    const targetModel = (target) => (target && target.model ? `${target.provider}/${target.model}` : "");
    const wait = createWaitControl(invocation, sessionRef);
    const untrack = trackRequest(key, wait.controller);
    // 统一生命周期：宿主 signal / 插话轮询（wait.signal）、设置关闭取消与总时限共同约束解析、读会话与调用。
    const lifecycle = createLifecycle({ deadlineMs: effectiveTimeoutMs, signals: [wait.signal] });
    let clearWaiting = null;
    let budget = null;
    let advisorCalled = false;
    let claim = null;
    let contextHash = "";
    let result = null;
    let target = null;
    let settled = false;
    let settledOutcome = null;
    /** 该路径的取消/中止结局：等待被中止、生命周期中止（含总时限）、换轮。没有则返回 null。 */
    const lateOutcomeOf = () => {
      if (wait.signal.aborted) return wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
      if (lifecycle.aborted()) return lifecycle.outcome();
      return st.turn !== turn ? "steered" : null;
    };
    /** 只结算本次自己的 claim；最多生效一次。 */
    const finishClaim = (outcome, error = null) => {
      settled = true;
      settledOutcome = outcome;
      if (!claim) return;
      const own = claim;
      claim = null;
      settleOwnAttempt(st, { turn, kind: "review", contextHash, claim: own }, outcome, error);
    };
    /** 未实际发起模型流前的早退/异常：释放本次名额。 */
    const dropClaim = (error = null) => {
      settled = true;
      settledOutcome = "cancelled";
      if (!claim) return;
      const own = claim;
      claim = null;
      releaseOwnAttempt(st, { turn, kind: "review", contextHash, claim: own }, error);
    };
    const abortResult = async (outcome, target = null) => {
      const cancelled = outcome === "cancelled" || outcome === "steered";
      const reason = cancelled ? syncWaitAbortReason(outcome) : outcomeReasonText(outcome, effectiveTimeoutMs);
      await recordSyncFailure(st, "review", outcome, reason, startedAt, target, budget, turn);
      if (cancelled) return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      return { action: "fail", reason: `顾问审阅未完成（${outcome}）：${reason}` };
    };
    try {
      const waitingStep = await beginWaitingStatus(sessionRef, "顾问审阅中", lifecycle, cfg);
      clearWaiting = waitingStep;

      const targetStep = await lifecycle.guard(config.resolveModel(cfg));
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      if (targetStep.aborted) return await abortResult(targetStep.outcome);
      if (targetStep.error) {
        await recordSyncFailure(st, "review", "provider_error", reasonOf(targetStep.error), startedAt, null, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（provider_error）：${reasonOf(targetStep.error)}` };
      }
      target = targetStep.value;
      if (target.error) {
        await recordSyncFailure(st, "review", "model_unavailable", target.error, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（model_unavailable）：${target.error}` };
      }

      const readStep = await lifecycle.guard(readSessionEntries(invocation.session));
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      if (readStep.aborted) return await abortResult(readStep.outcome, target);
      if (readStep.error) {
        await recordSyncFailure(st, "review", "unknown", `读取会话失败（${reasonOf(readStep.error)}）`, startedAt, target, budget, turn);
        return { action: "fail", reason: "读取会话失败" };
      }
      const messages = withTurnMessages(linearizeEntries(readStep.value.entries, readStep.value.leafId), invocation);

      const input = buildAdvisorInput(messages, { cfg, target, promptFn: patrolPrompt });
      if (!input.projection.count) {
        await recordSyncFailure(st, "review", "unknown", "没有可审阅的记录", startedAt, target, budget, turn);
        return { action: "fail", reason: "没有可审阅的记录" };
      }

      // 同一轮内相同送审上下文（含模型与思考档次）+ 类型去重：成功最多 1 次；技术失败可重试 1 次；取消不缓存为通过。
      contextHash = fingerprintRequest({
        systemPrompt: input.systemPrompt,
        prompt: input.projection.text,
        images: input.images,
        model: `${target.provider}/${target.model}`,
        thinkingLevel: cfg.advisorThinkingLevel || "",
      });
      const decision = decideReviewAttempt(st.policy, { turn, kind: "review", contextHash });
      if (!decision.allowed) {
        const elapsedMs = Date.now() - startedAt;
        recordPolicySkip(st, "review", decision, { elapsedMs, model: targetModel(target) });
        await log(`hana-advisor-mode: 同步定期审阅跳过（${decision.outcome}/${decision.reason}）：相同上下文本轮已有结论或在途，不重复调用顾问`);
        if (decision.outcome === "retry_exhausted") {
          return { action: "fail", reason: `顾问审阅未完成（retry_exhausted）：${skipReasonLabel(decision.reason)}` };
        }
        return { action: "pass" };
      }
      claim = decision.claim;
      if (!validateConfig(cfg)) {
        dropClaim("设置未确认或已变更，暂停审阅");
        return await invalidConfigHookResult(cfg);
      }

      advisorCalled = true;
      result = await runAdvisor({
        st, phase: "同步定期审阅",
        target,
        cfg: effectiveCfg,
        systemPrompt: input.systemPrompt,
        prompt: input.projection.text,
        images: input.images,
        signal: lifecycle.signal,
      });
      budget = result.budget ?? null;
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);

      const rawOutcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
      let outcome = rawOutcome;
      if (wait.signal.aborted) outcome = wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
      else if (lifecycle.aborted()) outcome = lifecycle.outcome();
      finishClaim(
        outcome,
        outcome === rawOutcome ? result.error : outcome === "timed_out" ? outcomeReasonText("timed_out", effectiveTimeoutMs) : syncWaitAbortReason(outcome),
      );
      if (wait.signal.aborted) {
        const reason = syncWaitAbortReason(outcome);
        await recordSyncFailure(st, "review", outcome, reason, startedAt, target, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (lifecycle.aborted()) {
        if (outcome === "timed_out") {
          const reason = outcomeReasonText("timed_out", effectiveTimeoutMs);
          await recordSyncFailure(st, "review", "timed_out", reason, startedAt, target, budget, turn);
          return { action: "fail", reason: `顾问审阅未完成（timed_out）：${reason}` };
        }
        const cancelledOutcome = outcome === "steered" ? "steered" : "cancelled";
        await recordSyncFailure(st, "review", cancelledOutcome, syncWaitAbortReason(cancelledOutcome), startedAt, target, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (!isAnsweredOutcome(outcome)) {
        const reason = failureText(outcome, result);
        await recordSyncFailure(st, "review", outcome, reason, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（${outcome}）：${reason}` };
      }

      st.stats.reviews += 1;
      st.stats.lastAt = Date.now();
      if (outcome === "truncated") st.stats.truncated += 1;
      recordAdvisorCall("review", result, outcome, { persist: false });
      structuredResult(st, "review", { outcome, elapsedMs: result.elapsedMs, model: result.model || targetModel(target), error: null, budget }, turn);
      if (outcome === "no_concerns") {
        st.stats.silent += 1;
        return { action: "pass" };
      }

      const fittedEntry = reviewEntry({
        customType: TRUSTED_PATROL_CUSTOM_TYPE,
        content: buildPatrolText(result.text, { first: !st.notified, sync: true }),
        phase: source === "native" ? NATIVE_REVIEW_WORDS.review : LEGACY_REVIEW_WORDS.review,
        round: Number.isInteger(invocation?.round) && invocation.round >= 0 ? invocation.round : 0,
        meta: { model: result.model, truncated: outcome === "truncated" },
      });
      if (!fittedEntry.ok) {
        // 条目收敛后仍不合法：不写无效条目，按未完成放行。
        await recordSyncFailure(st, "review", "unknown", `顾问建议无法满足宿主条目限制（${fittedEntry.reason}）`, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（条目无效：${fittedEntry.reason}）` };
      }
      const entry = fittedEntry.entry;
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      st.notified = true;
      st.stats.injected += 1;
      if (cfg.debug) await log(`hana-advisor-mode debug: ${tag} appended chars=${entry.content.length} bytes=${fittedEntry.bytes}`);
      return { action: "append", entries: [entry] };
    } catch (error) {
      if (controlStale(cfg)) return disabledResult();
      const reason = reasonOf(error);
      if (settled) {
        // 名额已结算（claim 已清空）：不二次结算、不重复记调用；返回安全放行结果。
        const cancelFamily = settledOutcome === "cancelled" || settledOutcome === "steered";
        if (cancelFamily) return controlStale(cfg) ? disabledResult() : { action: "cancel" };
        return { action: "fail", reason: `顾问审阅未完成（${settledOutcome || "unknown"}）：${reason}` };
      }
      const called = advisorCalled;
      // 先看是否已中止/换轮：取消类结局优先于把异常当技术失败，避免取消路径异常误耗重试。
      const late = lateOutcomeOf();
      if (late) finishClaim(late, outcomeReasonText(late, effectiveTimeoutMs));
      else if (called) finishClaim("provider_error", reason);
      else dropClaim(reason);
      const caughtOutcome = late || (called ? "provider_error" : "unknown");
      const caughtReason = late ? outcomeReasonText(late, effectiveTimeoutMs) : reason;
      await recordSyncFailure(st, "review", caughtOutcome, caughtReason, startedAt, target, budget, turn);
      if (late === "cancelled" || late === "steered") return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      return { action: "fail", reason: `顾问审阅未完成（${caughtOutcome}）：${caughtReason}` };
    } finally {
      if (claim) {
        const own = claim;
        claim = null;
        releaseOwnAttempt(st, { turn, kind: "review", contextHash, claim: own }, "unsettled-exit");
      }
      wait.dispose();
      if (clearWaiting) await clearWaiting();
      untrack();
      lifecycle.dispose();
      if (st.reviewOwner === reviewOwner) st.reviewing = false;
      gate.release();
      void store.save();
    }
  }

  /**
   * agent/before-delivery（旧热补丁通道）与 agent/review-before-delivery（宿主原生通道）：
   * 最终答复前同步审顾问；有实质意见就让宿主持久追加并让同一次执行继续修订。两条通道共用本函数。
   */
  async function handleBeforeDelivery(invocation, options = {}) {
    if (syncChannel === "none") return undefined;
    const source = options.source === "native" ? "native" : "legacy";
    // 会话级关闭：原生通道返回 undefined（宿主记 skipped，不会说成“审阅通过”）；旧通道保持 pass。
    const disabled = () => (source === "native" ? undefined : disabledResult());
    const phase = source === "native" ? NATIVE_REVIEW_WORDS.delivery : LEGACY_REVIEW_WORDS.delivery;
    const tag = source === "native" ? "sync native-delivery" : "sync before-delivery";
    const receivedAt = Date.now();
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const ticket = control.ticket();
    const cfg = await readConfirmedConfig(phase, invocation?.session, ticket);
    if (!cfg && ticket !== control.ticket()) return disabledResult();
    if (!cfg) return controlStale(cfg) ? disabledResult() : configChangedResult();
    setToolWanted(cfg);
    void syncAdvisorTool();
    void syncProbeTool();
    if (cfg.sessionAdvisor === "off") return disabled();
    if (cfg.mode !== "periodic") return undefined;

    // 注册成功不等于已授权：该阶段可靠读到未授权时直接放行，把交付审阅交给后台路径。
    const runtime = await resolveReviewRuntime(cfg);
    if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
    if (runtime.syncPhases?.delivery?.denied) {
      if (cfg.debug) await log(`hana-advisor-mode debug: ${tag} skipped reason=not-authorized`);
      return undefined;
    }
    // 宿主策略只在实收声明后使用；原生通道不传 reviewPolicy，改用载荷里的绝对 deadlineMs。
    const hostPolicy = source === "native" ? NO_HOST_POLICY : readHostPolicy(invocation, phase);
    if (source === "native") lastHostPolicy = NO_HOST_POLICY;
    const nativeDeadlineMs = source === "native" && Number.isFinite(invocation?.deadlineMs) ? invocation.deadlineMs : null;

    const message = invocation?.message;
    if (!isFinalAssistantMessage(message)) return undefined;

    if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
    if (cfg.sessionAdvisor === "off") return disabled();
    const hostRound = Number.isInteger(invocation?.round) && invocation.round >= 0 ? invocation.round : null;
    // 轮次上限：原生通道用注册时传给宿主的 maxRevisions（宿主允许的上限 2）；
    // 旧通道优先用宿主声明的 maxRevisions，否则用 App 自身上限（与 V3 默认 3 一致）。
    const maxRounds = source === "native" ? NATIVE_REVIEW_MAX_REVISIONS : hostPolicy.valid ? hostPolicy.policy.maxRevisions : EARLY_DELIVERY_MAX_ROUNDS;

    const key = keyFor(cfg);
    const st = state.for(key);
    const startedAt = Date.now();
    /** 达到修订轮次上限：写入未送审统计与 max_rounds 结论，不签发回执，放行；同一轮只记一次日志。 */
    const finishAtRoundLimit = async (round) => {
      st.stats.notTriggered += 1;
      // 上限后的新稿没有再验收：明确显示「达到上限，未确认」，不签发回执。
      structuredResult(st, "delivery", {
        outcome: "not_triggered",
        elapsedMs: Date.now() - startedAt,
        reason: "max_rounds",
        error: null,
        decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "max_rounds", coverage: null }),
      }, st.turn);
      if (st.syncBudgetNotified !== round) {
        st.syncBudgetNotified = round;
        await log(`hana-advisor-mode: 交付修订达到上限（${maxRounds} 轮），放行结束；新稿未再验收`);
      }
      return { action: "pass" };
    };
    // 宿主给的 round 已到上限：不必读会话，统一走统计与结论写入（原生通道的 round 恒为非负整数，以前在这里直接早退会绕过统计）。
    if (hostRound !== null && hostRound >= maxRounds) return await finishAtRoundLimit(hostRound);
    if (st.deliveryReviewing) return undefined;
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      void store.save();
      return undefined;
    }

    const deliveryOwner = Symbol("delivery");
    st.deliveryOwner = deliveryOwner;
    st.deliveryReviewing = true;
    const turn = st.turn;
    const sessionRef = { sessionId, sessionPath };
    // 共用预算函数：旧通道从收到事件开始计时、扣除配置与权限探测耗时；原生通道用宿主给的绝对 deadlineMs；
    // 宿主声明 reviewPolicy 时优先用宿主上限。
    const hookBudget = resolveHookBudget({ cfgTimeoutMs: cfg.timeoutMs, elapsedMs: Date.now() - receivedAt, hostPolicy, nativeDeadlineMs });
    lastBudgetSource = hookBudget.source;
    if (!hookBudget.sufficient) {
      // 剩余预算不足最低调用预算：不启动模型，记 insufficient_budget，不签发回执。
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      if (st.deliveryOwner === deliveryOwner) {
        st.deliveryReviewing = false;
        st.deliveryOwner = null;
      }
      gate.release();
      structuredResult(st, "delivery", {
        outcome: "not_triggered",
        elapsedMs: Date.now() - startedAt,
        reason: "insufficient_budget",
        error: null,
        decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "insufficient_budget", coverage: null }),
      }, turn);
      await log(`hana-advisor-mode: 同步交付审阅跳过（insufficient_budget）：剩余 ${hookBudget.remainingMs}ms，来源 ${hookBudget.source}`);
      void store.save();
      return { action: "fail", reason: `顾问审阅未完成（insufficient_budget）：剩余预算 ${hookBudget.remainingMs} 毫秒不足最低调用预算` };
    }
    const effectiveTimeoutMs = hookBudget.remainingMs;
    const effectiveCfg = { ...cfg, timeoutMs: effectiveTimeoutMs };
    const targetModel = (target) => (target && target.model ? `${target.provider}/${target.model}` : "");
    // 先建等待控制与统一生命周期，再读会话：宿主停止/插话、设置关闭与总时限都覆盖读会话、模型解析与调用。
    const wait = createWaitControl(invocation, sessionRef);
    const untrack = trackRequest(key, wait.controller);
    const lifecycle = createLifecycle({ deadlineMs: effectiveTimeoutMs, signals: [wait.signal] });
    let clearWaiting = null;
    let budget = null;
    let advisorCalled = false;
    let previousSyncHash = st.syncDeliveryHash;
    let previousSyncFailedKey = st.syncDeliveryFailedKey;
    let previousApproved = st.syncDeliveryApproved;
    let previousRevisionRequested = st.syncDeliveryRevisionRequested;
    let target = null;
    let branch = null;
    let result = null;
    let settled = false;
    let settledOutcome = null;
    /** 该路径的取消/中止结局：等待被中止、生命周期中止（含总时限）、换轮。没有则返回 null。 */
    const lateOutcomeOf = () => {
      if (wait.signal.aborted) return wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
      if (lifecycle.aborted()) return lifecycle.outcome();
      return st.turn !== turn ? "steered" : null;
    };
    // 答复哈希在入口就能算：即使生命周期在模型解析/读会话/等待状态阶段超时，也能尽可能绑定失败键。
    const answerHash = hashText(assistantTextOf(message));
    // 失败键绑定：同答复 + 同一请求证据（requestKey + progressKey）+ 有效模型/思考档次。
    // 尚未读到分支时用占位值（unresolved），模型取已解析或配置中的有效模型；读到后自然用真实证据。
    const currentFailureKey = () => {
      const targetModelKey = target?.provider && target?.model ? `${target.provider}/${target.model}` : `${cfg.advisorProvider}/${cfg.advisorModel}`;
      return `${answerHash}|${branch?.requestKey || "no-user"}|${branch ? branch.progressKey : "unresolved"}|${targetModelKey}|${cfg.advisorThinkingLevel || ""}`;
    };
    const markFailedAttempt = () => {
      if (controlStale(cfg)) return;
      st.syncDeliveryHash = previousSyncHash;
      st.syncDeliveryApproved = previousApproved;
      st.syncDeliveryRevisionRequested = previousRevisionRequested;
      // 分支身份尚未读取成功时不缓存占位失败，后续钩子允许重新探测。
      st.syncDeliveryFailedKey = branch ? currentFailureKey() : previousSyncFailedKey;
    };
    const restoreAttemptState = () => {
      if (controlStale(cfg)) return;
      st.syncDeliveryHash = previousSyncHash;
      st.syncDeliveryFailedKey = previousSyncFailedKey;
      st.syncDeliveryApproved = previousApproved;
      st.syncDeliveryRevisionRequested = previousRevisionRequested;
    };
    const abortResult = async (outcome, targetArg = null) => {
      const cancelled = outcome === "cancelled" || outcome === "steered";
      const reason = cancelled ? syncWaitAbortReason(outcome) : outcomeReasonText(outcome, effectiveTimeoutMs);
      // 超时等技术失败登记失败键（同答复同配置重遇快速 fail）；取消/打断保持可重审。
      settled = true;
      settledOutcome = outcome;
      if (cancelled) restoreAttemptState();
      else markFailedAttempt();
      await recordSyncFailure(st, "delivery", outcome, reason, startedAt, targetArg, budget, turn);
      if (cancelled) return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      return { action: "fail", reason: `顾问审阅未完成（${outcome}）：${reason}` };
    };
    try {
      const waitingStep = await beginWaitingStatus(sessionRef, "顾问交付前审阅中", lifecycle, cfg);
      clearWaiting = waitingStep;

      const readStep = await lifecycle.guard(readSessionEntries(invocation.session));
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      if (wait.signal.aborted) {
        const outcome = wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
        restoreAttemptState();
        await recordSyncFailure(st, "delivery", outcome, syncWaitAbortReason(outcome), startedAt, null, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (readStep.aborted) return await abortResult(readStep.outcome);
      if (readStep.error) {
        await recordSyncFailure(st, "delivery", "unknown", `读取会话失败（${reasonOf(readStep.error)}）`, startedAt, null, budget, turn);
        return { action: "fail", reason: "读取会话失败" };
      }
      const messages = withFinalMessage(linearizeEntries(readStep.value.entries, readStep.value.leafId), message);
      branch = analyzeDeliveryBranch(messages);
      if (st.syncDeliveryRequestKey !== branch.requestKey) {
        st.syncDeliveryRequestKey = branch.requestKey;
        st.syncDeliveryHash = null;
        st.syncDeliveryApproved = false;
        st.syncDeliveryRevisionRequested = false;
        st.syncDeliveryFailedKey = null;
        st.syncDeliveryRounds = 0;
        st.syncBudgetNotified = null;
      }
      previousSyncHash = st.syncDeliveryHash;
      previousSyncFailedKey = st.syncDeliveryFailedKey;
      previousApproved = st.syncDeliveryApproved;
      previousRevisionRequested = st.syncDeliveryRevisionRequested;
      const round = hostRound ?? st.syncDeliveryRounds;
      if (round >= maxRounds) return await finishAtRoundLimit(round);

      // 同一份最终答复在同一份请求证据下已经处理过（模型没有改就再交一次）：不再重复审，避免循环。
      // 「处理过」不等于「明确无意见」：同文再次出现一律普通 pass，不从重复命中推出通过，也不签发第二张回执。
      // 新增工具证据、换模型或思考档次后键不同，允许重新审阅。
      if (st.syncDeliveryHash === currentFailureKey()) {
        st.stats.duplicates += 1;
        const wasApproved = st.syncDeliveryApproved === true;
        const afterRevision = st.syncDeliveryRevisionRequested === true;
        const duplicateDecision = buildDecision({
          status: DECISION_STATUSES.SKIPPED,
          reason: afterRevision ? "unchanged_after_revision" : "duplicate_answer",
          coverage: null,
        });
        structuredResult(st, "delivery", {
          outcome: "skipped_duplicate",
          elapsedMs: Date.now() - startedAt,
          reason: "already_reviewed",
          error: null,
          decision: duplicateDecision,
        }, turn);
        if (cfg.debug) {
          await log(`hana-advisor-mode debug: ${tag} skipped duplicate answer (approved=${wasApproved} afterRevision=${afterRevision})`);
        }
        // 重复命中一律普通 pass：pass 不携带 entries，也不带 reviewed/outcome。
        return { action: "pass" };
      }

      const targetStep = await lifecycle.guard(config.resolveModel(cfg));
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      if (targetStep.aborted) return await abortResult(targetStep.outcome);
      if (targetStep.error) {
        await recordSyncFailure(st, "delivery", "provider_error", reasonOf(targetStep.error), startedAt, null, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（provider_error）：${reasonOf(targetStep.error)}` };
      }
      target = targetStep.value;
      // 失败键绑定：同答复 + 同一请求证据（requestKey + progressKey）+ 有效模型与思考档次。
      // 换模型/换档次/新证据后键不同，仍会重新审阅；同答复同配置重遇只跳过不冒充已审。
      const failureKey = currentFailureKey();
      if (st.syncDeliveryFailedKey === failureKey) {
        structuredResult(st, "delivery", { outcome: "not_triggered", elapsedMs: Date.now() - startedAt, reason: "previous_failure", error: "同答复上次审阅未完成，本轮不重复调用", decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "previous_failure", coverage: null }) }, turn);
        await log("hana-advisor-mode: 同步交付审阅跳过：同答复同配置上次审阅未完成，不冒充已审，返回 fail 放行");
        return { action: "fail", reason: "顾问审阅未完成（上次同答复审阅失败，本轮未重审）" };
      }
      previousSyncHash = st.syncDeliveryHash;
      previousSyncFailedKey = st.syncDeliveryFailedKey;
      previousApproved = st.syncDeliveryApproved;
      previousRevisionRequested = st.syncDeliveryRevisionRequested;
      // 进行中的尝试不能当作已审：清掉成功哈希；失败则记入 failedKey，重遇返回 fail。
      st.syncDeliveryHash = null;
      st.syncDeliveryFailedKey = null;
      st.syncDeliveryApproved = false;
      st.syncDeliveryRevisionRequested = false;
      if (target.error) {
        markFailedAttempt();
        await recordSyncFailure(st, "delivery", "model_unavailable", target.error, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（model_unavailable）：${target.error}` };
      }

      const input = buildAdvisorInput(messages, {
        cfg,
        target,
        focus: DELIVERY_FOCUS,
        promptFn: deliveryPrompt,
        finalMessage: message,
        requestTargetId: branch.lastUserEntryId || null,
      });
      if (!input.projection.count) {
        markFailedAttempt();
        await recordSyncFailure(st, "delivery", "unknown", "没有可审阅的记录", startedAt, target, budget, turn);
        return { action: "fail", reason: "没有可审阅的记录" };
      }
      const coverage = input.projection.coverage;

      if (!validateConfig(cfg)) {
        restoreAttemptState();
        return await invalidConfigHookResult(cfg);
      }
      advisorCalled = true;
      result = await runAdvisor({
        st, phase: "同步交付审阅",
        target,
        cfg: effectiveCfg,
        systemPrompt: input.systemPrompt,
        prompt: input.projection.text,
        images: input.images,
        signal: lifecycle.signal,
      });
      budget = result.budget ?? null;
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);

      const rawOutcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
      let outcome = rawOutcome;
      if (wait.signal.aborted) outcome = wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
      else if (lifecycle.aborted()) outcome = lifecycle.outcome();
      settled = true;
      settledOutcome = outcome;
      if (wait.signal.aborted) {
        restoreAttemptState();
        await recordSyncFailure(st, "delivery", outcome, syncWaitAbortReason(outcome), startedAt, target, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (lifecycle.aborted()) {
        if (outcome === "timed_out") {
          // 模型调用阶段超时是技术失败：登记失败键，同答复同配置重遇直接 fail，不再发起第二次模型调用。
          markFailedAttempt();
          const reason = outcomeReasonText("timed_out", effectiveTimeoutMs);
          await recordSyncFailure(st, "delivery", "timed_out", reason, startedAt, target, budget, turn);
          return { action: "fail", reason: `顾问审阅未完成（timed_out）：${reason}` };
        }
        restoreAttemptState();
        const cancelledOutcome = outcome === "steered" ? "steered" : "cancelled";
        await recordSyncFailure(st, "delivery", cancelledOutcome, syncWaitAbortReason(cancelledOutcome), startedAt, target, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (!isAnsweredOutcome(outcome)) {
        const reason = failureText(outcome, result);
        markFailedAttempt();
        await recordSyncFailure(st, "delivery", outcome, reason, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（${outcome}）：${reason}` };
      }
      // 「处理过」与「明确无意见」分开记录：去重键只防重复调用，不代表通过。
      st.syncDeliveryHash = currentFailureKey();
      st.syncDeliveryFailedKey = null;
      st.syncDeliveryApproved = false;
      st.syncDeliveryRevisionRequested = false;

      st.stats.deliveries += 1;
      st.stats.lastAt = Date.now();
      if (outcome === "truncated") st.stats.truncated += 1;
      recordAdvisorCall("delivery", result, outcome, { persist: false });

      // 本次执行是否仍然有效：配置代际、轮次、授权未撤销、signal 未中止。返回前不再插入异步调用。
      const current = validateConfig(cfg) && st.turn === turn && !wait.signal.aborted && !lifecycle.aborted();
      const decision = decideDelivery({ message, result, outcome, coverage, current });
      structuredResult(st, "delivery", {
        outcome,
        elapsedMs: result.elapsedMs,
        model: result.model || targetModel(target),
        error: null,
        budget,
        decision,
      }, turn);

      if (outcome === "no_concerns") {
        st.stats.silent += 1;
        // 唯一签发点：全部条件成立才返回 reviewed/outcome；其余一律普通 pass。
        if (canApprove({ message, result, outcome, coverage, current })) {
          st.syncDeliveryApproved = true;
          return { action: "pass", reviewed: true, outcome: "no_concerns" };
        }
        if (cfg.debug) {
          await log(`hana-advisor-mode debug: ${tag} silent without receipt (${decision.reason || "unknown"})`);
        }
        return { action: "pass" };
      }

      st.stats.delivered += 1;
      if (hostRound === null) st.syncDeliveryRounds = round + 1;
      const fittedEntry = reviewEntry({
        customType: TRUSTED_DELIVERY_CUSTOM_TYPE,
        content: buildDeliveryText(result.text),
        phase,
        round,
        meta: { model: result.model, truncated: outcome === "truncated" },
      });
      if (!fittedEntry.ok) {
        // 条目收敛后仍不合法：不写无效条目，也不把返回意见当作宿主已采纳。
        markFailedAttempt();
        await recordSyncFailure(st, "delivery", "unknown", `顾问建议无法满足宿主条目限制（${fittedEntry.reason}）`, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（条目无效：${fittedEntry.reason}）` };
      }
      const entry = fittedEntry.entry;
      st.syncDeliveryRevisionRequested = true;
      if (cfg.debug) await log(`hana-advisor-mode debug: ${tag} revise round=${round} chars=${entry.content.length} bytes=${fittedEntry.bytes}`);
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      // 只能称「已请求修订」；无宿主确认不能称「已写入」。
      return { action: "revise", entries: [entry] };
    } catch (error) {
      if (controlStale(cfg)) return disabledResult();
      const reason = reasonOf(error);
      if (settled) {
        // 名额/状态已结算：不二次记账、不重复记调用；按已结算结局安全返回。
        const cancelFamily = settledOutcome === "cancelled" || settledOutcome === "steered";
        if (cancelFamily) return controlStale(cfg) ? disabledResult() : { action: "cancel" };
        return { action: "fail", reason: `顾问审阅未完成（${settledOutcome || "unknown"}）：${reason}` };
      }
      const called = advisorCalled;
      // 先看是否已中止/换轮：取消类结局优先于把异常当技术失败，避免取消路径异常误耗重试或误记失败键。
      const late = lateOutcomeOf();
      const caughtOutcome = late || (called ? "provider_error" : "unknown");
      const caughtReason = late ? outcomeReasonText(late, effectiveTimeoutMs) : reason;
      settled = true;
      settledOutcome = caughtOutcome;
      // 未预期异常发生在尝试中：不保留成功哈希；技术失败登记失败键，取消/打断恢复调用前状态。
      if (late === "cancelled" || late === "steered") restoreAttemptState();
      else st.syncDeliveryHash = previousSyncHash;
      if (!(late === "cancelled" || late === "steered")) {
        // 能算出答复/模型/分支就尽量登记失败键，重遇返回 fail 不冒充已审。
        st.syncDeliveryFailedKey = currentFailureKey();
      }
      await recordSyncFailure(st, "delivery", caughtOutcome, caughtReason, startedAt, target, budget, turn);
      if (late === "cancelled" || late === "steered") return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      return { action: "fail", reason: `顾问审阅未完成（${caughtOutcome}）：${caughtReason}` };
    } finally {
      wait.dispose();
      if (clearWaiting) await clearWaiting();
      untrack();
      lifecycle.dispose();
      if (st.deliveryOwner === deliveryOwner) st.deliveryReviewing = false;
      gate.release();
      void store.save();
    }
  }

  // ── 换轮归零：新一轮开始时计数清零、待发建议作废 ───────────────────
  // 宿主只在用户打开 app/hooks.agent-before-start 时才调用这个钩子。没打开时计数按整个会话累计，
  // 追加前的过期核对仍然拦得住上一轮的建议。
  async function handleBeforeStart(invocation) {
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const record = control.known(invocation.session) || await control.resolve(invocation.session);
    if (!record) return undefined;
    const key = record.key;
    // 换轮时取消该会话在途的顾问请求（避免旧轮请求继续消耗）；不触碰主模型回合。
    const cancelled = cancelSessionRequests(key, "steered");
    // 在任何 await 前推进轮次，取消回包的微任务不能抢先写入新轮最近结果。
    startTurn(state.for(key));
    // 新一轮开始：只清本会话的到点标记（startTurn 内）。全局 after-tools 句柄仍被其他会话用到时保留，
    // 不能因 B 换轮摘掉 A 还要用的句柄（摘除会 abort 在途回调）；确无会话再用才摘。
    if (nativeAfterToolsMode === "on-demand") void disarmNativeAfterToolsReviewerIfIdle();
    if (cancelled > 0) await log(`hana-advisor-mode: 新一轮开始，取消 ${cancelled} 个在途顾问请求`);
    void store.save();
    // 新一轮开始时把输入栏等待状态隐藏（上轮异常中断时也不会遗留「顾问审阅中」）。
    void setInputStatus({ sessionId, sessionPath }, null, false);
    // 每轮开始重读一次设置：到了这里应用设置表肯定已登记，切模式后的第一个新轮就能纠正。
    void reconcileAdvisorTool();
    void refreshToggle(invocation.session);
    return undefined;
  }

  // ── 宿主原生审阅通道（1.6.75+）：agent/review-after-tools 与 agent/review-before-delivery ──
  // 宿主在每一轮带工具结果的助手回合结束后调 after-tools，在无工具调用的最终答复前调 before-delivery。
  // 宿主负责等待、写审阅消息（hana.app.review）、要求修订与继续执行；本条只负责读载荷、调顾问、返回原生结果。
  async function handleNativeAfterTools(invocation) {
    if (syncChannel !== "native") return undefined;
    const normalized = nativeAfterToolsInvocation(invocation);
    nativeAfterToolsInFlight += 1;
    let out;
    try {
      out = normalized ? toNativeReviewResult(await handlePreRequest(normalized, { source: "native" }), "review") : undefined;
      // logger 缓慢也算在途：日志完毕才更新完成时刻并排摘除，中途别的会话换轮不能摘掉尚未返回的句柄。
      await log(`hana-advisor-mode: 原生审阅返回 word=${NATIVE_REVIEW_WORDS.review} revision=${invocation?.revision ?? "?"} action=${out?.action ?? "undefined"}`);
      return out;
    } finally {
      // 最外 finally 最后更新：此前仍在途；这里不再有 await，返回值之后才释放在途计数与摘除计时。
      nativeAfterToolsInFlight = Math.max(0, nativeAfterToolsInFlight - 1);
      nativeAfterToolsLastDoneAt = Date.now();
      if (nativeAfterToolsMode === "on-demand") scheduleNativeAfterToolsDisarm();
    }
  }

  async function handleNativeBeforeDelivery(invocation) {
    if (syncChannel !== "native") return undefined;
    const normalized = nativeBeforeDeliveryInvocation(invocation);
    if (!normalized) return undefined;
    const out = toNativeReviewResult(await handleBeforeDelivery(normalized, { source: "native" }), "delivery");
    await log(`hana-advisor-mode: 原生审阅返回 word=${NATIVE_REVIEW_WORDS.delivery} revision=${invocation?.revision ?? "?"} action=${out?.action ?? "undefined"}`);
    return out;
  }

  // ── 原生审阅的按需注册：平时不挂 reviewer，宿主就不会每步调一次并显示“已跳过审阅” ──
  // after-tools 只在 tools/post-execute 数到阅审阈值时临时挂上，回调返回后摘掉；
  // 句柄是全局的，所以摘除前要先看还有没有别的会话用到它（到点待派发或在途）。
  // before-delivery 跟着 periodic 保持注册。

  /** 仍有会话依赖原生 after-tools 句柄：回调在途 / 回调刚结束的摘除宽限 / 未过期的到点待派发（nativeReviewDue）。
   *  过期的到点标记在此随手清除，且只清过期的那一个；不会常驻挡着摘除。 */
  function nativeReviewHandleInUse(now = Date.now()) {
    if (nativeAfterToolsInFlight > 0) return true;
    if (nativeAfterToolsLastDoneAt > 0 && now - nativeAfterToolsLastDoneAt < NATIVE_REVIEW_DISARM_GRACE_MS) return true;
    let pending = false;
    for (const record of control.records()) {
      const st = state.peek(record.key);
      if (!st || st.nativeReviewDue !== true) continue;
      const armedAt = typeof st.nativeReviewDueAt === "number" ? st.nativeReviewDueAt : 0;
      if (armedAt > 0 && now - armedAt < NATIVE_REVIEW_DUE_TTL_MS) pending = true;
      else {
        st.nativeReviewDue = false;
        st.nativeReviewDueAt = 0;
      }
    }
    return pending;
  }

  /** 下一次可安全摘除的时刻（时间戳）：回调宽限结束与各会话未过期到点标记的到期时刻取早；没有需要等的返回 null。 */
  function nextNativeDisarmAt(now = Date.now()) {
    let at = null;
    if (nativeAfterToolsLastDoneAt > 0) {
      const graceEnd = nativeAfterToolsLastDoneAt + NATIVE_REVIEW_DISARM_GRACE_MS;
      if (graceEnd > now) at = graceEnd;
    }
    for (const record of control.records()) {
      const st = state.peek(record.key);
      if (!st || st.nativeReviewDue !== true) continue;
      const armedAt = typeof st.nativeReviewDueAt === "number" ? st.nativeReviewDueAt : 0;
      const expiresAt = armedAt > 0 ? armedAt + NATIVE_REVIEW_DUE_TTL_MS : now;
      if (expiresAt > now && (at === null || expiresAt < at)) at = expiresAt;
    }
    return at;
  }

  /** 按最早的到期时刻重排下一次有界清理（单次定时器，不轮询）；没有可等到期的就交给在途回调的 finally 重排。 */
  function scheduleNativeDisarmForPending() {
    if (nativeAfterToolsMode !== "on-demand") return;
    const now = Date.now();
    const at = nextNativeDisarmAt(now);
    if (at === null) return;
    if (nativeDisarmTimer) clearTimeout(nativeDisarmTimer);
    nativeDisarmTimer = setTimeout(() => {
      nativeDisarmTimer = null;
      void disarmNativeAfterToolsReviewerIfIdle();
    }, Math.max(1, at - now));
    nativeDisarmTimer.unref?.();
  }

  /** 只有没有会话再用时才摘除全局 after-tools 句柄；还有会话用到（含未过期的到点、刚返回的宽限）就按最早到期时刻重排清理。
   *  模式退出与配置变更走无条件摘除。 */
  async function disarmNativeAfterToolsReviewerIfIdle() {
    // 在途回调：它的 finally 会再调 scheduleNativeAfterToolsDisarm 重排。
    if (nativeAfterToolsInFlight > 0) return false;
    if (nativeReviewHandleInUse()) {
      scheduleNativeDisarmForPending();
      return false;
    }
    await disarmNativeAfterToolsReviewer();
    return true;
  }

  /** 原生 before-delivery 是否需要保持注册：periodic 自带交付前审阅。 */
  function nativeDeliveryWanted(cfg) {
    return syncChannel === "native" && cfg?.mode === "periodic";
  }

  /** 按配置挂上或摘掉原生 before-delivery reviewer；已有句柄幂等。 */
  async function ensureNativeDeliveryRegistration(cfg) {
    if (syncChannel !== "native") return;
    const wanted = nativeDeliveryWanted(cfg);
    if (wanted && !nativeDeliveryHandle) {
      try {
        nativeDeliveryHandle = await sdk.hooks.onDecision(NATIVE_REVIEW_WORDS.delivery, handleNativeBeforeDelivery, nativeSyncOptions);
      } catch (error) {
        nativeDeliveryHandle = null;
        await log(`hana-advisor-mode: 原生交付前审阅注册失败：${reasonOf(error)}`);
      }
    } else if (!wanted && nativeDeliveryHandle) {
      const handle = nativeDeliveryHandle;
      nativeDeliveryHandle = null;
      await disposeHookRegistration(handle);
    }
  }

  /** after-tools 按需挂上；已经挂着或正在挂时直接返回。 */
  async function armNativeAfterToolsReviewer() {
    if (syncChannel !== "native" || nativeAfterToolsMode === "none") return false;
    if (nativeAfterToolsHandle) return true;
    if (nativeAfterToolsArming) return nativeAfterToolsArming;
    nativeAfterToolsArming = (async () => {
      try {
        nativeAfterToolsHandle = await sdk.hooks.onDecision(NATIVE_REVIEW_WORDS.review, handleNativeAfterTools, nativeSyncOptions);
        // 按需模式兜底：到点标记有 15 分钟有效期，未过期的标记由 scheduleNativeDisarmForPending 按最早到期时刻排一次有界清理。
        return true;
      } catch (error) {
        nativeAfterToolsHandle = null;
        await log(`hana-advisor-mode: 原生工具后审阅按需注册失败：${reasonOf(error)}`);
        return false;
      } finally {
        nativeAfterToolsArming = null;
      }
    })();
    return nativeAfterToolsArming;
  }

  /** 摘掉原生 after-tools reviewer（已挂则释放，未挂则无操作）。 */
  async function disarmNativeAfterToolsReviewer() {
    if (nativeDisarmTimer) {
      clearTimeout(nativeDisarmTimer);
      nativeDisarmTimer = null;
    }
    const handle = nativeAfterToolsHandle;
    nativeAfterToolsHandle = null;
    if (handle) await disposeHookRegistration(handle);
  }

  /** 回调返回后延迟一拍再摘：让宿主先拿到本次结果并完成 w() 校验，再释放句柄（立即释放会 abort 在途回调的 signal）。
   *  其他会话仍到点待派发或在途时保留全局句柄，并按最早到期时刻重排有界清理。 */
  function scheduleNativeAfterToolsDisarm() {
    if (nativeAfterToolsMode !== "on-demand") return;
    scheduleNativeDisarmForPending();
  }

  /**
   * after-tools 注册策略：
   * - on-demand：定期同步审阅开着，且交付前审阅也开着（before-delivery 常驻，宿主会在每轮装入审阅守卫，
   *   按需挂上的 after-tools 才能在阈值处被调用），且 tools/post-execute 已授权用于计数；
   * - none：其余情况一律不注册 after-tools。原生 after-tools 没有静默常驻的方式：宿主只在本轮已装入审阅守卫时
   *   才会调它，而审阅守卫依赖轮次开始前已有 reviewer（即交付前审阅）；常驻注册时宿主会在每个工具结果边界调一次，
   *   回调返回 undefined 就显示一条「已跳过审阅」，所以没有守卫场景直接交给后台定期审阅，不注册。
   */
  function nativeAfterToolsStrategy(cfg) {
    if (cfg?.mode !== "periodic") return "none";
    // before-delivery 是轮次守卫：当前句柄真的挂上了（不只是启动探测时成功过）才能按需挂 after-tools。
    if (!nativeDeliveryWanted(cfg) || nativeDeliveryHandle === null) return "none";
    // 授权三态：只有明确已授权才按需注册；未确认（null）保守不挂，但不冒充 denied。
    if (postExecuteAvailable === true && nativePostExecAuthorized === true) return "on-demand";
    return "none";
  }

  /** 原生定期审阅为什么不启用（供运行时阶段原因与设置页说明）。
   *  tools/post-execute 同时驱动同步按需注册与后台定期计数：它缺失/未授权/未确认时不能把同步不可用说成「退回后台」。 */
  function nativeReviewBlockReason(cfg) {
    if (cfg?.mode !== "periodic") return null;
    if (postExecuteAvailable !== true) return "post-execute-unavailable";
    if (nativePostExecAuthorized === false) return "post-execute-not-authorized";
    if (nativePostExecAuthorized !== true) return "post-execute-unconfirmed";
    if (syncChannel === "native" && nativeDeliveryHandle === null) return "delivery-not-registered";
    return null;
  }

  /** 配置变更后核对原生注册：交付前 reviewer 跟着开关，after-tools 的策略跟着模式/开关切。 */
  async function syncNativeRegistrations(cfg) {
    if (syncChannel !== "native") return;
    await ensureNativeDeliveryRegistration(cfg);
    const next = nativeAfterToolsStrategy(cfg);
    const previous = nativeAfterToolsMode;
    if (next === previous) return;
    nativeAfterToolsMode = next;
    for (const record of control.records()) {
      const st = state.peek(record.key);
      if (!st) continue;
      st.nativeReviewDue = false;
      st.nativeReviewDueAt = 0;
    }
    if (next === "none") await disarmNativeAfterToolsReviewer();
    // on-demand：不预先注册，等 tools/post-execute 数到阈值再挂。
  }

  // 宿主组合里没有会话钩子服务时（例如隔离校验），注册会拒绝。
  // 这时只失去定期审阅和换轮归零，按需咨询和斜杠命令照常工作。
  try {
    await sdk.hooks.onDecision("tools/post-execute", handlePostExecute);
    postExecuteAvailable = true;
  } catch (error) {
    await log(`hana-advisor-mode: 定期审阅不可用（钩子注册失败）：${reasonOf(error)}`);
  }
  try {
    await sdk.hooks.onDecision("agent/before-start", handleBeforeStart);
  } catch (error) {
    await log(`hana-advisor-mode: 换轮归零不可用（钩子注册失败）：${reasonOf(error)}`);
  }
  try {
    await sdk.hooks.onDecision("messages/post-assistant", handlePostAssistant);
  } catch (error) {
    await log(`hana-advisor-mode: 交付前审阅不可用（钩子注册失败）：${reasonOf(error)}`);
  }
  // 同步审阅：先试宿主原生两个词（带注册选项）；任一项失败就回滚第一条，再试旧热补丁两个词。
  // 全部失败时 syncChannel 保持 none，运行时退回后台审阅。
  try {
    const first = await sdk.hooks.onDecision(NATIVE_REVIEW_WORDS.review, handleNativeAfterTools, nativeSyncOptions);
    let delivery = null;
    try {
      delivery = await sdk.hooks.onDecision(NATIVE_REVIEW_WORDS.delivery, handleNativeBeforeDelivery, nativeSyncOptions);
    } catch (error) {
      await disposeHookRegistration(first);
      throw error;
    }
    syncChannel = "native";
    syncOptions = nativeSyncOptions;
    // 探测完两个原生词可用后，after-tools 不预注册：只留 before-delivery 句柄，after-tools 由策略在阈值处按需挂。
    await disposeHookRegistration(first);
    nativeAfterToolsHandle = null;
    nativeDeliveryHandle = delivery;
    // 启动时探测 tools/post-execute 授权：已授权才能用 post-execute 计数驱动按需注册。
    // 保留三态：读到 always → true；读到 denied/not_asked → false；读不到 / 缺行 / 探测失败 → null（未确认）。
    try {
      const read = await readCapabilityRows();
      nativePostExecAuthorized = probeRow(read.rows, "app/hooks.tools-post-execute", read.reason).authorized;
    } catch {
      nativePostExecAuthorized = null;
    }
    nativeAfterToolsMode = "none";
    // 按当前配置对一次：交付前开则留 before-delivery；after-tools 只在能静默按需注册时启用。
    try {
      await syncNativeRegistrations(await config.read({ fresh: true }));
    } catch {
      // 初始配置读不到时保持现状，后续对账会纠正。
    }
  } catch (nativeError) {
    let legacyReady = false;
    try {
      const first = await sdk.hooks.onDecision(LEGACY_REVIEW_WORDS.review, handlePreRequest);
      try {
        await sdk.hooks.onDecision(LEGACY_REVIEW_WORDS.delivery, handleBeforeDelivery);
        legacyReady = true;
      } catch (error) {
        await disposeHookRegistration(first);
        throw error;
      }
    } catch (error) {
      await log(`hana-advisor-mode: 同步审阅钩子不可用（注册失败），同步审阅退回后台方式：${reasonOf(nativeError)} / ${reasonOf(error)}`);
    }
    if (legacyReady) {
      syncChannel = "legacy";
      await note(`hana-advisor-mode: 宿主不支持原生审阅词或注册失败（${reasonOf(nativeError)}），改用旧同步通道（需要热补丁）`);
    }
  }

  // ── 斜杠命令 ─────────────────────────────────────────────────────
  try {
    await sdk.commands.register({
      // 宿主会把命令名里的 - 归一成 _（SlashCommandRegistry 的 twe），菜单里只会显示下划线形式；这里直接写成下划线。
      name: "advisor_models",
      description: "列出可用的顾问模型（provider / id），复制进设置",
      handler: async () => {
        let models;
        try {
          models = await config.listModels();
        } catch (error) {
          return `读取模型目录失败：${reasonOf(error)}\n需要打开 设置 → 安全 → 应用能力 里的 app/models.infer。`;
        }
        if (!models.length) return "模型目录是空的。";
        const lines = models.map((model) => {
          const name = typeof model.name === "string" && model.name && model.name !== model.id ? `  （${model.name}）` : "";
          const current = model.isCurrent === true ? "  ← 当前" : "";
          const unavailable = isValidAdvisorProvider(model.provider) ? "" : "  （不可用，宿主不接受此供应商标识）";
          return `${model.provider} / ${model.id}${name}${current}${unavailable}`;
        });
        return ["请选择未标为不可用的模型，将 provider 和 id 原样填进 设置 → 顾问模式：", ...lines].join("\n");
      },
    });

    await sdk.commands.register({
      name: "advisor_stats",
      description: "查看顾问模式的运行统计",
      handler: async () => {
        const cfg = await config.read();
        const runtime = await resolveReviewRuntime(cfg);
        const rows = state.snapshot();
        // 命令只给一眼能看完的摘要；完整统计、费用与最近调用看卡片中心「顾问成本看板」或 /advisor_cost。
        // 斜杠命令输出在某些界面会把换行折成空格，所以摘要不依赖多行：一整段用分隔符隔开。
        const modeShort = cfg.mode === "ondemand" ? "按需咨询" : cfg.mode === "periodic" ? "定期审阅" : "关闭";
        const syncShort = cfg.mode !== "periodic"
          ? "关"
          : runtime.syncStatus === "active"
            ? "开"
            : runtime.syncStatus === "fallback"
              ? "退后台"
              : "未确认";
        const modelShort = `${cfg.advisorProvider || "未填"}/${cfg.advisorModel || "未填"}`;
        const head = `顾问模式 ${modeShort} ｜ 同步审阅 ${syncShort} ｜ 顾问 ${modelShort}`;
        if (!rows.length) return `${head} ｜ 还没有记录到任何会话`;
        const KINDS = [["review", "定期"], ["delivery", "交付"], ["consult", "咨询"]];
        // 只保非零计数（零值省略）：没有发生的事不占屏。
        const countersOf = (row) => {
          const s = row.stats || {};
          const pairs = [
            ["工具", row.toolCount], ["审阅", s.reviews], ["追加", s.injected], ["静默", s.silent],
            ["问诊", s.consults], ["交付", s.deliveries], ["回传", s.delivered], ["失败", s.errors],
            ["跳过", s.skipped], ["丢弃", s.dropped], ["待发", row.pending], ["轮次", s.turns],
            ["截断", s.truncated], ["超时", s.timeouts], ["取消", s.cancelled], ["重复", s.duplicates],
            ["未触发", s.notTriggered], ["预算告警", s.budgetWarnings], ["预算未知", s.budgetUnknown], ["未审提示", s.notices],
          ];
          return pairs.filter(([, n]) => Number(n) > 0).map(([label, n]) => `${label} ${n}`);
        };
        // 轮次（turns）只记「这个会话开过几轮」，不代表发生过审阅；有真实计数或最近结果才算活动会话。
        const hasActivity = (row) => countersOf(row).some((part) => !part.startsWith("轮次 ")) || KINDS.some(([kind]) => Boolean(row.lastResults?.[kind]));
        // 最近一次结果：只列有结果的种类，每类一个短标签；完整描述看成本看板。
        const lastBits = (row) => KINDS
          .filter(([kind]) => row.lastResults?.[kind])
          .map(([kind, label]) => `${label} ${describeResultCompact(row.lastResults[kind]) || outcomeLabel(row.lastResults[kind].outcome)}`);
        // 会话标签：从会话文件名前的时间戳取「MM-DD HH:MM」，取不到就用尾巴。
        const labelOf = (row) => {
          const tail = row.sessionKey.split(/[\\/]/).pop() || row.sessionKey;
          const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})/.exec(tail);
          return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : tail.length > 14 ? `${tail.slice(0, 14)}…` : tail;
        };
        const MAX_LISTED = 4;
        // 按最近活动时间倒序；同一时间保留 snapshot 的最近使用顺序。
        const recentFirst = rows
          .map((row, index) => ({ row, index, at: Number(row.stats?.lastAt) || 0 }))
          .sort((a, b) => b.at - a.at || b.index - a.index)
          .map((item) => item.row);
        const active = recentFirst.filter(hasActivity);
        const quiet = recentFirst.length - active.length;
        const listed = active.slice(0, MAX_LISTED);
        const omitted = active.length - listed.length;
        const intro = active.length
          ? `共 ${rows.length} 个会话：${active.length} 个有审阅记录${quiet > 0 ? `、${quiet} 个无` : ""}${omitted > 0 ? `（列最近 ${listed.length} 个）` : ""}`
          : `共 ${rows.length} 个会话，均无审阅记录`;
        const CIRCLED = ["①", "②", "③", "④"];
        const items = listed.map((row, index) => {
          const counters = countersOf(row);
          const last = lastBits(row);
          const parts = [labelOf(row), ...counters];
          if (last.length) parts.push(`最近 ${last.join("／")}`);
          return `${CIRCLED[index] || `${index + 1}.`} ${parts.join(" · ")}`;
        });
        const footer = "详情看卡片中心「顾问成本看板」或 /advisor_cost";
        return [head, intro, ...items, footer].join(" ｜ ");
      },
    });

    await sdk.commands.register({
      name: "advisor_cost",
      description: "查看顾问成本看板摘要，并刷新宿主用量账本",
      handler: async () => {
        await refreshLedger({ force: true });
        await publishCostSnapshot();
        const snapshot = buildCostSnapshot({ usage: usage.snapshot(), rows: state.snapshot(), ledger: ledgerState });
        return formatCostSummary(snapshot);
      },
    });
  } catch (error) {
    await log(`hana-advisor-mode: 斜杠命令不可用（注册失败）：${reasonOf(error)}`);
  }

  // 定时对账：设置变更没有任何推送，靠轮询把注册 / 注销对到当前介入方式；顺手按 TTL 刷新成本看板的账本。
  // 单轮先做一次 fresh 配置读取，全轮共享；只有全局配置语义变化或会话自身代际变化时才刷新输入栏开关，
  // 不对全部历史会话每 5 秒无差别发起 sessions.context / config.getAll / config.get / inputStatus.set。
  let lastToggleGlobalCfg = null;
  const toolTimer = setInterval(() => {
    void (async () => {
      try {
        const cfg = await reconcileAdvisorTool();
        await refreshLedger();
        const globalChanged = cfg !== lastToggleGlobalCfg;
        lastToggleGlobalCfg = cfg;
        const ticket = control.ticket();
        for (const record of control.records()) {
          if (!globalChanged && toggleSynced.get(record) === record.generation) continue;
          void refreshToggle({ sessionId: record.id, sessionPath: record.sessionPath }, ticket, cfg);
        }
      } catch (error) {
        await log(`hana-advisor-mode: 定时对账失败：${reasonOf(error)}`);
      }
    })();
  }, TOOL_SYNC_INTERVAL_MS);
  toolTimer.unref?.();

  // 输入栏状态空闲时隐藏：新会话 / 下一轮开始时在 before-start 里隐藏（以及每次等待结束后）；
  // 没来得及隐藏的会话显示清单里的静态文案「顾问待命」。
  await sdk.logger.info("hana-advisor-mode loaded");
});
