// 送审结论（纯函数，不依赖 SDK）：记录交付审阅走到了哪一步，供统计与展示使用。
//
// 口径：通过（approved）表示「顾问对本次完整送审的终稿文本明确返回无意见」。
// 它不保证事实正确，不代表工具执行、附件实物或全部历史已被核验，也不证明模型实际阅读程度。
// 任何不确定（静默口径宽松、覆盖不足、证据缺失、取消、换轮、配置失效）都不记为通过，
// 由宿主按「未审阅/未确认」处理，统计里标为未确认。

/** 结论状态：只有 approved 记为审阅通过（证据完整且顾问明确无意见）。 */
export const DECISION_STATUSES = Object.freeze({
  APPROVED: "approved",
  REVISION_REQUESTED: "revision_requested",
  INCOMPLETE: "incomplete",
  FAILED: "failed",
  SKIPPED: "skipped",
  CANCELLED: "cancelled",
});

export const DECISION_STATUS_LABELS = Object.freeze({
  approved: "审阅通过",
  revision_requested: "已请求修订",
  incomplete: "未确认（覆盖或证据不足）",
  failed: "未确认（审阅失败）",
  skipped: "未确认（未送审）",
  cancelled: "未确认（已取消）",
});

/** 结论原因：可展示的短原因码，不含正文。 */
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

export function decisionStatusLabel(status) {
  return DECISION_STATUS_LABELS[status] || (typeof status === "string" && status ? status : "历史未记录");
}

export function decisionReasonLabel(reason) {
  return DECISION_REASON_LABELS[reason] || (typeof reason === "string" && reason ? reason : "历史未记录");
}

/** 覆盖摘要：只留可核对的布尔与原因码，不存正文。 */
export function coverageSummaryOf(coverage) {
  if (!coverage || typeof coverage !== "object") return null;
  const finalAnswer = coverage.finalAnswer && typeof coverage.finalAnswer === "object" ? coverage.finalAnswer : null;
  const requestEvidence = coverage.requestEvidence && typeof coverage.requestEvidence === "object" ? coverage.requestEvidence : null;
  return {
    finalAnswerMatched: finalAnswer ? finalAnswer.matched === true : null,
    finalAnswerComplete: finalAnswer ? finalAnswer.complete === true : null,
    finalAnswerReason: finalAnswer && typeof finalAnswer.reason === "string" ? finalAnswer.reason : null,
    requestComplete: typeof coverage.requestComplete === "boolean" ? coverage.requestComplete : null,
    // 紧凑请求证据：新记录用 requestEvaluated 标识本字段由新逻辑评估，旧 summary 缺这两个字段，不被当成新评估。
    requestEvaluated: requestEvidence !== null,
    requestEvidenceReason: requestEvidence && typeof requestEvidence.reason === "string" && requestEvidence.reason ? requestEvidence.reason : null,
    evidenceIncomplete: coverage.evidenceIncomplete === true,
    messages: Number.isFinite(coverage.messages) ? coverage.messages : null,
    kept: Number.isFinite(coverage.kept) ? coverage.kept : null,
    dropped: Number.isFinite(coverage.dropped) ? coverage.dropped : null,
    truncated: coverage.truncated === true,
  };
}

/**
 * 送审结论：记录本次交付审阅走到了哪一步，供统计与展示使用。
 * 不含任何正文；不作为授权或去重证据。
 */
export function buildDecision({ status = DECISION_STATUSES.SKIPPED, reason = null, coverage = null, at = Date.now() } = {}) {
  const known = Object.values(DECISION_STATUSES).includes(status) ? status : DECISION_STATUSES.SKIPPED;
  return {
    status: known,
    reason: typeof reason === "string" && reason ? reason : null,
    coverage: coverageSummaryOf(coverage),
    at: typeof at === "number" && Number.isFinite(at) ? at : Date.now(),
  };
}

/** 精确无意见：整段正文去首尾空白后必须恰好等于 NO_CONCERNS，标点、解释、空白变体都不算。 */
export function isExactNoConcerns(text) {
  return String(text ?? "").trim() === "NO_CONCERNS";
}

/** 模型正常完成的停止原因；未识别的完成原因不自动通过。 */
export function isCompletedStopReason(stopReason) {
  return stopReason === "stop";
}

/**
 * 审阅通过（统计结论）的唯一判定点。
 * 全部条件同时成立才返回 true：
 * - current：本次执行身份、会话轮次、配置版本、授权未被撤销、signal 未中止的联合检查；
 * - message：待审终稿本身正常结束（stopReason === "stop"）；
 * - result.started：顾问模型确实发起了调用；result.outcome / result.stopReason：顾问正常完成；
 * - outcome === "no_concerns" 且正文精确等于 NO_CONCERNS；
 * - coverage.finalAnswer.complete：终稿在本次送审材料里完整；coverage.requestComplete：用户请求完整；
 * - coverage.evidenceIncomplete === false：图片/附件证据不缺。
 * 任何一项不成立都返回 false，统计记为未确认，宿主侧不冒充通过。
 */
export function canApprove({ message, result, outcome, coverage, current } = {}) {
  return current === true &&
    message?.stopReason === "stop" &&
    result?.started === true &&
    result.outcome === "advice" &&
    isCompletedStopReason(result.stopReason) &&
    outcome === "no_concerns" &&
    isExactNoConcerns(result.text) &&
    coverage?.finalAnswer?.matched === true &&
    coverage?.finalAnswer?.complete === true &&
    coverage.requestComplete === true &&
    coverage.evidenceIncomplete === false;
}

/**
 * 未达到「审阅通过」时的原因码（按优先级）：给统计与展示用，不改变返回动作。
 * approved 时返回 null。
 */
export function approvalBlockReason({ message, result, outcome, coverage, current } = {}) {
  if (current !== true) return "execution_not_current";
  if (message?.stopReason !== "stop") return "model_not_completed";
  if (result?.started !== true) return "model_not_started";
  // 截断的回复不能当通过证明：截断建议只能作为带截断标识的意见。
  if (outcome === "truncated" || result.outcome === "truncated") return "advisor_truncated";
  if (result.outcome !== "advice") return "review_failed";
  if (!isCompletedStopReason(result.stopReason)) return "model_not_completed";
  if (outcome !== "no_concerns") return "advisor_advice";
  if (!isExactNoConcerns(result.text)) return "silent_but_not_exact";
  if (!coverage || typeof coverage !== "object") return "coverage_unknown";
  if (coverage.finalAnswer?.matched !== true) return "coverage_unknown";
  if (coverage.finalAnswer?.complete !== true) return "final_answer_incomplete";
  // 只有明确 false 才说请求不完整；null/undefined 是未核实，旧记录同样保守不记为通过。
  if (coverage.requestComplete !== true) return coverage.requestComplete === false ? "request_incomplete" : "request_unverified";
  // 与 canApprove 对称：证据字段必须明确为 false；true 说证据不足，缺失或非布尔说覆盖未知。
  if (coverage.evidenceIncomplete !== false) {
    return coverage.evidenceIncomplete === true ? "evidence_incomplete" : "coverage_unknown";
  }
  return null;
}

/**
 * 交付审阅的结论状态：把 outcome 与通过判定收敛成一个 status + reason。
 * canApprove 为真才是 approved；否则按实际走到的那一步归类。
 */
export function decideDelivery({ message, result, outcome, coverage, current, skipped = null, cancelled = false } = {}) {
  if (cancelled) return buildDecision({ status: DECISION_STATUSES.CANCELLED, reason: "review_cancelled", coverage });
  if (skipped) return buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: skipped, coverage });
  if (canApprove({ message, result, outcome, coverage, current })) {
    return buildDecision({ status: DECISION_STATUSES.APPROVED, reason: "explicit_no_concerns", coverage });
  }
  const reason = approvalBlockReason({ message, result, outcome, coverage, current });
  if (outcome === "no_concerns" || outcome === "truncated") {
    return buildDecision({ status: DECISION_STATUSES.INCOMPLETE, reason, coverage });
  }
  if (reason === "advisor_advice") return buildDecision({ status: DECISION_STATUSES.REVISION_REQUESTED, reason, coverage });
  return buildDecision({ status: DECISION_STATUSES.FAILED, reason, coverage });
}

/** 展示用一行：只说结论，不说「已写入」这类需要宿主确认的话。 */
export function describeDecision(decision) {
  if (!decision || typeof decision !== "object" || typeof decision.status !== "string") return "历史未记录";
  const head = decisionStatusLabel(decision.status);
  const detail = decisionReasonLabel(decision.reason);
  return detail && detail !== "历史未记录" ? `${head}（${detail}）` : head;
}

/** 一行短标签：给 /advisor_stats 的紧凑列表用；详细信息看卡片中心。 */
export const DECISION_SHORT_LABELS = Object.freeze({
  approved: "已通过",
  revision_requested: "已请求修订",
  incomplete: "未确认",
  failed: "未确认",
  skipped: "未送审",
  cancelled: "已取消",
});

export const DECISION_SHORT_REASON_LABELS = Object.freeze({
  explicit_no_concerns: "",
  advisor_advice: "有建议",
  silent_but_not_exact: "静默不精确",
  advisor_truncated: "回复截断",
  final_answer_incomplete: "终稿不完整",
  request_incomplete: "请求不完整",
  request_unverified: "请求未核实",
  evidence_incomplete: "图片证据不足",
  coverage_unknown: "覆盖未知",
  model_not_completed: "模型未正常结束",
  model_not_started: "模型未发起",
  execution_not_current: "执行已失效",
  unchanged_after_revision: "修订后原样",
  duplicate_answer: "同文重复",
  policy_skipped: "策略跳过",
  review_failed: "调用失败",
  review_cancelled: "",
  max_rounds: "达到上限",
  insufficient_budget: "预算不足",
  stale_request: "用户发了新消息",
  session_busy: "会话忙",
  previous_failure: "上次未完成",
  already_reviewed: "已处理过",
  legacy_reviewed: "旧存档已审",
  max_reviews: "达到次数上限",
  retry_backoff: "失败退避中",
  no_new_steps: "无新步骤",
});

export function describeDecisionShort(decision) {
  if (!decision || typeof decision !== "object" || typeof decision.status !== "string" || !decision.status) return null;
  const head = DECISION_SHORT_LABELS[decision.status] || decision.status;
  const detail = DECISION_SHORT_REASON_LABELS[decision.reason] || "";
  return detail ? `${head}（${detail}）` : head;
}

/** 统计列表里的结局短标签（未完成时用）。 */
const OUTCOME_SHORT_LABELS = Object.freeze({
  timed_out: "超时",
  model_unavailable: "模型不可用",
  context_overflow: "上下文超限",
  provider_error: "提供方错误",
  unknown: "未知失败",
  truncated: "已截断",
  advice: "有建议",
  no_concerns: "无意见",
});

/**
 * 一条 structuredResult 记录的紧凑显示文本，给 /advisor_stats 用。
 * 有送审结论时按结论说（失败时用 outcome 区分是超时还是模型不可用），
 * 没有结论时返回 null，由调用方用结局标签。
 */
export function describeResultCompact(item) {
  if (!item || typeof item !== "object") return null;
  const status = typeof item.decisionStatus === "string" ? item.decisionStatus : "";
  if (!status) return null;
  if (status === "approved") return "已通过";
  if (status === "revision_requested") return "已请求修订";
  if (status === "cancelled") return "已取消";
  if (status === "failed") return `未确认（${OUTCOME_SHORT_LABELS[item.outcome] || "调用失败"}）`;
  if (status === "incomplete") {
    const detail = DECISION_SHORT_REASON_LABELS[item.decisionReason] || OUTCOME_SHORT_LABELS[item.outcome] || "证据不足";
    return `未确认（${detail}）`;
  }
  if (status === "skipped") {
    const detail = DECISION_SHORT_REASON_LABELS[item.decisionReason] || "";
    return detail ? `未送审（${detail}）` : "未送审";
  }
  return status;
}
