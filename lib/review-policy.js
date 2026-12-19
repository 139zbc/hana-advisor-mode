// 审阅策略：token 软预算与同一上下文去重（纯函数，不依赖 SDK 与会话读取）。
// 预算只告警、不跳过任何审阅（含人工按需咨询）；token 与货币成本分开，货币账本归 cost.js。
// 去重按「轮次 + 类型 + 送审上下文哈希」：同一上下文成功最多 1 次；技术失败允许有界重试 1 次（总尝试 2）；
// 取消/被打断不缓存为通过，也不消耗技术失败重试次数。

import crypto from "node:crypto";
import { escapeQuotedText } from "./quote-escape.js";

export const DEFAULT_TURN_TOKEN_BUDGET = 100000;
export const DEFAULT_SESSION_TOKEN_BUDGET = 1000000;
/** 同一上下文最多尝试次数：首次 + 技术失败后至多 1 次重试。 */
export const MAX_ATTEMPTS_PER_CONTEXT = 2;
/** 每会话保留的去重条目上限（按时间淘汰最旧的）。 */
export const POLICY_LEDGER_MAX_ENTRIES = 24;

/** 唯一正常的过审结局：有建议 / 有建议但截断 / 明确无意见。 */
export const NORMAL_REVIEW_OUTCOMES = Object.freeze(["advice", "no_concerns", "truncated"]);
const NORMAL = new Set(NORMAL_REVIEW_OUTCOMES);
/** 取消与被打断：预期行为，不算失败，也不缓存为通过。 */
export const CANCELLED_OUTCOMES = Object.freeze(["cancelled", "steered"]);
const CANCELLED = new Set(CANCELLED_OUTCOMES);
/** 策略跳过（没有调用顾问模型）：重复跳过 / 重试已达上限 / 未触发。 */
export const POLICY_SKIP_OUTCOMES = Object.freeze(["skipped_duplicate", "retry_exhausted", "not_triggered"]);
const POLICY_SKIP = new Set(POLICY_SKIP_OUTCOMES);

export const RESULT_STATUSES = Object.freeze({
  COMPLETED: "completed",
  INCOMPLETE: "incomplete",
  CANCELLED: "cancelled",
  SKIPPED: "skipped",
});

export const RESULT_STATUS_LABELS = Object.freeze({
  completed: "已完成",
  incomplete: "未完成",
  cancelled: "已取消",
  skipped: "已跳过",
});

export const OUTCOME_LABELS = Object.freeze({
  advice: "有建议",
  truncated: "已截断（有建议）",
  no_concerns: "无意见",
  timed_out: "超时",
  cancelled: "已取消",
  steered: "被新消息打断",
  model_unavailable: "模型不可用",
  context_overflow: "上下文超限",
  provider_error: "提供方错误",
  unknown: "未知失败",
  skipped_duplicate: "重复跳过",
  retry_exhausted: "重试已达上限",
  not_triggered: "未触发",
});

export const SKIP_REASON_LABELS = Object.freeze({
  already_reviewed: "相同上下文在本轮已经审阅过",
  in_flight: "相同上下文在本轮正在审阅中",
  retry_exhausted: "相同上下文在本轮已连续两次技术失败，不再重复调用",
  max_reviews: "已达到每个请求的审阅次数上限",
  no_new_steps: "没有新的实质工具步骤",
  retry_backoff: "同对象失败重试仍在退避间隔内",
  legacy_reviewed: "旧存档已审过该用户消息范围",
  max_rounds: "已达到修订轮次上限",
  prior_incomplete: "相同上下文上次审阅未完成（不冒充已审）",
});

export function isNormalReviewOutcome(outcome) {
  return NORMAL.has(outcome);
}

export function isCancelledReviewOutcome(outcome) {
  return CANCELLED.has(outcome);
}

export function isPolicySkipOutcome(outcome) {
  return POLICY_SKIP.has(outcome);
}

/** 结局归一成结果状态：completed / incomplete / cancelled / skipped。 */
export function resultStatusOf(outcome) {
  if (NORMAL.has(outcome)) return RESULT_STATUSES.COMPLETED;
  if (CANCELLED.has(outcome)) return RESULT_STATUSES.CANCELLED;
  if (POLICY_SKIP.has(outcome)) return RESULT_STATUSES.SKIPPED;
  return RESULT_STATUSES.INCOMPLETE;
}

export function outcomeLabel(outcome) {
  return OUTCOME_LABELS[outcome] || (typeof outcome === "string" && outcome ? outcome : "未知");
}

export function skipReasonLabel(reason) {
  return SKIP_REASON_LABELS[reason] || (typeof reason === "string" && reason ? reason : "策略跳过");
}

/** 给统计/状态直接展示的一行结构化结果。 */
export function describeStructuredResult(result) {
  if (!result || typeof result !== "object") return "—";
  const status = RESULT_STATUS_LABELS[result.status] || result.status || "未知";
  const outcome = outcomeLabel(result.outcome);
  const detail = typeof result.error === "string" && result.error ? result.error : result.status === RESULT_STATUSES.SKIPPED ? skipReasonLabel(result.reason) : "";
  return detail ? `${status}：${outcome}（${detail}）` : `${status}：${outcome}`;
}

/** 构造并保存用的结构化结果对象（kind=consult/review/delivery）。
 *  decision 三字段是「送审结论」，与 outcome（模型结果）分开展示；旧记录缺值时为 null。 */
export function buildStructuredResult({
  kind = "review",
  outcome = "unknown",
  at = Date.now(),
  elapsedMs = 0,
  model = "",
  error = null,
  reason = null,
  budget = null,
  decision = null,
} = {}) {
  const ms = typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.round(elapsedMs) : 0;
  const atMs = typeof at === "number" && Number.isFinite(at) ? at : Date.now();
  const source = decision && typeof decision === "object" ? decision : null;
  return {
    kind,
    outcome: typeof outcome === "string" && outcome ? outcome : "unknown",
    status: resultStatusOf(outcome),
    at: atMs,
    elapsedMs: ms,
    model: typeof model === "string" ? model : "",
    error: typeof error === "string" && error ? error : null,
    reason: typeof reason === "string" && reason ? reason : null,
    budget: budget && typeof budget === "object" ? budget : null,
    decisionStatus: typeof source?.status === "string" && source.status ? source.status : null,
    decisionReason: typeof source?.reason === "string" && source.reason ? source.reason : null,
    coverageSummary: source?.coverage && typeof source.coverage === "object" ? source.coverage : null,
  };
}

/**
 * 送审上下文指纹：系统提示、投影正文、附带图片字节，以及顾问模型与思考档次。
 * 同一上下文换模型/档次重审会得到不同的 key；kind 与轮次单独进 key，不混进哈希。
 */
export function fingerprintRequest({ systemPrompt, prompt, images, model, thinkingLevel } = {}) {
  const hash = crypto.createHash("sha256");
  hash.update(String(systemPrompt ?? ""));
  hash.update("\u0000");
  hash.update(String(prompt ?? ""));
  hash.update("\u0000");
  for (const image of Array.isArray(images) ? images : []) {
    if (!image || typeof image !== "object") continue;
    hash.update(String(image.mimeType ?? ""));
    hash.update("\u0000");
    hash.update(String(image.data ?? ""));
    hash.update("\u0000");
  }
  hash.update("\u0000");
  hash.update(String(model ?? ""));
  hash.update("\u0000");
  hash.update(String(thinkingLevel ?? ""));
  return hash.digest("hex");
}

export function reviewKey(kind, contextHash) {
  return `${typeof kind === "string" && kind ? kind : "review"}:${String(contextHash ?? "")}`;
}

export function createPolicyLedger(turn = null) {
  return { turn: typeof turn === "number" && Number.isFinite(turn) ? Math.floor(turn) : null, entries: {} };
}

/** 取当前轮次的去重台账；轮次变了就清空（按轮去重）。 */
function ledgerForTurn(ledger, turn) {
  const normalized = ledger && typeof ledger === "object" && ledger.entries && typeof ledger.entries === "object" ? ledger : createPolicyLedger(turn);
  const targetTurn = typeof turn === "number" && Number.isFinite(turn) ? Math.floor(turn) : 0;
  if (normalized.turn !== targetTurn) {
    normalized.turn = targetTurn;
    normalized.entries = {};
  }
  return normalized;
}

function pruneEntries(entries) {
  const keys = Object.keys(entries);
  if (keys.length <= POLICY_LEDGER_MAX_ENTRIES) return;
  keys.sort((a, b) => (entries[a]?.at || 0) - (entries[b]?.at || 0));
  while (keys.length > POLICY_LEDGER_MAX_ENTRIES) {
    const oldest = keys.shift();
    if (oldest !== undefined) delete entries[oldest];
  }
}

/**
 * 发起一次送审前问策略：允许则占用一个 pending 尝试名额，不允许则给出 skipped_duplicate / retry_exhausted。
 * 返回 { allowed, outcome, reason, key, claim, attempt, entry }；outcome 在 allowed 时是 "attempt" / "retry"。
 * claim 是本次尝试唯一的身份凭据：结算/释放必须原样带回，只认这个 pending，不按 key 误动重入或并发的新 pending。
 */
export function decideReviewAttempt(ledger, { turn = 0, kind = "review", contextHash = "", now = Date.now() } = {}) {
  const target = ledgerForTurn(ledger, turn);
  const key = reviewKey(kind, contextHash);
  const existing = target.entries[key] || null;
  const targetTurn = target.turn;
  const denied = { allowed: false, key, claim: null, turn: targetTurn, kind, contextHash };
  if (existing && existing.status === "success") {
    return { ...denied, outcome: "skipped_duplicate", reason: "already_reviewed", entry: { ...existing } };
  }
  if (existing && existing.status === "pending") {
    return { ...denied, outcome: "skipped_duplicate", reason: "in_flight", entry: { ...existing } };
  }
  if (existing && existing.status === "failed" && (existing.attempts || 0) >= MAX_ATTEMPTS_PER_CONTEXT) {
    return { ...denied, outcome: "retry_exhausted", reason: "retry_exhausted", entry: { ...existing } };
  }
  const retry = Boolean(existing && existing.status === "failed");
  const attempts = (retry ? existing.attempts || 0 : 0) + 1;
  const claim = `claim:${crypto.randomUUID()}`;
  target.entries[key] = {
    status: "pending",
    attempts,
    outcome: null,
    error: null,
    at: typeof now === "number" && Number.isFinite(now) ? now : Date.now(),
    claim,
  };
  pruneEntries(target.entries);
  return {
    allowed: true,
    outcome: retry ? "retry" : "attempt",
    reason: retry ? "retry_once" : "first_attempt",
    attempt: attempts,
    key,
    claim,
    turn: targetTurn,
    kind,
    contextHash,
    entry: { ...target.entries[key] },
  };
}

/**
 * 结算一次已开始的送审（唯一结算点）：
 * - 正常结局（advice/no_concerns/truncated）→ success，本轮同上下文不再重复审；
 * - 取消/被打断 → 退回发起前状态，不缓存为通过，也不消耗技术失败重试次数；
 * - 其他技术失败 → failed，保留已用尝试次数（满 2 次后不再自动重试）。
 * 必须带回本次 decideReviewAttempt 给出的 claim；旧轮、旧台账、已被释放/结算的条目，
 * 或同 key 重入后新占用的 pending（claim 不同）一律不结算（settled:false），避免误释放其他并发名额。
 */
export function settleReviewAttempt(ledger, { turn = 0, kind = "review", contextHash = "", claim = "", outcome = "unknown", error = null, now = Date.now() } = {}) {
  const key = reviewKey(kind, contextHash);
  const targetTurn = typeof turn === "number" && Number.isFinite(turn) ? Math.floor(turn) : 0;
  // 旧轮/旧台账的迟到结算不能重置或回退已经进入新轮的新台账：直接忽略。
  if (!ledger || typeof ledger !== "object" || !ledger.entries || typeof ledger.entries !== "object") {
    return { settled: false, status: "stale", key, entry: null };
  }
  if (ledger.turn !== targetTurn) {
    return { settled: false, status: "stale", key, entry: null };
  }
  const entry = ledger.entries[key];
  if (!entry || entry.status !== "pending") {
    return { settled: false, status: "not_pending", key, entry: entry ? { ...entry } : null };
  }
  if (typeof claim !== "string" || !claim || entry.claim !== claim) {
    return { settled: false, status: "claim_mismatch", key, entry: { ...entry } };
  }
  const at = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  if (isNormalReviewOutcome(outcome)) {
    entry.status = "success";
    entry.outcome = outcome;
    entry.error = null;
    entry.at = at;
    delete entry.claim;
    return { settled: true, status: "success", key, entry: { ...entry } };
  }
  if (isCancelledReviewOutcome(outcome)) {
    entry.attempts = Math.max(0, (entry.attempts || 1) - 1);
    if (entry.attempts <= 0) {
      delete ledger.entries[key];
      return { settled: true, status: "released", key, entry: null };
    }
    entry.status = "failed";
    entry.outcome = "cancelled";
    entry.error = typeof error === "string" && error ? error : null;
    entry.at = at;
    delete entry.claim;
    return { settled: true, status: "released", key, entry: { ...entry } };
  }
  entry.status = "failed";
  entry.outcome = typeof outcome === "string" && outcome ? outcome : "unknown";
  entry.error = typeof error === "string" && error ? error : null;
  entry.at = at;
  delete entry.claim;
  return { settled: true, status: "failed", key, entry: { ...entry } };
}

/** 发起后没有真正调用模型（配置失效、早退等）：按取消退回，不消耗尝试次数；同样只认本次 claim。 */
export function releaseReviewAttempt(ledger, { turn = 0, kind = "review", contextHash = "", claim = "", error = null, now = Date.now() } = {}) {
  return settleReviewAttempt(ledger, { turn, kind, contextHash, claim, outcome: "cancelled", error, now });
}

/** 把存储里读回来的台账收敛成可用形状：在途 pending 跨重启按失败（已用尝试次数保留，旧 claim 作废）。 */
export function restorePolicyLedger(raw, turn = 0) {
  const targetTurn = typeof turn === "number" && Number.isFinite(turn) ? Math.floor(turn) : 0;
  const ledger = createPolicyLedger(targetTurn);
  if (!raw || typeof raw !== "object") return ledger;
  const rawTurn = typeof raw.turn === "number" && Number.isFinite(raw.turn) ? Math.floor(raw.turn) : null;
  if (rawTurn !== targetTurn) return ledger;
  const entries = raw.entries && typeof raw.entries === "object" ? raw.entries : {};
  for (const [key, value] of Object.entries(entries)) {
    if (!value || typeof value !== "object") continue;
    if (typeof key !== "string" || !key) continue;
    const status = value.status === "success" ? "success" : value.status === "pending" ? "failed" : value.status === "failed" ? "failed" : null;
    if (!status) continue;
    const attempts = typeof value.attempts === "number" && Number.isFinite(value.attempts) && value.attempts > 0 ? Math.floor(value.attempts) : 1;
    ledger.entries[key] = {
      status,
      attempts: Math.min(MAX_ATTEMPTS_PER_CONTEXT, attempts),
      outcome: typeof value.outcome === "string" && value.outcome ? value.outcome : status === "success" ? "unknown" : null,
      error: typeof value.error === "string" && value.error ? value.error : null,
      at: typeof value.at === "number" && Number.isFinite(value.at) && value.at > 0 ? Math.floor(value.at) : 0,
    };
  }
  pruneEntries(ledger.entries);
  return ledger;
}

/** 预算数值：非负有限数；0 表示禁用；非法值退回 fallback。 */
export function normalizeTokenBudget(value, fallback = 0) {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed <= 0) return 0;
  return Math.min(1_000_000_000, Math.floor(parsed));
}

function formatCount(value) {
  const n = typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * token 软预算（单轮 + 会话，互相独立；0 禁用）。
 * status：
 * - disabled：两个预算都禁用；
 * - warning：任一启用范围已知 token 已达到/超过预算（软告警，不跳过审阅）；
 * - unknown：没有超预算，但启用范围内有调用未返回 usage，不能当 0 或通过；
 * - ok：启用范围内 token 在预算内且没有未知用量。
 */
export function evaluateTokenBudget({
  turnTokens = 0,
  turnUnknownCalls = 0,
  sessionTokens = 0,
  sessionUnknownCalls = 0,
  turnBudgetUnknownCalls = 0,
  sessionBudgetUnknownCalls = 0,
  turnBudget = DEFAULT_TURN_TOKEN_BUDGET,
  sessionBudget = DEFAULT_SESSION_TOKEN_BUDGET,
} = {}) {
  const makeScope = (tokens, unknownCalls, budgetUnknownCalls, budget) => {
    const limit = normalizeTokenBudget(budget, 0);
    const used = typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
    const successUnknown = typeof unknownCalls === "number" && Number.isFinite(unknownCalls) && unknownCalls > 0 ? Math.round(unknownCalls) : 0;
    const attemptUnknown =
      typeof budgetUnknownCalls === "number" && Number.isFinite(budgetUnknownCalls) && budgetUnknownCalls > 0 ? Math.round(budgetUnknownCalls) : 0;
    const unknown = successUnknown + attemptUnknown;
    return {
      enabled: limit > 0,
      budget: limit,
      tokens: used,
      unknownCalls: unknown,
      successUnknownCalls: successUnknown,
      budgetUnknownCalls: attemptUnknown,
      exceeded: limit > 0 && used >= limit,
      known: unknown === 0,
    };
  };
  const turn = makeScope(turnTokens, turnUnknownCalls, turnBudgetUnknownCalls, turnBudget);
  const session = makeScope(sessionTokens, sessionUnknownCalls, sessionBudgetUnknownCalls, sessionBudget);
  const reasons = [];
  if (turn.exceeded) reasons.push("turn-token-budget-exceeded");
  if (session.exceeded) reasons.push("session-token-budget-exceeded");
  const exceeded = turn.exceeded || session.exceeded;
  const unknown = (turn.enabled && turn.unknownCalls > 0) || (session.enabled && session.unknownCalls > 0);
  if (unknown) reasons.push("usage-unknown");
  let status;
  if (!turn.enabled && !session.enabled) status = "disabled";
  else if (exceeded) status = "warning";
  else if (unknown) status = "unknown";
  else status = "ok";
  return { status, warning: status === "warning", exceeded, unknown, turn, session, reasons };
}

export function describeTokenBudget(budget) {
  if (!budget || typeof budget !== "object" || budget.status === "disabled") return "token 软预算：已禁用（0）";
  const parts = [];
  if (budget.turn?.enabled) {
    parts.push(`单轮 ${formatCount(budget.turn.tokens)} / ${formatCount(budget.turn.budget)}${budget.turn.exceeded ? "（已超出）" : ""}`);
  }
  if (budget.session?.enabled) {
    parts.push(`会话 ${formatCount(budget.session.tokens)} / ${formatCount(budget.session.budget)}${budget.session.exceeded ? "（已超出）" : ""}`);
  }
  const unknown = Boolean((budget.turn?.enabled && budget.turn?.unknownCalls > 0) || (budget.session?.enabled && budget.session?.unknownCalls > 0));
  const head = budget.status === "warning" ? "token 软预算告警" : budget.status === "unknown" ? "token 预算用量未知" : "token 软预算";
  if (unknown) {
    const scope = budget.session?.enabled && budget.session.unknownCalls ? budget.session : budget.turn;
    const label = scope === budget.session ? "本会话" : "本轮";
    if (budget.currentUsageKnown === true) parts.push("本次用量已记录");
    if (budget.currentUsageKnown === false) parts.push("本次未返回用量");
    parts.push(`${label}累计有 ${scope.unknownCalls} 次用量缺失，以上仅含已知用量`);
    if (!budget.exceeded) parts.push("不能确认仍在预算内");
  }
  return `${head}：${parts.join("；")}`;
}

/**
 * 后台自动巡检失败后回传给主模型的未审提示（安全情况：只说明未完成，不冒充顾问意见，不注入取消/打断）。
 */
export function buildUnreviewedNotice({ outcome, error } = {}) {
  const label = outcomeLabel(outcome);
  const detail = typeof error === "string" && error ? `：${escapeQuotedText(error)}` : "";
  return `[顾问审阅未完成｜自动巡检]\n\n上一次自动巡检未完成（${label}${detail}）。这段内容未经顾问审阅，不要视为顾问已确认或已通过；如有需要请自行复核或继续对话。`;
}
