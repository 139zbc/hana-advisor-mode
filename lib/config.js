// 顾问模式配置：默认值、校验、短 TTL 缓存、顾问模型解析。
// 只依赖 sdk.config 与 sdk.models，不碰会话。

export const DEFAULTS = Object.freeze({
  mode: "ondemand",
  advisorProvider: "",
  advisorModel: "",
  advisorThinkingLevel: "",
  reviewEverySteps: 10,
  maxWords: 300,
  timeoutSec: 45,
  timeoutMs: 45000,
  contextCharBudget: 60000,
  toolResultMaxChars: 2000,
  keepRecentMessages: 40,
  debug: false,
  deliveryReview: false,
  syncReview: false,
  turnTokenBudget: 100000,
  sessionTokenBudget: 1000000,
});

/** token 软预算范围（0 = 禁用；只告警不跳过审阅）。 */
export const TURN_TOKEN_BUDGET_MAX = 10_000_000;
export const SESSION_TOKEN_BUDGET_MAX = 100_000_000;

/** 顾问模型的思考档次（空串 = 不指定，用模型默认）。值来自宿主模型目录的 thinkingLevels。 */
export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh"]);
const THINKING_SET = new Set(THINKING_LEVELS);
export const TIMEOUT_SEC_MIN = 5;
export const TIMEOUT_SEC_MAX = 600;

/** 宿主钩子回调默认上限 180 秒；热补丁可用 HANA_APP_HOOK_TIMEOUT_MS 覆盖（1–600 秒）。 */
export const HOOK_TIMEOUT_DEFAULT_MS = 180000;
export const HOOK_TIMEOUT_MIN_MS = 1000;
export const HOOK_TIMEOUT_MAX_MS = 600000;
/** 留出余量，让 App 在宿主判定超时前自己收尾并放行。 */
export const HOOK_TIMEOUT_MARGIN_MS = 5000;

/** 同步钩子里可用的等待预算（毫秒）：宿主上限减余量。 */
export function hookWaitBudgetMs(envValue = process.env.HANA_APP_HOOK_TIMEOUT_MS) {
  const parsed = Number(envValue);
  const host =
    Number.isFinite(parsed) && parsed > 0
      ? Math.max(HOOK_TIMEOUT_MIN_MS, Math.min(HOOK_TIMEOUT_MAX_MS, parsed))
      : HOOK_TIMEOUT_DEFAULT_MS;
  return Math.max(HOOK_TIMEOUT_MIN_MS, host - HOOK_TIMEOUT_MARGIN_MS);
}

/** 同步钩子里实际使用的顾问超时：配置值不超过宿主等待预算。 */
export function effectiveHookTimeoutMs(cfgTimeoutMs, envValue = process.env.HANA_APP_HOOK_TIMEOUT_MS) {
  const requested = Number.isFinite(cfgTimeoutMs) && cfgTimeoutMs > 0 ? cfgTimeoutMs : 45000;
  return Math.max(HOOK_TIMEOUT_MIN_MS, Math.min(requested, hookWaitBudgetMs(envValue)));
}

const MODES = new Set(["off", "ondemand", "periodic"]);
const CONFIG_TTL_MS = 3000;
const CATALOG_TTL_MS = 30000;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function num(value, fallback, min, max) {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/** 把宿主读回来的设置收敛成一份可信配置；任何非法值都退回默认值。 */
export function normalizeConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const mode = MODES.has(source.mode) ? source.mode : DEFAULTS.mode;
  // 超时以秒存储（timeoutSec）；兼容旧存档里的 timeoutMs。
  const rawSec =
    source.timeoutSec !== undefined && source.timeoutSec !== null && source.timeoutSec !== ""
      ? source.timeoutSec
      : source.timeoutMs !== undefined && source.timeoutMs !== null && source.timeoutMs !== ""
        ? Number(source.timeoutMs) / 1000
        : undefined;
  const timeoutSec = num(rawSec, DEFAULTS.timeoutSec, TIMEOUT_SEC_MIN, TIMEOUT_SEC_MAX);
  const thinking = text(source.advisorThinkingLevel).toLowerCase();
  return {
    mode,
    advisorProvider: text(source.advisorProvider),
    advisorModel: text(source.advisorModel),
    advisorThinkingLevel: THINKING_SET.has(thinking) ? thinking : "",
    reviewEverySteps: num(source.reviewEverySteps, DEFAULTS.reviewEverySteps, 1, 500),
    maxWords: num(source.maxWords, DEFAULTS.maxWords, 50, 2000),
    timeoutSec,
    timeoutMs: timeoutSec * 1000,
    contextCharBudget: num(source.contextCharBudget, DEFAULTS.contextCharBudget, 2000, 400000),
    toolResultMaxChars: num(source.toolResultMaxChars, DEFAULTS.toolResultMaxChars, 200, 50000),
    keepRecentMessages: num(source.keepRecentMessages, DEFAULTS.keepRecentMessages, 5, 500),
    debug: source.debug === true,
    deliveryReview: source.deliveryReview === true,
    syncReview: source.syncReview === true,
    turnTokenBudget: num(source.turnTokenBudget, DEFAULTS.turnTokenBudget, 0, TURN_TOKEN_BUDGET_MAX),
    sessionTokenBudget: num(source.sessionTokenBudget, DEFAULTS.sessionTokenBudget, 0, SESSION_TOKEN_BUDGET_MAX),
  };
}

export function reasonOf(error) {
  const message = error?.message || String(error ?? "未知错误");
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

export function createConfigReader(sdk) {
  let cached = null;
  let cachedAt = 0;
  let loading = null;
  let latestTask = null;
  let readSequence = 0;
  let generation = 0;
  let confirmedGeneration = -1;
  let updating = 0;
  let catalog = null;
  let catalogAt = 0;
  let catalogLoading = null;
  let warned = false;
  let readError = null;
  let snapshotEpoch = 0;
  const snapshots = new WeakMap();

  async function log(message) {
    try {
      await sdk.logger.warn(message);
    } catch {
      // 日志本身失败不影响主流程。
    }
  }

  function invalidate() {
    generation += 1;
    readSequence += 1;
    snapshotEpoch += 1;
    confirmedGeneration = -1;
    loading = null;
    latestTask = null;
  }

  function beginUpdate() {
    updating += 1;
    invalidate();
  }

  function endUpdate() {
    updating = Math.max(0, updating - 1);
    invalidate();
  }

  function validate(cfg) {
    return updating === 0 && confirmedGeneration === generation && readError === null && cached !== null && cfg === cached;
  }

  async function read(options = {}) {
    const fresh = options?.fresh === true;
    if (updating) return cached || normalizeConfig({ mode: "off" });
    if (!fresh && validate(cached) && Date.now() - cachedAt < CONFIG_TTL_MS) return cached;
    if (!fresh && loading) return loading;
    const ownRead = ++readSequence;
    const ownGeneration = generation;
    const task = (async () => {
      try {
        const next = normalizeConfig(await sdk.config.getAll());
        if (ownRead === readSequence && ownGeneration === generation) {
          const same = cached !== null && JSON.stringify(cached) === JSON.stringify(next);
          // 只有同语义、无前置错误且当前缓存对象已登记在本 epoch 时才能复用；
          // 写屏障会推进 snapshotEpoch 但保留 cached，此时必须换新对象并登记新 epoch。
          const reusable = same && readError === null && snapshots.get(cached) === snapshotEpoch;
          if (!reusable) {
            if (!same || readError !== null) snapshotEpoch += 1;
            cached = next;
            snapshots.set(cached, snapshotEpoch);
          }
          cachedAt = Date.now();
          readError = null;
          warned = false;
          confirmedGeneration = ownGeneration;
        }
      } catch (error) {
        if (ownRead === readSequence && ownGeneration === generation) {
          snapshotEpoch += 1;
          readError = reasonOf(error);
          confirmedGeneration = -1;
          if (!warned) {
            warned = true;
            await log(`hana-advisor-mode: 读取设置失败，${cached ? "保留上次成功配置" : "无成功配置，暂按关闭处理"}：${readError}`);
          }
        }
      }
      // 旧等待者跟随最新读取/写屏障代际，不能把过期配置写回状态。
      if (ownRead !== readSequence || ownGeneration !== generation) return latestTask || read();
      return cached || normalizeConfig({ mode: "off" });
    })();
    loading = latestTask = task;
    try {
      return await task;
    } finally {
      if (loading === task) loading = null;
    }
  }

  async function listModels() {
    const now = Date.now();
    if (catalog && now - catalogAt < CATALOG_TTL_MS) return catalog;
    if (catalogLoading) return catalogLoading;
    const task = (async () => {
      const result = await sdk.models.list();
      const models = Array.isArray(result?.models) ? result.models : Array.isArray(result) ? result : [];
      catalog = models.filter((model) => model && typeof model === "object");
      catalogAt = Date.now();
      return catalog;
    })();
    catalogLoading = task;
    try {
      return await task;
    } finally {
      if (catalogLoading === task) catalogLoading = null;
    }
  }

  /**
   * 解析顾问模型。成功返回 { provider, model, info }，失败返回 { error }。
   * provider / model 原样透传给宿主，不做任何规范化。
   */
  async function resolveModel(cfg = null) {
    cfg = cfg || await read();
    if (!cfg.advisorProvider || !cfg.advisorModel) {
      return { error: "还没有配置顾问模型（设置 → 顾问模式 → 顾问 Provider / 顾问模型 ID；用 /advisor_models 查看可选项）" };
    }
    let models;
    try {
      models = await listModels();
    } catch (error) {
      return { error: `读取模型目录失败（${reasonOf(error)}）` };
    }
    const hit = models.find(
      (model) => String(model.provider) === cfg.advisorProvider && String(model.id) === cfg.advisorModel,
    );
    if (!hit) {
      return { error: `模型目录里没有 ${cfg.advisorProvider} / ${cfg.advisorModel}，用 /advisor_models 核对后重填` };
    }
    return { provider: cfg.advisorProvider, model: cfg.advisorModel, info: hit };
  }

  return {
    read, invalidate, beginUpdate, endUpdate, validate, listModels, resolveModel,
    validateSnapshot: (cfg) => updating === 0 && confirmedGeneration === generation && readError === null && snapshots.has(cfg) && snapshots.get(cfg) === snapshotEpoch,
    status: (cfg = cached) => ({ confirmed: validate(cfg), generation, confirmedGeneration, error: readError }),
  };
}
