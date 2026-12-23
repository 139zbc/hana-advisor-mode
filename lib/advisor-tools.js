// 按需咨询 advisor 工具与 advisor_image_probe 诊断工具的定义（从 index.js 拆出）。
// 执行逻辑原样迁移；宿主/状态/存储/审阅结果写入等依赖由 index.js 通过 createAdvisorTools(deps) 注入。
import { isAnsweredOutcome } from "./advisor.js";
import { createAttemptScope } from "./attempt-scope.js";
import { applyResolvedImage, collectImages, linearizeEntries, partsOf, projectMessage, requestTarget } from "./context.js";
import { acceptancePrompt, isSilent } from "./prompts.js";
import { IMAGE_PROBE_DESCRIPTION, IMAGE_PROBE_TOOL_NAME, runImageProbe, selectLatestImageCandidate, strictBranchSnapshot } from "./image-probe.js";
import { prepareAdvisorImageInfo } from "./image-attach.js";
import { decideReviewAttempt, describeTokenBudget, fingerprintRequest, skipReasonLabel } from "./review-policy.js";
import { createLifecycle, createWaitControl, outcomeReasonText } from "./lifecycle.js";
import { modelTimeoutAfterPrep, onDemandToolBudget } from "./tool-budget.js";
import { escapeQuotedText } from "./quote-escape.js";
import { formatRpcCounts } from "./rpc-meter.js";
import { reasonOf } from "./config.js";
import {
  KEEP_GOING,
  SUBAGENT_REJECT_TEXT,
  escapeAdvisorBody,
  failureText,
  modelSupportsVision,
  textResult,
} from "./review-helpers.js";

const CARD_TITLE = "顾问建议";
const TOOL_DESCRIPTION = [
  "仅在按需咨询模式且本工具可用时，向更强的顾问模型问诊。顾问没有工具，读取会话投影及当前关注点并返回纠偏建议；主模型最终请求视图尚未核实。",
  "在四个时机调用：",
  "1) 完成前期摸底、准备正式动手前；",
  "2) 排障反复受阻、同一思路失败两次以上；",
  "3) 准备放弃当前方案、切换路线前；",
  "4) 认为任务完成、准备交付前（若产物是网页或图表，先看最新渲染截图再问）。",
  "不要用它做搜索、读文件或执行操作。",
  "定期审阅模式不提供本工具：自动巡检在后台执行，或在同步阶段可用时等待顾问后继续下一步；定期模式还包含交付前审阅。收到 [顾问建议｜自动巡检] 时直接处理，不要重复咨询。关闭模式不调用顾问；切换模式后遗留的工具句柄也不会执行咨询。",
  "子代理与 workflow 子会话不使用顾问模式：宿主工具目录全宿主共享，无法按会话注销本工具，但子代理调用会在执行入口被拒绝，不读取设置、不记录统计、不请求模型。",
].join("\n");

/**
 * 创建工具定义工厂。deps 来自 index.js：
 * sdk、rpcMeter、config、control、state、warn、debug、info、applyToolWanted、validateConfig、keyFor、
 * readConfirmedConfig、rejectSubagentCall、trackRequest、runAdvisor、buildAdvisorInput、rememberAdvice、structuredResult、
 * recordAdvisorCall、recordPolicySkip。
 */
export function createAdvisorTools({
  sdk,
  rpcMeter,
  config,
  control,
  state,
  warn,
  debug,
  info,
  applyToolWanted,
  validateConfig,
  keyFor,
  readConfirmedConfig,
  rejectSubagentCall,
  trackRequest,
  runAdvisor,
  buildAdvisorInput,
  rememberAdvice,
  structuredResult,
  recordAdvisorCall,
  recordPolicySkip,
}) {
  function advisorToolSpec() {
    return {
      name: "advisor",
      description: TOOL_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          focus: { type: "string", description: "你希望顾问重点看什么，一两句话。可省略。" },
        },
      },
      sessionPermission: { readOnly: true },
      execute: (args) => rpcMeter.scoped(async (rpcScope) => {
        const startedAt = Date.now();
        const context = args?.context;
        if (!context?.sessionId && !context?.sessionPath) return textResult(`顾问暂不可用：无法定位会话。${KEEP_GOING}`);
        // 子代理会话尽早拒绝：无路径的主会话保持兼容，路径明确命中 subagent/workflow 就不读配置、不建状态、不发模型。
        const subagentReject = rejectSubagentCall(context?.sessionPath, "advisor");
        if (subagentReject) return textResult(`${subagentReject}${KEEP_GOING}`);
        const ticket = control.ticket();
        const cfg = await readConfirmedConfig("advisor", args?.context, ticket);
        if (!cfg) return textResult(`顾问暂不可用：读取设置或会话身份失败，当前状态未确认。${KEEP_GOING}`);
        // 入口按最新设置对账：宿主可能还握着切模式前的旧工具句柄，先同步 wanted 与可见性。
        applyToolWanted(cfg);
        if (!validateConfig(cfg)) {
          return textResult(`顾问暂不可用：读取设置失败，当前状态未确认。${KEEP_GOING}`);
        }
        if (cfg.sessionAdvisor === "off") return textResult(`本会话顾问已关闭。${KEEP_GOING}`);
        if (cfg.mode !== "ondemand") {
          if (cfg.mode === "off") return textResult(`顾问模式已关闭（设置 → 顾问模式 → 介入方式）。${KEEP_GOING}`);
          return textResult(`当前介入方式不是按需咨询，顾问未执行（设置 → 顾问模式 → 介入方式）。${KEEP_GOING}`);
        }

        const sessionId = args?.context?.sessionId || null;
        const sessionPath = args?.context?.sessionPath || null;
        if (!sessionId && !sessionPath) {
          return textResult(`顾问暂不可用：无法定位会话。${KEEP_GOING}`);
        }
        const sessionKey = keyFor(cfg);
        const st = state.for(sessionKey);
        const turn = st.turn;
        // 工具执行上下文没有宿主 signal（bundled SDK 的 HanaPluginToolExecuteContextV2 无 signal 字段）：
        // 按需咨询拿不到宿主 Stop 信号；复用等待控制（不接宿主 signal），以总时限、插话轮询与会话取消中止整个请求。
        // 按需工具套宿主回包预算（30000 - 4000 = 26000ms，从工具起点算，含前置准备）：
        // 设置里的顾问超时（cfg.timeoutMs）仍是模型业务超时，两者取小；后台定期审阅不套这个预算。
        const toolBudget = onDemandToolBudget({ cfgTimeoutMs: cfg.timeoutMs, startedAt });
        const toolReturnBy = toolBudget.returnBy;
        const wait = createWaitControl({ sdk, invocation: null, sessionRef: { sessionId, sessionPath }, meter: rpcMeter });
        // 入口 lifecycle 只承载宿主 26s 硬回包预算；模型业务超时由 runAdvisor 前按剩余时间重算，交给 askAdvisor 独立计时。
        const lifecycle = createLifecycle({ deadlineMs: Math.max(1, toolReturnBy - Date.now()), signals: [wait.signal] });
        const untrack = trackRequest(sessionKey, lifecycle.controller);
        const stopPoll = () => wait.dispose();
        let contextHash = "";
        let budget = null;
        let advisorCalled = false;
        let result = null;
        let settled = false;
        let settledOutcome = null;
        let saved = null;
        const attempt = createAttemptScope({
          st, turn, kind: "consult", getContextHash: () => contextHash,
          onSettle: (outcome) => { settled = true; settledOutcome = outcome; },
          onRelease: () => { settled = true; settledOutcome = "cancelled"; },
        });

        const fail = async (outcome, reason, settlement = null, budget = null) => {
          st.stats.errors += 1;
          st.stats.lastAt = Date.now();
          if (outcome === "timed_out") st.stats.timeouts += 1;
          if (outcome === "cancelled" || outcome === "steered") st.stats.cancelled += 1;
          const record = settlement || {
            outcome,
            text: "",
            usage: null,
            usageKnown: false,
            elapsedMs: Date.now() - startedAt,
            model: "",
            error: reason,
          };
          recordAdvisorCall("consult", record, outcome, { persist: false });
          structuredResult(st, "consult", { outcome, elapsedMs: record.elapsedMs, model: record.model || "", error: reason, budget }, turn);
          const failureLine = `hana-advisor-mode: 按需咨询失败（${outcome}）：${reason}`;
          // 失败路径也在硬预算内：超过回包时刻后日志只转后台发送，不再阻塞工具返回。
          if (Date.now() < toolReturnBy) await warn(failureLine);
          else void warn(failureLine);
          // 失败原因可能带提供方/宿主错误文本（不可信）：正文按源正文转义，避免伪造转录标签；details 保留原文供排障。
          return textResult(`顾问暂不可用：${escapeQuotedText(reason)}。${KEEP_GOING}`, { error: reason, outcome, elapsedMs: record.elapsedMs, ...(budget ? { budget } : {}) });
        };


        try {
          const targetStep = await lifecycle.guard(config.resolveModel(cfg));
          if (targetStep.aborted) return fail(targetStep.outcome, outcomeReasonText(targetStep.outcome, lifecycle.deadlineMs));
          if (targetStep.error) return fail("provider_error", reasonOf(targetStep.error));
          const target = targetStep.value;
          if (target.error) return fail("model_unavailable", target.error);

          const ref = { sessionId: cfg.control.record.id };
          rpcMeter.hit("sessions.entries");
          const readStep = await lifecycle.guard(sdk.sessions.entries({ ...ref, scope: "all" }));
          if (readStep.aborted) return fail(readStep.outcome, outcomeReasonText(readStep.outcome, lifecycle.deadlineMs));
          if (readStep.error) return fail("unknown", `读取会话失败（${reasonOf(readStep.error)}）`);
          const read = readStep.value;
          const leafId = typeof read?.leafId === "string" ? read.leafId : null;
          let messages = linearizeEntries(read?.entries, leafId);
          let hasSessionContent = messages.some((message) => projectMessage(message).length > 0);
          // 仅按需咨询在模型支持视觉且宿主提供正式资源接口时，尝试解析当前分支最近 1 张可信引用图。
          // 图片失败只影响附图；配置/会话/分支守卫失效则不发任何模型请求。
          // 压缩点之后一个 hanaImage 引用都没有时完全不进入图片路径：不额外读会话、不哈希、不做最终守卫。
          const hasImageReference = (() => {
            let from = 0;
            for (let i = messages.length - 1; i >= 0; i -= 1) {
              if (messages[i]?.role === "compactionSummary") { from = i + 1; break; }
            }
            for (let i = from; i < messages.length; i += 1) {
              const message = messages[i];
              if (!message || typeof message !== "object") continue;
              const parts = partsOf(message.content);
              if (parts.some((part) => part?.type === "text" && part.hanaImage && typeof part.hanaImage === "object")) return true;
            }
            return false;
          })();
          const imageAttempt = hasSessionContent &&
            hasImageReference &&
            modelSupportsVision(target?.info) &&
            typeof sdk.resources?.stat === "function" &&
            typeof sdk.resources?.read === "function";
          // 入口 read 的严格分支快照：后续 helper 二次 read 与最终模型前 guard 都必须与之完全同份。
          let initialFingerprint = null;
          if (imageAttempt) {
            const initialBranch = strictBranchSnapshot(read?.entries, leafId);
            if (!initialBranch.ok) {
              return fail("cancelled", "会话分支无法确认，本次顾问调用取消", null, budget);
            }
            initialFingerprint = initialBranch.fingerprint;
            messages = initialBranch.messages;
            hasSessionContent = messages.some((message) => projectMessage(message).length > 0);
          }
          const requestView = hasSessionContent
            ? { toolName: "advisor", focus: args?.focus, source: "session-entries", leafId }
            : null;
          // 最近一条用户消息的稳定条目 id；定位不唯一或缺失时为 null（由投影按三态记为未核实）。
          const requestTargetId = requestTarget(messages)?.id ?? null;
          let imageInfoOverride = null;
          if (imageAttempt) {
            // 先用入口条目已在内存里的 messages 判定图片元数据：元数据已失败时直接降级为无图，
            // 不确认额外配置、不读资源、不二次读 entries。
            const preflight = selectLatestImageCandidate(messages);
            if (!preflight.ok) {
              imageInfoOverride = applyResolvedImage(collectImages(messages), messages, {
                ok: false,
                reason: preflight.reason,
                fatal: false,
                candidate: preflight.candidate ?? null,
              }).imageInfo;
            } else {
              if (!validateConfig(cfg)) {
                return fail("cancelled", "顾问设置已变更，本次顾问调用取消", null, budget);
              }
              const prepStep = await lifecycle.guard(prepareAdvisorImageInfo({
                sdk,
                messages,
                sessionId: cfg.control.record.id,
                sessionPath,
                callToken: args?.context?.callToken,
                control,
                ticket,
                validateConfig,
                confirmConfig: (session, tk) => readConfirmedConfig("advisor", session, tk),
                turnOf: (current) => state.peek(keyFor(current))?.turn ?? 0,
                expectedFingerprint: initialFingerprint,
                baselineBranch: { fingerprint: initialFingerprint, messages },
                meter: rpcMeter,
              }));
              if (prepStep.aborted) {
                const abortedOutcome = prepStep.outcome;
                return fail(abortedOutcome, outcomeReasonText(abortedOutcome, lifecycle.deadlineMs), null, budget);
              }
              if (prepStep.error) {
                return fail("unknown", "图片读取准备失败，未调用顾问模型", null, budget);
              }
              const prep = prepStep.value;
              if (prep?.outcome?.fatal) {
                const outcome = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : "cancelled";
                const guardReason = prep.outcome.reason;
                const configGuard = guardReason === "config-changed" || guardReason === "config-unconfirmed" ||
                  guardReason === "mode-off" || guardReason === "mode-not-ondemand" ||
                  guardReason === "session-off" || guardReason === "session-mismatch" ||
                  guardReason === "call-token-invalid";
                const reason = outcome === "steered" || outcome === "timed_out"
                  ? outcomeReasonText(outcome, lifecycle.deadlineMs)
                  : configGuard
                    ? "顾问设置已变更，本次顾问调用取消"
                    : "会话分支已变更，本次顾问调用取消";
                return fail(outcome, reason, null, budget);
              }
              if (prep?.imageInfo) imageInfoOverride = prep.imageInfo;
              // 附图成功时，准备器已复核读后配置与分支；未触碰资源接口的失败也无需再读一次 entries。
              // 只有触碰过资源但未成功的非致命失败，才保留模型前的正式配置 + 分支复核。
              const skipFinalGuard = prep?.outcome?.postVerified === true || prep?.outcome?.touchedResources !== true;
              if (!skipFinalGuard) {
                const finalGuard = async () => {
                  const latestCfg = await readConfirmedConfig("advisor", { sessionId: cfg.control.record.id, sessionPath }, ticket);
                  if (!latestCfg || !validateConfig(latestCfg) || !validateConfig(cfg)) {
                    return { ok: false, reason: "config-changed" };
                  }
                  let latest;
                  try {
                    rpcMeter.hit("sessions.entries");
                    latest = await sdk.sessions.entries({ sessionId: cfg.control.record.id, scope: "all" });
                  } catch {
                    return { ok: false, reason: "session-changed" };
                  }
                  if (!latest || !Array.isArray(latest.entries) || latest.sessionId !== cfg.control.record.id) {
                    return { ok: false, reason: "session-changed" };
                  }
                  const snapshot = strictBranchSnapshot(latest.entries, latest.leafId);
                  if (!snapshot.ok || snapshot.fingerprint !== initialFingerprint) {
                    return { ok: false, reason: "session-changed" };
                  }
                  if (!validateConfig(cfg)) return { ok: false, reason: "config-changed" };
                  if (st.turn !== turn) return { ok: false, reason: "session-changed" };
                  return { ok: true };
                };
                const guardStep = await lifecycle.guard(finalGuard());
                if (guardStep.aborted) {
                  const abortedOutcome = guardStep.outcome;
                  return fail(abortedOutcome, outcomeReasonText(abortedOutcome, lifecycle.deadlineMs), null, budget);
                }
                if (guardStep.error) {
                  return fail("unknown", "图片读取后守卫失败，未调用顾问模型", null, budget);
                }
                if (!guardStep.value?.ok) {
                  const outcome = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : "cancelled";
                  const guardReason = guardStep.value?.reason;
                  const reason = outcome === "steered" || outcome === "timed_out"
                    ? outcomeReasonText(outcome, lifecycle.deadlineMs)
                    : guardReason === "config-changed"
                      ? "顾问设置已变更，本次顾问调用取消"
                      : "会话分支已变更，本次顾问调用取消";
                  return fail(outcome, reason, null, budget);
                }
                if (!validateConfig(cfg)) {
                  return fail("cancelled", "顾问设置已变更，本次顾问调用取消", null, budget);
                }
              }
            }
          }
          const input = buildAdvisorInput(messages, {
            cfg,
            target,
            focus: args?.focus,
            requestView,
            requestTargetId,
            promptFn: acceptancePrompt,
            ...(imageInfoOverride ? { imageInfo: imageInfoOverride } : {}),
          });
          const projection = input.projection;
          if (!hasSessionContent || !projection.count) {
            return fail("unknown", "会话里还没有可审阅的记录");
          }

          // 同一轮次内相同送审上下文（含模型与思考档次）+ 类型只成功一次；技术失败最多重试 1 次；取消不缓存。
          contextHash = fingerprintRequest({
            systemPrompt: input.systemPrompt,
            prompt: projection.text,
            images: input.images,
            model: `${target.provider}/${target.model}`,
            thinkingLevel: cfg.advisorThinkingLevel || "",
          });
          const decision = decideReviewAttempt(st.policy, { turn, kind: "consult", contextHash });
          if (!decision.allowed) {
            const elapsedMs = Date.now() - startedAt;
            recordPolicySkip(st, "consult", decision, { elapsedMs, model: "" });
            const skipLine = `hana-advisor-mode: 按需咨询跳过（${decision.outcome}/${decision.reason}）：未调用顾问模型`;
          if (decision.outcome === "retry_exhausted") await warn(skipLine);
          else await info(skipLine);
            if (decision.outcome === "retry_exhausted") {
              return textResult(`顾问暂不可用：相同上下文在本轮已连续两次未完成，不再重复调用（未审）。${KEEP_GOING}`, {
                outcome: "retry_exhausted",
                skipReason: decision.reason,
                elapsedMs,
              });
            }
            return textResult(`顾问未重复调用：${skipReasonLabel(decision.reason)}。请参考上一次的顾问结论，或推进对话提供新证据后再咨询。${KEEP_GOING}`, {
              outcome: "skipped_duplicate",
              skipReason: decision.reason,
              elapsedMs,
            });
          }
          attempt.take(decision.claim);
          // 总时限/换轮可能在读会话或评估预算期间已经到点：调用前再查一次，避免超时后仍发起模型调用。
          if (lifecycle.aborted()) {
            const abortedOutcome = lifecycle.outcome();
            const abortedReason = outcomeReasonText(abortedOutcome, lifecycle.deadlineMs);
            attempt.settle(abortedOutcome, abortedReason);
            return fail(abortedOutcome, abortedReason, null, budget);
          }
          if (!validateConfig(cfg)) {
            attempt.release("设置未确认或已变更，暂停审阅");
            return fail("unknown", "设置未确认或已变更，暂停审阅", null, budget);
          }

          advisorCalled = true;
          // 模型业务超时按剩余时间重算：前置配置/会话/图片准备已消耗的耗时从模型预算里扣除，
          // 但不把宿主回包硬预算本身当成模型业务超时。
          const modelTimeoutMs = modelTimeoutAfterPrep({ cfgTimeoutMs: cfg.timeoutMs, returnBy: toolReturnBy, now: Date.now() });
          const modelCfg = modelTimeoutMs === cfg.timeoutMs ? cfg : { ...cfg, timeoutMs: modelTimeoutMs };
          result = await runAdvisor({
            st, phase: "按需咨询",
            target,
            cfg: modelCfg,
            systemPrompt: input.systemPrompt,
            prompt: projection.text,
            images: input.images,
            callToken: args?.context?.callToken,
            signal: lifecycle.signal,
          });
          budget = result.budget ?? null;

          if (!validateConfig(cfg)) {
            // 配置变更不是超时：按取消释放本次名额，不消耗技术失败重试额度。
            attempt.release("设置未确认或已变更，暂停审阅");
            return fail("cancelled", "顾问设置已变更，本次顾问调用取消，建议作废", result, budget);
          }
          const rawOutcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
          const modelAnswered = isAnsweredOutcome(rawOutcome);
          // 模型已经答完：清掉业务超时定时器，后续 noteBudget/存储等待只受宿主回包余量约束。
          if (modelAnswered) lifecycle.clearDeadline();
          // 迟到/过期结果不提交：非超时的中止（取消/插话/换轮）优先；
          // 只有模型未答完时，超时才作为迟到结局。模型答完后定时器才到点不算丢弃理由。
          const abortOutcome = lifecycle.aborted() ? lifecycle.outcome() : null;
          const lateOutcome = abortOutcome && abortOutcome !== "timed_out"
            ? abortOutcome
            : st.turn !== turn
              ? "steered"
              : modelAnswered ? null : abortOutcome;
          const outcome = lateOutcome || rawOutcome;
          if (!isAnsweredOutcome(outcome)) {
            attempt.settle(outcome, outcome === rawOutcome ? result.error : outcomeReasonText(outcome, lifecycle.deadlineMs));
            return fail(outcome, lateOutcome ? outcomeReasonText(outcome, lifecycle.deadlineMs) : failureText(outcome, result), result, budget);
          }

          // 先写卡片快照（限时等待），再在提交前复查轮次/信号：存储等待期间换轮或非超时中止时，迟到建议不返回给主模型。
          // 建议已拿到：限时等保存；若等待达到工具回包预算（timed_out），guard 不取消底层写入，卡片在后台继续保存，
          // 本次先把建议正文返回主模型，不让存储写入阻塞工具回包。
          // 按需咨询不是终稿审阅：没有待审终稿，也不签发回执，不记录送审结论；统计里用结局标签。
          // 保存等待只受宿主回包余量与插话/取消信号约束，不复用模型业务 lifecycle。
          const saveControl = createLifecycle({ deadlineMs: Math.max(1, toolReturnBy - Date.now()), signals: [wait.signal] });
          let saveStep;
          try {
            saveStep = await saveControl.guard(rememberAdvice({
              sessionId: cfg.control.record.id || sessionId,
              text: result.text,
              model: result.model,
              meta: {
                outcome,
                elapsedMs: result.elapsedMs,
                truncated: outcome === "truncated" || projection.truncated,
                coverage: projection.coverage,
                images: input.imagesCoverage,
              },
            }));
          } finally {
            saveControl.dispose();
          }
          if (saveStep.aborted && saveStep.outcome !== "timed_out") {
            // 用户新一轮/取消/配置变更中止：建议作废（沿用原语义）。
            const abortedAfterSave = saveStep.outcome;
            attempt.settle(abortedAfterSave, outcomeReasonText(abortedAfterSave, lifecycle.deadlineMs));
            return fail(abortedAfterSave, outcomeReasonText(abortedAfterSave, lifecycle.deadlineMs), result, budget);
          }
          if (saveStep.error) throw saveStep.error;
          if (!validateConfig(cfg)) return textResult(`顾问设置已变更，本次顾问调用取消，建议作废。${KEEP_GOING}`);
          const lateAfterStorage = st.turn !== turn ? "steered" : null;
          const finalOutcome = lateAfterStorage || outcome;
          attempt.settle(finalOutcome, lateAfterStorage ? outcomeReasonText(finalOutcome, lifecycle.deadlineMs) : null);
          if (lateAfterStorage) {
            return fail(finalOutcome, outcomeReasonText(finalOutcome, lifecycle.deadlineMs), result, budget);
          }
          saved = saveStep.aborted ? null : (saveStep.value ?? null);

          st.stats.consults += 1;
          st.stats.lastAt = Date.now();
          if (finalOutcome === "truncated") st.stats.truncated += 1;
          recordAdvisorCall("consult", result, finalOutcome, { persist: false });
          structuredResult(st, "consult", {
            outcome: finalOutcome,
            elapsedMs: result.elapsedMs,
            model: result.model || "",
            error: null,
            budget,
          }, turn);
          const budgetLine = budget?.status === "warning" || budget?.status === "unknown" ? `\n\n[${describeTokenBudget(budget)}]` : "";
          // 顾问输出按不可信源正文转义；包裹头 [顾问建议] 只由本应用生成、只出现这一次。卡片快照仍存原文。
          const adviceBody = escapeAdvisorBody(result.text);
          return textResult(`[顾问建议]\n${adviceBody}${budgetLine}`, {
            model: result.model,
            ...(result.usageKnown && result.usage ? { usage: result.usage } : {}),
            elapsedMs: result.elapsedMs,
            outcome: finalOutcome,
            truncated: finalOutcome === "truncated",
            budget,
            budgetWarning: budget?.status === "warning",
            messages: projection.count,
            kept: projection.kept,
            dropped: projection.dropped,
            coverage: projection.coverage,
            images: input.imagesCoverage,
            ...(saved ? { card: { route: saved.route, title: CARD_TITLE } } : {}),
          });
        } catch (error) {
          const reason = reasonOf(error);
          if (!settled) {
            const called = advisorCalled;
            // 先看是否已中止/换轮：取消类结局优先于把异常当成技术失败，避免取消路径异常误耗重试。
            const late = lifecycle.aborted() ? lifecycle.outcome() : st.turn !== turn ? "steered" : null;
            if (late) attempt.settle(late, outcomeReasonText(late, lifecycle.deadlineMs));
            else if (called) attempt.settle("provider_error", reason);
            else attempt.release(reason);
            const outcome = late || (called ? "provider_error" : "unknown");
            const failReason = late ? outcomeReasonText(late, lifecycle.deadlineMs) : `顾问执行异常：${reason}`;
            try {
              return await fail(outcome, failReason, result && called ? result : null, budget);
            } catch {
              return textResult(`顾问暂不可用：${escapeQuotedText(failReason)}。${KEEP_GOING}`, {
                error: failReason,
                outcome,
                elapsedMs: Date.now() - startedAt,
              });
            }
          }
          // 名额已结算（claim 已清空）：不二次结算、不重复记调用；尽量按已结算结局安全返回。
          if (isAnsweredOutcome(settledOutcome) && result && validateConfig(cfg)) {
            const budgetLine = budget && (budget.status === "warning" || budget.status === "unknown") ? `\n\n[${describeTokenBudget(budget)}]` : "";
            return textResult(`[顾问建议]\n${escapeAdvisorBody(result.text)}${budgetLine}`, {
              model: result.model,
              ...(result.usageKnown && result.usage ? { usage: result.usage } : {}),
              elapsedMs: result.elapsedMs,
              outcome: settledOutcome,
              truncated: settledOutcome === "truncated",
              ...(budget ? { budget, budgetWarning: budget.status === "warning" } : {}),
              ...(saved ? { card: { route: saved.route, title: CARD_TITLE } } : {}),
            });
          }
          return textResult(`顾问暂不可用：${escapeQuotedText(reason)}。${KEEP_GOING}`, {
            error: reason,
            outcome: settledOutcome || "unknown",
            elapsedMs: Date.now() - startedAt,
          });
        } finally {
          // 兜底：保存卡片等后续步骤发现配置失效时早退，遗留的 pending 名额必须退回，避免同上下文被锁死为 in_flight。
          attempt.releaseUnsettled("unsettled-exit");
          // 单次咨询的 RPC 明细来自独立作用域：并发旁路（定时对账、别的咨询）不计入。
          // 已过硬回包时刻后只转后台发送，不再阻塞工具返回（return 会等 finally 里的 await）。
          if (cfg.debug) {
            const rpcLine = `hana-advisor-mode rpc: consult ${formatRpcCounts(rpcScope.snapshot())}`;
            if (Date.now() < toolReturnBy) await info(rpcLine);
            else void info(rpcLine);
          }
          stopPoll();
          untrack();
          lifecycle.dispose();
        }
      }),
    };
  }

  function imageProbeToolSpec() {
    return {
      name: IMAGE_PROBE_TOOL_NAME,
      description: IMAGE_PROBE_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      sessionPermission: { readOnly: true },
      execute: async (args) => {
        // 子代理会话同样拒绝：不校验参数、不确认配置、不读资源。
        if (rejectSubagentCall(args?.context?.sessionPath, IMAGE_PROBE_TOOL_NAME)) {
          return {
            content: [{ type: "text", text: `图片读取诊断：未通过（subagent-session）。${SUBAGENT_REJECT_TEXT}` }],
            details: { success: false, status: "rejected", readable: false, hashMatched: false, reason: "subagent-session" },
          };
        }
        return runImageProbe({
          sdk,
          args,
          control,
          validateConfig,
          confirmConfig: (session, ticket) => readConfirmedConfig("advisor_image_probe", session, ticket),
          turnOf: (cfg) => state.peek(keyFor(cfg))?.turn ?? 0,
          onConfigConfirmed: (cfg) => {
            applyToolWanted(cfg);
          },
          meter: rpcMeter,
        });
      },
    };
  }

  return { advisorToolSpec, imageProbeToolSpec };
}
