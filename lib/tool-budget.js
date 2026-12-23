// 按需咨询（advisor 工具）的宿主回包预算。
// 宿主 1.6.77 的 App RPC 默认超时 30000ms（callback.tools.execute 未传单独超时）；
// 180 秒只适用于审阅钩子（callback.hooks.adjudicate）。设置里的 timeoutSec / cfg.timeoutMs
// 是顾问模型业务超时，供定期/后台审阅与按需工具共用；按需工具另套宿主回包预算，两者分开：
//   cfg.timeoutMs           顾问模型业务超时
//   ONDEMAND_TOOL_BUDGET_MS 按需工具整个执行的回包预算（仅 advisor 工具路径）
// 只有按需工具套这个限制；后台定期审阅与同步钩子继续使用自己的业务超时/宿主预算。

/** 宿主 App 工具回包 RPC 上限（callback.tools.execute，宿主 App RPC 默认 30000ms）。 */
export const HOST_TOOL_RPC_TIMEOUT_MS = 30_000;
/** 留给结果序列化、日志与回包传输的余量。 */
export const TOOL_RETURN_MARGIN_MS = 4_000;
/** 按需工具回包预算：整个工具执行不超过 30000 - 4000 = 26000ms。 */
export const ONDEMAND_TOOL_BUDGET_MS = HOST_TOOL_RPC_TIMEOUT_MS - TOOL_RETURN_MARGIN_MS;
const DEFAULT_MODEL_TIMEOUT_MS = 45_000;

/** 模型业务超时：只受顾问配置与宿主回包剩余时间约束，不受入口前置准备时间二次挤占。 */
export function modelTimeoutAfterPrep({ cfgTimeoutMs, returnBy, now = Date.now() } = {}) {
  const baseTimeoutMs = Number.isFinite(cfgTimeoutMs) && cfgTimeoutMs > 0 ? Math.floor(cfgTimeoutMs) : DEFAULT_MODEL_TIMEOUT_MS;
  const remainingMs = Math.max(1, Math.floor(returnBy - now));
  return Math.max(1, Math.min(baseTimeoutMs, remainingMs));
}

/**
 * 计算一次按需工具执行可用的宿主回包预算：
 * - 工具起点（startedAt）+ ONDEMAND_TOOL_BUDGET_MS 是硬回包时刻；
 * - 入口 lifecycle 只按硬回包余量截止；模型业务超时另由 modelTimeoutAfterPrep 按剩余时间重算。
 */
export function onDemandToolBudget({ cfgTimeoutMs, startedAt, now = Date.now() } = {}) {
  const baseTimeoutMs = Number.isFinite(cfgTimeoutMs) && cfgTimeoutMs > 0 ? Math.floor(cfgTimeoutMs) : DEFAULT_MODEL_TIMEOUT_MS;
  const returnBy = (Number.isFinite(startedAt) ? startedAt : now) + ONDEMAND_TOOL_BUDGET_MS;
  const remainingMs = Math.max(1, Math.floor(returnBy - now));
  const timeoutMs = Math.min(baseTimeoutMs, remainingMs);
  return {
    timeoutMs,
    budgetMs: ONDEMAND_TOOL_BUDGET_MS,
    returnBy,
    /** 是否被宿主回包预算截短（true 表示业务超时比剩余预算更长）。 */
    cappedByHost: remainingMs < baseTimeoutMs,
  };
}
