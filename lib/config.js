// 顾问模式配置：默认值、校验、短 TTL 缓存、顾问模型解析。
// 只依赖 sdk.config 与 sdk.models，不碰会话。

export const DEFAULTS = Object.freeze({
  mode: "ondemand",
  advisorProvider: "",
  advisorModel: "",
  reviewEverySteps: 10,
  // 默认不重放：改写不落盘，重放的每一步都会在宿主日志里留下一条 cache_contract_violation。
  replaySteps: 0,
  maxWords: 300,
  timeoutMs: 45000,
  contextCharBudget: 60000,
  toolResultMaxChars: 2000,
  keepRecentMessages: 40,
  injectionShape: "custom",
  debug: false,
});

const MODES = new Set(["off", "ondemand", "periodic"]);
const SHAPES = new Set(["custom", "user"]);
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
  const injectionShape = SHAPES.has(source.injectionShape) ? source.injectionShape : DEFAULTS.injectionShape;
  return {
    mode,
    advisorProvider: text(source.advisorProvider),
    advisorModel: text(source.advisorModel),
    reviewEverySteps: num(source.reviewEverySteps, DEFAULTS.reviewEverySteps, 1, 500),
    replaySteps: num(source.replaySteps, DEFAULTS.replaySteps, 0, 20),
    maxWords: num(source.maxWords, DEFAULTS.maxWords, 50, 2000),
    timeoutMs: num(source.timeoutMs, DEFAULTS.timeoutMs, 5000, 600000),
    contextCharBudget: num(source.contextCharBudget, DEFAULTS.contextCharBudget, 2000, 400000),
    toolResultMaxChars: num(source.toolResultMaxChars, DEFAULTS.toolResultMaxChars, 200, 50000),
    keepRecentMessages: num(source.keepRecentMessages, DEFAULTS.keepRecentMessages, 5, 500),
    injectionShape,
    debug: source.debug === true,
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

  async function read() {
    const now = Date.now();
    if (cached && now - cachedAt < CONFIG_TTL_MS) return cached;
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
      return { error: "还没有配置顾问模型（设置 → 顾问模式 → 顾问 Provider / 顾问模型 ID；用 /advisor-models 查看可选项）" };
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
      return { error: `模型目录里没有 ${cfg.advisorProvider} / ${cfg.advisorModel}，用 /advisor-models 核对后重填` };
    }
    return { provider: cfg.advisorProvider, model: cfg.advisorModel, info: hit };
  }

  return { read, listModels, resolveModel };
}
