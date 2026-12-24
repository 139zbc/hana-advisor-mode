// 按需咨询（advisor 工具）的时限与预算。
// 宿主 1.6.79+ 允许 tools.register 声明顶层 timeoutMs（1000–600000，省略默认 30000），
// 每次调用向 args.context 注入不可枚举的 signal / timeoutMs / deadlineMs。宿主取工具声明与上层约束的较短期限，
// 并按实际剩余时间执行回调；超时可通知 App 取消。旧宿主没有这些控制字段时，继续沿用 30000 - 4000 = 26000ms。
// 设置里的 timeoutSec / cfg.timeoutMs 是顾问模型业务超时：仅按需路径受宿主剩余时间约束，后台定期审阅不套这个预算。
// 三个时限分开管理：
//   工具期限（注册上限 600000ms，另受宿主 deadline/timeout 约束）
//   模型推理时限（用户配置 timeoutMs，再与发起推理前的剩余回包预算取小）
//   正文就绪后的卡片保存等待（默认最多 1500ms，并受剩余回包预算约束）

/** 旧宿主 App 工具回包 RPC 上限（callback.tools.execute，宿主 App RPC 默认 30000ms）。 */
export const HOST_TOOL_RPC_TIMEOUT_MS = 30_000;
/** 留给结果序列化、日志与回包传输的余量；从宿主总期限里只扣一次。 */
export const TOOL_RETURN_MARGIN_MS = 4_000;
/** 旧宿主按需工具回包预算：整个工具执行不超过 30000 - 4000 = 26000ms。 */
export const ONDEMAND_TOOL_BUDGET_MS = HOST_TOOL_RPC_TIMEOUT_MS - TOOL_RETURN_MARGIN_MS;
/** advisor 工具注册声明上限（宿主接受整数 1000–600000）。 */
export const ADVISOR_TOOL_TIMEOUT_MS = 600_000;
/** 正文已就绪后，为卡片快照保存额外等待的工程默认上限。 */
export const CARD_SAVE_WAIT_MS = 1_500;
const DEFAULT_MODEL_TIMEOUT_MS = 45_000;

function baseModelTimeoutMs(cfgTimeoutMs) {
  return Number.isFinite(cfgTimeoutMs) && cfgTimeoutMs > 0 ? Math.floor(cfgTimeoutMs) : DEFAULT_MODEL_TIMEOUT_MS;
}

function validNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 直接读取宿主注入到 args.context 的调用控制字段。三者不可枚举，必须直接读取：
 * 对象展开、JSON 拷贝或从模型可填的 args.timeoutMs 取值都会丢失或伪造这些约束。
 * 字段存在性用 `in` 判断；存在但格式非法交给预算计算走保守回退。
 */
export function readHostToolControl(context) {
  const readable = context !== null && typeof context === "object";
  const hasDeadline = readable && "deadlineMs" in context;
  const hasTimeout = readable && "timeoutMs" in context;
  const rawSignal = readable ? context.signal : undefined;
  const signal = rawSignal && typeof rawSignal.aborted === "boolean" && typeof rawSignal.addEventListener === "function"
    ? rawSignal
    : null;
  return {
    signal,
    hasDeadline,
    deadlineMs: hasDeadline ? context.deadlineMs : undefined,
    hasTimeout,
    timeoutMs: hasTimeout ? context.timeoutMs : undefined,
  };
}

/** 剩余回包预算（毫秒，非负）；已过期或无效时返回 0。 */
export function remainingToolBudgetMs(returnBy, now = Date.now()) {
  if (!validNumber(returnBy)) return 0;
  const nowMs = validNumber(now) ? now : Date.now();
  return Math.max(0, Math.floor(returnBy - nowMs));
}

/**
 * 计算一次按需工具执行的绝对回包预算。
 * 截止候选：startedAt + 600000、context.deadlineMs（Unix 毫秒时间戳）、startedAt + context.timeoutMs。
 * - 两个宿主控制字段都缺失：加入旧宿主 startedAt + 30000；
 * - 任一字段存在但格式非法：保守地至多给旧版 30000，并服从其余有效的更短上限；
 * - 已过期的期限保留为过去时刻，不当作缺失重新给 30000 或 600000；
 * - returnBy 是本地开始回包准备的时刻：hostEnd - 4000（余量只扣一次）。
 */
export function resolveOnDemandBudget({ startedAt, now = Date.now(), context = null, control = null } = {}) {
  const nowMs = validNumber(now) ? Math.floor(now) : Date.now();
  const start = validNumber(startedAt) ? Math.floor(startedAt) : nowMs;
  const parsed = control ?? readHostToolControl(context);
  const hasDeadline = parsed?.hasDeadline === true;
  const hasTimeout = parsed?.hasTimeout === true;
  const deadlineValid = hasDeadline && validNumber(parsed.deadlineMs);
  const timeoutValid = hasTimeout && validNumber(parsed.timeoutMs);
  const invalidHostControl = (hasDeadline && !deadlineValid) || (hasTimeout && !timeoutValid);
  const noHostFields = !hasDeadline && !hasTimeout;

  let hostEnd = start + ADVISOR_TOOL_TIMEOUT_MS;
  const candidates = [];
  if (deadlineValid) {
    hostEnd = Math.min(hostEnd, Math.floor(parsed.deadlineMs));
    candidates.push("deadlineMs");
  }
  if (timeoutValid) {
    hostEnd = Math.min(hostEnd, start + Math.floor(parsed.timeoutMs));
    candidates.push("timeoutMs");
  }
  if (noHostFields || invalidHostControl) {
    hostEnd = Math.min(hostEnd, start + HOST_TOOL_RPC_TIMEOUT_MS);
  }
  const returnBy = hostEnd - TOOL_RETURN_MARGIN_MS;
  const source = noHostFields
    ? "legacy"
    : invalidHostControl
      ? "host-invalid-fallback"
      : candidates.length === 2
        ? "host-deadline-and-timeout"
        : candidates[0] === "deadlineMs"
          ? "host-deadline"
          : "host-timeout";
  return {
    startedAt: start,
    hostEnd,
    returnBy,
    remainingMs: Math.max(0, Math.floor(returnBy - nowMs)),
    /** 本地回包预算窗口（从入口起算，已扣回包余量）；旧宿主为 26000。 */
    localBudgetMs: Math.max(0, Math.floor(returnBy - start)),
    /** 宿主总期限窗口（从入口起算）；旧宿主为 30000。 */
    hostBudgetMs: Math.max(0, Math.floor(hostEnd - start)),
    source,
    hostFieldsPresent: !noHostFields,
    invalidHostControl,
    registrationTimeoutMs: ADVISOR_TOOL_TIMEOUT_MS,
    returnMarginMs: TOOL_RETURN_MARGIN_MS,
  };
}

/**
 * 兼容旧调用入口：返回带模型超时的预算快照。
 * timeoutMs 保留原 1ms 下限，仅用于旧测试/诊断；调用方在启动模型前必须先用 modelBudgetAt 判断是否耗尽，
 * 不能把 0 或已经过期的剩余时间交给会回退默认值的计时器。
 */
export function onDemandToolBudget({ cfgTimeoutMs, startedAt, now = Date.now(), context = null, control = null } = {}) {
  const baseTimeoutMs = baseModelTimeoutMs(cfgTimeoutMs);
  const budget = resolveOnDemandBudget({ startedAt, now, context, control });
  const remainingMs = budget.remainingMs;
  const timeoutMs = Math.max(1, Math.floor(Math.min(baseTimeoutMs, remainingMs)));
  return {
    ...budget,
    timeoutMs,
    budgetMs: budget.localBudgetMs,
    /** 是否被宿主剩余预算截短（true 表示业务超时比当前剩余预算更长）。 */
    cappedByHost: remainingMs < baseTimeoutMs,
  };
}

/**
 * 发起推理前的模型时限：模型业务超时与当时剩余回包预算取小。
 * exhausted=true 时调用方必须直接返回未执行的 timed_out，不能启动模型。
 */
export function modelBudgetAt({ cfgTimeoutMs, returnBy, now = Date.now() } = {}) {
  const baseTimeoutMs = baseModelTimeoutMs(cfgTimeoutMs);
  const remainingMs = remainingToolBudgetMs(returnBy, now);
  const exhausted = remainingMs <= 0;
  const timeoutMs = exhausted ? 0 : Math.max(1, Math.floor(Math.min(baseTimeoutMs, remainingMs)));
  return {
    baseTimeoutMs,
    remainingMs,
    timeoutMs,
    exhausted,
    cappedByHost: remainingMs < baseTimeoutMs,
  };
}

/** 正文已就绪后的卡片保存等待：最多 CARD_SAVE_WAIT_MS，并受本地回包预算约束；余量为零返回 0。 */
export function saveWaitBudgetMs({ returnBy, now = Date.now(), limitMs = CARD_SAVE_WAIT_MS } = {}) {
  const remainingMs = remainingToolBudgetMs(returnBy, now);
  if (remainingMs <= 0) return 0;
  const cap = validNumber(limitMs) && limitMs > 0 ? Math.floor(limitMs) : CARD_SAVE_WAIT_MS;
  return Math.max(0, Math.floor(Math.min(cap, remainingMs)));
}

/** 模型业务超时：只受顾问配置与宿主回包剩余时间约束，不受入口前置准备时间二次挤占。 */
export function modelTimeoutAfterPrep({ cfgTimeoutMs, returnBy, now = Date.now() } = {}) {
  const baseTimeoutMs = baseModelTimeoutMs(cfgTimeoutMs);
  const remainingMs = validNumber(returnBy) && validNumber(now) ? Math.max(1, Math.floor(returnBy - now)) : 1;
  return Math.max(1, Math.min(baseTimeoutMs, remainingMs));
}
