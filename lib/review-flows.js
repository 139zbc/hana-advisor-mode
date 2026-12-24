// 后台定期审阅与交付前审阅流程（从 index.js 拆出的 review-flows 模块）：
// startReview（工具步骤到点后的后台定期审阅）、handlePostExecute（tools/post-execute 后台计数与建议注入）、
// startDeliveryReview / handlePostAssistant（最终答复后的后台交付审阅）、isStaleAdvice / deliveryLanded 辅助。
// 函数体原样迁入；宿主/状态/存储/审阅结果写入与工具对账等依赖由 index.js 通过 createReviewFlows(deps) 注入。
import crypto from "node:crypto";
import { isAnsweredOutcome, isFailureOutcome } from "./advisor.js";
import { createAttemptScope } from "./attempt-scope.js";
import {
  DELIVERY_CUSTOM_TYPE,
  TRUSTED_DELIVERY_CUSTOM_TYPE,
  analyzeDeliveryBranch,
  deliveryObjectKey,
  isFinalAssistantMessage,
  linearizeEntries,
  linearizeEntryChain,
  withFinalMessage,
} from "./context.js";
import { buildDeliveryText, buildPatrolText, deliveryPrompt, isSilent, patrolPrompt } from "./prompts.js";
import { DECISION_STATUSES, buildDecision } from "./review-decision.js";
import { buildUnreviewedNotice, decideReviewAttempt, fingerprintRequest } from "./review-policy.js";
import { outcomeReasonText } from "./lifecycle.js";
import { applyOutcomeFailureStats, normalizeAdvisorOutcome } from "./review-runner.js";
import {
  contentShape,
  failureText,
  isOwnToolInvocation,
  isSubagentSession,
  shapeName,
  toolResultMessage,
} from "./review-helpers.js";
import { reasonOf } from "./config.js";
import { resetDeliveryRequest } from "./state.js";

/**
 * 创建后台审阅流程。deps 注入 index.js 依赖：
 * sdk、config、rpcMeter、state、store、runner、runtimeHooks、warn、info、debug、keyFor、validateConfig、
 * readConfirmedConfig、readSessionEntries、applyToolWanted、resolveReviewRuntime、runAdvisor、buildAdvisorInput、
 * structuredResult、recordAdvisorCall、recordPolicySkip，以及交付审阅常量 DELIVERY_FOCUS / DELIVERY_MAX_REVIEWS /
 * DELIVERY_RETRY_BACKOFF_MS。
 */
export function createReviewFlows({
  sdk,
  config,
  rpcMeter,
  state,
  store,
  runner,
  runtimeHooks,
  warn,
  info,
  debug,
  keyFor,
  validateConfig,
  readConfirmedConfig,
  readSessionEntries,
  applyToolWanted,
  resolveReviewRuntime,
  runAdvisor,
  buildAdvisorInput,
  structuredResult,
  recordAdvisorCall,
  recordPolicySkip,
  DELIVERY_FOCUS,
  DELIVERY_MAX_REVIEWS,
  DELIVERY_RETRY_BACKOFF_MS,
}) {
  function startReview({ sessionKey, st, invocation, cfg }) {
    const reviewOwner = Symbol("review");
    if (!runner.claim(st, { runningField: "reviewing", ownerField: "reviewOwner", ownerSymbol: reviewOwner })) return;
    const turn = st.turn;
    const startedAt = Date.now();
    const targetModel = (target) => (target && target.model ? `${target.provider}/${target.model}` : "");
    // 统一生命周期：模型解析 + 读会话 + 顾问调用共用一个总时限；会话取消（新轮/关闭）可中止整个请求。
    // 后台定期审阅不接 callback 级 invocation.signal；复用等待控制（无宿主 signal）做插话轮询（pendingMessageCount）。
    const reviewRun = runner.openSession({ sessionKey, sessionRef: invocation.session, deadlineMs: cfg.timeoutMs });
    const lifecycle = reviewRun.lifecycle;
    runner.launch({
      st,
      runningField: "reviewing",
      ownerField: "reviewOwner",
      ownerSymbol: reviewOwner,
      session: reviewRun,
      work: async () => {
      let userCount = null;
      let requestKey = null;
      let advisorCalled = false;
      let target = null;
      let contextHash = "";
      let budget = null;
      let result = null;
      let settled = false;
      let settledOutcome = null;
      const attempt = createAttemptScope({
        st, turn, kind: "review", getContextHash: () => contextHash,
        onSettle: (outcome) => { settled = true; settledOutcome = outcome; },
        onRelease: () => { settled = true; settledOutcome = "cancelled"; },
      });
      const recordFailure = async (outcome, reason, settlement = null, target = null, budget = null) => {
        applyOutcomeFailureStats(st, outcome);
        const record = settlement || {
          outcome,
          text: "",
          usage: null,
          usageKnown: false,
          elapsedMs: Date.now() - startedAt,
          model: targetModel(target),
          error: reason,
        };
        recordAdvisorCall("review", record, outcome, { persist: false });
        structuredResult(st, "review", { outcome, elapsedMs: record.elapsedMs, model: record.model || targetModel(target), error: reason, budget }, turn);
        // 安全回传主模型未审状态：技术失败/超时（非取消、非打断）且仍属同一轮时，下一次工具结果附未完成提示。
        if (validateConfig(cfg) && outcome !== "cancelled" && outcome !== "steered" && st.turn === turn) {
          st.pendingNotice = {
            text: buildUnreviewedNotice({ outcome, error: reason }),
            at: Date.now(),
            turn,
            userCount,
            requestKey,
            outcome,
          };
        }
        if (outcome === "cancelled" || outcome === "steered") {
          await info(`hana-advisor-mode: 定期审阅已取消：${reason}`);
        } else {
          await warn(`hana-advisor-mode: 定期审阅失败，放行：${reason}`);
        }
      };
      try {
        if (!validateConfig(cfg)) return;
        const targetStep = await lifecycle.guard(config.resolveModel(cfg));
        if (targetStep.aborted) {
          await recordFailure(targetStep.outcome, outcomeReasonText(targetStep.outcome, lifecycle.deadlineMs), null, null);
          return;
        }
        if (targetStep.error) {
          await recordFailure("provider_error", reasonOf(targetStep.error), null, null);
          return;
        }
        if (!validateConfig(cfg)) return;
        target = targetStep.value;
        if (target.error) {
          await recordFailure("model_unavailable", target.error, null, target);
          return;
        }

        const readStep = await lifecycle.guard(readSessionEntries(invocation.session));
        if (readStep.aborted) {
          await recordFailure(readStep.outcome, outcomeReasonText(readStep.outcome, lifecycle.deadlineMs), null, target);
          return;
        }
        if (readStep.error) {
          await recordFailure("unknown", `读取会话失败（${reasonOf(readStep.error)}）`, null, target);
          return;
        }
        if (!validateConfig(cfg)) return;
        let messages = linearizeEntries(readStep.value.entries, readStep.value.leafId);
        messages = [...messages, toolResultMessage(invocation)];
        // 待发建议/未审提示的归属：用户消息条数 + 最后用户条目标识（分支切换/同数换请求也能辨别）。
        const branch = analyzeDeliveryBranch(messages);
        userCount = branch.userCount;
        requestKey = branch.requestKey;

        const input = buildAdvisorInput(messages, { cfg, target, promptFn: patrolPrompt });
        const projection = input.projection;
        if (!projection.count) {
          await recordFailure("unknown", "没有可审阅的记录", null, target);
          return;
        }

        // 同一轮内相同送审上下文（含模型与思考档次）+ 类型去重：成功最多 1 次；技术失败可重试 1 次（总尝试 2）；取消不缓存。
        contextHash = fingerprintRequest({
          systemPrompt: input.systemPrompt,
          prompt: projection.text,
          images: input.images,
          model: `${target.provider}/${target.model}`,
          thinkingLevel: cfg.advisorThinkingLevel || "",
        });
        const decision = decideReviewAttempt(st.policy, { turn, kind: "review", contextHash });
        if (!decision.allowed) {
          const elapsedMs = Date.now() - startedAt;
          recordPolicySkip(st, "review", decision, { elapsedMs, model: targetModel(target) });
          const skipLine = `hana-advisor-mode: 定期审阅跳过（${decision.outcome}/${decision.reason}）：相同上下文本轮已有结论或在途，不重复调用顾问`;
          if (decision.outcome === "retry_exhausted") await warn(skipLine);
          else await info(skipLine);
          return;
        }
        attempt.take(decision.claim);

        if (!validateConfig(cfg)) {
          attempt.release("设置未确认或已变更，暂停审阅");
          return;
        }
        advisorCalled = true;
        result = await runAdvisor({
          st, phase: "定期审阅",
          target,
          cfg,
          systemPrompt: input.systemPrompt,
          prompt: projection.text,
          images: input.images,
          signal: lifecycle.signal,
        });
        budget = result.budget ?? null;
        const rawOutcome = normalizeAdvisorOutcome(result, isSilent);
        const lateOutcome = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : null;
        const outcome = lateOutcome || rawOutcome;
        attempt.settle(outcome, outcome === rawOutcome ? result.error : outcomeReasonText(outcome, lifecycle.deadlineMs));
        if (!isAnsweredOutcome(outcome)) {
          const reason = lateOutcome ? outcomeReasonText(lateOutcome, lifecycle.deadlineMs) : failureText(outcome, result);
          await recordFailure(outcome, reason, { ...result, outcome }, target, budget);
          return;
        }

        st.stats.reviews += 1;
        st.stats.lastAt = Date.now();
        if (outcome === "truncated") {
          st.stats.truncated += 1;
          await warn("hana-advisor-mode: 顾问回复被输出上限截断，可调大 maxWords 或换模型");
        }
        recordAdvisorCall("review", result, outcome, { persist: false });
        structuredResult(st, "review", { outcome, elapsedMs: result.elapsedMs, model: result.model || targetModel(target), error: null, budget }, turn);
        // 后续审阅已完成：之前一次失败留下的未审提示不再回传（已过时）。
        if (st.pendingNotice) st.pendingNotice = null;

        if (outcome === "no_concerns") {
          st.stats.silent += 1;
          return;
        }
        if (st.turn !== turn || lifecycle.aborted()) {
          st.stats.dropped += 1;
          structuredResult(st, "review", { outcome: "steered", elapsedMs: result.elapsedMs, model: result.model || targetModel(target), error: "审阅结束时已开始新一轮，这次建议作废", budget }, turn);
          await info("hana-advisor-mode: 审阅期间开始了新一轮，这次建议作废");
          return;
        }
        if (!validateConfig(cfg)) return;
        // 只留最新一条；上一条还没送出去就丢弃并记一次 dropped。
        if (st.pendingAdvice) st.stats.dropped += 1;
        st.pendingAdvice = { text: result.text, at: Date.now(), userCount, requestKey, turn };
      } catch (error) {
        const reason = reasonOf(error);
        try {
          if (!settled) {
            const called = advisorCalled;
            // 先看是否已中止/换轮：取消类结局优先于把异常当技术失败，避免取消路径异常误耗重试。
            const late = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : null;
            if (late) attempt.settle(late, outcomeReasonText(late, lifecycle.deadlineMs));
            else if (called) attempt.settle("provider_error", reason);
            else attempt.release(reason);
            const caughtOutcome = late || (called ? "provider_error" : "unknown");
            const caughtReason = late ? outcomeReasonText(late, lifecycle.deadlineMs) : reason;
            const cancelled = caughtOutcome === "cancelled" || caughtOutcome === "steered";
            applyOutcomeFailureStats(st, caughtOutcome);
            recordAdvisorCall(
              "review",
              { outcome: caughtOutcome, text: "", usage: null, usageKnown: false, elapsedMs: Date.now() - startedAt, model: targetModel(target), error: caughtReason },
              caughtOutcome,
              { persist: false },
            );
            structuredResult(st, "review", { outcome: caughtOutcome, elapsedMs: Date.now() - startedAt, model: targetModel(target), error: caughtReason, budget }, turn);
            if (validateConfig(cfg) && !cancelled && st.turn === turn) {
              st.pendingNotice = {
                text: buildUnreviewedNotice({ outcome: caughtOutcome, error: caughtReason }),
                at: Date.now(),
                turn,
                userCount,
                requestKey,
                outcome: caughtOutcome,
              };
            }
            if (cancelled) await info(`hana-advisor-mode: 定期审阅已取消：${caughtReason}`);
            else await warn(`hana-advisor-mode: 定期审阅失败，放行：${caughtReason}`);
          } else {
            // 名额已结算（claim 已清空）：不二次结算、不重复记调用；只记一条日志。
            await warn(`hana-advisor-mode: 定期审阅已结算后出现异常（不再记失败）：${reason}`);
          }
        } catch {
          // 异常兜底本身再出错也不向后台 Promise 泄露未处理拒绝。
        }
      } finally {
        attempt.releaseUnsettled("unsettled-exit");
      }
      },
    });
  }

  /**
   * 待发建议/未审提示是不是上一轮留下的。审阅开始时记下了当时的用户消息条数与当前请求标识
   * （最后用户条目 id 或计数+文本哈希）；追加前再读一次会话，条数变了、或同计数但换了请求
   * （分支切换）都算过期。无法确认（缺字段、读会话失败）一律 fail-closed 按已过期处理。
   */
  async function isStaleAdvice(advice, session) {
    if (typeof advice?.userCount !== "number" || typeof advice?.requestKey !== "string" || !advice.requestKey) return true;
    try {
      const { entries, leafId } = await readSessionEntries(session);
      const branch = analyzeDeliveryBranch(linearizeEntries(entries, leafId));
      if (branch.userCount !== advice.userCount || branch.requestKey !== advice.requestKey) return true;
      // 待发结果完成后用户可能已排队但尚未落盘：有排队消息直接作废；查询失败或 pendingMessageCount 不是数字 0 也 fail-closed。
      rpcMeter.hit("sessions.context");
      const status = await sdk.sessions.context({
        ...(session?.sessionPath ? { sessionPath: session.sessionPath } : { sessionId: session?.sessionId }),
        scope: "all",
      });
      const pending = status?.pendingMessageCount;
      if (typeof pending !== "number" || (pending < 0)) {
        await warn(`hana-advisor-mode: 无法确认会话是否有排队消息（pending=${pending ?? "unknown"}），按安全策略作废待发建议`);
        return true;
      }
      if (pending > 0) {
        await info(`hana-advisor-mode: 会话已有排队消息（pending=${pending}），待发建议按过期处理`);
        return true;
      }
      return false;
    } catch (error) {
      await warn(`hana-advisor-mode: 核对建议是否过期时读会话失败，按已过期处理（fail-closed），不追加：${reasonOf(error)}`);
      return true;
    }
  }

  // ── 定期审阅：后台发起，下一次工具结果顺手追加（随工具结果落盘） ──
  async function handlePostExecute(invocation) {
    const toolName = typeof invocation?.toolName === "string" && invocation.toolName ? invocation.toolName : "?";
    const sessionPath = invocation?.session?.sessionPath || null;
    // 子代理会话在最早入口跳过，避免读取配置、同步工具可见性、计数或触发定期审阅。
    if (isSubagentSession(sessionPath)) return undefined;
    const cfg = await readConfirmedConfig("tools/post-execute", invocation?.session);
    if (!cfg) return undefined;
    // 顺手对一次工具可见性（设置变更不推送，钩子是最早能感知的时机）。
    applyToolWanted(cfg);

    // 本 App 自己的 advisor 调用（含 tool_call 桥接）不计工具执行次数，也不触发审阅。
    if (isOwnToolInvocation(invocation)) {
      if (cfg.debug) await debug(`hana-advisor-mode debug: tool=${toolName} skipped=own-advisor count=unchanged`);
      return undefined;
    }

    const sessionId = invocation?.session?.sessionId || null;
    if (!sessionId && !sessionPath) return undefined;

    const shape = contentShape(invocation?.content);
    if (!shape) {
      await warn(`hana-advisor-mode: 工具结果 content 形状不认识（${shapeName(invocation?.content)}），跳过`);
      return undefined;
    }

    // Early 同步审阅接管时（该阶段已注册且未被可靠判定为未授权），旧的后台审阅路径不再计数、不再发起。
    // 例外：原生通道的按需模式，由这里的 tools/post-execute 负责计数并在到点时注册 after-tools reviewer。
    const runtime = cfg.mode === "periodic" ? await resolveReviewRuntime(cfg) : null;
    const onDemandNative =
      runtimeHooks.channel === "native" &&
      runtimeHooks.afterToolsMode === "on-demand" &&
      runtime?.syncChannel === "native" &&
      runtime?.syncPhases?.review?.claimed === true;
    if (runtime?.syncPhases?.review?.claimed && !onDemandNative) {
      if (cfg.debug) await debug(`hana-advisor-mode debug: tool=${toolName} skipped=sync-review status=${runtime.syncStatus} count=unchanged`);
      return undefined;
    }
    if (cfg.mode !== "periodic") {
      if (cfg.debug) await debug(`hana-advisor-mode debug: tool=${toolName} skipped=mode-${cfg.mode} count=unchanged`);
      return undefined;
    }

    if (!validateConfig(cfg) || cfg.sessionAdvisor === "off") return undefined;
    const key = keyFor(cfg);
    const st = state.for(key);
    // 计数和统计都在这个 try 里改；离开前统一排一次写回，写回不等它。
    try {
      // 每次工具执行计 1（含错误结果 isError）；纯 assistant 消息不会走到这个钩子。
      st.toolCount += 1;
      if (cfg.debug) {
        await debug(
          `hana-advisor-mode debug: tool=${toolName} counted=1 count=${st.toolCount} every=${cfg.reviewEverySteps} error=${invocation?.isError === true}`,
        );
      }

      // 原生按需模式：到达审阅点才把 after-tools reviewer 注册到宿主，平时不注册（宿主也就不会每步发 skipped）。
      if (onDemandNative) {
        const every = cfg.reviewEverySteps;
        const crossed = Math.floor(st.toolCount / every) > Math.floor((st.toolCount - 1) / every);
        if (crossed && !st.reviewing) {
          st.nativeReviewDue = true;
          st.nativeReviewDueAt = Date.now();
          await runtimeHooks.armAfterToolsReviewer();
          runtimeHooks.scheduleDisarmForPending();
          if (cfg.debug) await debug(`hana-advisor-mode debug: native after-tools armed count=${st.toolCount} every=${every}`);
        } else if (cfg.debug) {
          await debug(`hana-advisor-mode debug: native after-tools waiting count=${st.toolCount} every=${every}${st.reviewing ? " reviewing" : ""}`);
        }
        return undefined;
      }

      // 1) 把上一次后台审阅的战果送出去。先读一次会话核对它是不是上一轮留下的，不等顾问，不碰宿主 30 秒钩子上限。
      if (st.pendingAdvice) {
        const advice = st.pendingAdvice;
        st.pendingAdvice = null;
        const stale =
          (typeof advice.turn === "number" && advice.turn !== st.turn) || (await isStaleAdvice(advice, invocation.session));
        if (!validateConfig(cfg)) {
          return undefined;
        }
        if (stale) {
          st.stats.dropped += 1;
          await info("hana-advisor-mode: 待发建议来自上一轮，已作废");
        } else {
          const adviceText = buildPatrolText(advice.text, { first: !st.notified });
          // 先确认配置有效再改 notified / stats.injected：配置在日志 await 期间失效时不虚增统计、不注入。
          if (!validateConfig(cfg)) return undefined;
          if (cfg.debug) {
            await debug(`hana-advisor-mode debug: tool=${toolName} appended=true count=${st.toolCount} every=${cfg.reviewEverySteps}`);
            if (!validateConfig(cfg)) return undefined;
          }
          st.notified = true;
          st.stats.injected += 1;
          if (shape.kind === "array") {
            return { content: [...shape.parts, { type: "text", text: adviceText }] };
          }
          const separator = shape.text.length === 0 || shape.text.endsWith("\n") ? "" : "\n\n";
          return { content: `${shape.text}${separator}${adviceText}` };
        }
      }

      // 1b) 上一次后台审阅技术失败/超时（非取消、非打断）：把未审状态安全回传给主模型。
      if (st.pendingNotice) {
        const notice = st.pendingNotice;
        st.pendingNotice = null;
        const stale =
          (typeof notice.turn === "number" && notice.turn !== st.turn) || (await isStaleAdvice(notice, invocation.session));
        if (!validateConfig(cfg)) {
          return undefined;
        }
        if (stale) {
          st.stats.dropped += 1;
          await warn("hana-advisor-mode: 待回传的未审提示无法确认身份或已过期（fail-closed），不追加");
          if (cfg.debug) await debug("hana-advisor-mode debug: pending unreviewed notice dropped stale");
        } else {
          st.stats.notices += 1;
          if (cfg.debug) {
            await debug(`hana-advisor-mode debug: tool=${toolName} appended=true notice=${notice.outcome} count=${st.toolCount} every=${cfg.reviewEverySteps}`);
          }
          if (!validateConfig(cfg)) return undefined;
          if (shape.kind === "array") {
            return { content: [...shape.parts, { type: "text", text: notice.text }] };
          }
          const separator = shape.text.length === 0 || shape.text.endsWith("\n") ? "" : "\n\n";
          return { content: `${shape.text}${separator}${notice.text}` };
        }
      }

      // 2) 到点就在后台发起下一次审阅，不等结果。
      if (st.toolCount % cfg.reviewEverySteps === 0 && !st.reviewing) {
        if (cfg.debug) {
          await debug(`hana-advisor-mode debug: review triggered count=${st.toolCount} every=${cfg.reviewEverySteps} threshold=${st.toolCount / cfg.reviewEverySteps}`);
        }
        startReview({ sessionKey: key, st, invocation: { ...invocation, toolName }, cfg });
      } else if (cfg.debug) {
        const reason = st.reviewing ? "reviewing" : "below-threshold";
        await debug(`hana-advisor-mode debug: review skipped reason=${reason} count=${st.toolCount} every=${cfg.reviewEverySteps}`);
      }

      if (cfg.debug) {
        await debug(`hana-advisor-mode debug: tool=${toolName} appended=false count=${st.toolCount} every=${cfg.reviewEverySteps}`);
      }
      return undefined;
    } finally {
      void store.save();
    }
  }

  // ── 交付前审阅：主模型给出最终答复（没有工具调用的消息）时，后台请顾问审一遍 ──
  // 有实质意见就以 custom 消息（display: true）发回会话并起一个回合，让主模型修正或说明。
  // 状态机：按稳定用户条目 + 工作进展（旧工具步骤数/最后工具结果条目）+ 答复哈希去重；
  // 每个用户请求最多 2 次有效审阅（首次 + 有新工具步骤的修订复审）；同一对象失败最多一次有界重试（退避）。
  // 送之前确认用户没发新消息、会话空闲、会话里还没有同内容顾问消息（防重复投递）。
  function startDeliveryReview({ st, message, invocation, cfg }) {
    if (st.deliveryReviewing) return;
    const deliveryOwner = Symbol("delivery");
    if (!runner.claim(st, { runningField: "deliveryReviewing", ownerField: "deliveryOwner", ownerSymbol: deliveryOwner })) return;
    const session = invocation.session;
    const sessionKey = keyFor(cfg);
    const startedAt = Date.now();
    const turn = st.turn;
    // 统一请求生命周期：读会话、解析模型与顾问调用都在同一个总时限内；会话取消可中止整个请求。
    // 不接 callback 级 invocation.signal；复用等待控制（无宿主 signal）做插话轮询。
    const deliveryRun = runner.openSession({ sessionKey, sessionRef: session, deadlineMs: cfg.timeoutMs });
    const lifecycle = deliveryRun.lifecycle;
    runner.launch({
      st,
      runningField: "deliveryReviewing",
      ownerField: "deliveryOwner",
      ownerSymbol: deliveryOwner,
      session: deliveryRun,
      work: async () => {
      let budget = null;
      /** 后台交付审阅的结论语义：取消/失败/完成/跳过都记录，供看板与统计展示。 */
      const decisionForOutcome = (outcome) => {
        if (outcome === "cancelled" || outcome === "steered") {
          return buildDecision({ status: DECISION_STATUSES.CANCELLED, reason: "review_cancelled", coverage: null });
        }
        if (outcome === "no_concerns") {
          return buildDecision({ status: DECISION_STATUSES.INCOMPLETE, reason: "explicit_no_concerns", coverage: null });
        }
        if (outcome === "truncated") {
          return buildDecision({ status: DECISION_STATUSES.INCOMPLETE, reason: "advisor_truncated", coverage: null });
        }
        if (outcome === "advice") {
          return buildDecision({ status: DECISION_STATUSES.REVISION_REQUESTED, reason: "advisor_advice", coverage: null });
        }
        if (outcome === "skipped_duplicate" || outcome === "not_triggered") {
          return buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "policy_skipped", coverage: null });
        }
        return buildDecision({ status: DECISION_STATUSES.FAILED, reason: "review_failed", coverage: null });
      };
      const failDelivery = async (outcome, reason, { model = "", budget = null, record = null } = {}) => {
        applyOutcomeFailureStats(st, outcome);
        const elapsedMs = record?.elapsedMs ?? Date.now() - startedAt;
        const call = record || { outcome, text: "", model, usage: null, usageKnown: false, elapsedMs, error: reason };
        recordAdvisorCall("delivery", call, outcome, { persist: false });
        st.delivery.lastOutcome = outcome;
        structuredResult(st, "delivery", {
          outcome,
          elapsedMs: call.elapsedMs ?? elapsedMs,
          model: call.model || model,
          error: reason,
          budget,
          decision: decisionForOutcome(outcome),
        }, turn);
        if (outcome === "cancelled" || outcome === "steered") {
          await info(`hana-advisor-mode: 交付前审阅已取消：${reason}`);
        } else {
          await warn(`hana-advisor-mode: 交付前审阅失败，放行：${reason}`);
        }
      };
      try {
        let messages;
        try {
          if (!validateConfig(cfg)) return;
          const readStep = await lifecycle.guard(readSessionEntries(session));
          if (readStep.aborted) {
            await failDelivery(readStep.outcome, outcomeReasonText(readStep.outcome, lifecycle.deadlineMs));
            return;
          }
          if (readStep.error) throw readStep.error;
          messages = linearizeEntries(readStep.value.entries, readStep.value.leafId);
        } catch (error) {
          const reason = `读取会话失败（${reasonOf(error)}）`;
          await failDelivery("unknown", reason);
          return;
        }

        if (!validateConfig(cfg)) return;
        const branch = deliveryObjectKey(messages, message);
        if (branch.userCount === 0) return;

        // 0.10.4 旧存档只有 deliveryUserCount：不重复审同一用户消息范围，保守标记为已审过。
        if (
          !st.delivery.requestKey &&
          st.delivery.reviews === 0 &&
          typeof st.deliveryUserCount === "number" &&
          st.deliveryUserCount > 0 &&
          branch.userCount <= st.deliveryUserCount
        ) {
          st.delivery.requestKey = branch.requestKey;
          st.delivery.reviews = DELIVERY_MAX_REVIEWS;
          st.delivery.lastToolSteps = branch.toolSteps;
          st.delivery.lastProgressKey = branch.progressKey;
          st.delivery.lastObjectKey = branch.objectKey;
          st.delivery.lastOutcome = "legacy_reviewed";
          st.stats.notTriggered += 1;
          structuredResult(st, "delivery", {
            outcome: "not_triggered",
            elapsedMs: Date.now() - startedAt,
            reason: "legacy_reviewed",
            error: null,
            decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "legacy_reviewed", coverage: null }),
          }, turn);
          if (cfg.debug) await debug(`hana-advisor-mode debug: delivery skipped legacy userCount=${branch.userCount}`);
          return;
        }

        if (st.delivery.requestKey !== branch.requestKey) {
          resetDeliveryRequest(st, branch.requestKey);
        }
        const d = st.delivery;

        if (d.lastObjectKey === branch.objectKey) {
          st.stats.duplicates += 1;
          structuredResult(st, "delivery", {
            outcome: "skipped_duplicate",
            elapsedMs: Date.now() - startedAt,
            reason: "already_reviewed",
            error: null,
            decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "already_reviewed", coverage: null }),
          }, turn);
          if (cfg.debug) await debug(`hana-advisor-mode debug: delivery skipped duplicate object=${branch.objectKey}`);
          return;
        }
        if (d.reviews >= DELIVERY_MAX_REVIEWS) {
          st.stats.notTriggered += 1;
          structuredResult(st, "delivery", {
            outcome: "not_triggered",
            elapsedMs: Date.now() - startedAt,
            reason: "max_reviews",
            error: null,
            decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "max_reviews", coverage: null }),
          }, turn);
          if (cfg.debug) await debug(`hana-advisor-mode debug: delivery skipped maxReviews=${d.reviews}`);
          return;
        }
        const sameObjectRetry = d.lastAttemptKey === branch.objectKey && isFailureOutcome(d.lastOutcome);
        if (sameObjectRetry) {
          if ((d.failureAttempts || 0) >= 2) {
            st.stats.notTriggered += 1;
            structuredResult(st, "delivery", {
              outcome: "not_triggered",
              elapsedMs: Date.now() - startedAt,
              reason: "previous_failure",
              error: null,
              decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "previous_failure", coverage: null }),
            }, turn);
            if (cfg.debug) await debug(`hana-advisor-mode debug: delivery skipped failureRetries=${d.failureAttempts}`);
            return;
          }
          if (Date.now() - d.lastAttemptAt < DELIVERY_RETRY_BACKOFF_MS) {
            st.stats.notTriggered += 1;
            structuredResult(st, "delivery", {
              outcome: "not_triggered",
              elapsedMs: Date.now() - startedAt,
              reason: "retry_backoff",
              error: null,
              decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "retry_backoff", coverage: null }),
            }, turn);
            if (cfg.debug) await debug(`hana-advisor-mode debug: delivery skipped retryBackoff object=${branch.objectKey}`);
            return;
          }
        } else if (d.reviews >= 1) {
          // 修订复审：只有出现新的实质工具步骤才允许；纯重述不复审。
          if (!(branch.toolSteps > d.lastToolSteps)) {
            st.stats.notTriggered += 1;
            structuredResult(st, "delivery", {
              outcome: "not_triggered",
              elapsedMs: Date.now() - startedAt,
              reason: "no_new_steps",
              error: null,
              decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "no_new_steps", coverage: null }),
            }, turn);
            if (cfg.debug) await debug(`hana-advisor-mode debug: delivery skipped noNewSteps reviews=${d.reviews}`);
            return;
          }
        }

        const targetStep = await lifecycle.guard(config.resolveModel(cfg));
        if (!validateConfig(cfg)) return;
        if (targetStep.aborted) {
          await failDelivery(targetStep.outcome, outcomeReasonText(targetStep.outcome, lifecycle.deadlineMs));
          return;
        }
        if (targetStep.error) throw targetStep.error;
        const target = targetStep.value;
        // 模型不可用或没有可审阅内容不消耗每个请求的审阅配额（DELIVERY_MAX_REVIEWS），也不留 pending。
        if (target.error) {
          await failDelivery("model_unavailable", target.error, { model: "" });
          return;
        }

        const withFinal = withFinalMessage(messages, message);
        const input = buildAdvisorInput(withFinal, { cfg, target, focus: DELIVERY_FOCUS, promptFn: deliveryPrompt });
        const projection = input.projection;
        if (!projection.count) {
          await failDelivery("unknown", "没有可审阅的记录", { model: `${target.provider}/${target.model}` });
          return;
        }

        if (!validateConfig(cfg)) return;
        // 即将发起顾问调用才认领配额与尝试标记；配置在调用前/调用后失效时回滚，不保留 pending 也不消耗次数。
        const claimSnapshot = {
          reviews: d.reviews,
          failureAttempts: d.failureAttempts || 0,
          lastAttemptKey: d.lastAttemptKey,
          lastAttemptAt: d.lastAttemptAt,
          lastOutcome: d.lastOutcome,
          lastToolSteps: d.lastToolSteps,
          lastProgressKey: d.lastProgressKey,
          deliveryUserCount: st.deliveryUserCount,
        };
        const rollbackClaim = () => {
          d.reviews = claimSnapshot.reviews;
          d.failureAttempts = claimSnapshot.failureAttempts;
          d.lastAttemptKey = claimSnapshot.lastAttemptKey;
          d.lastAttemptAt = claimSnapshot.lastAttemptAt;
          d.lastOutcome = claimSnapshot.lastOutcome;
          d.lastToolSteps = claimSnapshot.lastToolSteps;
          d.lastProgressKey = claimSnapshot.lastProgressKey;
          st.deliveryUserCount = claimSnapshot.deliveryUserCount;
        };
        if (claimSnapshot.lastAttemptKey !== branch.objectKey) d.failureAttempts = 0;
        d.lastAttemptKey = branch.objectKey;
        d.lastAttemptAt = Date.now();
        d.lastOutcome = "pending";
        d.lastToolSteps = branch.toolSteps;
        d.lastProgressKey = branch.progressKey;
        st.deliveryUserCount = branch.userCount;
        void store.save();

        const result = await runAdvisor({
          st, phase: "交付前审阅",
          target,
          cfg,
          systemPrompt: input.systemPrompt,
          prompt: projection.text,
          images: input.images,
          signal: lifecycle.signal,
        });
        budget = result.budget ?? null;
        if (!validateConfig(cfg)) {
          rollbackClaim();
          return;
        }
        const lateOutcome = st.turn !== turn ? "steered" : lifecycle.aborted() ? lifecycle.outcome() : null;
        if (lateOutcome === "steered" && st.turn !== turn) {
          // 换轮后的迟到结果直接丢弃：不写新轮统计与用量，只记一条取消 INFO。
          rollbackClaim();
          if (cfg.debug) await debug("hana-advisor-mode debug: delivery late result dropped after turn change");
          await info(`hana-advisor-mode: 交付前审阅已取消：${outcomeReasonText("steered", lifecycle.deadlineMs)}`);
          return;
        }
        if (lateOutcome === "cancelled" || lateOutcome === "steered") {
          rollbackClaim();
          await failDelivery(lateOutcome, outcomeReasonText(lateOutcome, lifecycle.deadlineMs), { budget, record: result });
          return;
        }
        if (lateOutcome === "timed_out") {
          d.failureAttempts = (d.failureAttempts || 0) + 1;
          await failDelivery("timed_out", outcomeReasonText("timed_out", lifecycle.deadlineMs), { budget, record: result });
          return;
        }
        if (!isAnsweredOutcome(result.outcome)) {
          const failureReason = failureText(result.outcome, result);
          d.failureAttempts = (d.failureAttempts || 0) + 1;
          await failDelivery(result.outcome, failureReason, { budget, record: result });
          return;
        }

        const outcome = normalizeAdvisorOutcome(result, isSilent);
        // 只有获得有效回答才占用「每个用户请求最多 2 次有效审阅」配额。
        d.reviews += 1;
        d.failureAttempts = 0;
        st.stats.deliveries += 1;
        st.stats.lastAt = Date.now();
        if (outcome === "truncated") {
          st.stats.truncated += 1;
          await warn("hana-advisor-mode: 顾问回复被输出上限截断，可调大 maxWords 或换模型");
        }
        recordAdvisorCall("delivery", result, outcome, { persist: false });
        d.lastOutcome = outcome;
        structuredResult(st, "delivery", {
          outcome,
          elapsedMs: result.elapsedMs,
          model: result.model || "",
          error: null,
          budget,
          decision: decisionForOutcome(outcome),
        }, turn);

        if (outcome === "no_concerns") {
          st.stats.silent += 1;
          d.lastObjectKey = branch.objectKey;
          if (cfg.debug) await debug("hana-advisor-mode debug: delivery silent");
          return;
        }

        // 送之前再确认一次：用户请求没有变（稳定条目 + 用户消息条数）。
        const preReadStep = await lifecycle.guard(readSessionEntries(session));
        if (preReadStep.aborted) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: preReadStep.outcome,
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            error: outcomeReasonText(preReadStep.outcome, lifecycle.deadlineMs),
            budget,
            decision: decisionForOutcome(preReadStep.outcome),
          }, turn);
          await info(`hana-advisor-mode: 交付前建议送出前请求中止（${preReadStep.outcome}），这次建议作废`);
          return;
        }
        if (preReadStep.error) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: "unknown",
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            error: `送出前读会话失败（${reasonOf(preReadStep.error)}）`,
            budget,
            decision: decisionForOutcome("unknown"),
          }, turn);
          await warn(`hana-advisor-mode: 交付前建议送出前读会话失败，这次建议作废：${reasonOf(preReadStep.error)}`);
          return;
        }
        const nowBranch = analyzeDeliveryBranch(linearizeEntries(preReadStep.value.entries, preReadStep.value.leafId));
        if (nowBranch.userCount !== branch.userCount || nowBranch.requestKey !== branch.requestKey) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: "skipped_duplicate",
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            reason: "stale_request",
            error: null,
            budget,
            decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "stale_request", coverage: null }),
          }, turn);
          await info("hana-advisor-mode: 交付前审阅期间用户发了新消息，这次建议作废");
          return;
        }

        // 会话不空闲时不送：流式中 send-custom 会被排成 followUp 进当前回合，新消息会起新回合，都不是「让主模型修订刚给出的答复」。
        rpcMeter.hit("sessions.context");
        const statusStep = await lifecycle.guard(
          sdk.sessions.context({
            ...(session.sessionPath ? { sessionPath: session.sessionPath } : { sessionId: session.sessionId }),
            scope: "all",
          }),
        );
        if (statusStep.aborted) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: statusStep.outcome,
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            error: outcomeReasonText(statusStep.outcome, lifecycle.deadlineMs),
            budget,
            decision: decisionForOutcome(statusStep.outcome),
          }, turn);
          await info(`hana-advisor-mode: 核对会话状态时请求中止（${statusStep.outcome}），交付前建议没有送出`);
          return;
        }
        if (statusStep.error) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: "unknown",
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            error: `核对会话状态失败（${reasonOf(statusStep.error)}）`,
            budget,
            decision: decisionForOutcome("unknown"),
          }, turn);
          await warn(`hana-advisor-mode: 核对会话状态失败，交付前建议没有送出：${reasonOf(statusStep.error)}`);
          return;
        }
        const status = statusStep.value;
        const queued = typeof status?.pendingMessageCount === "number" && status.pendingMessageCount > 0;
        if (status?.isStreaming !== false || status?.isCompacting === true || queued) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: "not_triggered",
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            reason: "session_busy",
            error: null,
            budget,
            decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "session_busy", coverage: null }),
          }, turn);
          await info(`hana-advisor-mode: 会话不空闲（streaming=${status?.isStreaming} compacting=${status?.isCompacting === true} pending=${queued}），交付前建议没有送出`);
          return;
        }

        // 发送前回读：本次请求范围内已有同一内容（例如上次回包超时但已落盘、分支回退后重现），不重复投递。
        // 只认本次用户请求之后的范围：上一轮请求的同文建议不算本轮已送达。
        const content = buildDeliveryText(result.text);
        const deliveryId = crypto.randomUUID();
        const landedBeforeSend = await deliveryLanded(session, { content, deliveryId, requestKey: branch.requestKey });
        if (landedBeforeSend.status === "found") {
          st.stats.delivered += 1;
          d.lastOutcome = "delivered_existing";
          d.lastObjectKey = branch.objectKey;
          await info("hana-advisor-mode: 本次请求范围内已有这条交付前顾问消息，按已回传计，不重复投递");
          return;
        }
        if (landedBeforeSend.status === "stale") {
          // 回读发现请求已变：不能用新请求里的同文意见冒充本次已送达，也不在已过时的请求上发送。
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: "skipped_duplicate",
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            reason: "stale_request",
            error: null,
            budget,
            decision: buildDecision({ status: DECISION_STATUSES.SKIPPED, reason: "stale_request", coverage: null }),
          }, turn);
          await info("hana-advisor-mode: 送出前回读发现用户已发新消息，这次建议作废");
          return;
        }
        if (landedBeforeSend.status === "unreadable") {
          // 无法确认是否已送达：不盲目补发（可能重复触发回合），按未送出记，保留可重试状态。
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: "unknown",
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            error: "发送前无法读取会话，未确认这条建议是否已送达，本次不发送",
            budget,
            decision: decisionForOutcome("unknown"),
          }, turn);
          await warn("hana-advisor-mode: 发送前无法读取会话，未确认这条建议是否已送达，为避免重复投递本次不发送");
          return;
        }

        // 已中止（新一轮 / 关闭设置）就不再提交建议；时限在发送前解除，发送后的回读恢复逻辑照旧。
        if (!validateConfig(cfg)) return;
        if (lifecycle.aborted()) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          structuredResult(st, "delivery", {
            outcome: lifecycle.outcome(),
            elapsedMs: Date.now() - startedAt,
            model: result.model || "",
            error: outcomeReasonText(lifecycle.outcome(), lifecycle.deadlineMs),
            budget,
            decision: decisionForOutcome(lifecycle.outcome()),
          }, turn);
          await info(`hana-advisor-mode: 交付前建议发送前请求已中止（${lifecycle.outcome()}），这次建议作废`);
          return;
        }
        lifecycle.clearDeadline();

        const payload = {
          ...(session.sessionPath ? { sessionPath: session.sessionPath } : { sessionId: session.sessionId }),
          scope: "all",
          customType: DELIVERY_CUSTOM_TYPE,
          content,
          display: true,
          triggerTurn: true,
          // 稳定交付标识：同一次投递只对应一个 id，回读时优先按它确认是否已落盘。
          details: { deliveryId },
        };
        let sent = null;
        try {
          sent = await sdk.sessions.sendCustom(payload);
        } catch (error) {
          // 空闲 + triggerTurn 的 send-custom 在宿主里会等新回合跑完才回包；回合超过 App 侧 30 秒 RPC 上限时
          // 调用先报超时，但消息通常已经落盘并起了回合。回读会话确认（先按本次交付 id，再按本次请求范围内的内容），
          // 确认落盘了就算已回传；只有旧轮同文或读不到会话时不得报已送达。
          const recovered = await deliveryLanded(session, { content: payload.content, deliveryId, requestKey: branch.requestKey });
          if (recovered.status === "found") {
            st.stats.delivered += 1;
            d.lastOutcome = "delivered_existing";
            d.lastObjectKey = branch.objectKey;
            await warn(`hana-advisor-mode: send-custom 回包失败（${reasonOf(error)}），但会话里已有这条顾问消息，按已回传计`);
            sent = { ok: true, mode: null, entryId: null, recovered: true };
          } else {
            if (recovered.status === "unreadable") {
              await warn(`hana-advisor-mode: send-custom 回包失败（${reasonOf(error)}），回读会话也失败，无法确认这条建议是否已送达`);
            }
            throw error;
          }
        }
        if (sent?.ok) {
          if (!sent.recovered) st.stats.delivered += 1;
          d.lastObjectKey = branch.objectKey;
          if (!sent.recovered) d.lastOutcome = "advised";
          if (sent.mode && sent.mode !== "triggerTurn") {
            // 核对空闲到真正写回之间会话又忙起来了：宿主的 send-custom 会把它排成 followUp/steer 进当前回合。
            await info(`hana-advisor-mode: 会话在核对后转为忙碌，交付前建议以 ${sent.mode} 方式进入当前回合`);
          }
          if (cfg.debug) await debug(`hana-advisor-mode debug: delivery sent mode=${sent.mode ?? "?"}`);
        } else {
          st.stats.dropped += 1;
          d.lastObjectKey = branch.objectKey;
          d.lastOutcome = "dropped";
          await warn(`hana-advisor-mode: 交付前建议没有送进会话（mode=${sent?.mode ?? "?"}）`);
        }
      } catch (error) {
        if (!validateConfig(cfg)) return;
        // 与其它失败路径同一收敛点：统计、尝试记录、结构化结果与日志只维护一份。
        await failDelivery("provider_error", reasonOf(error));
      }
      },
    });
  }

  /**
   * 回读会话，看这条顾问消息是否已经落盘（只认本 App 可信来源的 delivery-review custom_message）。
   * 返回四态：found（已落盘）/ absent（确认没有）/ stale（回读发现审阅对象已不是同一请求）/ unreadable（读取失败，无法确认）。
   * - 先按本次投递的稳定标识 details.deliveryId 匹配（同一次投递唯一，不受请求范围限制）；
   * - 再按内容匹配，但只限「被审阅的那个请求」之后的范围：回读时的最后用户消息必须仍是同一请求
   *   （requestKey 与审阅时一致），否则一律 stale，不拿新请求里的同文意见冒充本次已送达；
   * - 没有用户消息可定位范围时不做内容匹配。
   */
  async function deliveryLanded(session, { content, deliveryId = null, requestKey = null } = {}) {
    let entries;
    let leafId;
    try {
      ({ entries, leafId } = await readSessionEntries(session));
    } catch {
      return { status: "unreadable" };
    }
    const chain = linearizeEntryChain(entries, leafId);
    const trusted = (entry) => entry?.type === "custom_message" && entry.customType === TRUSTED_DELIVERY_CUSTOM_TYPE;
    if (typeof deliveryId === "string" && deliveryId && chain.some((entry) => trusted(entry) && entry?.details?.deliveryId === deliveryId)) {
      return { status: "found", matchedBy: "delivery-id" };
    }
    let lastUserIndex = -1;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const entry = chain[i];
      if (entry?.type === "message" && entry?.message?.role === "user") {
        lastUserIndex = i;
        break;
      }
    }
    if (lastUserIndex < 0) return { status: "absent" };
    // 审阅时记录的请求标识必须仍是回读分支的最后用户请求，否则本次建议已失效（不算已送达）。
    const nowRequestKey = analyzeDeliveryBranch(linearizeEntries(entries, leafId)).requestKey;
    if (!requestKey || nowRequestKey !== requestKey) return { status: "stale" };
    for (let i = lastUserIndex + 1; i < chain.length; i += 1) {
      const entry = chain[i];
      if (trusted(entry) && entry.content === content) return { status: "found", matchedBy: "content" };
    }
    return { status: "absent" };
  }

  /**
   * 宿主在每条 assistant 消息定稿时调用（Pi 的 message_end）。只接最终答复：
   * 没有工具调用、有非空文本、不是报错或中断的消息。后台发起，钩子立即返回 undefined。
   */
  async function handlePostAssistant(invocation) {
    if (!isFinalAssistantMessage(invocation?.message)) return undefined;

    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const cfg = await readConfirmedConfig("messages/post-assistant", invocation?.session);
    if (!cfg) return undefined;
    applyToolWanted(cfg);
    // Early 同步审阅接管时（该阶段已注册且未被可靠判定为未授权），不再走后台交付审阅（避免与同步通道重复审）。
    if (cfg.mode === "periodic") {
      const runtime = await resolveReviewRuntime(cfg);
      if (runtime.syncPhases?.delivery?.claimed) return undefined;
    }
    if (cfg.mode !== "periodic") return undefined;

    if (!validateConfig(cfg) || cfg.sessionAdvisor === "off") return undefined;
    const st = state.for(keyFor(cfg));
    startDeliveryReview({ st, message: invocation.message, invocation, cfg });
    return undefined;
  }

  return { startReview, isStaleAdvice, handlePostExecute, startDeliveryReview, deliveryLanded, handlePostAssistant };
}
