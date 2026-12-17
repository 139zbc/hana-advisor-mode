// 每会话状态：轮次、工具执行次数、审阅在途锁、待随工具结果追加的建议、统计、顾问用量。
// 内存里是工作副本；turn / toolCount / notified / stats / advisorUsage 由 lib/stats-store.js 落进 sdk.storage.global，
// App 进程重启后恢复。reviewing 与 pendingAdvice 是一次在途审阅的临时状态，不持久化。

import { addToBucket, addUnknownUsageToBucket, emptyUsageBucket, normalizeAdvisorUsage, restoreUsageBucket } from "./cost.js";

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
    lastAt: null,
  };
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
    syncDeliveryRequestKey: null,
    syncBudgetNotified: null,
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
  const stats = raw.stats && typeof raw.stats === "object" ? raw.stats : {};
  for (const field of STAT_COUNTERS) state.stats[field] = count(stats[field]);
  state.stats.lastAt = typeof stats.lastAt === "number" && Number.isFinite(stats.lastAt) ? stats.lastAt : null;
  state.advisorUsage = restoreUsageBucket(raw.advisorUsage);
  return { key, state };
}

/** 记一次已返回的顾问调用到会话的顾问用量桶（token 与耗时）；用量未知时只记调用与耗时。 */
export function recordSessionAdvisorUsage(state, usage, elapsedMs, options = {}) {
  if (!state) return;
  if (options.unknown === true || !usage) {
    addUnknownUsageToBucket(state.advisorUsage, elapsedMs);
    return;
  }
  addToBucket(state.advisorUsage, normalizeAdvisorUsage(usage, elapsedMs));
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
  state.syncDeliveryRequestKey = null;
  state.syncBudgetNotified = null;
}

export function createSessionState({ maxSessions = 200 } = {}) {
  const sessions = new Map();

  /** 取（或新建）一个会话状态，并把它挪到最近使用的位置。 */
  function forSession(sessionId) {
    let state = sessions.get(sessionId);
    if (state) {
      sessions.delete(sessionId);
      sessions.set(sessionId, state);
      return state;
    }
    state = createSession();
    sessions.set(sessionId, state);
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    return state;
  }

  function snapshot() {
    return [...sessions.entries()].map(([sessionId, state]) => ({
      sessionId,
      toolCount: state.toolCount,
      pending: state.pendingAdvice ? 1 : 0,
      reviewing: state.reviewing,
      stats: { ...state.stats },
      advisorUsage: { ...state.advisorUsage },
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

  return { for: forSession, snapshot, size: () => sessions.size, serialize, hydrate };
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
