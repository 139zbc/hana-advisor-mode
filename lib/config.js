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
});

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
  let catalog = null;
  let catalogAt = 0;
  let catalogLoading = null;
  let warned = false;

  async function log(message) {
    try {
      await sdk.logger.warn(message);
    } catch {
      // 日志本身失败不影响主流程。
    }
  }

  async function read(options = {}) {
    const fresh = options?.fresh === true;
    const now = Date.now();
    if (!fresh && cached && now - cachedAt < CONFIG_TTL_MS) return cached;
    if (loading) return loading;
    const task = (async () => {
      try {
        cached = normalizeConfig(await sdk.config.getAll());
      } catch (error) {
        cached = normalizeConfig(null);
        if (!warned) {
          warned = true;
          await log(`hana-advisor-mode: 读取设置失败，改用默认值：${reasonOf(error)}`);
        }
      }
      cachedAt = Date.now();
      return cached;
    })();
    loading = task;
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
  async function resolveModel() {
    const cfg = await read();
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

  return { read, listModels, resolveModel };
}
