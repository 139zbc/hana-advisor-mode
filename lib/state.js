// 每会话状态：步数、待重放建议、并发锁、统计。
// 只放内存：App 进程崩溃后宿主会重启，丢了只影响步数相位和重放，不影响正确性。

function createSession() {
  return {
    step: 0,
    pending: null,
    inFlight: false,
    notified: false,
    shapeLogged: false,
    injectedAtStep: null,
    userCount: null,
    lastLength: null,
    stats: { turns: 0, reviews: 0, injected: 0, silent: 0, replays: 0, errors: 0, skipped: 0, consults: 0, lastAt: null },
  };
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
      step: state.step,
      pending: state.pending ? state.pending.remaining : 0,
      stats: { ...state.stats },
    }));
  }

  return { for: forSession, snapshot, size: () => sessions.size };
}

/** pre-step 消息里的 user 消息条数；主模型自己注入的顾问建议是 custom 角色，不计入。 */
export function userMessageCount(messages) {
  let count = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === "user") count += 1;
  }
  return count;
}

/**
 * 换轮信号（不申请 agent/before-start 授权的替代方案）：
 * user 消息条数变了，或者上下文变短了（压缩、切换分支），都视为新的一轮。
 * 新一轮把步数归零并清掉待重放建议。
 */
export function detectNewTurn(state, { userCount, length }) {
  const changed = state.userCount !== null && (userCount !== state.userCount || length < state.lastLength);
  state.userCount = userCount;
  state.lastLength = length;
  if (changed) {
    state.step = 0;
    state.pending = null;
    state.notified = false;
    state.stats.turns += 1;
  }
  return changed;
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
