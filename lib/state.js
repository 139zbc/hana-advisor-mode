// 每会话状态：轮次、工具执行次数、审阅在途锁、待随工具结果追加的建议、统计、顾问用量。
// 内存里是工作副本；turn / toolCount / notified / stats / advisorUsage 由 lib/stats-store.js 落进 sdk.storage.global，
// App 进程重启后恢复。reviewing 与 pendingAdvice 是一次在途审阅的临时状态，不持久化。

import { addToBucket, addUnknownUsageToBucket, emptyUsageBucket, markUnknownUsageAttempt, normalizeAdvisorUsage, restoreUsageBucket } from "./cost.js";
import { restorePolicyLedger } from "./review-policy.js";

export const STATE_VERSION = 1;

const STAT_COUNTERS = [
  "turns",
  "reviews",
  "injected",
  "silent",
  "errors",
  "skipped",
  "dropped",
  "consults",
  "deliveries",
  "delivered",
  "truncated",
  "timeouts",
  "cancelled",
  "duplicates",
  "notTriggered",
  "budgetWarnings",
  "budgetUnknown",
  "notices",
];

function createStats() {
  return {
    turns: 0,
    reviews: 0,
    injected: 0,
    silent: 0,
    errors: 0,
    skipped: 0,
    dropped: 0,
    consults: 0,
    deliveries: 0,
    delivered: 0,
    truncated: 0,
    timeouts: 0,
    cancelled: 0,
    duplicates: 0,
    notTriggered: 0,
    budgetWarnings: 0,
    budgetUnknown: 0,
    notices: 0,
    lastAt: null,
  };
}

const RESULT_KINDS = ["consult", "review", "delivery"];

function emptyLastResults() {
  return { consult: null, review: null, delivery: null };
}

function restoreLastResult(raw) {
  if (!raw || typeof raw !== "object") return null;
  const outcome = optionalText(raw.outcome);
  if (!outcome) return null;
  const status = ["completed", "incomplete", "cancelled", "skipped"].includes(raw.status) ? raw.status : null;
  if (!status) return null;
  const budget = raw.budget && typeof raw.budget === "object" ? raw.budget : null;
  const coverageSummary = raw.coverageSummary && typeof raw.coverageSummary === "object" ? raw.coverageSummary : null;
  return {
    kind: RESULT_KINDS.includes(raw.kind) ? raw.kind : "review",
    outcome,
    status,
    at: typeof raw.at === "number" && Number.isFinite(raw.at) && raw.at > 0 ? Math.floor(raw.at) : 0,
    elapsedMs: count(raw.elapsedMs),
    model: optionalText(raw.model) || "",
    error: optionalText(raw.error),
    reason: optionalText(raw.reason),
    budget,
    // 送审结论：旧记录缺值时为 null，展示为「历史未记录」。
    decisionStatus: optionalText(raw.decisionStatus),
    decisionReason: optionalText(raw.decisionReason),
    coverageSummary,
  };
}

function restoreLastResults(raw) {
  const result = emptyLastResults();
  if (!raw || typeof raw !== "object") return result;
  for (const kind of RESULT_KINDS) result[kind] = restoreLastResult(raw[kind]);
  return result;
}

function createDeliveryState() {
  return {
    requestKey: null,
    reviews: 0,
    lastToolSteps: -1,
    lastObjectKey: null,
    lastAttemptKey: null,
    lastAttemptAt: 0,
    lastOutcome: null,
    lastProgressKey: null,
    /** 当前对象的连续技术失败次数（有效审阅配额 d.reviews 之外的独立重试计数）。 */
    failureAttempts: 0,
  };
}

function createSession() {
  return {
    turn: 0,
    toolCount: 0,
    reviewing: false,
    notified: false,
    pendingAdvice: null,
    deliveryReviewing: false,
    deliveryUserCount: null,
    delivery: createDeliveryState(),
    /** Early 同步交付修订：宿主没给 round 时的本地计数与上一份已审答复的哈希（不持久化）。 */
    syncDeliveryRounds: 0,
    syncDeliveryHash: null,
    /** 上一次处理这份答复时是否真的签发过通过回执（与 syncDeliveryHash 分开：处理过 ≠ 明确无意见）。 */
    syncDeliveryApproved: false,
    /** 上一次处理这份答复时是否要求过修订（原样返回时据此标 unchanged_after_revision）。 */
    syncDeliveryRevisionRequested: false,
    /** 同步交付同上下文（答复哈希+请求证据+有效模型/档次）技术失败过的键：重遇时返回 fail（未审），不冒充已审。 */
    syncDeliveryFailedKey: null,
    syncDeliveryRequestKey: null,
    syncBudgetNotified: null,
    /** 当前轮次的顾问用量（token 软预算用，换轮归零；advisorUsage 是会话累计）。 */
    turnUsage: emptyUsageBucket(),
    /** 同一上下文去重台账（轮次 + 类型 + 上下文哈希）。 */
    policy: { turn: 0, entries: {} },
    /** 每种审阅最近一次结构化结果（含失败/取消/策略跳过），统计与看板可见。 */
    lastResults: emptyLastResults(),
    /** 后台自动巡检失败后待回传主模型的未审提示（一次性，不持久化；取消/打断不设置）。 */
    pendingNotice: null,
    /** 原生审计按需注册标记：tools/post-execute 计数到阈值后置位，等宿主调用 after-tools 时消费。 */
    nativeReviewDue: false,
    /** 到点标记的置位时刻（毫秒）：过期未消费则作废，不再挡住全局 after-tools 句柄摘除。不持久化。 */
    nativeReviewDueAt: 0,
    stats: createStats(),
    advisorUsage: emptyUsageBucket(),
  };
}

/** 存储里读回来的计数：只认非负有限数，其他一律当 0。 */
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function optionalText(value) {
  return typeof value === "string" && value ? value : null;
}

function restoreDelivery(raw) {
  const delivery = createDeliveryState();
  if (!raw || typeof raw !== "object") return delivery;
  delivery.requestKey = optionalText(raw.requestKey);
  delivery.reviews = count(raw.reviews);
  delivery.lastToolSteps =
    typeof raw.lastToolSteps === "number" && Number.isFinite(raw.lastToolSteps) && raw.lastToolSteps >= -1
      ? Math.floor(raw.lastToolSteps)
      : -1;
  delivery.lastObjectKey = optionalText(raw.lastObjectKey);
  delivery.lastAttemptKey = optionalText(raw.lastAttemptKey);
  delivery.lastAttemptAt = typeof raw.lastAttemptAt === "number" && Number.isFinite(raw.lastAttemptAt) && raw.lastAttemptAt > 0 ? Math.floor(raw.lastAttemptAt) : 0;
  delivery.lastOutcome = optionalText(raw.lastOutcome);
  delivery.lastProgressKey = optionalText(raw.lastProgressKey);
  delivery.failureAttempts = count(raw.failureAttempts);
  return delivery;
}

function restoreSession(raw) {
  if (!raw || typeof raw !== "object") return null;
  const key = typeof raw.key === "string" && raw.key ? raw.key : null;
  if (!key) return null;
  const state = createSession();
  state.turn = count(raw.turn);
  state.toolCount = count(raw.toolCount);
  state.notified = raw.notified === true;
  state.deliveryUserCount =
    typeof raw.deliveryUserCount === "number" && Number.isFinite(raw.deliveryUserCount) && raw.deliveryUserCount >= 0
      ? Math.floor(raw.deliveryUserCount)
      : null;
  state.delivery = restoreDelivery(raw.delivery);
  state.turnUsage = restoreUsageBucket(raw.turnUsage);
  state.policy = restorePolicyLedger(raw.policy, state.turn);
  state.lastResults = restoreLastResults(raw.lastResults);
  const stats = raw.stats && typeof raw.stats === "object" ? raw.stats : {};
  for (const field of STAT_COUNTERS) state.stats[field] = count(stats[field]);
  state.stats.lastAt = typeof stats.lastAt === "number" && Number.isFinite(stats.lastAt) ? stats.lastAt : null;
  state.advisorUsage = restoreUsageBucket(raw.advisorUsage);
  return { key, state };
}

/** 记一次已返回的顾问调用到会话的顾问用量桶（token 与耗时）；用量未知时只记调用与耗时。
 *  会话累计（advisorUsage）用于跨轮预算；当前轮（turnUsage）换轮归零。 */
export function recordSessionAdvisorUsage(state, usage, elapsedMs, options = {}) {
  if (!state) return;
  if (!state.turnUsage) state.turnUsage = emptyUsageBucket();
  if (options.unknown === true || !usage) {
    addUnknownUsageToBucket(state.advisorUsage, elapsedMs);
    addUnknownUsageToBucket(state.turnUsage, elapsedMs);
    return;
  }
  const measured = normalizeAdvisorUsage(usage, elapsedMs);
  addToBucket(state.advisorUsage, measured);
  addToBucket(state.turnUsage, measured);
}

/** 实际调用顾问模型但失败（无 usage）：会话与当前轮的预算用量都标为未知，不当作 0。 */
export function markSessionAdvisorUsageUnknown(state, elapsedMs) {
  if (!state) return;
  if (!state.turnUsage) state.turnUsage = emptyUsageBucket();
  markUnknownUsageAttempt(state.advisorUsage, elapsedMs);
  markUnknownUsageAttempt(state.turnUsage, elapsedMs);
}

/** 新用户请求：清空该请求的交付审阅计数与对象标识。 */
export function resetDeliveryRequest(state, requestKey) {
  state.delivery = { ...createDeliveryState(), requestKey };
}

/**
 * 新一轮开始：工具执行次数归零，待发建议作废并记一次丢弃，首次提示重新生效。
 * turn 每次加一，在途的审阅用它认领自己那一轮：审完发现 turn 变了就作废。
 */
export function startTurn(state) {
  state.turn += 1;
  state.toolCount = 0;
  state.notified = false;
  if (state.pendingAdvice) {
    state.pendingAdvice = null;
    state.stats.dropped += 1;
  }
  state.stats.turns += 1;
  state.syncDeliveryRounds = 0;
  state.syncDeliveryHash = null;
  state.syncDeliveryApproved = false;
  state.syncDeliveryRevisionRequested = false;
  state.syncDeliveryFailedKey = null;
  state.syncDeliveryRequestKey = null;
  state.syncBudgetNotified = null;
  state.turnUsage = emptyUsageBucket();
  state.policy = { turn: state.turn, entries: {} };
  // 上一轮的未审提示不注入新一轮（取消/迟到结果同样不注入）。
  state.pendingNotice = null;
  state.nativeReviewDue = false;
  state.nativeReviewDueAt = 0;
}

export function createSessionState({ maxSessions = 200 } = {}) {
  const sessions = new Map();

  /** 取（或新建）一个会话状态，并把它挪到最近使用的位置。 */
  function forSession(sessionKey) {
    let state = sessions.get(sessionKey);
    if (state) {
      sessions.delete(sessionKey);
      sessions.set(sessionKey, state);
      return state;
    }
    state = createSession();
    sessions.set(sessionKey, state);
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    return state;
  }

  /** 只读查看：不新建、不刷新 LRU；供遍历/检查/清理逻辑使用。 */
  function peek(sessionKey) {
    return sessions.get(sessionKey) ?? null;
  }

  /** 只读查找第一个满足条件的会话键（不克隆 snapshot）。 */
  function findKey(predicate) {
    for (const key of sessions.keys()) {
      try {
        if (predicate(key)) return key;
      } catch {
        return null;
      }
    }
    return null;
  }

  function snapshot() {
    return [...sessions.entries()].map(([sessionKey, state]) => ({
      sessionKey,
      toolCount: state.toolCount,
      pending: state.pendingAdvice ? 1 : 0,
      reviewing: state.reviewing,
      lastResults: { ...state.lastResults },
      stats: { ...state.stats },
      advisorUsage: { ...state.advisorUsage },
      turnUsage: { ...state.turnUsage },
    }));
  }

  /** 要落盘的形状：按最近使用顺序（最旧的在前），只含可恢复的字段。 */
  function serialize() {
    return {
      version: STATE_VERSION,
      savedAt: Date.now(),
      sessions: [...sessions.entries()].map(([key, state]) => ({
        key,
        turn: state.turn,
        toolCount: state.toolCount,
        notified: state.notified,
        deliveryUserCount: state.deliveryUserCount,
        delivery: { ...state.delivery },
        stats: { ...state.stats },
        advisorUsage: { ...state.advisorUsage },
        turnUsage: { ...state.turnUsage },
        policy: { turn: state.policy?.turn ?? null, entries: Object.fromEntries(Object.entries(state.policy?.entries || {}).map(([key, entry]) => [key, { ...entry }])) },
        lastResults: Object.fromEntries(RESULT_KINDS.map((kind) => [kind, state.lastResults?.[kind] ? { ...state.lastResults[kind] } : null])),
      })),
    };
  }

  /**
   * 恢复 serialize() 写出的数据。格式不认识返回 null；否则返回恢复后内存里的会话数。
   * 坏记录跳过；已在内存的同名记录被覆盖；超过上限时从最旧的开始丢。
   */
  function hydrate(payload) {
    if (!payload || typeof payload !== "object" || payload.version !== STATE_VERSION || !Array.isArray(payload.sessions)) {
      return null;
    }
    for (const item of payload.sessions) {
      const entry = restoreSession(item);
      if (!entry) continue;
      sessions.delete(entry.key);
      sessions.set(entry.key, entry.state);
    }
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    return sessions.size;
  }

  return { for: forSession, peek, findKey, snapshot, size: () => sessions.size, serialize, hydrate };
}

/** 全局并发闸：单 App 最多 8 个并发模型请求，留两格给按需咨询。 */
export function createConcurrencyGate(limit = 6) {
  let active = 0;
  return {
    tryAcquire() {
      if (active >= limit) return false;
      active += 1;
      return true;
    },
    release() {
      active = Math.max(0, active - 1);
    },
    active: () => active,
  };
}
