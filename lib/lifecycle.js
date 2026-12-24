// 统一请求生命周期（纯函数，不依赖 SDK）：模型解析、读会话与顾问调用共用一个总时限与一组取消信号。
// 从 index.js 拆出，便于独立单测（见 tests/lifecycle.test.mjs）。
import { pathKeyOf } from "./session-control.js";

/** 中止/失败结局的可读原因（超时带总时限毫秒数，与 askAdvisor 同一文案口径）。 */
export function outcomeReasonText(outcome, deadlineMs) {
  if (outcome === "timed_out") return `顾问超时（${deadlineMs} 毫秒）`;
  if (outcome === "steered") return "顾问请求被用户新消息打断";
  if (outcome === "cancelled") return "顾问请求被取消";
  return "顾问调用失败";
}

/** 中止信号对应的结局：timed_out / steered / cancelled。 */
export function abortOutcomeOf(signal) {
  const reason = signal?.reason;
  if (reason && typeof reason === "object" && typeof reason.outcome === "string") {
    if (reason.outcome === "timed_out" || reason.outcome === "steered" || reason.outcome === "cancelled") return reason.outcome;
  }
  if (reason === "steered") return "steered";
  return "cancelled";
}

/**
 * 统一请求生命周期：
 * - 总时限到点 → abort reason {outcome:"timed_out"}；外部信号 → 沿用其 outcome（steered/cancelled）。
 * - guard() 等待一步；中止先到就返回 {aborted:true, outcome}，迟到结果被丢弃；未中止时返回 {value} 或 {error}。
 * - controller 可登记到 activeRequests，供新一轮开始 / 关闭模式时取消整个请求。
 * 按需咨询把宿主注入的 context.signal 经 createWaitControl 合并进来；旧宿主没有该字段时仍靠总时限、轮次取消与提交前校验。
 */
export function createLifecycle({ deadlineMs, signals = [] } = {}) {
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

export const WAITING_POLL_MS = 1000;
/** 前 5 秒每秒查一次插话，之后放慢到每 2.5 秒：减少长咨询期间的 sessions.context 轮询。 */
export const WAITING_SLOW_POLL_MS = 2500;
export const WAITING_FAST_WINDOW_MS = 5000;

/**
 * 等待控制（从 index.js 拆出）：宿主 signal（停止/停用/撤权）会中止等待；等待期间查会话，
 * 有排队消息（用户插话）就以 steered 中止等待，迟到的顾问结果不落盘。
 * 轮询节奏：等待开始后的 fastWindowMs 内每 pollIntervalMs 查一次，之后放慢到 slowPollMs。
 */
export function createWaitControl({
  sdk,
  invocation = null,
  sessionRef = null,
  pollIntervalMs = WAITING_POLL_MS,
  slowPollMs = WAITING_SLOW_POLL_MS,
  fastWindowMs = WAITING_FAST_WINDOW_MS,
  meter = null,
} = {}) {
  const controller = new AbortController();
  const hostSignal = invocation?.signal;
  let disposed = false;
  const onHostAbort = () => {
    if (!controller.signal.aborted) controller.abort({ outcome: abortOutcomeOf(hostSignal) });
  };
  if (hostSignal) {
    if (hostSignal.aborted) onHostAbort();
    else hostSignal.addEventListener("abort", onHostAbort, { once: true });
  }
  let timer = null;
  if (sessionRef?.sessionId || sessionRef?.sessionPath) {
    const waitStartedAt = Date.now();
    const pollOnce = async () => {
      if (disposed || controller.signal.aborted) return false;
      try {
        meter?.hit("sessions.context");
        const status = await sdk.sessions.context({
          ...(sessionRef.sessionPath ? { sessionPath: sessionRef.sessionPath } : { sessionId: sessionRef.sessionId }),
          scope: "all",
        });
        if (disposed) return false;
        const queued = typeof status?.pendingMessageCount === "number" && status.pendingMessageCount > 0;
        if (queued && !controller.signal.aborted) controller.abort({ outcome: "steered" });
      } catch {
        // 查询失败按没有插话处理，继续等顾问。
      }
      return !disposed && !controller.signal.aborted;
    };
    const schedule = () => {
      if (disposed || controller.signal.aborted) return;
      const inFastWindow = Date.now() - waitStartedAt < fastWindowMs;
      const delay = inFastWindow ? pollIntervalMs : Math.max(pollIntervalMs, slowPollMs);
      timer = setTimeout(() => {
        timer = null;
        void pollOnce().then((keepGoing) => {
          if (keepGoing && !disposed && !controller.signal.aborted) schedule();
        });
      }, delay);
      timer.unref?.();
    };
    schedule();
  }
  return {
    controller,
    signal: controller.signal,
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      hostSignal?.removeEventListener?.("abort", onHostAbort);
    },
  };
}

/**
 * 在途顾问请求登记表（从 index.js 拆出）：按会话键保存请求级 AbortController。
 * 换轮或关闭设置时按会话/全部取消；outcome 写入 AbortSignal.reason，供 askAdvisor 归一结局。
 */
export function createRequestTracker() {
  const activeRequests = new Map();
  // 配置读取完成前的请求尚未确认会话键：只按调用方给出的原始 sessionId / sessionPath 精确匹配取消，不猜归属、不建状态。
  const pendingRequests = new Set();
  /** 登记一条在途请求，返回注销函数；会话键为空时不登记。 */
  function track(sessionKey, controller) {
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
  /** 配置读取前暂存取消监听：按原始会话引用匹配换轮/关闭取消。 */
  function trackPending(session, controller) {
    if (!controller) return () => {};
    const sessionId = typeof session?.sessionId === "string" && session.sessionId ? session.sessionId : null;
    const pathKey = pathKeyOf(session?.sessionPath);
    if (!sessionId && !pathKey) return () => {};
    const entry = { sessionId, pathKey, controller };
    pendingRequests.add(entry);
    return () => { pendingRequests.delete(entry); };
  }
  /** 按原始会话引用取消配置读取前的待确认请求，返回取消数量。 */
  function cancelPending(session, outcome = "steered") {
    const sessionId = typeof session?.sessionId === "string" && session.sessionId ? session.sessionId : null;
    const pathKey = pathKeyOf(session?.sessionPath);
    if (!sessionId && !pathKey) return 0;
    let count = 0;
    for (const entry of [...pendingRequests]) {
      const matched = (sessionId && entry.sessionId === sessionId) || (pathKey && entry.pathKey === pathKey);
      if (!matched || entry.controller.signal.aborted) continue;
      entry.controller.abort({ outcome });
      count += 1;
    }
    return count;
  }
  /** 取消某会话的全部在途请求，返回取消数量。 */
  function cancelSession(sessionKey, outcome = "steered") {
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
  /** 取消全部在途请求（设置切到关闭时调用）。 */
  function cancelAll(outcome = "cancelled") {
    let count = 0;
    for (const key of [...activeRequests.keys()]) count += cancelSession(key, outcome);
    for (const entry of [...pendingRequests]) {
      if (entry.controller.signal.aborted) continue;
      entry.controller.abort({ outcome });
      count += 1;
    }
    return count;
  }
  return {
    track,
    trackPending,
    cancelSession,
    cancelPending,
    cancelAll,
    size: () => [...activeRequests.values()].reduce((sum, set) => sum + set.size, 0),
    pendingSize: () => pendingRequests.size,
  };
}
