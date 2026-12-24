// 顾问模式配置：默认值、校验、短 TTL 缓存、顾问模型解析。
// 只依赖 sdk.config 与 sdk.models，不碰会话。

import { safeSlice } from "./text.js";
import { createLogWriter } from "./log-writer.js";

/**
 * 运行策略派生：只有 periodic 自带途中定期审阅与最终交付前审阅；off / ondemand 两者都关闭。
 * deliveryReview / syncReview 只作为派生结果存在，不读取持久值，也不再由设置页或 POST 写入。
 */
export function reviewPolicyFor(mode) {
  const periodic = mode === "periodic";
  return { deliveryReview: periodic, syncReview: periodic };
}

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
  // 兼容旧快照的字段形状；normalizeConfig 与 reviewPolicyFor 按 mode 派生，永不读取持久值。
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

/** 设置页与 normalizeConfig 共用的数值设置范围（唯一来源）。 */
export const SETTING_RANGES = Object.freeze({
  reviewEverySteps: Object.freeze([1, 500]),
  maxWords: Object.freeze([50, 2000]),
  timeoutSec: Object.freeze([TIMEOUT_SEC_MIN, TIMEOUT_SEC_MAX]),
  contextCharBudget: Object.freeze([2000, 400000]),
  toolResultMaxChars: Object.freeze([200, 50000]),
  keepRecentMessages: Object.freeze([5, 500]),
  turnTokenBudget: Object.freeze([0, TURN_TOKEN_BUDGET_MAX]),
  sessionTokenBudget: Object.freeze([0, SESSION_TOKEN_BUDGET_MAX]),
});

/**
 * 宿主 1.6.73 对 App 模型请求的 provider 校验：1–128 位 ASCII 标识字符。
 * 只校验 provider，不套用到模型 id；宿主允许模型 id 含 "/" 等其他非控制字符。
 */
export const ADVISOR_PROVIDER_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isValidAdvisorProvider(value) {
  return typeof value === "string" && ADVISOR_PROVIDER_PATTERN.test(value);
}

/** 留出收尾余量，让 App 在宿主判定超时前自己结束并放行。 */
export const HOOK_TIMEOUT_MARGIN_MS = 5000;
/** 最低调用预算：剩余时间不足这个值就不启动模型。 */
export const MIN_CALL_BUDGET_MS = 1000;

// ── 原生审阅通道（Hana 1.6.75+）：agent/review-after-tools 与 agent/review-before-delivery ──
// 宿主 reviewer 用 U2t 把注册选项收口：maxRevisions 默认 1、范围 0–2；timeoutMs 默认 90000、范围 1–180000。
// deadlineMs 是宿主给出的绝对 Unix 毫秒时间戳。写回 content 超过 16384 个 UTF-16 码元，
// 或 display 不是 hidden/visible/collapsed，宿主直接丢弃这次结果（记 skipped），不报错。
export const NATIVE_REVIEW_MAX_REVISIONS = 2;
export const NATIVE_REVIEW_TIMEOUT_MAX_MS = 180000;
export const NATIVE_REVIEW_CONTENT_MAX = 16384;

/**
 * 同步审阅的等待预算（唯一来源是宿主原生载荷里的绝对 deadlineMs）：
 * - 有 deadlineMs：remaining = min(App 配置, max(0, 截止 − 现在) − 余量)，余量 = min(5000ms, 剩余窗口的 20%)；
 *   剩余不足最低调用预算时 sufficient 为 false，调用方不启动模型。
 * - 没有 deadlineMs（载荷不完整）：退回 App 配置值，source 记为 app-config，不伪造宿主预算。
 */
export function resolveHookBudget({ cfgTimeoutMs, nativeDeadlineMs = null, now = Date.now() } = {}) {
  const requested = Number.isFinite(cfgTimeoutMs) && cfgTimeoutMs > 0 ? cfgTimeoutMs : 45000;
  if (typeof nativeDeadlineMs === "number" && Number.isFinite(nativeDeadlineMs) && nativeDeadlineMs > 0) {
    const nowMs = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
    const cap = Math.max(0, Math.floor(nativeDeadlineMs) - Math.floor(nowMs));
    const margin = Math.min(HOOK_TIMEOUT_MARGIN_MS, Math.floor(cap * 0.2));
    const remainingMs = Math.max(0, Math.min(requested, cap - margin));
    return {
      remainingMs,
      source: "native-deadline",
      hostCapMs: cap,
      marginMs: margin,
      sufficient: remainingMs >= MIN_CALL_BUDGET_MS,
    };
  }
  return {
    remainingMs: requested,
    source: "app-config",
    hostCapMs: null,
    marginMs: 0,
    sufficient: true,
  };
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
  const timeoutSec = num(rawSec, DEFAULTS.timeoutSec, ...SETTING_RANGES.timeoutSec);
  const thinking = text(source.advisorThinkingLevel).toLowerCase();
  return {
    mode,
    advisorProvider: text(source.advisorProvider),
    advisorModel: text(source.advisorModel),
    advisorThinkingLevel: THINKING_SET.has(thinking) ? thinking : "",
    reviewEverySteps: num(source.reviewEverySteps, DEFAULTS.reviewEverySteps, ...SETTING_RANGES.reviewEverySteps),
    maxWords: num(source.maxWords, DEFAULTS.maxWords, ...SETTING_RANGES.maxWords),
    timeoutSec,
    timeoutMs: timeoutSec * 1000,
    contextCharBudget: num(source.contextCharBudget, DEFAULTS.contextCharBudget, ...SETTING_RANGES.contextCharBudget),
    toolResultMaxChars: num(source.toolResultMaxChars, DEFAULTS.toolResultMaxChars, ...SETTING_RANGES.toolResultMaxChars),
    keepRecentMessages: num(source.keepRecentMessages, DEFAULTS.keepRecentMessages, ...SETTING_RANGES.keepRecentMessages),
    debug: source.debug === true,
    // 这两个字段是运行策略的派生结果，不再读取旧配置或由设置页持久化。
    ...reviewPolicyFor(mode),
    turnTokenBudget: num(source.turnTokenBudget, DEFAULTS.turnTokenBudget, ...SETTING_RANGES.turnTokenBudget),
    sessionTokenBudget: num(source.sessionTokenBudget, DEFAULTS.sessionTokenBudget, ...SETTING_RANGES.sessionTokenBudget),
  };
}

export function reasonOf(error) {
  const message = error?.message || String(error ?? "未知错误");
  return message.length > 300 ? `${safeSlice(message, 300)}…` : message;
}

export function createConfigReader(sdk, options = {}) {
  const meter = options && options.meter && typeof options.meter.hit === "function" ? options.meter : null;
  let cached = null;
  let cachedAt = 0;
  let loading = null;
  let loadingCoalescable = false;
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

  // 日志写入统一走 lib/log-writer.js：只调宿主实际提供的方法，写入失败不影响主流程。
  const { warn } = createLogWriter(sdk);

  function invalidate() {
    generation += 1;
    readSequence += 1;
    snapshotEpoch += 1;
    confirmedGeneration = -1;
    loading = null;
    loadingCoalescable = false;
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
    const coalesce = options?.coalesce === true;
    if (updating) return cached || normalizeConfig({ mode: "off" });
    if (!fresh && validate(cached) && Date.now() - cachedAt < CONFIG_TTL_MS) return cached;
    if (!fresh && loading) return loading;
    // 并行钩子同批 fresh 读取可复用同一代际的在途 Promise；普通 fresh 仍保持独立读取语义。
    if (fresh && coalesce && loading && loadingCoalescable) return loading;
    const ownRead = ++readSequence;
    const ownGeneration = generation;
    const task = (async () => {
      try {
        meter?.hit("config.getAll");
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
            await warn(`hana-advisor-mode: 读取设置失败，${cached ? "保留上次成功配置" : "无成功配置，暂按关闭处理"}：${readError}`);
          }
        }
      }
      // 旧等待者跟随最新读取/写屏障代际，不能把过期配置写回状态。
      if (ownRead !== readSequence || ownGeneration !== generation) return latestTask || read();
      return cached || normalizeConfig({ mode: "off" });
    })();
    loading = latestTask = task;
    loadingCoalescable = coalesce;
    try {
      return await task;
    } finally {
      if (loading === task) {
        loading = null;
        loadingCoalescable = false;
      }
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
   * provider / model 原样透传给宿主，不做任何规范化；provider 不合法时直接报错，不改写也不自动换供应商。
   */
  async function resolveModel(cfg = null) {
    cfg = cfg || await read();
    if (!cfg.advisorProvider || !cfg.advisorModel) {
      return { error: "还没有配置顾问模型（设置 → 顾问模式 → 顾问 Provider / 顾问模型 ID；用 /advisor_models 查看可选项）" };
    }
    if (!isValidAdvisorProvider(cfg.advisorProvider)) {
      return {
        error: `当前顾问 Provider「${cfg.advisorProvider}」不可用：宿主只接受 1–128 位 ASCII 字母、数字、下划线、点、冒号或连字符；请到 设置 → 顾问模式 换用合法标识的供应商（可用 /advisor_models 查看可选项），不会自动改写或切换供应商`,
      };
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
