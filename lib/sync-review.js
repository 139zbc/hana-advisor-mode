// 同步审阅路径（从 index.js 拆出的 sync-review 模块）：
// handlePreRequest（agent/pre-request 与 agent/review-after-tools）、handleBeforeDelivery（agent/before-delivery 与
// agent/review-before-delivery）、handleBeforeStart（换轮归零）、原生审阅回调包装，以及 withTurnMessages / reviewEntry /
// recordSyncFailure / readHostPolicy。函数体原样迁入；宿主/状态/存储/输入栏/工具对账等依赖由 createSyncReview(deps) 注入。
import { isAnsweredOutcome } from "./advisor.js";
import { NATIVE_REVIEW_MAX_REVISIONS, normalizeReviewPolicy, reasonOf, resolveHookBudget } from "./config.js";
import {
  TRUSTED_DELIVERY_CUSTOM_TYPE,
  TRUSTED_PATROL_CUSTOM_TYPE,
  analyzeDeliveryBranch,
  assistantTextOf,
  hashText,
  isFinalAssistantMessage,
  linearizeEntries,
  withFinalMessage,
} from "./context.js";
import { buildDeliveryText, buildPatrolText, deliveryPrompt, isSilent, patrolPrompt } from "./prompts.js";
import { DECISION_STATUSES, buildDecision, canApprove, decideDelivery, fitReviewEntry } from "./review-decision.js";
import { decideReviewAttempt, fingerprintRequest, skipReasonLabel } from "./review-policy.js";
import { createAttemptScope } from "./attempt-scope.js";
import { startTurn } from "./state.js";
import { safeSlice } from "./text.js";
import { createLifecycle, createWaitControl, outcomeReasonText } from "./lifecycle.js";
import { normalizeAdvisorOutcome } from "./review-runner.js";
import {
  failureText,
  isOwnToolInvocation,
  isSubagentSession,
  syncWaitAbortReason,
} from "./review-helpers.js";
import { NO_HOST_POLICY, nativeAfterToolsInvocation, nativeBeforeDeliveryInvocation, toNativeReviewResult } from "./native-review.js";
import { LEGACY_REVIEW_WORDS, NATIVE_REVIEW_WORDS } from "./runtime-hooks.js";

/**
 * 创建同步审阅路径。deps 注入 index.js 依赖：
 * sdk、config、rpcMeter、state、store、gate、control、warn、info、debug、keyFor、validateConfig、controlStale、disabledResult、
 * readConfirmedConfig、configChangedResult、invalidConfigHookResult、applyToolWanted、resolveReviewRuntime、reconcileAdvisorTool、readSessionEntries、
 * runAdvisor、buildAdvisorInput、structuredResult、recordAdvisorCall、recordPolicySkip、trackRequest、cancelSessionRequests、cancelPendingRequests、
 * beginWaitingStatus、setInputStatus、refreshToggle、runtimeHooks、runtimeState（lastBudgetSource / lastHostPolicy），
 * 以及常量 APP_ID / DELIVERY_FOCUS / EARLY_DELIVERY_MAX_ROUNDS / ENTRY_TEXT_MAX。
 */
export function createSyncReview({
  sdk,
  config,
  rpcMeter,
  state,
  store,
  gate,
  control,
  warn,
  info,
  debug,
  keyFor,
  validateConfig,
  controlStale,
  disabledResult,
  readConfirmedConfig,
  configChangedResult,
  invalidConfigHookResult,
  applyToolWanted,
  resolveReviewRuntime,
  reconcileAdvisorTool,
  readSessionEntries,
  runAdvisor,
  buildAdvisorInput,
  structuredResult,
  recordAdvisorCall,
  recordPolicySkip,
  trackRequest,
  cancelSessionRequests,
  cancelPendingRequests = () => 0,
  beginWaitingStatus,
  setInputStatus,
  refreshToggle,
  runtimeHooks,
  runtimeState,
  APP_ID,
  DELIVERY_FOCUS,
  EARLY_DELIVERY_MAX_ROUNDS,
  ENTRY_TEXT_MAX,
}) {
  /**
   * 读宿主在本次钩子载荷里声明的审阅策略（只读）。
   * V3.0 的载荷净化与 bus.decide 都不传这个字段，所以缺失是正常情况：
   * 返回未声明，预算按估算走，界面显示「宿主策略未声明」。声明非法时记日志并按未声明处理。
   */
  function readHostPolicy(invocation, phase) {
    const raw = invocation?.reviewPolicy ?? invocation?.policy ?? null;
    const normalized = normalizeReviewPolicy(raw);
    runtimeState.lastHostPolicy = normalized;
    if (normalized.declared && !normalized.valid) {
      void warn(`hana-advisor-mode: ${phase} 收到非法宿主审阅策略，按未声明处理：${normalized.error}`);
    }
    return normalized;
  }

  function withTurnMessages(messages, invocation) {
    const list = Array.isArray(messages) ? messages.slice() : [];
    const results = Array.isArray(invocation?.toolResults) ? invocation.toolResults : [];
    const lastResult = results[results.length - 1];
    const last = list[list.length - 1];
    const persisted =
      results.length > 0 &&
      last?.role === "toolResult" &&
      (!lastResult?.toolCallId || last.toolCallId === lastResult.toolCallId);
    if (persisted) return list;
    const message = invocation?.message;
    if (message && message.role === "assistant") list.push(message);
    for (const result of results) list.push(result);
    return list;
  }

  /**
   * 一条要交给宿主持久追加的 custom_message 草稿。
   * 正文按 V3 字节预算收敛（原始与规范化后的整个 entries 都不超过 131072 字节）并带截断标识；
   * 收敛后仍不合法时返回 { ok:false }，调用方必须 fail，不写无效条目。
   */
  function reviewEntry({ customType, content, phase, round, meta = {} }) {
    let text = String(content ?? "");
    if (text.length > ENTRY_TEXT_MAX) {
      const head = safeSlice(text, ENTRY_TEXT_MAX);
      text = `${head}\n[顾问建议过长，已截断 ${text.length - head.length} 字符]`;
    }
    const draft = {
      type: "custom_message",
      customType,
      content: text,
      display: true,
      details: {
        source: { kind: "app", appId: APP_ID },
        phase,
        round,
        ...meta,
      },
    };
    const fitted = fitReviewEntry(draft, { appId: APP_ID });
    if (!fitted.ok) return { ok: false, reason: fitted.reason, bytes: fitted.bytes, entry: null, truncated: fitted.truncated };
    return { ok: true, reason: null, bytes: fitted.bytes, entry: fitted.entry, truncated: fitted.truncated };
  }

  async function recordSyncFailure(st, kind, outcome, reason, startedAt, target = null, budget = null, expectedTurn = st.turn) {
    if (outcome === "timed_out") st.stats.timeouts += 1;
    if (outcome === "cancelled" || outcome === "steered") {
      st.stats.cancelled += 1;
      st.stats.dropped += 1;
    } else {
      st.stats.errors += 1;
    }
    const elapsedMs = Date.now() - startedAt;
    const model = target?.model ? `${target.provider}/${target.model}` : "";
    recordAdvisorCall(
      kind,
      { outcome, text: "", usage: null, usageKnown: false, elapsedMs, model, error: reason },
      outcome,
      { persist: false },
    );
    const cancelled = outcome === "cancelled" || outcome === "steered";
    structuredResult(st, kind, {
      outcome,
      elapsedMs,
      model,
      error: reason,
      budget,
      decision: buildDecision({
        status: cancelled ? DECISION_STATUSES.CANCELLED : DECISION_STATUSES.FAILED,
        reason: cancelled ? "review_cancelled" : "review_failed",
        coverage: null,
      }),
    }, expectedTurn);
    if (cancelled) {
      await info(`hana-advisor-mode: 同步审阅已取消（${outcome}）：${reason}`);
    } else {
      await warn(`hana-advisor-mode: 同步审阅失败，放行：${reason}`);
    }
  }

  /**
   * agent/pre-request（旧热补丁通道）与 agent/review-after-tools（宿主原生通道）：
   * 工具步骤到点后同步等顾问，由宿主交付追加并继续下一步。两条通道共用本函数，只有输入来源与返回形状不同。
   */
  async function handlePreRequest(invocation, options = {}) {
    if (runtimeHooks.channel === "none") return undefined;
    const source = options.source === "native" ? "native" : "legacy";
    // 会话级关闭：原生通道返回 undefined（宿主记 skipped，不会说成“审阅通过”）；旧通道保持 pass。
    const disabled = () => (source === "native" ? undefined : disabledResult());
    const phase = source === "native" ? NATIVE_REVIEW_WORDS.review : LEGACY_REVIEW_WORDS.review;
    const tag = source === "native" ? "sync after-tools" : "sync pre-request";
    const receivedAt = Date.now();
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const ticket = control.ticket();
    const cfg = await readConfirmedConfig(phase, invocation?.session, ticket);
    if (!cfg && ticket !== control.ticket()) return disabledResult();
    if (!cfg) return controlStale(cfg) ? disabledResult() : configChangedResult();
    applyToolWanted(cfg);
    if (cfg.sessionAdvisor === "off") return disabled();
    if (cfg.mode !== "periodic") {
      if (cfg.debug) await debug(`hana-advisor-mode debug: ${tag} skipped reason=config mode=${cfg.mode}`);
      return undefined;
    }

    // 注册成功不等于已授权：该阶段能可靠读到授权且未授权时交给后台路径接管（不在这里计数）。
    const runtime = await resolveReviewRuntime(cfg);
    if (runtime.syncPhases?.review?.denied) {
      if (cfg.debug) await debug(`hana-advisor-mode debug: ${tag} skipped reason=not-authorized count=unchanged`);
      return undefined;
    }
    // 宿主策略只在实收声明后使用；原生通道不传 reviewPolicy，改用载荷里的绝对 deadlineMs。
    const hostPolicy = source === "native" ? NO_HOST_POLICY : readHostPolicy(invocation, phase);
    if (source === "native") runtimeState.lastHostPolicy = NO_HOST_POLICY;
    const nativeDeadlineMs = source === "native" && Number.isFinite(invocation?.deadlineMs) ? invocation.deadlineMs : null;

    if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
    if (cfg.sessionAdvisor === "off") return disabled();
    const results = Array.isArray(invocation?.toolResults) ? invocation.toolResults : [];
    // 本 App 自己的 advisor 结果（含 tool_call 桥接）不计入批次；纯 assistant 消息（无工具结果）也不计。
    const countedResults = results.filter((result) => !isOwnToolInvocation(result));
    if (countedResults.length === 0) {
      if (cfg.debug) {
        await debug(`hana-advisor-mode debug: ${tag} batch=0 raw=${results.length} skipped=no-counted-tool-results`);
      }
      return undefined;
    }

    const key = keyFor(cfg);
    const st = state.for(key);
    const every = cfg.reviewEverySteps;
    // 原生按需模式：计数已由 tools/post-execute 完成，这里只消费到点标记（nativeReviewDue），不再重复计数。
    const nativeOnDemand = source === "native" && runtimeHooks.afterToolsMode === "on-demand";
    let after;
    if (nativeOnDemand) {
      if (!st.nativeReviewDue) {
        if (cfg.debug) await debug(`hana-advisor-mode debug: ${tag} skipped reason=not-due count=${st.toolCount} every=${every}`);
        return undefined;
      }
      st.nativeReviewDue = false;
      st.nativeReviewDueAt = 0;
      after = st.toolCount;
      if (cfg.debug) {
        await debug(`hana-advisor-mode debug: ${tag} armed batch=${countedResults.length} raw=${results.length} count=${after} every=${every}`);
      }
      void store.save();
    } else {
      const before = st.toolCount;
      after = before + countedResults.length;
      st.toolCount = after;
      const crossed = Math.floor(after / every) > Math.floor(before / every);
      if (cfg.debug) {
        await debug(
          `hana-advisor-mode debug: ${tag} batch=${countedResults.length} raw=${results.length} count=${before}->${after} every=${every} crossed=${crossed} error=${countedResults.some((result) => result?.isError === true)}`,
        );
      }
      void store.save();
      if (!crossed) return undefined;
    }

    if (st.reviewing) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      if (cfg.debug) await debug(`hana-advisor-mode debug: ${tag} skipped reason=reviewing count=${after} every=${every}`);
      void store.save();
      return undefined;
    }
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      if (cfg.debug) await debug(`hana-advisor-mode debug: ${tag} skipped reason=concurrency count=${after} every=${every}`);
      void store.save();
      return undefined;
    }
    if (cfg.debug) {
      await debug(`hana-advisor-mode debug: ${tag} triggered count=${after} every=${every} threshold=${Math.floor(after / every)}`);
    }

    const reviewOwner = Symbol("review");
    st.reviewOwner = reviewOwner;
    st.reviewing = true;
    const turn = st.turn;
    const startedAt = Date.now();
    const sessionRef = { sessionId, sessionPath };
    // 共用预算函数：旧通道从收到事件开始计时、扣除配置与权限探测耗时；原生通道用宿主给的绝对 deadlineMs；
    // 宿主声明 reviewPolicy 时优先用宿主上限。
    const hookBudget = resolveHookBudget({ cfgTimeoutMs: cfg.timeoutMs, elapsedMs: Date.now() - receivedAt, hostPolicy, nativeDeadlineMs });
    runtimeState.lastBudgetSource = hookBudget.source;
    if (!hookBudget.sufficient) {
      // 剩余预算不足最低调用预算：不启动模型，记 insufficient_budget，按未完成放行。
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      if (st.reviewOwner === reviewOwner) {
        st.reviewing = false;
        st.reviewOwner = null;
      }
      gate.release();
      structuredResult(st, "review", {
        outcome: "not_triggered",
        elapsedMs: Date.now() - startedAt,
        reason: "insufficient_budget",
        error: null,
        decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "insufficient_budget", coverage: null }),
      }, turn);
      await warn(`hana-advisor-mode: 同步定期审阅跳过（insufficient_budget）：剩余 ${hookBudget.remainingMs}ms，来源 ${hookBudget.source}`);
      return { action: "fail", reason: `顾问审阅未完成（insufficient_budget）：剩余预算 ${hookBudget.remainingMs} 毫秒不足最低调用预算` };
    }
    const effectiveTimeoutMs = hookBudget.remainingMs;
    const effectiveCfg = { ...cfg, timeoutMs: effectiveTimeoutMs };
    const targetModel = (target) => (target && target.model ? `${target.provider}/${target.model}` : "");
    const wait = createWaitControl({ sdk, invocation, sessionRef, meter: rpcMeter });
    const untrack = trackRequest(key, wait.controller);
    // 统一生命周期：宿主 signal / 插话轮询（wait.signal）、设置关闭取消与总时限共同约束解析、读会话与调用。
    const lifecycle = createLifecycle({ deadlineMs: effectiveTimeoutMs, signals: [wait.signal] });
    let clearWaiting = null;
    let budget = null;
    let advisorCalled = false;
    let contextHash = "";
    let result = null;
    let target = null;
    let settled = false;
    let settledOutcome = null;
    const attempt = createAttemptScope({
      st, turn, kind: "review", getContextHash: () => contextHash,
      onSettle: (outcome) => { settled = true; settledOutcome = outcome; },
      onRelease: () => { settled = true; settledOutcome = "cancelled"; },
    });
    /** 该路径的取消/中止结局：等待被中止、生命周期中止（含总时限）、换轮。没有则返回 null。 */
    const lateOutcomeOf = () => {
      if (wait.signal.aborted) return wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
      if (lifecycle.aborted()) return lifecycle.outcome();
      return st.turn !== turn ? "steered" : null;
    };
    const abortResult = async (outcome, target = null) => {
      const cancelled = outcome === "cancelled" || outcome === "steered";
      const reason = cancelled ? syncWaitAbortReason(outcome) : outcomeReasonText(outcome, effectiveTimeoutMs);
      await recordSyncFailure(st, "review", outcome, reason, startedAt, target, budget, turn);
      if (cancelled) return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      return { action: "fail", reason: `顾问审阅未完成（${outcome}）：${reason}` };
    };
    try {
      const waitingStep = await beginWaitingStatus(sessionRef, "顾问审阅中", lifecycle, cfg);
      clearWaiting = waitingStep;

      const targetStep = await lifecycle.guard(config.resolveModel(cfg));
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      if (targetStep.aborted) return await abortResult(targetStep.outcome);
      if (targetStep.error) {
        await recordSyncFailure(st, "review", "provider_error", reasonOf(targetStep.error), startedAt, null, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（provider_error）：${reasonOf(targetStep.error)}` };
      }
      target = targetStep.value;
      if (target.error) {
        await recordSyncFailure(st, "review", "model_unavailable", target.error, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（model_unavailable）：${target.error}` };
      }

      const readStep = await lifecycle.guard(readSessionEntries(invocation.session));
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      if (readStep.aborted) return await abortResult(readStep.outcome, target);
      if (readStep.error) {
        await recordSyncFailure(st, "review", "unknown", `读取会话失败（${reasonOf(readStep.error)}）`, startedAt, target, budget, turn);
        return { action: "fail", reason: "读取会话失败" };
      }
      const messages = withTurnMessages(linearizeEntries(readStep.value.entries, readStep.value.leafId), invocation);

      const input = buildAdvisorInput(messages, { cfg, target, promptFn: patrolPrompt });
      if (!input.projection.count) {
        await recordSyncFailure(st, "review", "unknown", "没有可审阅的记录", startedAt, target, budget, turn);
        return { action: "fail", reason: "没有可审阅的记录" };
      }

      // 同一轮内相同送审上下文（含模型与思考档次）+ 类型去重：成功最多 1 次；技术失败可重试 1 次；取消不缓存为通过。
      contextHash = fingerprintRequest({
        systemPrompt: input.systemPrompt,
        prompt: input.projection.text,
        images: input.images,
        model: `${target.provider}/${target.model}`,
        thinkingLevel: cfg.advisorThinkingLevel || "",
      });
      const decision = decideReviewAttempt(st.policy, { turn, kind: "review", contextHash });
      if (!decision.allowed) {
        const elapsedMs = Date.now() - startedAt;
        recordPolicySkip(st, "review", decision, { elapsedMs, model: targetModel(target) });
        const skipLine = `hana-advisor-mode: 同步定期审阅跳过（${decision.outcome}/${decision.reason}）：相同上下文本轮已有结论或在途，不重复调用顾问`;
        if (decision.outcome === "retry_exhausted") await warn(skipLine);
        else await info(skipLine);
        if (decision.outcome === "retry_exhausted") {
          return { action: "fail", reason: `顾问审阅未完成（retry_exhausted）：${skipReasonLabel(decision.reason)}` };
        }
        return { action: "pass" };
      }
      attempt.take(decision.claim);
      if (!validateConfig(cfg)) {
        attempt.release("设置未确认或已变更，暂停审阅");
        return await invalidConfigHookResult(cfg);
      }

      advisorCalled = true;
      result = await runAdvisor({
        st, phase: "同步定期审阅",
        target,
        cfg: effectiveCfg,
        systemPrompt: input.systemPrompt,
        prompt: input.projection.text,
        images: input.images,
        signal: lifecycle.signal,
      });
      budget = result.budget ?? null;
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);

      const rawOutcome = normalizeAdvisorOutcome(result, isSilent);
      let outcome = rawOutcome;
      const late = lateOutcomeOf();
      if (late) outcome = late;
      attempt.settle(
        outcome,
        outcome === rawOutcome ? result.error : outcome === "timed_out" ? outcomeReasonText("timed_out", effectiveTimeoutMs) : syncWaitAbortReason(outcome),
      );
      if (wait.signal.aborted) {
        const reason = syncWaitAbortReason(outcome);
        await recordSyncFailure(st, "review", outcome, reason, startedAt, target, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (lifecycle.aborted()) {
        if (outcome === "timed_out") {
          const reason = outcomeReasonText("timed_out", effectiveTimeoutMs);
          await recordSyncFailure(st, "review", "timed_out", reason, startedAt, target, budget, turn);
          return { action: "fail", reason: `顾问审阅未完成（timed_out）：${reason}` };
        }
        const cancelledOutcome = outcome === "steered" ? "steered" : "cancelled";
        await recordSyncFailure(st, "review", cancelledOutcome, syncWaitAbortReason(cancelledOutcome), startedAt, target, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (!isAnsweredOutcome(outcome)) {
        const reason = failureText(outcome, result);
        await recordSyncFailure(st, "review", outcome, reason, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（${outcome}）：${reason}` };
      }

      if (outcome === "no_concerns") {
        st.stats.reviews += 1;
        st.stats.lastAt = Date.now();
        recordAdvisorCall("review", result, outcome, { persist: false });
        structuredResult(st, "review", { outcome, elapsedMs: result.elapsedMs, model: result.model || targetModel(target), error: null, budget }, turn);
        st.stats.silent += 1;
        return { action: "pass" };
      }

      const fittedEntry = reviewEntry({
        customType: TRUSTED_PATROL_CUSTOM_TYPE,
        content: buildPatrolText(result.text, { first: !st.notified, sync: true }),
        phase: source === "native" ? NATIVE_REVIEW_WORDS.review : LEGACY_REVIEW_WORDS.review,
        round: Number.isInteger(invocation?.round) && invocation.round >= 0 ? invocation.round : 0,
        meta: { model: result.model, truncated: outcome === "truncated" },
      });
      if (!fittedEntry.ok) {
        // 条目收敛后仍不合法：不写无效条目，按未完成放行；成功统计与调用记录只在条目有效时计一次。
        await recordSyncFailure(st, "review", "unknown", `顾问建议无法满足宿主条目限制（${fittedEntry.reason}）`, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（条目无效：${fittedEntry.reason}）` };
      }
      const entry = fittedEntry.entry;
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      st.stats.reviews += 1;
      st.stats.lastAt = Date.now();
      if (outcome === "truncated") st.stats.truncated += 1;
      recordAdvisorCall("review", result, outcome, { persist: false });
      structuredResult(st, "review", { outcome, elapsedMs: result.elapsedMs, model: result.model || targetModel(target), error: null, budget }, turn);
      st.notified = true;
      st.stats.injected += 1;
      if (cfg.debug) await debug(`hana-advisor-mode debug: ${tag} appended chars=${entry.content.length} bytes=${fittedEntry.bytes}`);
      return { action: "append", entries: [entry] };
    } catch (error) {
      if (controlStale(cfg)) return disabledResult();
      const reason = reasonOf(error);
      if (settled) {
        // 名额已结算（claim 已清空）：不二次结算、不重复记调用；返回安全放行结果。
        const cancelFamily = settledOutcome === "cancelled" || settledOutcome === "steered";
        if (cancelFamily) return controlStale(cfg) ? disabledResult() : { action: "cancel" };
        return { action: "fail", reason: `顾问审阅未完成（${settledOutcome || "unknown"}）：${reason}` };
      }
      const called = advisorCalled;
      // 先看是否已中止/换轮：取消类结局优先于把异常当技术失败，避免取消路径异常误耗重试。
      const late = lateOutcomeOf();
      if (late) attempt.settle(late, outcomeReasonText(late, effectiveTimeoutMs));
      else if (called) attempt.settle("provider_error", reason);
      else attempt.release(reason);
      const caughtOutcome = late || (called ? "provider_error" : "unknown");
      const caughtReason = late ? outcomeReasonText(late, effectiveTimeoutMs) : reason;
      await recordSyncFailure(st, "review", caughtOutcome, caughtReason, startedAt, target, budget, turn);
      if (late === "cancelled" || late === "steered") return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      return { action: "fail", reason: `顾问审阅未完成（${caughtOutcome}）：${caughtReason}` };
    } finally {
      attempt.releaseUnsettled("unsettled-exit");
      wait.dispose();
      if (clearWaiting) await clearWaiting();
      untrack();
      lifecycle.dispose();
      if (st.reviewOwner === reviewOwner) st.reviewing = false;
      gate.release();
      void store.save();
    }
  }

  /**
   * agent/before-delivery（旧热补丁通道）与 agent/review-before-delivery（宿主原生通道）：
   * 最终答复前同步审顾问；有实质意见就让宿主持久追加并让同一次执行继续修订。两条通道共用本函数。
   */
  async function handleBeforeDelivery(invocation, options = {}) {
    if (runtimeHooks.channel === "none") return undefined;
    const source = options.source === "native" ? "native" : "legacy";
    // 会话级关闭：原生通道返回 undefined（宿主记 skipped，不会说成“审阅通过”）；旧通道保持 pass。
    const disabled = () => (source === "native" ? undefined : disabledResult());
    const phase = source === "native" ? NATIVE_REVIEW_WORDS.delivery : LEGACY_REVIEW_WORDS.delivery;
    const tag = source === "native" ? "sync native-delivery" : "sync before-delivery";
    const receivedAt = Date.now();
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const ticket = control.ticket();
    const cfg = await readConfirmedConfig(phase, invocation?.session, ticket);
    if (!cfg && ticket !== control.ticket()) return disabledResult();
    if (!cfg) return controlStale(cfg) ? disabledResult() : configChangedResult();
    applyToolWanted(cfg);
    if (cfg.sessionAdvisor === "off") return disabled();
    if (cfg.mode !== "periodic") return undefined;

    // 注册成功不等于已授权：该阶段可靠读到未授权时直接放行，把交付审阅交给后台路径。
    const runtime = await resolveReviewRuntime(cfg);
    if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
    if (runtime.syncPhases?.delivery?.denied) {
      if (cfg.debug) await debug(`hana-advisor-mode debug: ${tag} skipped reason=not-authorized`);
      return undefined;
    }
    // 宿主策略只在实收声明后使用；原生通道不传 reviewPolicy，改用载荷里的绝对 deadlineMs。
    const hostPolicy = source === "native" ? NO_HOST_POLICY : readHostPolicy(invocation, phase);
    if (source === "native") runtimeState.lastHostPolicy = NO_HOST_POLICY;
    const nativeDeadlineMs = source === "native" && Number.isFinite(invocation?.deadlineMs) ? invocation.deadlineMs : null;

    const message = invocation?.message;
    if (!isFinalAssistantMessage(message)) return undefined;

    if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
    if (cfg.sessionAdvisor === "off") return disabled();
    const hostRound = Number.isInteger(invocation?.round) && invocation.round >= 0 ? invocation.round : null;
    // 轮次上限：原生通道用注册时传给宿主的 maxRevisions（宿主允许的上限 2）；
    // 旧通道优先用宿主声明的 maxRevisions，否则用 App 自身上限（与 V3 默认 3 一致）。
    const maxRounds = source === "native" ? NATIVE_REVIEW_MAX_REVISIONS : hostPolicy.valid ? hostPolicy.policy.maxRevisions : EARLY_DELIVERY_MAX_ROUNDS;

    const key = keyFor(cfg);
    const st = state.for(key);
    const startedAt = Date.now();
    /** 达到修订轮次上限：写入未送审统计与 max_rounds 结论，不签发回执，放行；同一轮只记一次日志。 */
    const finishAtRoundLimit = async (round) => {
      st.stats.notTriggered += 1;
      // 上限后的新稿没有再验收：明确显示「达到上限，未确认」，不签发回执。
      structuredResult(st, "delivery", {
        outcome: "not_triggered",
        elapsedMs: Date.now() - startedAt,
        reason: "max_rounds",
        error: null,
        decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "max_rounds", coverage: null }),
      }, st.turn);
      if (st.syncBudgetNotified !== round) {
        st.syncBudgetNotified = round;
        await warn(`hana-advisor-mode: 交付修订达到上限（${maxRounds} 轮），放行结束；新稿未再验收`);
      }
      return { action: "pass" };
    };
    // 宿主给的 round 已到上限：不必读会话，统一走统计与结论写入（原生通道的 round 恒为非负整数，以前在这里直接早退会绕过统计）。
    if (hostRound !== null && hostRound >= maxRounds) return await finishAtRoundLimit(hostRound);
    if (st.deliveryReviewing) return undefined;
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      void store.save();
      return undefined;
    }

    const deliveryOwner = Symbol("delivery");
    st.deliveryOwner = deliveryOwner;
    st.deliveryReviewing = true;
    const turn = st.turn;
    const sessionRef = { sessionId, sessionPath };
    // 共用预算函数：旧通道从收到事件开始计时、扣除配置与权限探测耗时；原生通道用宿主给的绝对 deadlineMs；
    // 宿主声明 reviewPolicy 时优先用宿主上限。
    const hookBudget = resolveHookBudget({ cfgTimeoutMs: cfg.timeoutMs, elapsedMs: Date.now() - receivedAt, hostPolicy, nativeDeadlineMs });
    runtimeState.lastBudgetSource = hookBudget.source;
    if (!hookBudget.sufficient) {
      // 剩余预算不足最低调用预算：不启动模型，记 insufficient_budget，不签发回执。
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      if (st.deliveryOwner === deliveryOwner) {
        st.deliveryReviewing = false;
        st.deliveryOwner = null;
      }
      gate.release();
      structuredResult(st, "delivery", {
        outcome: "not_triggered",
        elapsedMs: Date.now() - startedAt,
        reason: "insufficient_budget",
        error: null,
        decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "insufficient_budget", coverage: null }),
      }, turn);
      await warn(`hana-advisor-mode: 同步交付审阅跳过（insufficient_budget）：剩余 ${hookBudget.remainingMs}ms，来源 ${hookBudget.source}`);
      return { action: "fail", reason: `顾问审阅未完成（insufficient_budget）：剩余预算 ${hookBudget.remainingMs} 毫秒不足最低调用预算` };
    }
    const effectiveTimeoutMs = hookBudget.remainingMs;
    const effectiveCfg = { ...cfg, timeoutMs: effectiveTimeoutMs };
    const targetModel = (target) => (target && target.model ? `${target.provider}/${target.model}` : "");
    // 先建等待控制与统一生命周期，再读会话：宿主停止/插话、设置关闭与总时限都覆盖读会话、模型解析与调用。
    const wait = createWaitControl({ sdk, invocation, sessionRef, meter: rpcMeter });
    const untrack = trackRequest(key, wait.controller);
    const lifecycle = createLifecycle({ deadlineMs: effectiveTimeoutMs, signals: [wait.signal] });
    let clearWaiting = null;
    let budget = null;
    let advisorCalled = false;
    let previousSyncHash = st.syncDeliveryHash;
    let previousSyncFailedKey = st.syncDeliveryFailedKey;
    let previousApproved = st.syncDeliveryApproved;
    let previousRevisionRequested = st.syncDeliveryRevisionRequested;
    let target = null;
    let branch = null;
    let result = null;
    let settled = false;
    let settledOutcome = null;
    /** 该路径的取消/中止结局：等待被中止、生命周期中止（含总时限）、换轮。没有则返回 null。 */
    const lateOutcomeOf = () => {
      if (wait.signal.aborted) return wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
      if (lifecycle.aborted()) return lifecycle.outcome();
      return st.turn !== turn ? "steered" : null;
    };
    // 答复哈希在入口就能算：即使生命周期在模型解析/读会话/等待状态阶段超时，也能尽可能绑定失败键。
    const answerHash = hashText(assistantTextOf(message));
    // 交付上下文去重键（既作成功去重键 syncDeliveryHash，也作失败键 syncDeliveryFailedKey）：
    // 同答复 + 同一请求证据（requestKey + progressKey）+ 有效模型/思考档次。
    // 尚未读到分支时用占位值（unresolved），模型取已解析或配置中的有效模型；读到后自然用真实证据。
    const deliveryContextKey = () => {
      const targetModelKey = target?.provider && target?.model ? `${target.provider}/${target.model}` : `${cfg.advisorProvider}/${cfg.advisorModel}`;
      return `${answerHash}|${branch?.requestKey || "no-user"}|${branch ? branch.progressKey : "unresolved"}|${targetModelKey}|${cfg.advisorThinkingLevel || ""}`;
    };
    const markFailedAttempt = () => {
      if (controlStale(cfg)) return;
      st.syncDeliveryHash = previousSyncHash;
      st.syncDeliveryApproved = previousApproved;
      st.syncDeliveryRevisionRequested = previousRevisionRequested;
      // 分支身份尚未读取成功时不缓存占位失败，后续钩子允许重新探测。
      st.syncDeliveryFailedKey = branch ? deliveryContextKey() : previousSyncFailedKey;
    };
    const restoreAttemptState = () => {
      if (controlStale(cfg)) return;
      st.syncDeliveryHash = previousSyncHash;
      st.syncDeliveryFailedKey = previousSyncFailedKey;
      st.syncDeliveryApproved = previousApproved;
      st.syncDeliveryRevisionRequested = previousRevisionRequested;
    };
    const abortResult = async (outcome, targetArg = null) => {
      const cancelled = outcome === "cancelled" || outcome === "steered";
      const reason = cancelled ? syncWaitAbortReason(outcome) : outcomeReasonText(outcome, effectiveTimeoutMs);
      // 超时等技术失败登记失败键（同答复同配置重遇快速 fail）；取消/打断保持可重审。
      settled = true;
      settledOutcome = outcome;
      if (cancelled) restoreAttemptState();
      else markFailedAttempt();
      await recordSyncFailure(st, "delivery", outcome, reason, startedAt, targetArg, budget, turn);
      if (cancelled) return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      return { action: "fail", reason: `顾问审阅未完成（${outcome}）：${reason}` };
    };
    try {
      const waitingStep = await beginWaitingStatus(sessionRef, "顾问交付前审阅中", lifecycle, cfg);
      clearWaiting = waitingStep;

      const readStep = await lifecycle.guard(readSessionEntries(invocation.session));
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      if (wait.signal.aborted) {
        const outcome = wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
        restoreAttemptState();
        await recordSyncFailure(st, "delivery", outcome, syncWaitAbortReason(outcome), startedAt, null, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (readStep.aborted) return await abortResult(readStep.outcome);
      if (readStep.error) {
        await recordSyncFailure(st, "delivery", "unknown", `读取会话失败（${reasonOf(readStep.error)}）`, startedAt, null, budget, turn);
        return { action: "fail", reason: "读取会话失败" };
      }
      const messages = withFinalMessage(linearizeEntries(readStep.value.entries, readStep.value.leafId), message);
      branch = analyzeDeliveryBranch(messages);
      if (st.syncDeliveryRequestKey !== branch.requestKey) {
        st.syncDeliveryRequestKey = branch.requestKey;
        st.syncDeliveryHash = null;
        st.syncDeliveryApproved = false;
        st.syncDeliveryRevisionRequested = false;
        st.syncDeliveryFailedKey = null;
        st.syncDeliveryRounds = 0;
        st.syncBudgetNotified = null;
      }
      previousSyncHash = st.syncDeliveryHash;
      previousSyncFailedKey = st.syncDeliveryFailedKey;
      previousApproved = st.syncDeliveryApproved;
      previousRevisionRequested = st.syncDeliveryRevisionRequested;
      const round = hostRound ?? st.syncDeliveryRounds;
      if (round >= maxRounds) return await finishAtRoundLimit(round);

      // 同一份最终答复在同一份请求证据下已经处理过（模型没有改就再交一次）：不再重复审，避免循环。
      // 「处理过」不等于「明确无意见」：同文再次出现一律普通 pass，不从重复命中推出通过，也不签发第二张回执。
      // 新增工具证据、换模型或思考档次后键不同，允许重新审阅。
      if (st.syncDeliveryHash === deliveryContextKey()) {
        st.stats.duplicates += 1;
        const wasApproved = st.syncDeliveryApproved === true;
        const afterRevision = st.syncDeliveryRevisionRequested === true;
        const duplicateDecision = buildDecision({
          status: DECISION_STATUSES.SKIPPED,
          reason: afterRevision ? "unchanged_after_revision" : "duplicate_answer",
          coverage: null,
        });
        structuredResult(st, "delivery", {
          outcome: "skipped_duplicate",
          elapsedMs: Date.now() - startedAt,
          reason: "already_reviewed",
          error: null,
          decision: duplicateDecision,
        }, turn);
        if (cfg.debug) {
          await debug(`hana-advisor-mode debug: ${tag} skipped duplicate answer (approved=${wasApproved} afterRevision=${afterRevision})`);
        }
        // 重复命中一律普通 pass：pass 不携带 entries，也不带 reviewed/outcome。
        return { action: "pass" };
      }

      const targetStep = await lifecycle.guard(config.resolveModel(cfg));
      if (!validateConfig(cfg)) return await invalidConfigHookResult(cfg);
      if (targetStep.aborted) return await abortResult(targetStep.outcome);
      if (targetStep.error) {
        await recordSyncFailure(st, "delivery", "provider_error", reasonOf(targetStep.error), startedAt, null, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（provider_error）：${reasonOf(targetStep.error)}` };
      }
      target = targetStep.value;
      // 失败键绑定：同答复 + 同一请求证据（requestKey + progressKey）+ 有效模型与思考档次。
      // 换模型/换档次/新证据后键不同，仍会重新审阅；同答复同配置重遇只跳过不冒充已审。
      const failureKey = deliveryContextKey();
      if (st.syncDeliveryFailedKey === failureKey) {
        structuredResult(st, "delivery", { outcome: "not_triggered", elapsedMs: Date.now() - startedAt, reason: "previous_failure", error: "同答复上次审阅未完成，本轮不重复调用", decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "previous_failure", coverage: null }) }, turn);
        await warn("hana-advisor-mode: 同步交付审阅跳过：同答复同配置上次审阅未完成，不冒充已审，返回 fail 放行");
        return { action: "fail", reason: "顾问审阅未完成（上次同答复审阅失败，本轮未重审）" };
      }
      previousSyncHash = st.syncDeliveryHash;
      previousSyncFailedKey = st.syncDeliveryFailedKey;
      previousApproved = st.syncDeliveryApproved;
      previousRevisionRequested = st.syncDeliveryRevisionRequested;
      // 进行中的尝试不能当作已审：清掉成功哈希；失败则记入 failedKey，重遇返回 fail。
      st.syncDeliveryHash = null;
      st.syncDeliveryFailedKey = null;
      st.syncDeliveryApproved = false;
      st.syncDeliveryRevisionRequested = false;
      if (target.error) {
        markFailedAttempt();
        await recordSyncFailure(st, "delivery", "model_unavailable", target.error, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（model_unavailable）：${target.error}` };
      }

      const input = buildAdvisorInput(messages, {
        cfg,
        target,
        focus: DELIVERY_FOCUS,
        promptFn: deliveryPrompt,
        finalMessage: message,
        requestTargetId: branch.lastUserEntryId || null,
      });
      if (!input.projection.count) {
        markFailedAttempt();
        await recordSyncFailure(st, "delivery", "unknown", "没有可审阅的记录", startedAt, target, budget, turn);
        return { action: "fail", reason: "没有可审阅的记录" };
      }
      const coverage = input.projection.coverage;

      if (!validateConfig(cfg)) {
        restoreAttemptState();
        return await invalidConfigHookResult(cfg);
      }
      advisorCalled = true;
      result = await runAdvisor({
        st, phase: "同步交付审阅",
        target,
        cfg: effectiveCfg,
        systemPrompt: input.systemPrompt,
        prompt: input.projection.text,
        images: input.images,
        signal: lifecycle.signal,
      });
      budget = result.budget ?? null;
      if (!validateConfig(cfg)) {
        restoreAttemptState();
        return await invalidConfigHookResult(cfg);
      }

      const rawOutcome = normalizeAdvisorOutcome(result, isSilent);
      let outcome = rawOutcome;
      const late = lateOutcomeOf();
      if (late) outcome = late;
      settled = true;
      settledOutcome = outcome;
      if (wait.signal.aborted) {
        restoreAttemptState();
        await recordSyncFailure(st, "delivery", outcome, syncWaitAbortReason(outcome), startedAt, target, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (lifecycle.aborted()) {
        if (outcome === "timed_out") {
          // 模型调用阶段超时是技术失败：登记失败键，同答复同配置重遇直接 fail，不再发起第二次模型调用。
          markFailedAttempt();
          const reason = outcomeReasonText("timed_out", effectiveTimeoutMs);
          await recordSyncFailure(st, "delivery", "timed_out", reason, startedAt, target, budget, turn);
          return { action: "fail", reason: `顾问审阅未完成（timed_out）：${reason}` };
        }
        restoreAttemptState();
        const cancelledOutcome = outcome === "steered" ? "steered" : "cancelled";
        await recordSyncFailure(st, "delivery", cancelledOutcome, syncWaitAbortReason(cancelledOutcome), startedAt, target, budget, turn);
        return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      }
      if (!isAnsweredOutcome(outcome)) {
        const reason = failureText(outcome, result);
        markFailedAttempt();
        await recordSyncFailure(st, "delivery", outcome, reason, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（${outcome}）：${reason}` };
      }
      // 「处理过」与「明确无意见」分开记录：去重键只防重复调用，不代表通过。
      st.syncDeliveryHash = deliveryContextKey();
      st.syncDeliveryFailedKey = null;
      st.syncDeliveryApproved = false;
      st.syncDeliveryRevisionRequested = false;

      // 本次执行是否仍然有效：配置代际、轮次、授权未撤销、signal 未中止。返回前不再插入异步调用。
      const current = validateConfig(cfg) && st.turn === turn && !wait.signal.aborted && !lifecycle.aborted();
      const decision = decideDelivery({ message, result, outcome, coverage, current });

      if (outcome === "no_concerns") {
        st.stats.deliveries += 1;
        st.stats.lastAt = Date.now();
        recordAdvisorCall("delivery", result, outcome, { persist: false });
        structuredResult(st, "delivery", {
          outcome,
          elapsedMs: result.elapsedMs,
          model: result.model || targetModel(target),
          error: null,
          budget,
          decision,
        }, turn);
        st.stats.silent += 1;
        // 唯一签发点：全部条件成立才返回 reviewed/outcome；其余一律普通 pass。
        if (canApprove({ message, result, outcome, coverage, current })) {
          st.syncDeliveryApproved = true;
          return { action: "pass", reviewed: true, outcome: "no_concerns" };
        }
        if (cfg.debug) {
          await debug(`hana-advisor-mode debug: ${tag} silent without receipt (${decision.reason || "unknown"})`);
        }
        return { action: "pass" };
      }

      const fittedEntry = reviewEntry({
        customType: TRUSTED_DELIVERY_CUSTOM_TYPE,
        content: buildDeliveryText(result.text),
        phase,
        round,
        meta: { model: result.model, truncated: outcome === "truncated" },
      });
      if (!fittedEntry.ok) {
        // 条目收敛后仍不合法：不写无效条目，也不把返回意见当作宿主已采纳；失败只走 recordSyncFailure，避免双倍记账。
        markFailedAttempt();
        await recordSyncFailure(st, "delivery", "unknown", `顾问建议无法满足宿主条目限制（${fittedEntry.reason}）`, startedAt, target, budget, turn);
        return { action: "fail", reason: `顾问审阅未完成（条目无效：${fittedEntry.reason}）` };
      }
      const entry = fittedEntry.entry;
      if (cfg.debug) await debug(`hana-advisor-mode debug: ${tag} revise round=${round} chars=${entry.content.length} bytes=${fittedEntry.bytes}`);
      if (!validateConfig(cfg)) {
        restoreAttemptState();
        return await invalidConfigHookResult(cfg);
      }
      // 全部校验通过后才记交付统计/轮次/修订标记：任何早退都不虚增状态。
      st.stats.deliveries += 1;
      st.stats.lastAt = Date.now();
      if (outcome === "truncated") st.stats.truncated += 1;
      recordAdvisorCall("delivery", result, outcome, { persist: false });
      const finalCurrent = validateConfig(cfg) && st.turn === turn && !wait.signal.aborted && !lifecycle.aborted();
      structuredResult(st, "delivery", {
        outcome,
        elapsedMs: result.elapsedMs,
        model: result.model || targetModel(target),
        error: null,
        budget,
        decision: decideDelivery({ message, result, outcome, coverage, current: finalCurrent }),
      }, turn);
      st.stats.delivered += 1;
      if (hostRound === null) st.syncDeliveryRounds = round + 1;
      st.syncDeliveryRevisionRequested = true;
      // 只能称「已请求修订」；无宿主确认不能称「已写入」。
      return { action: "revise", entries: [entry] };
    } catch (error) {
      if (controlStale(cfg)) return disabledResult();
      const reason = reasonOf(error);
      if (settled) {
        // 名额/状态已结算：不二次记账、不重复记调用；按已结算结局安全返回。
        const cancelFamily = settledOutcome === "cancelled" || settledOutcome === "steered";
        if (cancelFamily) return controlStale(cfg) ? disabledResult() : { action: "cancel" };
        return { action: "fail", reason: `顾问审阅未完成（${settledOutcome || "unknown"}）：${reason}` };
      }
      const called = advisorCalled;
      // 先看是否已中止/换轮：取消类结局优先于把异常当技术失败，避免取消路径异常误耗重试或误记失败键。
      const late = lateOutcomeOf();
      const caughtOutcome = late || (called ? "provider_error" : "unknown");
      const caughtReason = late ? outcomeReasonText(late, effectiveTimeoutMs) : reason;
      settled = true;
      settledOutcome = caughtOutcome;
      // 未预期异常发生在尝试中：不保留成功哈希；技术失败登记失败键，取消/打断恢复调用前状态。
      if (late === "cancelled" || late === "steered") restoreAttemptState();
      else st.syncDeliveryHash = previousSyncHash;
      if (!(late === "cancelled" || late === "steered")) {
        // 能算出答复/模型/分支就尽量登记失败键，重遇返回 fail 不冒充已审。
        st.syncDeliveryFailedKey = deliveryContextKey();
      }
      await recordSyncFailure(st, "delivery", caughtOutcome, caughtReason, startedAt, target, budget, turn);
      if (late === "cancelled" || late === "steered") return controlStale(cfg) ? disabledResult() : { action: "cancel" };
      return { action: "fail", reason: `顾问审阅未完成（${caughtOutcome}）：${caughtReason}` };
    } finally {
      wait.dispose();
      if (clearWaiting) await clearWaiting();
      untrack();
      lifecycle.dispose();
      if (st.deliveryOwner === deliveryOwner) st.deliveryReviewing = false;
      gate.release();
      void store.save();
    }
  }

  // ── 换轮归零：新一轮开始时计数清零、待发建议作废 ───────────────────
  // 宿主只在用户打开 app/hooks.agent-before-start 时才调用这个钩子。没打开时计数按整个会话累计，
  // 追加前的过期核对仍然拦得住上一轮的建议。
  async function handleBeforeStart(invocation) {
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    // 换轮先按原始会话引用取消配置读取前的待确认请求：不等待身份解析，解析挂起或失败也能及时停止旧请求。
    const pendingCancelled = cancelPendingRequests(invocation.session, "steered");
    const record = control.known(invocation.session) || await control.resolve(invocation.session);
    if (!record) {
      if (pendingCancelled > 0) await info(`hana-advisor-mode: 新一轮开始，取消 ${pendingCancelled} 个在途顾问请求`);
      return undefined;
    }
    const key = record.key;
    // 换轮时取消该会话在途的顾问请求（避免旧轮请求继续消耗）；不触碰主模型回合。
    const cancelled = cancelSessionRequests(key, "steered") + pendingCancelled;
    // 在任何 await 前推进轮次，取消回包的微任务不能抢先写入新轮最近结果。
    startTurn(state.for(key));
    // 新一轮开始：只清本会话的到点标记（startTurn 内）。全局 after-tools 句柄仍被其他会话用到时保留，
    // 不能因 B 换轮摘掉 A 还要用的句柄（摘除会 abort 在途回调）；确无会话再用才摘。
    if (runtimeHooks.afterToolsMode === "on-demand") void runtimeHooks.disarmAfterToolsReviewerIfIdle();
    if (cancelled > 0) await info(`hana-advisor-mode: 新一轮开始，取消 ${cancelled} 个在途顾问请求`);
    void store.save();
    // 新一轮开始时把输入栏等待状态隐藏（上轮异常中断时也不会遗留「顾问审阅中」）。
    void setInputStatus({ sessionId, sessionPath }, false);
    // 每轮开始重读一次设置：到了这里应用设置表肯定已登记，切模式后的第一个新轮就能纠正。
    void reconcileAdvisorTool();
    void refreshToggle(invocation.session);
    return undefined;
  }

  // ── 宿主原生审阅通道（1.6.75+）：agent/review-after-tools 与 agent/review-before-delivery ──
  // 宿主在每一轮带工具结果的助手回合结束后调 after-tools，在无工具调用的最终答复前调 before-delivery。
  // 宿主负责等待、写审阅消息（hana.app.review）、要求修订与继续执行；本条只负责读载荷、调顾问、返回原生结果。
  async function handleNativeAfterTools(invocation) {
    if (runtimeHooks.channel !== "native") return undefined;
    const normalized = nativeAfterToolsInvocation(invocation);
    runtimeHooks.enterAfterTools();
    let out;
    try {
      out = normalized ? toNativeReviewResult(await handlePreRequest(normalized, { source: "native" }), "review") : undefined;
      // logger 缓慢也算在途：日志完毕才更新完成时刻并排摘除，中途别的会话换轮不能摘掉尚未返回的句柄。
      await info(`hana-advisor-mode: 原生审阅返回 word=${NATIVE_REVIEW_WORDS.review} revision=${invocation?.revision ?? "?"} action=${out?.action ?? "undefined"}`);
      return out;
    } finally {
      // 最外 finally 最后更新：此前仍在途；这里不再有 await，返回值之后才释放在途计数与摘除计时。
      runtimeHooks.leaveAfterTools();
    }
  }

  async function handleNativeBeforeDelivery(invocation) {
    if (runtimeHooks.channel !== "native") return undefined;
    const normalized = nativeBeforeDeliveryInvocation(invocation);
    if (!normalized) return undefined;
    const out = toNativeReviewResult(await handleBeforeDelivery(normalized, { source: "native" }), "delivery");
    await info(`hana-advisor-mode: 原生审阅返回 word=${NATIVE_REVIEW_WORDS.delivery} revision=${invocation?.revision ?? "?"} action=${out?.action ?? "undefined"}`);
    return out;
  }

  return { readHostPolicy, withTurnMessages, reviewEntry, recordSyncFailure, handlePreRequest, handleBeforeDelivery, handleBeforeStart, handleNativeAfterTools, handleNativeBeforeDelivery };
}
