// 每会话状态：轮次、工具执行次数、审阅在途锁、待随工具结果追加的建议、统计。
// 只放内存：App 进程崩溃后宿主会重启，丢了只影响计数相位和待发建议，不影响正确性。

function createSession() {
  return {
    turn: 0,
    toolCount: 0,
    reviewing: false,
    notified: false,
    pendingAdvice: null,
    stats: { turns: 0, reviews: 0, injected: 0, silent: 0, errors: 0, skipped: 0, dropped: 0, consults: 0, lastAt: null },
  };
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
    }));
  }

  return { for: forSession, snapshot, size: () => sessions.size };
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
