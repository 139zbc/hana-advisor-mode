// 设置页后端（报告 #7 拆出的 settings-routes 模块）：GET/POST /settings、校验与串行写入。
// 运行时状态、工具可见性与取消回调由 index.js 通过参数注入。
import { reasonOf, SETTING_RANGES, THINKING_LEVELS } from "./config.js";

const SETTING_KEYS = [
  "mode",
  "advisorProvider",
  "advisorModel",
  "advisorThinkingLevel",
  "reviewEverySteps",
  "maxWords",
  "timeoutSec",
  "contextCharBudget",
  "toolResultMaxChars",
  "keepRecentMessages",
  "debug",
  "turnTokenBudget",
  "sessionTokenBudget",
];

/** 模型目录里能安全给设置页看的字段（不带凭据/秘密）。 */
export function publicModel(model) {
  const levels = Array.isArray(model.thinkingLevels) ? model.thinkingLevels.filter((v) => typeof v === "string") : [];
  return {
    provider: String(model.provider ?? ""),
    id: String(model.id ?? ""),
    name: typeof model.name === "string" ? model.name : "",
    isCurrent: model.isCurrent === true,
    reasoning: model.reasoning === true,
    thinkingLevels: levels,
    defaultThinkingLevel: typeof model.defaultThinkingLevel === "string" ? model.defaultThinkingLevel : "",
    contextWindow: typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) ? model.contextWindow : null,
    maxTokens: typeof model.maxTokens === "number" && Number.isFinite(model.maxTokens) ? model.maxTokens : null,
    input: Array.isArray(model.input) ? model.input.filter((value) => value === "text" || value === "image") : null,
  };
}

/** 把设置页发来的片段收敛成可写入的 patch；任何非法值整单拒绝。 */
export function sanitizeSettingPatch(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "请求体必须是对象" };
  const patch = {};
  for (const key of SETTING_KEYS) {
    if (!(key in input)) continue;
    const value = input[key];
    if (key === "mode") {
      if (!["off", "ondemand", "periodic"].includes(value)) return { error: "介入方式取值非法" };
      patch.mode = value;
    } else if (key === "advisorProvider" || key === "advisorModel") {
      if (typeof value !== "string") return { error: `${key} 必须是字符串` };
      patch[key] = value.trim().slice(0, 300);
    } else if (key === "advisorThinkingLevel") {
      if (value !== "" && !THINKING_LEVELS.includes(value)) return { error: "思考档次取值非法" };
      patch.advisorThinkingLevel = value;
    } else if (key === "debug") {
      if (typeof value !== "boolean") return { error: `${key} 必须是布尔值` };
      patch[key] = value;
    } else {
      const [min, max] = SETTING_RANGES[key];
      const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
      if (!Number.isFinite(parsed)) return { error: `${key} 必须是数字` };
      patch[key] = Math.min(max, Math.max(min, Math.round(parsed)));
    }
  }
  return { patch };
}

/**
 * 创建设置页后端：settingsState / sanitizeSettingPatch / applySettingPatch / registerSettingsRoutes。
 * deps.runtimeView 返回当前 syncOptions、budgetSource、hostPolicy 与 toolVisible；
 * deps.onConfigApplied(cfg) 负责工具可见性对账与原生注册；deps.onModeOff() 负责取消在途请求与清空待发。
 */
export function createSettingsBackend({
  sdk,
  config,
  validateConfig,
  resolveReviewRuntime,
  runtimeView = () => ({}),
  onConfigApplied = async () => {},
  onModeOff = async () => {},
  warn = async () => {},
  info = async () => {},
}) {
  async function settingsState() {
    const cfg = await config.read({ fresh: true });
    if (!validateConfig(cfg)) throw new Error(`读取设置失败，状态未确认：${config.status().error}`);
    const runtime = await resolveReviewRuntime(cfg);
    let models = [];
    let modelsError = null;
    try {
      models = (await config.listModels()).map(publicModel).filter((model) => model.provider && model.id);
    } catch (error) {
      modelsError = reasonOf(error);
    }
    const view = runtimeView() || {};
    const lastHostPolicy = view.hostPolicy || {};
    return {
      config: {
        mode: cfg.mode,
        advisorProvider: cfg.advisorProvider,
        advisorModel: cfg.advisorModel,
        advisorThinkingLevel: cfg.advisorThinkingLevel,
        reviewEverySteps: cfg.reviewEverySteps,
        maxWords: cfg.maxWords,
        timeoutSec: cfg.timeoutSec,
        contextCharBudget: cfg.contextCharBudget,
        toolResultMaxChars: cfg.toolResultMaxChars,
        keepRecentMessages: cfg.keepRecentMessages,
        debug: cfg.debug,
        turnTokenBudget: cfg.turnTokenBudget,
        sessionTokenBudget: cfg.sessionTokenBudget,
      },
      runtime: {
        counterUnit: runtime.counterUnit,
        syncChannel: runtime.syncChannel,
        afterToolsRegistration: runtime.afterToolsRegistration,
        reviewBlockReason: runtime.reviewBlockReason,
        /** tools/post-execute 钩子是否注册成功：途中定期审阅的同步计数与后台计数共用它。 */
        postExecuteRegistered: runtime.postExecuteRegistered,
        syncHooksRegistered: runtime.syncHooksRegistered,
        syncStatus: runtime.syncStatus,
        syncCapability: runtime.syncCapability,
        syncCapabilities: runtime.syncCapabilities,
        syncAuthorization: runtime.syncAuthorization,
        syncAuthorized: runtime.syncAuthorized,
        syncPhases: {
          review: { ...runtime.syncPhases.review },
          delivery: { ...runtime.syncPhases.delivery },
        },
        syncOptions: view.syncOptions ? { ...view.syncOptions } : null,
        fallbackReason: runtime.fallbackReason,
        syncProbeReason: runtime.syncProbeReason,
        reviewMayBeSkipped: runtime.reviewMayBeSkipped,
        authorizationScope: runtime.authorizationScope,
        recovery: runtime.recovery,
        /** 最近一次实际生效的预算来源：native-deadline / host-declared / default-estimate / env-estimate。 */
        budgetSource: view.budgetSource,
        /** 本次宿主策略：只在实收声明后才有值；V2/V3.0 未声明时 declared 为 false。 */
        hostPolicy: {
          declared: lastHostPolicy.declared === true,
          valid: lastHostPolicy.valid === true,
          protocol: lastHostPolicy.policy?.protocol ?? null,
          quality: lastHostPolicy.policy?.quality ?? null,
          timeoutMs: lastHostPolicy.policy?.timeoutMs ?? null,
          maxRevisions: lastHostPolicy.policy?.maxRevisions ?? null,
          error: lastHostPolicy.error ?? null,
        },
      },
      models,
      modelsError,
      thinkingLevels: THINKING_LEVELS,
      toolVisible: view.toolVisible === true,
    };
  }

  /** 写入设置并立即让本进程的新鲜读与工具可见性生效。 */
  let settingWrites = Promise.resolve();
  function applySettingPatch(patch) {
    const task = settingWrites.then(async () => {
      let modeOffHandled = false;
      config.beginUpdate();
      try {
        await sdk.config.setMany(patch);
        // 明确关闭一旦写成功就取消，不依赖随后的读取/对账是否成功。
        if (patch.mode === "off") {
          modeOffHandled = true;
          const cancelled = await onModeOff();
          if (cancelled > 0) await info(`hana-advisor-mode: 介入方式已关闭，取消 ${cancelled} 个在途顾问请求`);
        }
      } finally {
        config.endUpdate();
      }
      const cfg = await config.read({ fresh: true });
      await onConfigApplied(cfg);
      if (!validateConfig(cfg)) throw new Error("读取设置失败，状态未确认");
      if (cfg.mode === "off" && !modeOffHandled) await onModeOff();
    });
    settingWrites = task.catch(() => {});
    return task;
  }

  async function registerSettingsRoutes() {
    if (typeof sdk.routes?.register !== "function") return false;
    try {
      await sdk.routes.register((app) => {
        app.get("/settings", async (c) => {
          try {
            return c.json(await settingsState());
          } catch (error) {
            await warn(`hana-advisor-mode: 设置页读取失败：${reasonOf(error)}`);
            return c.json({ error: `读取失败：${reasonOf(error)}` }, 500);
          }
        });
        app.post("/settings", async (c) => {
          let body;
          try {
            body = await c.req.json();
          } catch {
            return c.json({ error: "请求体不是合法 JSON" }, 400);
          }
          const result = sanitizeSettingPatch(body);
          if (result.error) return c.json({ error: result.error }, 400);
          try {
            await applySettingPatch(result.patch);
          } catch (error) {
            await warn(`hana-advisor-mode: 设置页保存失败：${reasonOf(error)}`);
            return c.json({ error: `保存失败：${reasonOf(error)}` }, 500);
          }
          try {
            return c.json({ ...(await settingsState()), saved: Object.keys(result.patch) });
          } catch (error) {
            await warn(`hana-advisor-mode: 设置已写入但回读失败：${reasonOf(error)}`);
            return c.json({ error: `已保存，但回读设置失败：${reasonOf(error)}` }, 500);
          }
        });
      });
      return true;
    } catch (error) {
      await warn(`hana-advisor-mode: 设置页接口不可用（路由注册失败）：${reasonOf(error)}`);
      return false;
    }
  }

  return { settingsState, sanitizeSettingPatch, applySettingPatch, registerSettingsRoutes };
}
