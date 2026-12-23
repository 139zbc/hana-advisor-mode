// 轻量 RPC 计数（诊断用）：统计顾问模式对宿主的 SDK 调用次数，
// 用于观测「5 秒定时对账是否还会对历史会话发起 RPC 风暴」与「无图按需咨询读几次 entries」。
// 只在 cfg.debug 时输出摘要日志；不开 debug 时无副作用、无日志。
// 计数分两层：全局累计（窗口差值得出定时对账的调用量）与作用域计数（单次咨询独立归属，不混入并发旁路）。

import { AsyncLocalStorage } from "node:async_hooks";

export const RPC_KEYS = Object.freeze([
  "config.getAll",
  "config.get",
  "config.set",
  "sessions.context",
  "sessions.entries",
  "inputStatus.set",
]);

export function createRpcMeter() {
  const counts = Object.create(null);
  const allowed = new Set(RPC_KEYS);
  const scopeStore = new AsyncLocalStorage();

  /** 记一次调用；只接受 RPC_KEYS 白名单内的名字，未知名称忽略，避免拼写错误污染统计。 */
  function hit(name, n = 1) {
    if (!allowed.has(name)) return;
    const value = typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 1;
    counts[name] = (counts[name] || 0) + value;
    const scope = scopeStore.getStore();
    if (scope) scope[name] = (scope[name] || 0) + value;
  }

  function snapshot() {
    return { ...counts };
  }

  /** 取出当前累计并清零（窗口采样）。 */
  function take() {
    const snapshotNow = snapshot();
    for (const key of Object.keys(counts)) delete counts[key];
    return snapshotNow;
  }

  /** 与先前快照的差值（区间采样，不清零）。 */
  function since(before) {
    const now = snapshot();
    const base = before && typeof before === "object" ? before : {};
    const delta = {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(now)])) {
      const diff = (now[key] || 0) - (base[key] || 0);
      if (diff > 0) delta[key] = diff;
    }
    return delta;
  }

  /**
   * 在独立作用域中运行一次异步任务（单次按需咨询）：期间由本任务异步链触发的 RPC 记入作用域，
   * 并发旁路（别的咨询、定时对账、其他会话钩子）在各自的异步上下文里，不会混入。
   * fn 收到作用域计数快照函数 scope.snapshot()；返回值原样传回。
   */
  async function scoped(fn) {
    const scope = Object.create(null);
    return scopeStore.run(scope, () => fn({ snapshot: () => ({ ...scope }) }));
  }

  return { hit, snapshot, take, since, scoped };
}

/** 把计数对象格式化成一行短文本：`config.getAll=1 sessions.entries=1`；没有调用时返回「无调用」。 */
export function formatRpcCounts(counts) {
  if (!counts || typeof counts !== "object") return "无调用";
  const parts = Object.keys(counts)
    .filter((key) => counts[key] > 0)
    .sort()
    .map((key) => `${key}=${counts[key]}`);
  return parts.length ? parts.join(" ") : "无调用";
}
