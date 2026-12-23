// UI 卡片与成本看板共用的标签与结局汇总（单一来源，避免多份字典和统计口径漂移）。
// 文案与 lib/cost.js / lib/review-policy.js / lib/review-decision.js 保持一致，测试校验两边一致。

export const OUTCOME_LABELS = Object.freeze({
  ok: "已返回",
  advice: "有建议",
  truncated: "已截断",
  silent: "静默",
  no_concerns: "无意见",
  timed_out: "超时",
  cancelled: "已取消",
  steered: "被打断",
  model_unavailable: "模型不可用",
  context_overflow: "上下文超限",
  provider_error: "提供方错误",
  unknown: "未知结局",
  error: "失败",
  pending: "进行中",
  skipped_duplicate: "重复跳过",
  retry_exhausted: "重试已达上限",
  not_triggered: "未触发",
});

export const DECISION_LABELS = Object.freeze({
  approved: "已签发通过回执",
  revision_requested: "已请求修订",
  incomplete: "未确认（覆盖或证据不足）",
  failed: "未确认（审阅失败）",
  skipped: "未确认（未送审）",
  cancelled: "未确认（已取消）",
});

export const DECISION_REASON_LABELS = Object.freeze({
  explicit_no_concerns: "顾问明确返回无意见",
  advisor_advice: "顾问提出实质建议",
  silent_but_not_exact: "顾问静默但不是精确的 NO_CONCERNS",
  advisor_truncated: "顾问回复被输出上限截断",
  final_answer_incomplete: "待审终稿未完整送审",
  request_incomplete: "当前用户请求未完整送审",
  request_unverified: "当前用户请求完整性未核实",
  evidence_incomplete: "图片或附件证据不足",
  coverage_unknown: "无法确认送审覆盖范围",
  model_not_completed: "顾问模型未正常完成",
  model_not_started: "顾问模型未真正发起",
  execution_not_current: "本次执行身份已失效",
  unchanged_after_revision: "要求修订后原样返回",
  duplicate_answer: "同一答复已处理过",
  policy_skipped: "策略跳过，未调用顾问",
  review_failed: "顾问调用失败",
  review_cancelled: "顾问调用已取消",
  max_rounds: "已达到修订轮次上限",
  insufficient_budget: "剩余预算不足最低调用预算",
  stale_request: "审阅期间用户发了新消息",
  session_busy: "会话不空闲，交付前建议没有送出",
  previous_failure: "同答复上次审阅未完成，本轮不重复调用",
  already_reviewed: "同一答复已处理过",
  legacy_reviewed: "旧存档已审过该用户消息范围",
  max_reviews: "已达到每个请求的审阅次数上限",
  retry_backoff: "同对象失败重试仍在退避间隔内",
  no_new_steps: "没有新的实质工具步骤",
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
  stale_request: "审阅期间用户发了新消息",
  session_busy: "会话不空闲，交付前建议没有送出",
  previous_failure: "同答复上次审阅未完成，本轮不重复调用",
});

export const RESULT_STATUS_LABELS = Object.freeze({
  completed: "已完成",
  incomplete: "未完成",
  cancelled: "已取消",
  skipped: "已跳过",
});

const SKIPPED_OUTCOMES = new Set(["skipped_duplicate", "retry_exhausted", "not_triggered"]);

function countOf(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * 尝试结局摘要（与 lib/cost.js 的 summarizeOutcomes 同一口径）：
 * { total, returned, silent, truncated, answered, timedOut, failed, cancelled, skipped }
 * 已返回 answered = returned（有建议）+ silent（静默/无意见）+ truncated（截断）；未知结局计入失败。
 */
export function summarizeOutcomes(attempts) {
  const byOutcome = attempts?.byOutcome && typeof attempts.byOutcome === "object" ? attempts.byOutcome : {};
  let returned = 0;
  let silent = 0;
  let truncated = 0;
  let timedOut = 0;
  let failed = 0;
  let cancelled = 0;
  let skipped = 0;
  for (const [key, value] of Object.entries(byOutcome)) {
    const count = countOf(value);
    if (!count) continue;
    if (key === "ok" || key === "advice") returned += count;
    else if (key === "silent" || key === "no_concerns") silent += count;
    else if (key === "truncated") truncated += count;
    else if (key === "timed_out") timedOut += count;
    else if (key === "cancelled" || key === "steered") cancelled += count;
    else if (SKIPPED_OUTCOMES.has(key)) skipped += count;
    else failed += count;
  }
  const total = countOf(attempts?.total);
  return { total, returned, silent, truncated, answered: returned + silent + truncated, timedOut, failed, cancelled, skipped };
}

/** 结局摘要文字片段：已返回 N（有建议 a / 静默 b / 截断 c）· 超时 …；format 用于把数字变成展示文本。 */
export function outcomeSummaryParts(summary, format = (n) => String(n)) {
  const answered = [];
  if (summary.returned) answered.push(`有建议 ${format(summary.returned)}`);
  if (summary.silent) answered.push(`静默 ${format(summary.silent)}`);
  if (summary.truncated) answered.push(`截断 ${format(summary.truncated)}`);
  const parts = [answered.length ? `已返回 ${format(summary.answered)}（${answered.join(" / ")}）` : `已返回 ${format(summary.answered)}`];
  if (summary.timedOut) parts.push(`超时 ${format(summary.timedOut)}`);
  if (summary.failed) parts.push(`失败 ${format(summary.failed)}`);
  if (summary.cancelled) parts.push(`取消/打断 ${format(summary.cancelled)}`);
  if (summary.skipped) parts.push(`策略跳过 ${format(summary.skipped)}`);
  return parts;
}
