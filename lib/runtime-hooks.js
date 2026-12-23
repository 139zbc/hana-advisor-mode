// 审阅运行时钩子（报告 #7 拆出的 runtime-hooks 模块）：能力台账探测、resolveReviewRuntime、
// 原生/旧同步通道注册与原生 after-tools 的按需 arm/disarm。状态由工厂闭包持有，经 api 只读暴露；
// 会话状态、配置读取与钩子处理函数由 index.js 注入。
import { NATIVE_REVIEW_MAX_REVISIONS, NATIVE_REVIEW_TIMEOUT_MAX_MS, reasonOf } from "./config.js";
import { phaseReasonText } from "../ui/assets/phase-reason.js";

/** 宿主原生审阅通道的两个词与它们各自的读授权；写授权另算（append / revise）。 */
export const NATIVE_REVIEW_WORDS = Object.freeze({ review: "agent/review-after-tools", delivery: "agent/review-before-delivery" });
export const LEGACY_REVIEW_WORDS = Object.freeze({ review: "agent/pre-request", delivery: "agent/before-delivery" });
const NATIVE_APPEND_CAPABILITY = "app/hooks.review-append";
const NATIVE_REVISE_CAPABILITY = "app/hooks.review-revise";
/** 原生通道每个阶段需要的授权：读阶段词 + 写回。revise 另需 review-revise。 */
export const NATIVE_PHASE_CAPABILITIES = Object.freeze({
  review: Object.freeze(["app/hooks.review-after-tools", NATIVE_APPEND_CAPABILITY]),
  delivery: Object.freeze(["app/hooks.review-before-delivery", NATIVE_APPEND_CAPABILITY, NATIVE_REVISE_CAPABILITY]),
});
/** 旧同步通道两个词都映射到 app/hooks.agent-pre-step（热补丁约定）。 */
export const LEGACY_PHASE_CAPABILITIES = Object.freeze({
  review: Object.freeze(["app/hooks.agent-pre-step"]),
  delivery: Object.freeze(["app/hooks.agent-pre-step"]),
});
/** 原生按需 after-tools 的到点标记有效期：过期未消费的标记作废，不再挡住全局句柄摘除（与 15 分钟兜底定时器同口径）。 */
export const NATIVE_REVIEW_DUE_TTL_MS = 15 * 60 * 1000;
/** 原生 after-tools 回调返回后的摘除宽限：让宿主先拿到结果并完成校验，此期间不因其它会话换轮立即摘除。 */
export const NATIVE_REVIEW_DISARM_GRACE_MS = 300;
/** 同步审阅钩子依赖的授权词（热补丁里 agent/pre-request 与 agent/before-delivery 都映射到它）。 */
export const SYNC_REVIEW_CAPABILITY = "app/hooks.agent-pre-step";
/** 审阅计数口径：一次工具执行算一步（错误结果也算；纯 assistant 消息不算）。 */
export const COUNTER_UNIT = "tool-execution";

/** 释放一条 hook 注册（原生/旧通道半套注册回滚、按需注册摘除共用）；失败不影响后续回退。 */
export async function disposeHookRegistration(registration) {
  try {
    if (typeof registration?.disposeAsync === "function") await registration.disposeAsync();
    else if (typeof registration === "function") await registration();
    else if (typeof registration?.dispose === "function") await registration.dispose();
  } catch {
    // 回滚失败只影响旧注册对象的释放，不掩盖原注册错误。
  }
}

/**
 * 创建运行时钩子管理器。handlers 提供 index.js 闭包里的钩子处理函数：
 * handlePostExecute / handleBeforeStart / handlePostAssistant / handlePreRequest /
 * handleBeforeDelivery / handleNativeAfterTools / handleNativeBeforeDelivery。
 */
export function createRuntimeHooks({ sdk, warn, info, state, control, config, handlers }) {
  /** 同步审阅通道：native（原生 agent/review-*，1.6.75+）优先，旧热补丁通道回退；none 表示两者都注册失败。 */
  let syncChannel = "none";
  /** 原生通道注册时传给宿主的选项（maxRevisions / timeoutMs）；旧通道为 null。 */
  let syncOptions = null;
  /** 原生 after-tools 的注册模式：always（常驻）/ on-demand（到审阅点才注册）/ none。 */
  let nativeAfterToolsMode = "none";
  let nativeDisarmTimer = null;
  /** 原生 after-tools 回调在途数：决定全局句柄能否安全摘除（摘除会 abort 在途回调）。 */
  let nativeAfterToolsInFlight = 0;
  /** 最近一次原生 after-tools 回调结束时刻：300ms 摘除宽限，避免别的会话换轮立即摘掉刚返回的结果句柄。 */
  let nativeAfterToolsLastDoneAt = 0;
  /** 当前原生 after-tools / before-delivery 注册句柄；用于按需注册与设置变更时摘除。 */
  let nativeAfterToolsHandle = null;
  let nativeAfterToolsArming = null;
  let nativeDeliveryHandle = null;
  /** 启动时探测到的 app/hooks.tools-post-execute 授权：true 已授权 / false 明确未授权 / null 未确认（台账读不到或缺行）。
   *  只有 true 才能用 post-execute 计数驱动原生按需注册；null 保守不挂，但不冒充 denied。 */
  let nativePostExecAuthorized = null;
  /** tools/post-execute 钩子是否注册成功：途中定期审阅的同步计数与后台计数共用这个钩子。 */
  let postExecuteAvailable = false;
  /** 原生通道注册选项：传给宿主 RUr.decide 的 extras（maxRevisions 上限 2，timeoutMs 上限 180s）。 */
  const nativeSyncOptions = { maxRevisions: NATIVE_REVIEW_MAX_REVISIONS, timeoutMs: NATIVE_REVIEW_TIMEOUT_MAX_MS };

  /**
   * 读一次宿主权限台账（app:capabilities）：响应形状 { capabilities: [{ capability, status, enforcement }] }。
   * review hook 的派发只查 App 全局持久层：always 表示已授权，denied / not_asked 表示未授权。
   * session 不能证明全局授权，不传猜测的会话 ID。响应形状不认识时返回 rows: null。
   */
  async function readCapabilityRows() {
    if (typeof sdk.capabilities?.get !== "function") return { rows: null, reason: "capabilities.get unavailable" };
    let response;
    try {
      response = await sdk.capabilities.get({});
    } catch (error) {
      return { rows: null, reason: reasonOf(error) };
    }
    const rows = Array.isArray(response?.capabilities) ? response.capabilities : null;
    if (!rows) return { rows: null, reason: "unexpected response shape" };
    return { rows, reason: null };
  }

  /** 从已读到的能力行里取某一项的授权判定；缺行、形状不认识一律未知（不把注册成功当已授权）。 */
  function probeRow(rows, capability, fallbackReason) {
    if (!rows) {
      return { known: false, authorized: null, status: "unknown", enforcement: null, reason: fallbackReason || "capability ledger unavailable" };
    }
    const row = rows.find((item) => item && item.capability === capability);
    if (!row) {
      return { known: false, authorized: null, status: "unknown", enforcement: null, reason: "capability row missing" };
    }
    const status = typeof row.status === "string" ? row.status : "unknown";
    let authorized = null;
    if (status === "always") authorized = true;
    else if (status === "denied" || status === "not_asked") authorized = false;
    if (authorized === null) {
      return { known: false, authorized: null, status, enforcement: null, reason: "unrecognized capability status" };
    }
    return {
      known: true,
      authorized,
      status,
      enforcement: typeof row.enforcement === "string" ? row.enforcement : null,
      reason: null,
    };
  }

  /**
   * 审阅运行时统一判定（同步/后台路径、stats、设置页共用）：
   * - 注册成功（syncHooksRegistered）只说明钩子挂上了，不说明用户授了权；
   * - 按启用阶段分别判定：原生通道定期审阅看 review-after-tools + review-append，交付前审阅再加
   *   review-before-delivery + review-revise；旧通道两个词都看 app/hooks.agent-pre-step；
   * - 启用阶段全部已授权 → active；任一必需项明确未授权 → fallback；读不到 / 缺行 → unconfirmed，
   *   不宣称生效，也不贸然退回后台（避免与真实在跑的同步钩子重复审阅）；
   * - 每个阶段另给 status（off / active / fallback / unconfirmed）、reason 与可读 reasonText，供设置页按阶段展示；
   *   整体 syncStatus 只为兼容保留，不能用一个阶段的结果代表全部后台。
   */
  async function resolveReviewRuntime(cfg) {
    const channel = syncChannel;
    const registered = channel !== "none";
    const periodic = cfg?.mode === "periodic";
    const syncEnabled = periodic;
    // 原生通道的定期审阅只在 after-tools 能静默按需注册时由同步通道接管（需开启交付前审阅与 tools/post-execute 授权）；
    // 否则不注册 after-tools，定期审阅阶段交回后台路径（否则每步都会冒一条「已跳过审阅」）。
    const nativeReviewReady = channel !== "native" || nativeAfterToolsMode !== "none";
    // claimEnabled 必须同时要求“通道真的注册上了”：channel=none 时两阶段都不得宣称由同步接管，
    // 否则后台 handlePostExecute / handlePostAssistant 会被误挡。
    const claimBase = periodic && registered;
    const phaseDefs = [
      { phase: "review", policyEnabled: periodic, claimEnabled: claimBase && nativeReviewReady },
      { phase: "delivery", policyEnabled: periodic, claimEnabled: claimBase && (channel !== "native" || nativeDeliveryHandle !== null) },
    ];
    // 原生定期审阅未启用而交回后台的原因（只对已注册的原生通道有意义；channel=none 走 hooks-not-registered）。
    const nativeReviewBlocked = channel === "native" && periodic && !nativeReviewReady;
    const phaseCaps = channel === "native" ? NATIVE_PHASE_CAPABILITIES : LEGACY_PHASE_CAPABILITIES;
    const needed = new Set();
    for (const def of phaseDefs) if (def.claimEnabled) for (const cap of phaseCaps[def.phase]) needed.add(cap);

    let rows = null;
    let probeFallbackReason = "hooks-not-registered";
    if (registered && needed.size) {
      const read = await readCapabilityRows();
      rows = read.rows;
      probeFallbackReason = read.reason || "capability ledger unavailable";
    } else if (registered && syncEnabled) {
      probeFallbackReason = "no-enabled-review-phase";
    } else if (registered) {
      probeFallbackReason = "sync-review-disabled";
    }

    const probes = {};
    for (const cap of needed) probes[cap] = probeRow(rows, cap, probeFallbackReason);

    const phases = {};
    for (const def of phaseDefs) {
      const caps = phaseCaps[def.phase];
      if (!def.policyEnabled) {
        phases[def.phase] = { policyEnabled: false, enabled: false, claimed: false, denied: false, authorized: null, capabilities: caps, status: "off", reason: null, reasonText: null };
        continue;
      }
      // 同步通道不接管该阶段时：策略仍启用，但阶段状态是 fallback，并给出具体原因。
      if (!def.claimEnabled) {
        const reason = (nativeReviewBlocked && def.phase === "review" && nativeReviewBlockReason(cfg))
          || (!registered ? "hooks-not-registered" : channel === "native" && def.phase === "delivery" ? "delivery-not-registered" : "no-sync-phase");
        phases[def.phase] = {
          policyEnabled: true, enabled: false, claimed: false, denied: false, authorized: null, capabilities: caps,
          status: "fallback", reason, reasonText: phaseReasonText(def.phase, reason, postExecuteAvailable),
        };
        continue;
      }
      const list = caps.map((cap) => probes[cap]);
      const unknown = list.some((p) => p.authorized === null);
      const denied = list.some((p) => p.authorized === false);
      const authorized = denied ? false : unknown ? null : true;
      const status = denied ? "fallback" : unknown ? "unconfirmed" : "active";
      const reason = denied ? "not-authorized" : unknown ? "capability-unconfirmed" : null;
      phases[def.phase] = {
        policyEnabled: true, enabled: true, claimed: authorized !== false, denied, authorized, capabilities: caps,
        status, reason, reasonText: reason ? phaseReasonText(def.phase, reason, postExecuteAvailable) : null,
      };
    }

    const enabledPhases = phaseDefs.filter((def) => def.claimEnabled).map((def) => phases[def.phase]);
    const anyDenied = enabledPhases.some((p) => p.denied === true);
    const anyUnknown = enabledPhases.some((p) => p.authorized === null);

    let syncStatus = "off";
    let fallbackReason = null;
    if (syncEnabled) {
      if (!registered) {
        syncStatus = "fallback";
        fallbackReason = "hooks-not-registered";
      } else if (anyDenied) {
        syncStatus = "fallback";
        fallbackReason = "not-authorized";
      } else if (anyUnknown) {
        syncStatus = "unconfirmed";
      } else if (enabledPhases.length === 0) {
        // 没有可接管的同步阶段：原生定期审阅因此不启用，退回后台定期审阅。
        syncStatus = "fallback";
        fallbackReason =
          (nativeReviewBlocked && nativeReviewBlockReason(cfg)) ||
          (channel === "native" ? "native-review-not-applicable" : "no-sync-phase");
      } else {
        syncStatus = "active";
      }
    }
    const reviewBlockReason = nativeReviewBlocked ? nativeReviewBlockReason(cfg) : null;

    const requiredProbes = [...needed].map((cap) => probes[cap]).filter(Boolean);
    let syncAuthorization = "unknown";
    if (requiredProbes.length === 0) syncAuthorization = registered && syncEnabled ? "always" : "unknown";
    else if (anyDenied) syncAuthorization = requiredProbes.find((p) => p.authorized === false)?.status || "unknown";
    else if (requiredProbes.every((p) => p.authorized === true)) syncAuthorization = "always";
    const syncAuthorized = requiredProbes.length === 0 ? (registered && syncEnabled ? true : null) : anyDenied ? false : anyUnknown ? null : true;
    const syncEnforcement = requiredProbes.find((p) => p.enforcement)?.enforcement ?? null;
    const unknownProbe = requiredProbes.find((p) => p.authorized === null);
    const syncProbeReason = unknownProbe?.reason || (requiredProbes.length === 0 ? probeFallbackReason : null);

    const anyUnconfirmed = Object.values(phases).some((p) => p.status === "unconfirmed");
    const reviewMayBeSkipped = anyUnconfirmed;
    if (reviewMayBeSkipped) {
      await warn(`hana-advisor-mode: 同步审阅权限探测未确认（${syncProbeReason || syncAuthorization}）；本次可能未经审阅。为避免重复暂不启用后台补审；后续事件重新探测，可检查应用权限或切换介入方式结束周期审阅。`);
    }
    return {
      counterUnit: COUNTER_UNIT,
      syncReview: syncEnabled,
      /** 当前生效的同步通道：native（宿主原生审阅）/ legacy（旧热补丁通道）/ none。 */
      syncChannel: channel,
      /** 原生 after-tools 的注册模式：on-demand（到阈值才注册）/ none（不注册，定期审阅走后台）；旧通道/未注册时为 none。 */
      afterToolsRegistration: channel === "native" ? nativeAfterToolsMode : "none",
      /** 原生定期审阅未启用而改走后台的原因：post-execute-unavailable / post-execute-not-authorized；其他情况 null。 */
      reviewBlockReason,
      /** tools/post-execute 钩子是否注册成功：途中定期审阅的同步计数与后台计数共用它。 */
      postExecuteRegistered: postExecuteAvailable === true,
      syncHooksRegistered: registered,
      /** 主授权词：原生看 app/hooks.review-after-tools，旧通道看 app/hooks.agent-pre-step。 */
      syncCapability: channel === "native" ? "app/hooks.review-after-tools" : SYNC_REVIEW_CAPABILITY,
      syncCapabilities: [...needed],
      syncAuthorization,
      syncAuthorized,
      syncEnforcement,
      syncStatus,
      fallbackReason,
      syncProbeReason,
      reviewMayBeSkipped,
      authorizationScope: "app-global",
      recovery: reviewMayBeSkipped ? "reprobe-next-event-or-change-mode" : null,
      /** 分阶段登记：status（off / active / fallback / unconfirmed）+ reason / reasonText；claimed 表示该阶段由同步通道接管（含未确认），denied 表示明确未授权。 */
      syncPhases: phases,
      /** 只保留同步路径归属以避免双审；unknown 不保证宿主实际派发或本次已审阅。 */
      syncClaimed: syncEnabled && registered && enabledPhases.some((p) => p.claimed === true),
      /** 任一启用阶段明确未授权（供调用入口拒绝执行）。 */
      syncDenied: anyDenied,
    };
  }

  // ── 原生审阅的按需注册：平时不挂 reviewer，宿主就不会每步调一次并显示“已跳过审阅” ──
  // after-tools 只在 tools/post-execute 数到阅审阈值时临时挂上，回调返回后摘掉；
  // 句柄是全局的，所以摘除前要先看还有没有别的会话用到它（到点待派发或在途）。
  // before-delivery 跟着 periodic 保持注册。

  /** 仍有会话依赖原生 after-tools 句柄：回调在途 / 回调刚结束的摘除宽限 / 未过期的到点待派发（nativeReviewDue）。
   *  过期的到点标记在此随手清除，且只清过期的那一个；不会常驻挡着摘除。 */
  function nativeReviewHandleInUse(now = Date.now()) {
    if (nativeAfterToolsInFlight > 0) return true;
    if (nativeAfterToolsLastDoneAt > 0 && now - nativeAfterToolsLastDoneAt < NATIVE_REVIEW_DISARM_GRACE_MS) return true;
    let pending = false;
    for (const record of control.records()) {
      const st = state.peek(record.key);
      if (!st || st.nativeReviewDue !== true) continue;
      const armedAt = typeof st.nativeReviewDueAt === "number" ? st.nativeReviewDueAt : 0;
      if (armedAt > 0 && now - armedAt < NATIVE_REVIEW_DUE_TTL_MS) pending = true;
      else {
        st.nativeReviewDue = false;
        st.nativeReviewDueAt = 0;
      }
    }
    return pending;
  }

  /** 下一次可安全摘除的时刻（时间戳）：回调宽限结束与各会话未过期到点标记的到期时刻取早；没有需要等的返回 null。 */
  function nextNativeDisarmAt(now = Date.now()) {
    let at = null;
    if (nativeAfterToolsLastDoneAt > 0) {
      const graceEnd = nativeAfterToolsLastDoneAt + NATIVE_REVIEW_DISARM_GRACE_MS;
      if (graceEnd > now) at = graceEnd;
    }
    for (const record of control.records()) {
      const st = state.peek(record.key);
      if (!st || st.nativeReviewDue !== true) continue;
      const armedAt = typeof st.nativeReviewDueAt === "number" ? st.nativeReviewDueAt : 0;
      const expiresAt = armedAt > 0 ? armedAt + NATIVE_REVIEW_DUE_TTL_MS : now;
      if (expiresAt > now && (at === null || expiresAt < at)) at = expiresAt;
    }
    return at;
  }

  /** 按最早的到期时刻重排下一次有界清理（单次定时器，不轮询）；没有可等到期的就交给在途回调的 finally 重排。 */
  function scheduleNativeDisarmForPending() {
    if (nativeAfterToolsMode !== "on-demand") return;
    const now = Date.now();
    const at = nextNativeDisarmAt(now);
    if (at === null) return;
    if (nativeDisarmTimer) clearTimeout(nativeDisarmTimer);
    nativeDisarmTimer = setTimeout(() => {
      nativeDisarmTimer = null;
      void disarmNativeAfterToolsReviewerIfIdle();
    }, Math.max(1, at - now));
    nativeDisarmTimer.unref?.();
  }

  /** 只有没有会话再用时才摘除全局 after-tools 句柄；还有会话用到（含未过期的到点、刚返回的宽限）就按最早到期时刻重排清理。
   *  模式退出与配置变更走无条件摘除。 */
  async function disarmNativeAfterToolsReviewerIfIdle() {
    // 在途回调：它的 finally 会再调 scheduleNativeAfterToolsDisarm 重排。
    if (nativeAfterToolsInFlight > 0) return false;
    if (nativeReviewHandleInUse()) {
      scheduleNativeDisarmForPending();
      return false;
    }
    await disarmNativeAfterToolsReviewer();
    return true;
  }

  /** 原生 before-delivery 是否需要保持注册：periodic 自带交付前审阅。 */
  function nativeDeliveryWanted(cfg) {
    return syncChannel === "native" && cfg?.mode === "periodic";
  }

  /** 按配置挂上或摘掉原生 before-delivery reviewer；已有句柄幂等。 */
  async function ensureNativeDeliveryRegistration(cfg) {
    if (syncChannel !== "native") return;
    const wanted = nativeDeliveryWanted(cfg);
    if (wanted && !nativeDeliveryHandle) {
      try {
        nativeDeliveryHandle = await sdk.hooks.onDecision(NATIVE_REVIEW_WORDS.delivery, handlers.handleNativeBeforeDelivery, nativeSyncOptions);
      } catch (error) {
        nativeDeliveryHandle = null;
        await warn(`hana-advisor-mode: 原生交付前审阅注册失败：${reasonOf(error)}`);
      }
    } else if (!wanted && nativeDeliveryHandle) {
      const handle = nativeDeliveryHandle;
      nativeDeliveryHandle = null;
      await disposeHookRegistration(handle);
    }
  }

  /** after-tools 按需挂上；已经挂着或正在挂时直接返回。 */
  async function armNativeAfterToolsReviewer() {
    if (syncChannel !== "native" || nativeAfterToolsMode === "none") return false;
    if (nativeAfterToolsHandle) return true;
    if (nativeAfterToolsArming) return nativeAfterToolsArming;
    nativeAfterToolsArming = (async () => {
      try {
        nativeAfterToolsHandle = await sdk.hooks.onDecision(NATIVE_REVIEW_WORDS.review, handlers.handleNativeAfterTools, nativeSyncOptions);
        // 按需模式兜底：到点标记有 15 分钟有效期，未过期的标记由 scheduleNativeDisarmForPending 按最早到期时刻排一次有界清理。
        return true;
      } catch (error) {
        nativeAfterToolsHandle = null;
        await warn(`hana-advisor-mode: 原生工具后审阅按需注册失败：${reasonOf(error)}`);
        return false;
      } finally {
        nativeAfterToolsArming = null;
      }
    })();
    return nativeAfterToolsArming;
  }

  /** 摘掉原生 after-tools reviewer（已挂则释放，未挂则无操作）。 */
  async function disarmNativeAfterToolsReviewer() {
    if (nativeDisarmTimer) {
      clearTimeout(nativeDisarmTimer);
      nativeDisarmTimer = null;
    }
    const handle = nativeAfterToolsHandle;
    nativeAfterToolsHandle = null;
    if (handle) await disposeHookRegistration(handle);
  }

  /** 回调返回后延迟一拍再摘：让宿主先拿到本次结果并完成 w() 校验，再释放句柄（立即释放会 abort 在途回调的 signal）。
   *  其他会话仍到点待派发或在途时保留全局句柄，并按最早到期时刻重排有界清理。 */
  function scheduleNativeAfterToolsDisarm() {
    if (nativeAfterToolsMode !== "on-demand") return;
    scheduleNativeDisarmForPending();
  }

  /**
   * after-tools 注册策略：
   * - on-demand：定期同步审阅开着，且交付前审阅也开着（before-delivery 常驻，宿主会在每轮装入审阅守卫，
   *   按需挂上的 after-tools 才能在阈值处被调用），且 tools/post-execute 已授权用于计数；
   * - none：其余情况一律不注册 after-tools。原生 after-tools 没有静默常驻的方式：宿主只在本轮已装入审阅守卫时
   *   才会调它，而审阅守卫依赖轮次开始前已有 reviewer（即交付前审阅）；常驻注册时宿主会在每个工具结果边界调一次，
   *   回调返回 undefined 就显示一条「已跳过审阅」，所以没有守卫场景直接交给后台定期审阅，不注册。
   */
  function nativeAfterToolsStrategy(cfg) {
    if (cfg?.mode !== "periodic") return "none";
    // before-delivery 是轮次守卫：当前句柄真的挂上了（不只是启动探测时成功过）才能按需挂 after-tools。
    if (!nativeDeliveryWanted(cfg) || nativeDeliveryHandle === null) return "none";
    // 授权三态：只有明确已授权才按需注册；未确认（null）保守不挂，但不冒充 denied。
    if (postExecuteAvailable === true && nativePostExecAuthorized === true) return "on-demand";
    return "none";
  }

  /** 原生定期审阅为什么不启用（供运行时阶段原因与设置页说明）。
   *  tools/post-execute 同时驱动同步按需注册与后台定期计数：它缺失/未授权/未确认时不能把同步不可用说成「退回后台」。 */
  function nativeReviewBlockReason(cfg) {
    if (cfg?.mode !== "periodic") return null;
    if (postExecuteAvailable !== true) return "post-execute-unavailable";
    if (nativePostExecAuthorized === false) return "post-execute-not-authorized";
    if (nativePostExecAuthorized !== true) return "post-execute-unconfirmed";
    if (syncChannel === "native" && nativeDeliveryHandle === null) return "delivery-not-registered";
    return null;
  }

  /** 配置变更后核对原生注册：交付前 reviewer 跟着开关，after-tools 的策略跟着模式/开关切。 */
  async function syncNativeRegistrations(cfg) {
    if (syncChannel !== "native") return;
    await ensureNativeDeliveryRegistration(cfg);
    const next = nativeAfterToolsStrategy(cfg);
    const previous = nativeAfterToolsMode;
    if (next === previous) return;
    nativeAfterToolsMode = next;
    for (const record of control.records()) {
      const st = state.peek(record.key);
      if (!st) continue;
      st.nativeReviewDue = false;
      st.nativeReviewDueAt = 0;
    }
    if (next === "none") await disarmNativeAfterToolsReviewer();
    // on-demand：不预先注册，等 tools/post-execute 数到阈值再挂。
  }

  // 宿主组合里没有会话钩子服务时（例如隔离校验），注册会拒绝。
  // 这时只失去定期审阅和换轮归零，按需咨询和斜杠命令照常工作。
  async function installHooks() {
    try {
      await sdk.hooks.onDecision("tools/post-execute", handlers.handlePostExecute);
      postExecuteAvailable = true;
    } catch (error) {
      await warn(`hana-advisor-mode: 定期审阅不可用（钩子注册失败）：${reasonOf(error)}`);
    }
    try {
      await sdk.hooks.onDecision("agent/before-start", handlers.handleBeforeStart);
    } catch (error) {
      await warn(`hana-advisor-mode: 换轮归零不可用（钩子注册失败）：${reasonOf(error)}`);
    }
    try {
      await sdk.hooks.onDecision("messages/post-assistant", handlers.handlePostAssistant);
    } catch (error) {
      await warn(`hana-advisor-mode: 交付前审阅不可用（钩子注册失败）：${reasonOf(error)}`);
    }
    // 同步审阅：先试宿主原生两个词（带注册选项）；任一项失败就回滚第一条，再试旧热补丁两个词。
    // 全部失败时 syncChannel 保持 none，运行时退回后台审阅。
    try {
      const first = await sdk.hooks.onDecision(NATIVE_REVIEW_WORDS.review, handlers.handleNativeAfterTools, nativeSyncOptions);
      let delivery = null;
      try {
        delivery = await sdk.hooks.onDecision(NATIVE_REVIEW_WORDS.delivery, handlers.handleNativeBeforeDelivery, nativeSyncOptions);
      } catch (error) {
        await disposeHookRegistration(first);
        throw error;
      }
      syncChannel = "native";
      syncOptions = nativeSyncOptions;
      // 探测完两个原生词可用后，after-tools 不预注册：只留 before-delivery 句柄，after-tools 由策略在阈值处按需挂。
      await disposeHookRegistration(first);
      nativeAfterToolsHandle = null;
      nativeDeliveryHandle = delivery;
      // 启动时探测 tools/post-execute 授权：已授权才能用 post-execute 计数驱动按需注册。
      // 保留三态：读到 always → true；读到 denied/not_asked → false；读不到 / 缺行 / 探测失败 → null（未确认）。
      try {
        const read = await readCapabilityRows();
        nativePostExecAuthorized = probeRow(read.rows, "app/hooks.tools-post-execute", read.reason).authorized;
      } catch {
        nativePostExecAuthorized = null;
      }
      nativeAfterToolsMode = "none";
      // 按当前配置对一次：交付前开则留 before-delivery；after-tools 只在能静默按需注册时启用。
      try {
        await syncNativeRegistrations(await config.read({ fresh: true }));
      } catch {
        // 初始配置读不到时保持现状，后续对账会纠正。
      }
    } catch (nativeError) {
      let legacyReady = false;
      try {
        const first = await sdk.hooks.onDecision(LEGACY_REVIEW_WORDS.review, handlers.handlePreRequest);
        try {
          await sdk.hooks.onDecision(LEGACY_REVIEW_WORDS.delivery, handlers.handleBeforeDelivery);
          legacyReady = true;
        } catch (error) {
          await disposeHookRegistration(first);
          throw error;
        }
      } catch (error) {
        await warn(`hana-advisor-mode: 同步审阅钩子不可用（注册失败），同步审阅退回后台方式：${reasonOf(nativeError)} / ${reasonOf(error)}`);
      }
      if (legacyReady) {
        syncChannel = "legacy";
        await info(`hana-advisor-mode: 宿主不支持原生审阅词或注册失败（${reasonOf(nativeError)}），改用旧同步通道（需要热补丁）`);
      }
    }
  }

  return {
    get channel() { return syncChannel; },
    get options() { return syncOptions; },
    get afterToolsMode() { return nativeAfterToolsMode; },
    get postExecuteAvailable() { return postExecuteAvailable; },
    get postExecAuthorized() { return nativePostExecAuthorized; },
    get deliveryRegistered() { return nativeDeliveryHandle !== null; },
    readCapabilityRows,
    probeRow,
    resolveReviewRuntime,
    armAfterToolsReviewer: armNativeAfterToolsReviewer,
    disarmAfterToolsReviewerIfIdle: disarmNativeAfterToolsReviewerIfIdle,
    scheduleDisarmForPending: scheduleNativeDisarmForPending,
    scheduleAfterToolsDisarm: scheduleNativeAfterToolsDisarm,
    syncRegistrations: syncNativeRegistrations,
    nativeReviewBlockReason,
    /** 原生 after-tools 回调进入：在途计数 +1。 */
    enterAfterTools() { nativeAfterToolsInFlight += 1; },
    /** 原生 after-tools 回调离开：释放在途计数、记录完成时刻，并在按需模式下排摘除。 */
    leaveAfterTools() {
      nativeAfterToolsInFlight = Math.max(0, nativeAfterToolsInFlight - 1);
      nativeAfterToolsLastDoneAt = Date.now();
      if (nativeAfterToolsMode === "on-demand") scheduleNativeAfterToolsDisarm();
    },
    installHooks,
  };
}
