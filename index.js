import { defineApp } from "./sdk/app-contract/server-client.js";
import { createConfigReader, reasonOf } from "./lib/config.js";
import { createConcurrencyGate, createSessionState } from "./lib/state.js";
import { createUsageTracker } from "./lib/cost.js";
import { createLifecycle, createRequestTracker, createWaitControl } from "./lib/lifecycle.js";
import { createToolReconciler } from "./lib/tool-reconciler.js";
import { createUiStatus } from "./lib/ui-status.js";
import { createToggleRefresher } from "./lib/toggle-refresh.js";
import { createRpcMeter, formatRpcCounts } from "./lib/rpc-meter.js";
import { registerCommands } from "./lib/commands.js";
import { createSettingsBackend } from "./lib/settings-routes.js";
import { createRuntimeHooks } from "./lib/runtime-hooks.js";
import { createReviewRunner } from "./lib/review-runner.js";
import { createAdvisorTools } from "./lib/advisor-tools.js";
import { createReviewFlows } from "./lib/review-flows.js";
import { createSyncReview } from "./lib/sync-review.js";
import { registerAdvisorToggle } from "./lib/toggle-tool.js";
import { createAdvisorRunner } from "./lib/advisor-run.js";
import { createObservability } from "./lib/observability.js";
import { SUBAGENT_REJECT_TEXT, textResult } from "./lib/review-helpers.js";
import { createSessionControl, pathKeyOf } from "./lib/session-control.js";

export const name = "hana-advisor-mode";

const APP_ID = "hana-advisor-mode";
/** 交付前审阅在同一次执行内最多修订几轮（旧同步通道与热补丁宿主计数器上限一致）。 */
const EARLY_DELIVERY_MAX_ROUNDS = 3;
/** 单条追加消息正文上限（宿主建议 32 KiB，这里留余量）。 */
const ENTRY_TEXT_MAX = 30000;
const DELIVERY_FOCUS = "主模型刚给出最终答复（投影最后一条 [助手]），请对照用户的原始需求与后续更正审阅这份交付。";
/** 每个用户请求最多 2 次有效审阅：首次 + 有新实质工具步骤的一次修订复审。 */
const DELIVERY_MAX_REVIEWS = 2;
/** 同一对象技术失败后允许一次有界重试的最短退避间隔（不启动定时器，等下一次钩子）。 */
const DELIVERY_RETRY_BACKOFF_MS = 5000;
/** advisor 工具可见性对账间隔：设置变更不推送，轮询发现（按需咨询注册，其余模式不注册）。 */
const TOOL_SYNC_INTERVAL_MS = 5000;

export default defineApp(async (sdk) => {
  /** RPC 计数（诊断用）：只在 cfg.debug 时输出摘要日志（5 秒窗口与单次按需咨询）。 */
  const rpcMeter = createRpcMeter();
  const config = createConfigReader(sdk, { meter: rpcMeter });
  const state = createSessionState();
  const gate = createConcurrencyGate(6);
  const usage = createUsageTracker();
  /** 在途顾问请求登记/取消在 lib/lifecycle.js（createRequestTracker）；这里保留同名薄别名供各路径调用。 */
  const requestTracker = createRequestTracker();
  const trackRequest = (sessionKey, controller) => requestTracker.track(sessionKey, controller);
  const trackPendingRequest = (session, controller) => requestTracker.trackPending(session, controller);
  const cancelSessionRequests = (sessionKey, outcome = "steered") => requestTracker.cancelSession(sessionKey, outcome);
  const cancelPendingRequests = (session, outcome = "steered") => requestTracker.cancelPending(session, outcome);
  const cancelAllRequests = (outcome = "cancelled") => requestTracker.cancelAll(outcome);
  /** 会话事件先以轻量回调解耦：控制层创建早于 uiStatus / runtimeHooks，调用发生在装配完成后。 */
  const sessionEvents = { changed: null, evict: null };
  const control = createSessionControl(sdk, config, (record) => {
    sessionEvents.changed?.(record);
  }, (pathKey) => pathKey ? state.findKey((key) => pathKeyOf(key) === pathKey) : null, {
    maxSessions: 200,
    meter: rpcMeter,
    onEvict: (record) => {
      sessionEvents.evict?.(record);
    },
  });
  const validateConfig = (cfg) => control.validate(cfg);
  const controlStale = (cfg) => control.stale(cfg);
  const keyFor = (cfg) => cfg?.control?.record.key;
  const disabledResult = () => ({ action: "pass" });
  // 可观测与持久化（lib/observability.js）：日志、统计落盘、token 预算、建议存储、成本账本、读会话条目。
  const obs = await createObservability({ sdk, config, control, state, usage, rpcMeter, validateConfig, controlStale, disabledResult });
  const {
    warn, info, debug, store, structuredResult, evaluateBudget, noteBudget, recordPolicySkip,
    readConfirmedConfig, configChangedResult, invalidConfigHookResult, rejectSubagentCall,
    rememberAdvice, recordAdvisorCall, publishCostSnapshot, refreshLedger, readSessionEntries,
  } = obs;

  // 输入栏状态队列：等待状态 / 开关状态。
  const uiStatus = createUiStatus({ sdk, control, validateConfig, warn, reasonOf, meter: rpcMeter });
  const { clearSessionWaiting, setInputStatus, refreshToggle, beginWaitingStatus } = uiStatus;
  sessionEvents.evict = (record) => uiStatus.clearOwners(record.id);

  /** Global off is authoritative immediately after its write succeeds; discard queued review payloads before any later re-enable. */
  const clearAllPendingReviews = () => {
    let changed = false;
    for (const record of control.records()) {
      const st = state.peek(record.key);
      if (st) {
        if (st.pendingAdvice) { st.stats.dropped += 1; changed = true; }
        if (st.pendingNotice) { st.stats.dropped += 1; changed = true; }
        if (st.pendingAdvice || st.pendingNotice || st.nativeReviewDue || st.reviewOwner || st.deliveryOwner || st.reviewing || st.deliveryReviewing) changed = true;
        st.pendingAdvice = null;
        st.pendingNotice = null;
        st.nativeReviewDue = false;
        st.nativeReviewDueAt = 0;
        st.reviewOwner = null;
        st.deliveryOwner = null;
        st.reviewing = false;
        st.deliveryReviewing = false;
      }
      clearSessionWaiting(record.id);
    }
    if (changed) void store.save();
  }


  /** 同步审阅路径共享的可变状态：最近生效的预算来源与宿主策略声明（lib/sync-review.js 写入，设置页 runtimeView 读取）。 */
  const runtimeState = {
    lastBudgetSource: null,
    lastHostPolicy: { declared: false, valid: false, policy: null, error: null },
  };

  // 审阅运行时钩子（能力台账探测、resolveReviewRuntime、原生/旧通道注册与按需 arm/disarm）。
  const runtimeHooks = createRuntimeHooks({
    sdk,
    warn,
    info,
    state,
    control,
    config,
    handlers: {
      handlePostExecute: (...args) => reviewFlows.handlePostExecute(...args),
      handleBeforeStart: (...args) => syncReview.handleBeforeStart(...args),
      handlePostAssistant: (...args) => reviewFlows.handlePostAssistant(...args),
      handlePreRequest: (...args) => syncReview.handlePreRequest(...args),
      handleBeforeDelivery: (...args) => syncReview.handleBeforeDelivery(...args),
      handleNativeAfterTools: (...args) => syncReview.handleNativeAfterTools(...args),
      handleNativeBeforeDelivery: (...args) => syncReview.handleNativeBeforeDelivery(...args),
    },
  });
  const resolveReviewRuntime = (cfg) => runtimeHooks.resolveReviewRuntime(cfg);

  // 会话配置/关闭变化：取消在途请求、清理待发建议与等待状态。
  sessionEvents.changed = (record) => {
    cancelSessionRequests(record.key, "cancelled");
    cancelPendingRequests({ sessionId: record.id, sessionPath: record.sessionPath }, "cancelled");
    const st = state.for(record.key);
    st.pendingAdvice = null;
    st.pendingNotice = null;
    for (const [key, entry] of Object.entries(st.policy?.entries || {})) {
      if (entry.status !== "pending") continue;
      // 与 settleReviewAttempt 的取消口径一致：退回本次尝试计数；首次尝试直接删条目，重试中的退回为 failed。
      entry.attempts = Math.max(0, (entry.attempts || 1) - 1);
      if (entry.attempts <= 0) delete st.policy.entries[key];
      else {
        entry.status = "failed";
        entry.outcome = "cancelled";
        entry.error = "config-or-session-changed";
        entry.at = Date.now();
        delete entry.claim;
      }
    }
    st.reviewing = false;
    st.deliveryReviewing = false;
    st.reviewOwner = null;
    st.deliveryOwner = null;
    // 只清本会话的原生到点标记；其他会话还要用时全局 after-tools 句柄保留。
    st.nativeReviewDue = false;
    st.nativeReviewDueAt = 0;
    clearSessionWaiting(record.id);
    void runtimeHooks.disarmAfterToolsReviewerIfIdle();
  };
  // 工具运行时占位：实现放在对账器创建后赋值；调用只发生在启动对账及之后。
  const toolRuntime = { applyWanted: () => {}, applyWantedAsync: async () => {}, reconcile: async () => null };
  const applyToolWanted = (cfg) => toolRuntime.applyWanted(cfg);
  const applyToolWantedAsync = (cfg) => toolRuntime.applyWantedAsync(cfg);
  const reconcileAdvisorTool = () => toolRuntime.reconcile();
  const configDeps = { sdk, config, rpcMeter };
  const stateDeps = { state, control, store, gate, runtimeState, runtimeHooks };
  const obsDeps = {
    warn, info, debug, keyFor, validateConfig, controlStale, disabledResult,
    structuredResult, recordAdvisorCall, recordPolicySkip, readConfirmedConfig,
    configChangedResult, invalidConfigHookResult, readSessionEntries, applyToolWanted, resolveReviewRuntime,
  };

  // 审阅执行器（lib/review-runner.js）：并发名额认领、统一生命周期、后台任务收尾与结局计数。
  // 顾问模型调用与送审输入组装（lib/advisor-run.js）。
  const { runAdvisor, buildAdvisorInput } = createAdvisorRunner({ sdk, evaluateBudget, noteBudget });

  const runner = createReviewRunner({ gate, store, sdk, meter: rpcMeter, createWaitControl, createLifecycle, trackRequest });
  // 后台审阅流程（lib/review-flows.js）：startReview/handlePostExecute/startDeliveryReview/handlePostAssistant 等。
  const reviewFlows = createReviewFlows({
    ...configDeps, ...stateDeps, ...obsDeps,
    runner, runAdvisor, buildAdvisorInput,
    DELIVERY_FOCUS, DELIVERY_MAX_REVIEWS, DELIVERY_RETRY_BACKOFF_MS,
  });

  // 同步审阅路径（lib/sync-review.js）：同步定期/交付钩子、换轮归零与原生回调包装。
  const syncReview = createSyncReview({
    ...configDeps, ...stateDeps, ...obsDeps,
    reconcileAdvisorTool, trackRequest, cancelSessionRequests, cancelPendingRequests,
    runAdvisor, buildAdvisorInput,
    beginWaitingStatus, setInputStatus, refreshToggle,
    APP_ID, DELIVERY_FOCUS, EARLY_DELIVERY_MAX_ROUNDS, ENTRY_TEXT_MAX,
  });


  // ── 按需咨询：主模型自己在四个路口调用 ──────────────────────────────
  // 工具可见性：只有介入方式为「按需咨询」时注册 advisor 工具（主模型可见可调）；定期审阅与关闭时不注册。
  // 宿主在延后目录（catalog）模式下没有按会话隐藏单个 App 工具的手段（session:set-active-tools 只改直接
  // 工具名单，advisor 是目录行，名字不在活跃名单里），所以走动态注册 / 注销；注册表是全宿主共享的。
  // 设置变更不会推给 App，靠定时对账（TOOL_SYNC_INTERVAL_MS）和各钩子里的对账发现。

  // 工具定义在 lib/advisor-tools.js（advisor 按需咨询工具 + advisor_image_probe 诊断工具）。
  const advisorTools = createAdvisorTools({
    sdk, rpcMeter, config, control, state, warn, debug, info, applyToolWanted, validateConfig, keyFor,
    readConfirmedConfig, rejectSubagentCall, trackRequest, trackPendingRequest, runAdvisor, buildAdvisorInput, rememberAdvice,
    structuredResult, recordAdvisorCall, recordPolicySkip,
  });

  /** advisor_image_probe 只有宿主提供正式 resources.stat/read 时才注册；单独对账，注册失败不影响 advisor。 */
  const probeSupported = typeof sdk.resources?.stat === "function" && typeof sdk.resources?.read === "function";
  /** advisor 工具与诊断工具各自一个对账器（lib/tool-reconciler.js）：把注册状态对到 wanted。 */
  const advisorTool = createToolReconciler({
    sdk,
    spec: advisorTools.advisorToolSpec,
    onChange: (desired) => info(
      desired
        ? "hana-advisor-mode: 按需咨询模式，advisor 工具对主模型可见"
        : "hana-advisor-mode: 非按需咨询模式，advisor 工具已对主模型隐藏",
    ),
    onError: (error) => warn(`hana-advisor-mode: 切换 advisor 工具可见性失败：${reasonOf(error)}`),
  });
  const probeTool = createToolReconciler({
    sdk,
    spec: advisorTools.imageProbeToolSpec,
    supported: probeSupported,
    onError: (error) => warn(`hana-advisor-mode: 切换 advisor_image_probe 工具可见性失败：${reasonOf(error)}`),
  });
  const syncAdvisorTool = () => advisorTool.sync();
  const syncProbeTool = () => probeTool.sync();
  const setToolWanted = (cfg) => {
    const ondemand = (cfg?.globalMode ?? cfg?.mode) === "ondemand";
    advisorTool.setWanted(ondemand);
    probeTool.setWanted(ondemand && probeSupported);
  };
  Object.assign(toolRuntime, {
    applyWanted(cfg) {
      setToolWanted(cfg);
      void syncAdvisorTool();
      void syncProbeTool();
    },
    async applyWantedAsync(cfg) {
      setToolWanted(cfg);
      await syncAdvisorTool();
      await syncProbeTool();
    },
    async reconcile() {
      const cfg = await config.read({ fresh: true });
      await toolRuntime.applyWantedAsync(validateConfig(cfg) ? cfg : null);
      if (validateConfig(cfg)) await runtimeHooks.syncRegistrations(cfg);
      if (validateConfig(cfg) && cfg.mode === "off") {
        cancelAllRequests("cancelled");
        clearAllPendingReviews();
      }
      return validateConfig(cfg) ? cfg : null;
    },
  });

  // 启动时先对一次（此时应用设置表可能还没登记，读到默认值按需咨询；之后定时对账与钩子会纠正）。
  await reconcileAdvisorTool();
  await info(`hana-advisor-mode: advisor 工具${advisorTool.visible() ? "对主模型可见" : "对主模型隐藏"}`);

  // ── 自定义设置页的后端（sdk.routes）：模块 lib/settings-routes.js ─────────
  // 设置页页面（ui/settings.html）用 hana.api.fetch 调这两个接口；改一个字段就立即存活并刷新缓存。
  const settingsBackend = createSettingsBackend({
    sdk,
    config,
    validateConfig,
    resolveReviewRuntime,
    runtimeView: () => ({
      syncOptions: runtimeHooks.options,
      budgetSource: runtimeState.lastBudgetSource,
      hostPolicy: runtimeState.lastHostPolicy,
      toolVisible: advisorTool.visible(),
    }),
    onConfigApplied: async (cfg) => {
      await applyToolWantedAsync(cfg);
      if (validateConfig(cfg)) await runtimeHooks.syncRegistrations(cfg);
    },
    onModeOff: async () => {
      const cancelled = cancelAllRequests("cancelled");
      clearAllPendingReviews();
      return cancelled;
    },
    warn, info,
  });
  await settingsBackend.registerSettingsRoutes();

  // ── 成本看板：顾问用量本地累计 + 宿主用量账本里最近 5 个会话的对比 ──────────
  // 账本里读不到「哪个 App 花的」（usage:list 投影剥掉了 pluginId），所以顾问用量在本地记；
  // 主模型 / 宿主辅助 / 子代理的 token 从账本按会话路径聚合。

  await publishCostSnapshot();
  void refreshLedger({ force: true });


  // 输入栏顾问开关工具（advisorToggle）的注册在 lib/toggle-tool.js。
  await registerAdvisorToggle({
    sdk, control, validateConfig, refreshToggle, warn, reasonOf, rejectSubagentCall: rejectSubagentCall,
    textResult, SUBAGENT_REJECT_TEXT,
  });

  // 宿主钩子注册（tools/post-execute、换轮归零、messages/post-assistant、原生/旧同步审阅）在 lib/runtime-hooks.js。
  await runtimeHooks.installHooks();

  // ── 斜杠命令 ─────────────────────────────────────────────────────
  try {
    await registerCommands(sdk, {
      config,
      state,
      usage,
      resolveReviewRuntime,
      refreshLedger,
      publishCostSnapshot,
      getLedger: obs.getLedger,
    });
  } catch (error) {
    await warn(`hana-advisor-mode: 斜杠命令不可用（注册失败）：${reasonOf(error)}`);
  }

  // 定时对账：设置变更没有任何推送，靠轮询把注册 / 注销对到当前介入方式；顺手按 TTL 刷新成本看板的账本。
  // 单轮先做一次 fresh 配置读取，全轮共享；只有全局配置语义变化或会话自身代际变化时才刷新输入栏开关，
  // 不对全部历史会话每 5 秒无差别发起 sessions.context / config.getAll / config.get / inputStatus.set。
  let lastWindowRpc = rpcMeter.snapshot();
  let toolTickRunning = false;
  const toggleRefresher = createToggleRefresher({
    uiStatus, refreshToggle, warn, reasonOf,
    intervalMs: TOOL_SYNC_INTERVAL_MS,
    evictRecord: (id) => control.evict?.(id),
  });
  const toolTimer = setInterval(() => {
    if (toolTickRunning) return;
    toolTickRunning = true;
    void (async () => {
      try {
        // 只累加不变量：窗口计数用差值（不重置累计，避免与进行中的按需咨询行互相干扰）。
        const windowCounts = rpcMeter.since(lastWindowRpc);
        lastWindowRpc = rpcMeter.snapshot();
        const cfg = await reconcileAdvisorTool();
        await refreshLedger();
        if (cfg?.debug) await info(`hana-advisor-mode rpc: window ${formatRpcCounts(windowCounts)}`);
        // 全局配置暂态未确认（cfg=null）时不刷新、不覆写比较基准，避免全量重读与批量误淘汰。
        if (cfg) await toggleRefresher.refresh(control.records(), control.ticket(), cfg);
      } catch (error) {
        await warn(`hana-advisor-mode: 定时对账失败：${reasonOf(error)}`);
      } finally {
        toolTickRunning = false;
      }
    })();
  }, TOOL_SYNC_INTERVAL_MS);
  toolTimer.unref?.();

  // 输入栏状态空闲时隐藏：新会话 / 下一轮开始时在 before-start 里隐藏（以及每次等待结束后）；
  // 没来得及隐藏的会话显示清单里的静态文案「顾问待命」。
  await info("hana-advisor-mode loaded");
});
