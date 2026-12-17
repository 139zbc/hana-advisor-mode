import crypto from "node:crypto";
import { defineApp } from "./sdk/app-contract/server-client.js";
import { askAdvisor, isAnsweredOutcome, isFailureOutcome } from "./lib/advisor.js";
import { createConfigReader, effectiveHookTimeoutMs, reasonOf, THINKING_LEVELS, TIMEOUT_SEC_MAX, TIMEOUT_SEC_MIN } from "./lib/config.js";
import {
  analyzeDeliveryBranch,
  assistantTextOf,
  buildAdvisorPrompt,
  collectImages,
  deliveryObjectKey,
  hashText,
  isFinalAssistantMessage,
  linearizeEntries,
  normalizeImageRecords,
  projectMessage,
  userMessageCount,
  withFinalMessage,
} from "./lib/context.js";
import { acceptancePrompt, buildDeliveryText, buildPatrolText, deliveryPrompt, isSilent, patrolPrompt } from "./lib/prompts.js";
import { buildCostSnapshot, createUsageTracker, formatCostSummary, RECENT_SESSIONS, summarizeLedger } from "./lib/cost.js";
import { createConcurrencyGate, createSessionState, recordSessionAdvisorUsage, resetDeliveryRequest, startTurn } from "./lib/state.js";
import { createStatsStore } from "./lib/stats-store.js";

export const name = "hana-advisor-mode";

const APP_ID = "hana-advisor-mode";
const CARD_ROUTE = "/advisor-card.html";
const CARD_TITLE = "顾问建议";
const ADVICE_LATEST_KEY = "advice:latest";
const ADVICE_ITEM_PREFIX = "advice:item:";
const ADVICE_INDEX_KEY = "advice:index";
const ADVICE_KEEP = 20;
const DELIVERY_CUSTOM_TYPE = "delivery-review";
const PATROL_CUSTOM_TYPE = "patrol-review";
const TRUSTED_DELIVERY_CUSTOM_TYPE = `app:${APP_ID}/${DELIVERY_CUSTOM_TYPE}`;
const TRUSTED_PATROL_CUSTOM_TYPE = `app:${APP_ID}/${PATROL_CUSTOM_TYPE}`;
/** 等待顾问时显示在输入栏的状态 id。 */
const WAITING_STATUS_ID = "advisor-review";
/** 等待期间多久查一次会话是否来了用户插话。 */
const WAITING_POLL_MS = 1000;
/** 交付前审阅在同一次执行内最多修订几轮（与热补丁宿主计数器上限一致）。 */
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
/** 同步审阅钩子依赖的授权词（热补丁里 agent/pre-request 与 agent/before-delivery 都映射到它）。 */
const SYNC_REVIEW_CAPABILITY = "app/hooks.agent-pre-step";
/** 审阅计数口径：一次工具执行算一步（错误结果也算；纯 assistant 消息不算）。 */
const COUNTER_UNIT = "tool-execution";
/** 成本看板：给看板页的快照键（storage.global）、账本每次读多少条、多久重读一次。 */
const COST_SNAPSHOT_KEY = "cost:snapshot";
const LEDGER_LIMIT = 500;
const LEDGER_TTL_MS = 60_000;
/** 总线处理器还没挂上的暂时失败最多容忍几次（每 5 秒一次），过了才当错误显示。 */
const TRANSIENT_RETRIES = 3;
const adviceSessionKey = (sessionId) => `advice:session:${sessionId}`;
const adviceRoute = (id) => `${CARD_ROUTE}?advice=${encodeURIComponent(id)}`;

const TOOL_DESCRIPTION = [
  "仅在按需咨询模式且本工具可用时，向更强的顾问模型问诊。顾问没有工具，读取会话投影及当前关注点并返回纠偏建议；主模型最终请求视图尚未核实。",
  "在四个时机调用：",
  "1) 完成前期摸底、准备正式动手前；",
  "2) 排障反复受阻、同一思路失败两次以上；",
  "3) 准备放弃当前方案、切换路线前；",
  "4) 认为任务完成、准备交付前（若产物是网页或图表，先看最新渲染截图再问）。",
  "不要用它做搜索、读文件或执行操作。",
  "定期审阅模式不提供本工具：自动巡检在后台执行，或在同步审阅开启且钩子可用时等待顾问后继续下一步。收到 [顾问建议｜自动巡检] 时直接处理，不要重复咨询。关闭模式不调用顾问；切换模式后遗留的工具句柄也不会执行咨询。",
].join("\n");

const KEEP_GOING = "继续按你的判断推进。";

function textResult(text, details) {
  return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

/** content 的两种合法形状：部件数组或字符串。其他形状返回 null。 */
function contentShape(content) {
  if (typeof content === "string") return { kind: "string", text: content };
  if (Array.isArray(content)) return { kind: "array", parts: content.slice() };
  return null;
}

function shapeName(content) {
  if (content === null) return "null";
  if (Array.isArray(content)) return "array";
  return typeof content;
}

/** 把这次还没落盘的工具结果补进送审投影。 */
function toolResultMessage(invocation) {
  return {
    role: "toolResult",
    toolName: typeof invocation?.toolName === "string" && invocation.toolName ? invocation.toolName : "?",
    isError: invocation?.isError === true,
    content: invocation?.content,
  };
}

/** 主模型经 tool_call 调本 App 的 advisor 工具时，外层工具名是 tool_call，详情里带 bridgedTool。 */
function isOwnToolInvocation(invocation) {
  if (invocation?.toolName === "advisor") return true;
  const bridged = invocation?.details?.bridgedTool;
  return Boolean(bridged && typeof bridged === "object" && bridged.server === APP_ID);
}

/**
 * 钩子只给 { sessionId, sessionPath }，没有会话类型标志。宿主把主会话和 session 工具的子对话都写在
 * agents/<agent>/sessions/ 下，agent 工具的子代理写在 agents/<agent>/subagent-sessions/ 下，
 * workflow 子代理写在 agents/<agent>/workflow-sessions/ 下（宿主清单里三者分别记为
 * domain: desktop / subagent / subagent）。所以按路径里有没有这两段来区分。
 * 拿不到路径时按主会话处理。
 */
function isSubagentSession(sessionPath) {
  if (typeof sessionPath !== "string" || !sessionPath) return false;
  return /(^|[\\/])(subagent-sessions|workflow-sessions)([\\/]|$)/i.test(sessionPath);
}

/** 模型目录的 input 是否声明支持图片；不在代码里硬编码模型名单。 */
function modelSupportsVision(modelInfo) {
  return Boolean(modelInfo && Array.isArray(modelInfo.input) && modelInfo.input.includes("image"));
}

function failureText(outcome, settlement) {
  if (outcome === "timed_out") return settlement?.error || "顾问超时";
  if (outcome === "cancelled") return settlement?.error || "顾问请求被取消";
  if (outcome === "steered") return settlement?.error || "顾问请求被用户新消息打断";
  if (outcome === "context_overflow") return `对话超出顾问模型上下文窗口（${settlement?.error || "context_overflow"}）`;
  if (outcome === "model_unavailable") return settlement?.error || "顾问模型不可用";
  return settlement?.error || "顾问调用失败";
}

function sessionKeyOf(session) {
  if (!session) return null;
  return session.sessionPath || session.sessionId || null;
}

export default defineApp(async (sdk) => {
  const config = createConfigReader(sdk);
  const state = createSessionState();
  const gate = createConcurrencyGate(6);
  const usage = createUsageTracker();
  /** 在途顾问请求：按会话键保存请求级 AbortController，换轮时取消旧请求（不绑定已返回钩子的生命周期 signal）。 */
  const activeRequests = new Map();
  /** 两个 Early 钩子是否都注册成功（热补丁宿主才认这两个词）；注册成功不等于已授权。 */
  let syncHooksReady = false;

  /**
   * 查宿主权限台账里某个能力词的实际授权状态。响应形状：{ capabilities: [{ capability, status, enforcement }] }，
   * 1.6.73 的 review hook 只查 App 全局持久层：always 表示已授权，denied / not_asked 表示未授权。
   * session 不能证明本钩子的全局授权，不传猜测的会话 ID。旧宿主没有这个接口、响应形状不认识
   * 或没有对应行时返回未知（known:false），调用方不得把“注册成功”当“已授权”。
   */
  async function probeCapability(capability) {
    if (typeof sdk.capabilities?.get !== "function") {
      return { known: false, authorized: null, status: "unknown", enforcement: null, reason: "capabilities.get unavailable" };
    }
    let response;
    try {
      response = await sdk.capabilities.get({});
    } catch (error) {
      return { known: false, authorized: null, status: "unknown", enforcement: null, reason: reasonOf(error) };
    }
    const rows = Array.isArray(response?.capabilities) ? response.capabilities : null;
    if (!rows) {
      return { known: false, authorized: null, status: "unknown", enforcement: null, reason: "unexpected response shape" };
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
   * - 注册成功（syncHooksRegistered）只说明钩子挂上了，不说明用户授权了 app/hooks.agent-pre-step；
   * - 能可靠读到授权：已授权 → active（同步路径接管）；未授权 → fallback（后台路径接管）；
   * - 读不到/形状不认识 → unconfirmed：不宣称生效，也不贸然退回后台（避免与真实在跑的同步钩子重复审阅）。
   */
  async function resolveReviewRuntime(cfg) {
    const registered = syncHooksReady === true;
    const syncEnabled = cfg?.syncReview === true;
    const capability =
      registered && syncEnabled
        ? await probeCapability(SYNC_REVIEW_CAPABILITY)
        : {
            known: false,
            authorized: null,
            status: "unknown",
            enforcement: null,
            reason: registered ? "sync-review-disabled" : "hooks-not-registered",
          };
    let syncStatus = "off";
    let fallbackReason = null;
    if (syncEnabled) {
      if (!registered) {
        syncStatus = "fallback";
        fallbackReason = "hooks-not-registered";
      } else if (capability.authorized === false) {
        syncStatus = "fallback";
        fallbackReason = "not-authorized";
      } else if (capability.authorized === true) {
        syncStatus = "active";
      } else {
        syncStatus = "unconfirmed";
      }
    }
    const reviewMayBeSkipped = syncStatus === "unconfirmed" && cfg?.mode !== "off" && (cfg?.mode === "periodic" || cfg?.deliveryReview === true);
    if (reviewMayBeSkipped) {
      await log(`hana-advisor-mode: 同步审阅权限探测未确认（${capability.reason || capability.status}）；本次可能未经审阅。为避免重复暂不启用后台补审；后续事件重新探测，可检查权限或手动关闭同步审阅。`);
    }
    return {
      counterUnit: COUNTER_UNIT,
      syncReview: syncEnabled,
      syncHooksRegistered: registered,
      syncCapability: SYNC_REVIEW_CAPABILITY,
      syncAuthorization: capability.known ? capability.status : "unknown",
      syncAuthorized: capability.authorized,
      syncEnforcement: capability.enforcement ?? null,
      syncStatus,
      fallbackReason,
      syncProbeReason: capability.reason,
      reviewMayBeSkipped,
      authorizationScope: "app-global",
      recovery: reviewMayBeSkipped ? "reprobe-next-event-or-disable-sync" : null,
      /** 只保留同步路径归属以避免双审；unknown 不保证宿主实际派发或本次已审阅。 */
      syncClaimed: syncEnabled && registered && capability.authorized !== false,
      /** 同步路径是否确实被授权（用于调用入口拒绝执行）。 */
      syncDenied: capability.authorized === false,
    };
  }

  function trackRequest(sessionKey, controller) {
    if (!sessionKey) return () => {};
    let set = activeRequests.get(sessionKey);
    if (!set) {
      set = new Set();
      activeRequests.set(sessionKey, set);
    }
    set.add(controller);
    return () => {
      const current = activeRequests.get(sessionKey);
      if (!current) return;
      current.delete(controller);
      if (!current.size) activeRequests.delete(sessionKey);
    };
  }

  /** 取消某会话在途顾问请求；outcome 写入 AbortSignal.reason，供 askAdvisor 归一结局。 */
  function cancelSessionRequests(sessionKey, outcome = "steered") {
    const set = activeRequests.get(sessionKey);
    if (!set || !set.size) return 0;
    let count = 0;
    for (const controller of [...set]) {
      if (controller.signal.aborted) continue;
      controller.abort({ outcome });
      count += 1;
    }
    return count;
  }

  /** 取消全部在途顾问请求（设置切到关闭时调用）。 */
  function cancelAllRequests(outcome = "cancelled") {
    let count = 0;
    for (const key of [...activeRequests.keys()]) count += cancelSessionRequests(key, outcome);
    return count;
  }

  async function runAdvisor({ sessionKey, kind, target, cfg, systemPrompt, prompt, images = [], callToken, signal: externalSignal }) {
    const controller = new AbortController();
    const untrack = trackRequest(sessionKey, controller);
    const linkAbort = () => {
      if (!controller.signal.aborted) controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) linkAbort();
      else externalSignal.addEventListener("abort", linkAbort, { once: true });
    }
    void kind;
    try {
      return await askAdvisor(sdk, {
        cfg,
        model: target,
        systemPrompt,
        prompt,
        images,
        signal: controller.signal,
        callToken,
      });
    } finally {
      externalSignal?.removeEventListener?.("abort", linkAbort);
      untrack();
    }
  }

  /**
   * 组装一次送审输入：图片只转发会话条目里的内联 base64 图片；模型 input 不含 image 时不转发，
   * 改用明确的无图提示词；投影里的图片占位写明附带或省略原因。
   */
  function buildAdvisorInput(messages, { cfg, target, focus, promptFn, requestView = null }) {
    const imageInfo = collectImages(messages);
    const supportsVision = modelSupportsVision(target?.info);
    const images = supportsVision ? imageInfo.images : [];
    const seesImages = images.length > 0;
    const imageRecords = normalizeImageRecords(imageInfo.imageRecords, {
      imageMode: supportsVision ? null : "omitted-unsupported",
    });
    const imagesCoverage = {
      total: imageInfo.total,
      included: images.length,
      omitted: imageInfo.total - images.length,
      supported: supportsVision,
      imageRecords,
      references: imageInfo.reasons.reference || 0,
      reason:
        imageInfo.total === 0
          ? null
          : !supportsVision
            ? "unsupported"
            : images.length === 0
              ? (imageInfo.reasons.reference || 0) >= imageInfo.total
                ? "reference-only"
                : "unavailable-or-limit"
              : images.length < imageInfo.total
                ? "partial"
                : null,
      reasons: imageInfo.reasons,
    };
    let imageMode = null;
    if (imageInfo.total > 0) {
      if (!supportsVision) imageMode = "omitted-unsupported";
      else if (images.length === 0) {
        imageMode = (imageInfo.reasons.reference || 0) >= imageInfo.total ? "omitted-reference" : "omitted-limit";
      } else if (images.length < imageInfo.total) imageMode = "mixed";
      else imageMode = "attached";
    }
    const systemPrompt = promptFn(cfg.maxWords, { images: seesImages });
    const projection = buildAdvisorPrompt(messages, {
      ...cfg,
      focus,
      modelInfo: target?.info,
      systemPrompt,
      imageMode,
      imagesCoverage,
      ...(requestView ? { requestView } : {}),
    });
    if (requestView) {
      // 请求视图的来源信息由投影默认 requestView 承接：只给来源/叶子等定位字段，不带 callToken、system 提示。
      const projected = projection.coverage?.requestView || {};
      projection.coverage = {
        ...projection.coverage,
        requestView: {
          toolName: projected.toolName ?? (requestView.toolName || ""),
          focus: projected.focus ?? (requestView.focus || ""),
          source: requestView.source || "session-entries",
          leafId: requestView.leafId ?? null,
        },
      };
    }
    return { images, seesImages, imagesCoverage, imageMode, systemPrompt, projection };
  }

  async function log(message) {
    try {
      await sdk.logger.warn(message);
    } catch {
      // 日志失败不影响主流程。
    }
  }

  async function readConfirmedConfig(phase) {
    const cfg = await config.read({ fresh: true });
    if (config.validate(cfg)) return cfg;
    await log(`hana-advisor-mode: ${phase} 暂停：设置未确认（${config.status(cfg).error || "设置已失效"}）`);
    return null;
  }

  function configChangedResult() {
    return { action: "fail", reason: "设置未确认或已变更，暂停审阅" };
  }

  async function note(message) {
    try {
      await sdk.logger.info(message);
    } catch {
      // 日志失败不影响主流程。
    }
  }

  // 统计持久化：启动时从存储恢复，状态变了之后调一次 store.save()，写回在后台做。
  const store = createStatsStore({ storage: sdk.storage.global, state, usage, log });
  const restored = await store.load();
  if (restored) await note(`hana-advisor-mode: 已从存储恢复 ${restored} 个会话的统计`);

  /**
   * 保存一次建议的快照，返回卡片路线（带 advice=<id>）与记录 id；任何一步失败返回 null。
   * 每次建议一个独立快照，旧卡重挂时不会被同一会话或全局最新建议覆盖。
   * `advice:session:<id>` 与 `advice:latest` 保留为无 route 参数时的退回来源。
   */
  async function rememberAdvice({ sessionId, text, model, meta = null }) {
    const id = crypto.randomUUID();
    const record = { id, text, model, createdAt: Date.now(), sessionId: sessionId || null, ...(meta || {}) };
    try {
      await sdk.storage.global.set(`${ADVICE_ITEM_PREFIX}${id}`, record);
      if (sessionId) await sdk.storage.global.set(adviceSessionKey(sessionId), record);
      await sdk.storage.global.set(ADVICE_LATEST_KEY, record);
      const previous = await sdk.storage.global.get(ADVICE_INDEX_KEY, []);
      const list = Array.isArray(previous) ? previous.filter((item) => typeof item === "string") : [];
      list.push(id);
      while (list.length > ADVICE_KEEP) {
        const oldest = list.shift();
        if (oldest) await sdk.storage.global.delete(`${ADVICE_ITEM_PREFIX}${oldest}`);
      }
      await sdk.storage.global.set(ADVICE_INDEX_KEY, list);
      return { id, route: adviceRoute(id) };
    } catch (error) {
      await log(`hana-advisor-mode: 保存卡片数据失败：${reasonOf(error)}`);
      return null;
    }
  }

  // ── 按需咨询：主模型自己在四个路口调用 ──────────────────────────────
  // 工具可见性：只有介入方式为「按需咨询」时注册 advisor 工具（主模型可见可调）；定期审阅与关闭时不注册。
  // 宿主在延后目录（catalog）模式下没有按会话隐藏单个 App 工具的手段（session:set-active-tools 只改直接
  // 工具名单，advisor 是目录行，名字不在活跃名单里），所以走动态注册 / 注销；注册表是全宿主共享的。
  // 设置变更不会推给 App，靠定时对账（TOOL_SYNC_INTERVAL_MS）和各钩子里的对账发现。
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
      execute: async (args) => {
        const startedAt = Date.now();
        const cfg = await config.read({ fresh: true });
        // 入口按最新设置对账：宿主可能还握着切模式前的旧工具句柄，先同步 wanted 与可见性。
        setToolWanted(cfg);
        void syncAdvisorTool();
        if (!config.validate(cfg)) {
          return textResult(`顾问暂不可用：读取设置失败，当前状态未确认。${KEEP_GOING}`);
        }
        if (cfg.mode !== "ondemand") {
          if (cfg.mode === "off") return textResult(`顾问模式已关闭（设置 → 顾问模式 → 介入方式）。${KEEP_GOING}`);
          return textResult(`当前介入方式不是按需咨询，顾问未执行（设置 → 顾问模式 → 介入方式）。${KEEP_GOING}`);
        }

        const sessionId = args?.context?.sessionId || null;
        const sessionPath = args?.context?.sessionPath || null;
        if (!sessionId && !sessionPath) {
          return textResult(`顾问暂不可用：无法定位会话。${KEEP_GOING}`);
        }
        const sessionKey = sessionPath || sessionId;
        const consultState = state.for(sessionKey);

        const fail = async (outcome, reason, settlement = null) => {
          consultState.stats.errors += 1;
          consultState.stats.lastAt = Date.now();
          if (outcome === "timed_out") consultState.stats.timeouts += 1;
          if (outcome === "cancelled" || outcome === "steered") consultState.stats.cancelled += 1;
          const record = settlement || {
            outcome,
            text: "",
            usage: null,
            usageKnown: false,
            elapsedMs: Date.now() - startedAt,
            model: "",
            error: reason,
          };
          recordAdvisorCall(consultState, "consult", record, outcome);
          await log(`hana-advisor-mode: 按需咨询失败（${outcome}）：${reason}`);
          return textResult(`顾问暂不可用：${reason}。${KEEP_GOING}`, { error: reason, outcome, elapsedMs: record.elapsedMs });
        };

        const target = await config.resolveModel(cfg);
        if (target.error) return fail("model_unavailable", target.error);

        let messages;
        let leafId = null;
        try {
          const ref = sessionId ? { sessionId } : { sessionPath };
          const read = await sdk.sessions.entries({ ...ref, scope: "all" });
          leafId = typeof read?.leafId === "string" ? read.leafId : null;
          messages = linearizeEntries(read.entries, leafId);
        } catch (error) {
          return fail("unknown", `读取会话失败（${reasonOf(error)}）`);
        }
        const hasSessionContent = messages.some((message) => projectMessage(message).length > 0);
        const requestView = hasSessionContent
          ? { toolName: "advisor", focus: args?.focus, source: "session-entries", leafId }
          : null;
        const input = buildAdvisorInput(messages, {
          cfg,
          target,
          focus: args?.focus,
          requestView,
          promptFn: acceptancePrompt,
        });
        const projection = input.projection;
        if (!hasSessionContent || !projection.count) {
          return fail("unknown", "会话里还没有可审阅的记录");
        }

        let result;
        try {
          result = await runAdvisor({
            sessionKey,
            kind: "consult",
            target,
            cfg,
            systemPrompt: input.systemPrompt,
            prompt: projection.text,
            images: input.images,
            callToken: args?.context?.callToken,
          });
        } catch (error) {
          return fail("provider_error", reasonOf(error));
        }

        const outcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
        if (!isAnsweredOutcome(outcome)) {
          return fail(outcome, failureText(outcome, result), result);
        }

        consultState.stats.consults += 1;
        consultState.stats.lastAt = Date.now();
        if (outcome === "truncated") consultState.stats.truncated += 1;
        recordAdvisorCall(consultState, "consult", result, outcome);
        const saved = await rememberAdvice({
          sessionId,
          text: result.text,
          model: result.model,
          meta: {
            outcome,
            elapsedMs: result.elapsedMs,
            truncated: outcome === "truncated" || projection.truncated,
            coverage: projection.coverage,
            images: input.imagesCoverage,
          },
        });
        return textResult(`[顾问建议]\n${result.text}`, {
          model: result.model,
          ...(result.usageKnown && result.usage ? { usage: result.usage } : {}),
          elapsedMs: result.elapsedMs,
          outcome,
          truncated: outcome === "truncated",
          messages: projection.count,
          kept: projection.kept,
          dropped: projection.dropped,
          coverage: projection.coverage,
          images: input.imagesCoverage,
          ...(saved ? { card: { route: saved.route, title: CARD_TITLE } } : {}),
        });
      },
    };
  }

  let toolVisible = false;
  let toolWanted = false;
  let toolReceipt = null;
  let toolSyncing = false;

  /** 把工具注册状态对到 toolWanted；并发调用只跑一份，后到的靠已运行的那份循环收敛。 */
  async function syncAdvisorTool() {
    if (toolSyncing) return;
    toolSyncing = true;
    try {
      while (toolWanted !== toolVisible) {
        const desired = toolWanted;
        if (desired) {
          const receipt = await sdk.tools.register(advisorToolSpec());
          toolReceipt = receipt;
          toolVisible = true;
        } else {
          const receipt = toolReceipt;
          if (receipt && typeof receipt.disposeAsync === "function") await receipt.disposeAsync();
          toolReceipt = null;
          toolVisible = false;
        }
        await note(
          desired
            ? "hana-advisor-mode: 按需咨询模式，advisor 工具对主模型可见"
            : "hana-advisor-mode: 非按需咨询模式，advisor 工具已对主模型隐藏",
        );
      }
    } catch (error) {
      // 注册或注销失败时保持当前状态，下一次对账再试。
      await log(`hana-advisor-mode: 切换 advisor 工具可见性失败：${reasonOf(error)}`);
    } finally {
      toolSyncing = false;
    }
  }

  function setToolWanted(cfg) {
    toolWanted = cfg?.mode === "ondemand";
  }

  /** 重读设置（跳过缓存）后对一次工具可见性。 */
  async function reconcileAdvisorTool() {
    const cfg = await config.read({ fresh: true });
    setToolWanted(config.validate(cfg) ? cfg : null);
    await syncAdvisorTool();
  }

  // 启动时先对一次（此时应用设置表可能还没登记，读到默认值按需咨询；之后定时对账与钩子会纠正）。
  await reconcileAdvisorTool();
  await note(`hana-advisor-mode: advisor 工具${toolVisible ? "对主模型可见" : "对主模型隐藏"}`);

  // ── 自定义设置页的后端（sdk.routes）：读/写本 App 的设置块 ─────────────
  // 设置页页面（ui/settings.html）用 hana.api.fetch 调这两个接口；改一个字段就立即存活并刷新缓存。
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
    "deliveryReview",
    "syncReview",
  ];
  const NUMBER_RANGES = {
    reviewEverySteps: [1, 500],
    maxWords: [50, 2000],
    timeoutSec: [TIMEOUT_SEC_MIN, TIMEOUT_SEC_MAX],
    contextCharBudget: [2000, 400000],
    toolResultMaxChars: [200, 50000],
    keepRecentMessages: [5, 500],
  };

  /** 模型目录里能安全给设置页看的字段（不带凭据/秘密）。 */
  function publicModel(model) {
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

  async function settingsState() {
    const cfg = await config.read({ fresh: true });
    if (!config.validate(cfg)) throw new Error(`读取设置失败，状态未确认：${config.status().error}`);
    const runtime = await resolveReviewRuntime(cfg);
    let models = [];
    let modelsError = null;
    try {
      models = (await config.listModels()).map(publicModel).filter((model) => model.provider && model.id);
    } catch (error) {
      modelsError = reasonOf(error);
    }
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
        deliveryReview: cfg.deliveryReview,
        syncReview: cfg.syncReview,
      },
      runtime: {
        counterUnit: runtime.counterUnit,
        syncHooksRegistered: runtime.syncHooksRegistered,
        syncStatus: runtime.syncStatus,
        syncCapability: runtime.syncCapability,
        syncAuthorization: runtime.syncAuthorization,
        syncAuthorized: runtime.syncAuthorized,
        fallbackReason: runtime.fallbackReason,
        syncProbeReason: runtime.syncProbeReason,
        reviewMayBeSkipped: runtime.reviewMayBeSkipped,
        authorizationScope: runtime.authorizationScope,
        recovery: runtime.recovery,
      },
      models,
      modelsError,
      thinkingLevels: THINKING_LEVELS,
      toolVisible,
    };
  }

  /** 把设置页发来的片段收敛成可写入的 patch；任何非法值整单拒绝。 */
  function sanitizeSettingPatch(input) {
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
      } else if (key === "debug" || key === "deliveryReview" || key === "syncReview") {
        if (typeof value !== "boolean") return { error: `${key} 必须是布尔值` };
        patch[key] = value;
      } else {
        const [min, max] = NUMBER_RANGES[key];
        const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
        if (!Number.isFinite(parsed)) return { error: `${key} 必须是数字` };
        patch[key] = Math.min(max, Math.max(min, Math.round(parsed)));
      }
    }
    return { patch };
  }

  /** 写入设置并立即让本进程的新鲜读与工具可见性生效。 */
  let settingWrites = Promise.resolve();
  function applySettingPatch(patch) {
    const task = settingWrites.then(async () => {
      config.beginUpdate();
      try {
        await sdk.config.setMany(patch);
        // 明确关闭一旦写成功就取消，不依赖随后的读取/对账是否成功。
        if (patch.mode === "off") {
          const cancelled = cancelAllRequests("cancelled");
          if (cancelled > 0) await log(`hana-advisor-mode: 介入方式已关闭，取消 ${cancelled} 个在途顾问请求`);
        }
      } finally {
        config.endUpdate();
      }
      const cfg = await readConfirmedConfig("设置写后刷新");
      setToolWanted(cfg);
      await syncAdvisorTool();
      if (!cfg) throw new Error("读取设置失败，状态未确认");
      if (cfg.mode === "off") cancelAllRequests("cancelled");
    });
    settingWrites = task.catch(() => {});
    return task;
  }

  if (typeof sdk.routes?.register === "function") {
    try {
      await sdk.routes.register((app) => {
        app.get("/settings", async (c) => c.json(await settingsState()));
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
            await log(`hana-advisor-mode: 设置页保存失败：${reasonOf(error)}`);
            return c.json({ error: `保存失败：${reasonOf(error)}` }, 500);
          }
          return c.json({ ...(await settingsState()), saved: Object.keys(result.patch) });
        });
      });
    } catch (error) {
      await log(`hana-advisor-mode: 设置页接口不可用（路由注册失败）：${reasonOf(error)}`);
    }
  }

  // ── 成本看板：顾问用量本地累计 + 宿主用量账本里最近 5 个会话的对比 ──────────
  // 账本里读不到「哪个 App 花的」（usage:list 投影剥掉了 pluginId），所以顾问用量在本地记；
  // 主模型 / 宿主辅助 / 子代理的 token 从账本按会话路径聚合。
  let ledgerState = { status: "idle", error: null, fetchedAt: 0, sessions: {}, limit: LEDGER_LIMIT };
  let ledgerRefreshing = false;
  let ledgerTransientFailures = 0;
  let snapshotFailing = false;

  /** 记一次顾问尝试（含失败）：进全局用量/尝试结局、会话用量（仅已返回）、落盘并刷新看板快照。 */
  function recordAdvisorCall(st, kind, result, outcome = "advice") {
    const answered = isAnsweredOutcome(outcome);
    const usageKnown = result?.usageKnown === true && result?.usage && typeof result.usage === "object";
    usage.record({
      kind,
      model: result?.model || "",
      usage: answered && usageKnown ? result.usage : null,
      elapsedMs: result?.elapsedMs,
      outcome,
    });
    if (st && answered) {
      recordSessionAdvisorUsage(st, usageKnown ? result.usage : null, result?.elapsedMs, { unknown: !usageKnown });
    }
    void store.save();
    void publishCostSnapshot();
    // 账本还没拉过（启动时没有会话，或上次被拒后没重试）：趁这次调用把对比数字补上。
    if (ledgerState.status === "idle") void refreshLedger({ force: true });
  }

  async function publishCostSnapshot() {
    try {
      const snapshot = buildCostSnapshot({ usage: usage.snapshot(), rows: state.snapshot(), ledger: ledgerState });
      await sdk.storage.global.set(COST_SNAPSHOT_KEY, snapshot);
      snapshotFailing = false;
    } catch (error) {
      if (!snapshotFailing) {
        snapshotFailing = true;
        await log(`hana-advisor-mode: 写入成本快照失败：${reasonOf(error)}`);
      }
    }
  }

  function isUsagePermissionError(error) {
    const text = `${error?.code || ""} ${error?.message || String(error ?? "")}`;
    return /APP_CAPABILITY_DENIED|not authorized to call usage:list|app\/usage\.read/.test(text);
  }

  /** 宿主刚重启、总线处理器还没挂上时的暂时失败（实测：App 比 server listening 早几百毫秒启动）。 */
  function isTransientBusError(error) {
    const text = `${error?.code || ""} ${error?.message || String(error ?? "")}`;
    return /No handler registered|NO_HANDLER|not ready|starting/i.test(text);
  }

  /**
   * 按会话路径去账本拉最近 LEDGER_LIMIT 条用量，归成主模型 / 宿主辅助 / 子代理 / 其他。
   * 默认 60 秒一次（定时对账里顺手调），force 时立刻重读；未授权时不再自动重试，等 /advisor_cost 或重启。
   * 暂时失败（总线处理器还没挂上）不写错误快照，下一次 5 秒对账重试；连续失败 TRANSIENT_RETRIES 次才当错误。
   */
  async function refreshLedger({ force = false } = {}) {
    if (ledgerRefreshing) return;
    const now = Date.now();
    if (!force && ledgerState.fetchedAt && now - ledgerState.fetchedAt < LEDGER_TTL_MS) return;
    if (!force && ledgerState.status === "denied") return;
    const rows = state.snapshot().slice(-RECENT_SESSIONS).reverse();
    if (!rows.length) {
      ledgerState = { status: "idle", error: null, fetchedAt: now, sessions: {}, limit: LEDGER_LIMIT };
      return;
    }
    ledgerRefreshing = true;
    const next = { status: "ok", error: null, fetchedAt: now, sessions: {}, limit: LEDGER_LIMIT };
    let transient = false;
    try {
      for (const row of rows) {
        try {
          const result = await sdk.usage.list({ sessionPath: row.sessionId, limit: LEDGER_LIMIT });
          const entries = Array.isArray(result?.entries) ? result.entries : [];
          next.sessions[row.sessionId] = { ...summarizeLedger(entries), truncated: entries.length >= LEDGER_LIMIT };
        } catch (error) {
          next.sessions[row.sessionId] = { error: reasonOf(error) };
          if (isUsagePermissionError(error)) {
            next.status = "denied";
            next.error = reasonOf(error);
            break;
          }
          if (isTransientBusError(error)) transient = true;
          next.status = "error";
          next.error = next.error || reasonOf(error);
        }
      }
    } finally {
      ledgerRefreshing = false;
    }
    if (next.status === "error" && transient) {
      ledgerTransientFailures += 1;
      if (ledgerTransientFailures < TRANSIENT_RETRIES) {
        // 不发布错误快照，也不更新 fetchedAt：下一次 5 秒对账马上再试。
        if (!ledgerState.fetchedAt) ledgerState = { ...ledgerState, status: "idle" };
        return;
      }
    } else {
      ledgerTransientFailures = 0;
    }
    ledgerState = next;
    await publishCostSnapshot();
  }

  await publishCostSnapshot();
  void refreshLedger({ force: true });

  /**
   * 读会话条目。钩子给的 session.sessionId 是 Pi 的会话 id（会话文件头里的 UUID），
   * 不是会话清单的 sess_ id；session:entries 的解析器认后者。所以优先用 sessionPath，
   * 失败再退回 sessionId。
   */
  async function readSessionEntries(session) {
    const refs = [];
    if (session?.sessionPath) refs.push({ sessionPath: session.sessionPath });
    if (session?.sessionId) refs.push({ sessionId: session.sessionId });
    let lastError;
    for (const ref of refs) {
      try {
        const { entries, leafId } = await sdk.sessions.entries({ ...ref, scope: "all" });
        return { entries, leafId };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("无法定位会话");
  }

  /**
   * 后台发起一次定期审阅。不阻塞钩子：顾问在 App 进程里自己跑，超时用设置里的 timeoutMs。
   * 有实质建议时存进 st.pendingAdvice，由下一次工具结果的钩子追加；静默就只记一次「静默」。
   * 审阅认领发起时的轮次（st.turn）和当时的用户消息条数：审完发现轮次变了，或者追加前
   * 发现用户消息变多了，都算上一轮的建议，作废。
   */
  function startReview({ sessionKey, st, invocation, cfg }) {
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      return;
    }
    st.reviewing = true;
    const turn = st.turn;
    const startedAt = Date.now();
    const targetModel = (target) => (target && target.model ? `${target.provider}/${target.model}` : "");
    void (async () => {
      const recordFailure = async (outcome, reason, settlement = null, target = null) => {
        if (outcome === "timed_out") st.stats.timeouts += 1;
        if (outcome === "cancelled" || outcome === "steered") {
          st.stats.cancelled += 1;
          st.stats.dropped += 1;
        } else {
          st.stats.errors += 1;
        }
        const record = settlement || {
          outcome,
          text: "",
          usage: null,
          usageKnown: false,
          elapsedMs: Date.now() - startedAt,
          model: targetModel(target),
          error: reason,
        };
        recordAdvisorCall(st, "review", record, outcome);
        if (outcome === "cancelled" || outcome === "steered") {
          await log(`hana-advisor-mode: 定期审阅已取消：${reason}`);
        } else {
          await log(`hana-advisor-mode: 定期审阅失败，放行：${reason}`);
        }
      };
      try {
        if (!config.validate(cfg)) return;
        const target = await config.resolveModel(cfg);
        if (!config.validate(cfg)) return;
        if (target.error) {
          await recordFailure("model_unavailable", target.error, null, target);
          return;
        }

        let messages;
        let userCount;
        try {
          const { entries, leafId } = await readSessionEntries(invocation.session);
          messages = linearizeEntries(entries, leafId);
          userCount = userMessageCount(messages);
        } catch (error) {
          await recordFailure("unknown", `读取会话失败（${reasonOf(error)}）`, null, target);
          return;
        }
        messages = [...messages, toolResultMessage(invocation)];

        const input = buildAdvisorInput(messages, { cfg, target, promptFn: patrolPrompt });
        const projection = input.projection;
        if (!projection.count) {
          await recordFailure("unknown", "没有可审阅的记录", null, target);
          return;
        }

        if (!config.validate(cfg)) return;
        const result = await runAdvisor({
          sessionKey,
          kind: "review",
          target,
          cfg,
          systemPrompt: input.systemPrompt,
          prompt: projection.text,
          images: input.images,
        });
        if (!isAnsweredOutcome(result.outcome)) {
          await recordFailure(result.outcome, failureText(result.outcome, result), result, target);
          return;
        }

        const outcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
        st.stats.reviews += 1;
        st.stats.lastAt = Date.now();
        if (outcome === "truncated") {
          st.stats.truncated += 1;
          await log("hana-advisor-mode: 顾问回复被输出上限截断，可调大 maxWords 或换模型");
        }
        recordAdvisorCall(st, "review", result, outcome);

        if (outcome === "no_concerns") {
          st.stats.silent += 1;
          return;
        }
        if (st.turn !== turn) {
          st.stats.dropped += 1;
          await log("hana-advisor-mode: 审阅期间开始了新一轮，这次建议作废");
          return;
        }
        // 只留最新一条；上一条还没送出去就丢弃并记一次 dropped。
        if (st.pendingAdvice) st.stats.dropped += 1;
        st.pendingAdvice = { text: result.text, at: Date.now(), userCount };
      } catch (error) {
        st.stats.errors += 1;
        await log(`hana-advisor-mode: 定期审阅失败，放行：${reasonOf(error)}`);
      } finally {
        st.reviewing = false;
        gate.release();
        void store.save();
      }
    })();
  }

  /**
   * 待发建议是不是上一轮留下的。审阅开始时记下了当时的用户消息条数；追加前再读一次会话，
   * 条数变多说明中间来了新的一轮。读不到就按没过期处理，不因为一次读失败丢掉有效建议。
   */
  async function isStaleAdvice(advice, session) {
    if (typeof advice?.userCount !== "number") return false;
    try {
      const { entries, leafId } = await readSessionEntries(session);
      return userMessageCount(linearizeEntries(entries, leafId)) > advice.userCount;
    } catch (error) {
      await log(`hana-advisor-mode: 核对建议是否过期时读会话失败，按未过期处理：${reasonOf(error)}`);
      return false;
    }
  }

  // ── 定期审阅：后台发起，下一次工具结果顺手追加（随工具结果落盘） ──
  async function handlePostExecute(invocation) {
    const toolName = typeof invocation?.toolName === "string" && invocation.toolName ? invocation.toolName : "?";
    const cfg = await readConfirmedConfig("tools/post-execute");
    if (!cfg) return undefined;
    // 顺手对一次工具可见性（设置变更不推送，钩子是最早能感知的时机）。
    setToolWanted(cfg);
    void syncAdvisorTool();

    // 本 App 自己的 advisor 调用（含 tool_call 桥接）不计工具执行次数，也不触发审阅。
    if (isOwnToolInvocation(invocation)) {
      if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} skipped=own-advisor count=unchanged`);
      return undefined;
    }

    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;

    const shape = contentShape(invocation?.content);
    if (!shape) {
      await log(`hana-advisor-mode: 工具结果 content 形状不认识（${shapeName(invocation?.content)}），跳过`);
      return undefined;
    }

    // Early 同步审阅接管时（已注册且未被可靠判定为未授权），旧的后台审阅路径不再计数、不再发起。
    const runtime = cfg.syncReview ? await resolveReviewRuntime(cfg) : null;
    if (runtime?.syncClaimed) {
      if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} skipped=sync-review status=${runtime.syncStatus} count=unchanged`);
      return undefined;
    }
    if (cfg.mode !== "periodic") {
      if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} skipped=mode-${cfg.mode} count=unchanged`);
      return undefined;
    }

    // 子代理会话不参与：不计数、不建状态，也就不会有建议被追加进去。
    if (isSubagentSession(sessionPath)) {
      if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} subagent=true skipped`);
      return undefined;
    }

    if (!config.validate(cfg)) return undefined;
    const key = sessionPath || sessionId;
    const st = state.for(key);
    // 计数和统计都在这个 try 里改；离开前统一排一次写回，写回不等它。
    try {
      // 每次工具执行计 1（含错误结果 isError）；纯 assistant 消息不会走到这个钩子。
      st.toolCount += 1;
      if (cfg.debug) {
        await log(
          `hana-advisor-mode debug: tool=${toolName} counted=1 count=${st.toolCount} every=${cfg.reviewEverySteps} error=${invocation?.isError === true}`,
        );
      }

      // 1) 把上一次后台审阅的战果送出去。先读一次会话核对它是不是上一轮留下的，不等顾问，不碰宿主 30 秒钩子上限。
      if (st.pendingAdvice) {
        const advice = st.pendingAdvice;
        st.pendingAdvice = null;
        const stale = await isStaleAdvice(advice, invocation.session);
        if (!config.validate(cfg)) {
          st.pendingAdvice = advice;
          return undefined;
        }
        if (stale) {
          st.stats.dropped += 1;
          await log("hana-advisor-mode: 待发建议来自上一轮，已作废");
        } else {
          const adviceText = buildPatrolText(advice.text, { first: !st.notified });
          st.notified = true;
          st.stats.injected += 1;
          if (cfg.debug) {
            await log(`hana-advisor-mode debug: tool=${toolName} appended=true count=${st.toolCount} every=${cfg.reviewEverySteps}`);
          }
          if (shape.kind === "array") {
            return { content: [...shape.parts, { type: "text", text: adviceText }] };
          }
          const separator = shape.text.length === 0 || shape.text.endsWith("\n") ? "" : "\n\n";
          return { content: `${shape.text}${separator}${adviceText}` };
        }
      }

      // 2) 到点就在后台发起下一次审阅，不等结果。
      if (st.toolCount % cfg.reviewEverySteps === 0 && !st.reviewing) {
        if (cfg.debug) {
          await log(`hana-advisor-mode debug: review triggered count=${st.toolCount} every=${cfg.reviewEverySteps} threshold=${st.toolCount / cfg.reviewEverySteps}`);
        }
        startReview({ sessionKey: key, st, invocation: { ...invocation, toolName }, cfg });
      } else if (cfg.debug) {
        const reason = st.reviewing ? "reviewing" : "below-threshold";
        await log(`hana-advisor-mode debug: review skipped reason=${reason} count=${st.toolCount} every=${cfg.reviewEverySteps}`);
      }

      if (cfg.debug) {
        await log(`hana-advisor-mode debug: tool=${toolName} appended=false count=${st.toolCount} every=${cfg.reviewEverySteps}`);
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
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      void store.save();
      return;
    }
    st.deliveryReviewing = true;
    const session = invocation.session;
    const sessionKey = sessionKeyOf(session);
    const startedAt = Date.now();
    void (async () => {
      try {
        let messages;
        try {
          if (!config.validate(cfg)) return;
          const { entries, leafId } = await readSessionEntries(session);
          messages = linearizeEntries(entries, leafId);
        } catch (error) {
          st.delivery.lastOutcome = "unknown";
          st.stats.errors += 1;
          recordAdvisorCall(
            st,
            "delivery",
            {
              outcome: "unknown",
              model: "",
              usage: null,
              usageKnown: false,
              elapsedMs: Date.now() - startedAt,
              error: `读取会话失败（${reasonOf(error)}）`,
            },
            "unknown",
          );
          await log(`hana-advisor-mode: 交付前审阅失败，放行：读取会话失败（${reasonOf(error)}）`);
          return;
        }

        if (!config.validate(cfg)) return;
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
          void store.save();
          if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped legacy userCount=${branch.userCount}`);
          return;
        }

        if (st.delivery.requestKey !== branch.requestKey) {
          resetDeliveryRequest(st, branch.requestKey);
        }
        const d = st.delivery;

        if (d.lastObjectKey === branch.objectKey) {
          if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped duplicate object=${branch.objectKey}`);
          return;
        }
        if (d.reviews >= DELIVERY_MAX_REVIEWS) {
          if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped maxReviews=${d.reviews}`);
          return;
        }
        const sameObjectRetry = d.lastAttemptKey === branch.objectKey && isFailureOutcome(d.lastOutcome);
        if (sameObjectRetry) {
          if (Date.now() - d.lastAttemptAt < DELIVERY_RETRY_BACKOFF_MS) {
            if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped retryBackoff object=${branch.objectKey}`);
            return;
          }
        } else if (d.reviews >= 1) {
          // 修订复审：只有出现新的实质工具步骤才允许；纯重述不复审。
          if (!(branch.toolSteps > d.lastToolSteps)) {
            if (cfg.debug) await log(`hana-advisor-mode debug: delivery skipped noNewSteps reviews=${d.reviews}`);
            return;
          }
        }

        const target = await config.resolveModel(cfg);
        if (!config.validate(cfg)) return;
        // 配置仍属当前代际才认领，解析模型期间设置失效不消耗审阅预算。
        d.reviews += 1;
        d.lastAttemptKey = branch.objectKey;
        d.lastAttemptAt = Date.now();
        d.lastOutcome = "pending";
        d.lastToolSteps = branch.toolSteps;
        d.lastProgressKey = branch.progressKey;
        st.deliveryUserCount = branch.userCount;
        void store.save();
        if (target.error) {
          d.lastOutcome = "model_unavailable";
          st.stats.errors += 1;
          recordAdvisorCall(
            st,
            "delivery",
            { outcome: "model_unavailable", model: "", usage: null, usageKnown: false, elapsedMs: Date.now() - startedAt, error: target.error },
            "model_unavailable",
          );
          await log(`hana-advisor-mode: 交付前审阅失败，放行：${target.error}`);
          return;
        }

        const withFinal = withFinalMessage(messages, message);
        const input = buildAdvisorInput(withFinal, { cfg, target, focus: DELIVERY_FOCUS, promptFn: deliveryPrompt });
        const projection = input.projection;
        if (!projection.count) {
          d.lastOutcome = "unknown";
          st.stats.errors += 1;
          recordAdvisorCall(
            st,
            "delivery",
            { outcome: "unknown", model: `${target.provider}/${target.model}`, usage: null, usageKnown: false, elapsedMs: Date.now() - startedAt, error: "没有可审阅的记录" },
            "unknown",
          );
          await log("hana-advisor-mode: 交付前审阅失败，放行：没有可审阅的记录");
          return;
        }

        if (!config.validate(cfg)) return;
        const result = await runAdvisor({
          sessionKey,
          kind: "delivery",
          target,
          cfg,
          systemPrompt: input.systemPrompt,
          prompt: projection.text,
          images: input.images,
        });
        if (!isAnsweredOutcome(result.outcome)) {
          d.lastOutcome = result.outcome;
          if (result.outcome === "timed_out") st.stats.timeouts += 1;
          if (result.outcome === "cancelled" || result.outcome === "steered") {
            st.stats.cancelled += 1;
            st.stats.dropped += 1;
          } else {
            st.stats.errors += 1;
          }
          recordAdvisorCall(st, "delivery", result, result.outcome);
          if (result.outcome === "cancelled" || result.outcome === "steered") {
            await log(`hana-advisor-mode: 交付前审阅已取消：${failureText(result.outcome, result)}`);
          } else {
            await log(`hana-advisor-mode: 交付前审阅失败，放行：${failureText(result.outcome, result)}`);
          }
          return;
        }

        const outcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
        st.stats.deliveries += 1;
        st.stats.lastAt = Date.now();
        if (outcome === "truncated") {
          st.stats.truncated += 1;
          await log("hana-advisor-mode: 顾问回复被输出上限截断，可调大 maxWords 或换模型");
        }
        recordAdvisorCall(st, "delivery", result, outcome);
        d.lastOutcome = outcome;

        if (outcome === "no_concerns") {
          st.stats.silent += 1;
          d.lastObjectKey = branch.objectKey;
          if (cfg.debug) await log("hana-advisor-mode debug: delivery silent");
          return;
        }

        // 送之前再确认一次：用户请求没有变（稳定条目 + 用户消息条数）。
        let nowBranch;
        try {
          const { entries, leafId } = await readSessionEntries(session);
          nowBranch = analyzeDeliveryBranch(linearizeEntries(entries, leafId));
        } catch (error) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          await log(`hana-advisor-mode: 交付前建议送出前读会话失败，这次建议作废：${reasonOf(error)}`);
          return;
        }
        if (nowBranch.userCount !== branch.userCount || nowBranch.requestKey !== branch.requestKey) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          await log("hana-advisor-mode: 交付前审阅期间用户发了新消息，这次建议作废");
          return;
        }

        // 会话不空闲时不送：流式中 send-custom 会被排成 followUp 进当前回合，新消息会起新回合，都不是「让主模型修订刚给出的答复」。
        let status;
        try {
          status = await sdk.sessions.context({
            ...(session.sessionPath ? { sessionPath: session.sessionPath } : { sessionId: session.sessionId }),
            scope: "all",
          });
        } catch (error) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          await log(`hana-advisor-mode: 核对会话状态失败，交付前建议没有送出：${reasonOf(error)}`);
          return;
        }
        const queued = typeof status?.pendingMessageCount === "number" && status.pendingMessageCount > 0;
        if (status?.isStreaming !== false || status?.isCompacting === true || queued) {
          st.stats.dropped += 1;
          d.lastOutcome = "dropped";
          d.lastObjectKey = branch.objectKey;
          await log(`hana-advisor-mode: 会话不空闲（streaming=${status?.isStreaming} compacting=${status?.isCompacting === true} pending=${queued}），交付前建议没有送出`);
          return;
        }

        const content = buildDeliveryText(result.text);
        // 发送前回读：同一内容已经在本分支里（例如上次回包超时但已落盘、分支回退后重现），不重复投递。
        if (await deliveryLanded(session, content)) {
          st.stats.delivered += 1;
          d.lastOutcome = "delivered_existing";
          d.lastObjectKey = branch.objectKey;
          await log("hana-advisor-mode: 会话里已有这条交付前顾问消息，按已回传计，不重复投递");
          return;
        }

        const payload = {
          ...(session.sessionPath ? { sessionPath: session.sessionPath } : { sessionId: session.sessionId }),
          scope: "all",
          customType: DELIVERY_CUSTOM_TYPE,
          content,
          display: true,
          triggerTurn: true,
        };
        let sent = null;
        try {
          sent = await sdk.sessions.sendCustom(payload);
        } catch (error) {
          // 空闲 + triggerTurn 的 send-custom 在宿主里会等新回合跑完才回包；回合超过 App 侧 30 秒 RPC 上限时
          // 调用先报超时，但消息通常已经落盘并起了回合。回读会话确认，落盘了就算已回传。
          if (await deliveryLanded(session, payload.content)) {
            st.stats.delivered += 1;
            d.lastOutcome = "delivered_existing";
            d.lastObjectKey = branch.objectKey;
            await log(`hana-advisor-mode: send-custom 回包失败（${reasonOf(error)}），但会话里已有这条顾问消息，按已回传计`);
            sent = { ok: true, mode: null, entryId: null, recovered: true };
          } else {
            throw error;
          }
        }
        if (sent?.ok) {
          if (!sent.recovered) st.stats.delivered += 1;
          d.lastObjectKey = branch.objectKey;
          if (!sent.recovered) d.lastOutcome = "advised";
          if (sent.mode && sent.mode !== "triggerTurn") {
            // 核对空闲到真正写回之间会话又忙起来了：宿主的 send-custom 会把它排成 followUp/steer 进当前回合。
            await log(`hana-advisor-mode: 会话在核对后转为忙碌，交付前建议以 ${sent.mode} 方式进入当前回合`);
          }
          if (cfg.debug) await log(`hana-advisor-mode debug: delivery sent mode=${sent.mode ?? "?"}`);
        } else {
          st.stats.dropped += 1;
          d.lastObjectKey = branch.objectKey;
          d.lastOutcome = "dropped";
          await log(`hana-advisor-mode: 交付前建议没有送进会话（mode=${sent?.mode ?? "?"}）`);
        }
      } catch (error) {
        st.delivery.lastOutcome = "provider_error";
        st.stats.errors += 1;
        recordAdvisorCall(
          st,
          "delivery",
          { outcome: "provider_error", model: "", usage: null, usageKnown: false, elapsedMs: Date.now() - startedAt, error: reasonOf(error) },
          "provider_error",
        );
        await log(`hana-advisor-mode: 交付前审阅失败，放行：${reasonOf(error)}`);
      } finally {
        st.deliveryReviewing = false;
        gate.release();
        void store.save();
      }
    })();
  }

  /** 回读会话，看这条顾问消息是否已经在本分支落盘（只认本 App 可信来源的 custom_message）。 */
  async function deliveryLanded(session, content) {
    try {
      const { entries, leafId } = await readSessionEntries(session);
      const messages = linearizeEntries(entries, leafId);
      return messages.some(
        (message) =>
          message?.role === "advisorReview" &&
          message.customType === `app:${APP_ID}/${DELIVERY_CUSTOM_TYPE}` &&
          message.content === content,
      );
    } catch {
      return false;
    }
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

    const cfg = await readConfirmedConfig("messages/post-assistant");
    if (!cfg) return undefined;
    setToolWanted(cfg);
    void syncAdvisorTool();
    // Early 同步审阅接管时（已注册且未被可靠判定为未授权），不再走后台交付审阅（避免与 before-delivery 重复审）。
    if (cfg.syncReview) {
      const runtime = await resolveReviewRuntime(cfg);
      if (runtime.syncClaimed) return undefined;
    }
    if (!cfg.deliveryReview || cfg.mode === "off") return undefined;

    if (!config.validate(cfg)) return undefined;
    const st = state.for(sessionPath || sessionId);
    startDeliveryReview({ st, message: invocation.message, invocation, cfg });
    return undefined;
  }

  // ── Early 同步审阅：agent/pre-request 与 agent/before-delivery（热补丁宿主） ──
  // 热补丁在 Pi 的 turn_end boundary 里调用这两个钩子：
  // - 本轮有工具结果 → agent/pre-request；按审阅间隔同步等顾问，返回 append 由宿主持久追加；
  // - 本轮无工具调用且不是 error/aborted → agent/before-delivery；有意见返回 revise，同一次执行内继续修订。
  // 钩子回调的宿主等待上限由 HANA_APP_HOOK_TIMEOUT_MS 控制（默认 180 秒），顾问超时取配置与预算的较小值。

  /** 把本次 turn_end 的 assistant 消息与工具结果补进线性消息序列（会话读取落后时用）。 */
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

  /** 一条要交给宿主持久追加的 custom_message 草稿；超长正文截断到宿主建议上限以内。 */
  function reviewEntry({ customType, content, phase, round, meta = {} }) {
    let text = String(content ?? "");
    if (text.length > ENTRY_TEXT_MAX) {
      text = `${text.slice(0, ENTRY_TEXT_MAX)}\n[顾问建议过长，已截断 ${text.length - ENTRY_TEXT_MAX} 字符]`;
    }
    return {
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
  }

  /** 输入栏等待状态：等顾问时显示文案，结束时隐藏；任何失败都静默跳过，不影响审阅。 */
  // 宿主只认清单 contributes.ui.inputStatus 里声明过的 id，且 sessionId 必须是会话清单的 sess_ id；
  // 钩子给的 session.sessionId 是 Pi 的会话 UUID，拿它去 set 会被拒（Input status target session is unavailable），
  // 所以按 sessionPath 问 session:context 要清单里的 sessionId 并缓存。
  const hostSessionIdByPath = new Map();
  let statusSetWarned = false;

  function pathKeyOf(sessionPath) {
    return typeof sessionPath === "string" && sessionPath ? sessionPath.replace(/\//g, "\\").toLowerCase() : "";
  }

  /**
   * 钩子只给 Pi 的会话 UUID（不是 sess_ id），而 session:list scope=all 的投影只覆盖 home/app 两个命名空间，
   * Code 页的会话（namespace=code）不在里面。session:context 回包带清单里的 sessionId，按 sessionPath 问它。
   */
  async function resolveHostSessionId(session) {
    const key = pathKeyOf(session?.sessionPath);
    if (key && hostSessionIdByPath.has(key)) return hostSessionIdByPath.get(key);
    if (typeof session?.sessionId === "string" && session.sessionId.startsWith("sess_")) {
      if (key) hostSessionIdByPath.set(key, session.sessionId);
      return session.sessionId;
    }
    if (!key || typeof sdk.sessions?.context !== "function") return null;
    try {
      const status = await sdk.sessions.context({ sessionPath: session.sessionPath, scope: "all" });
      const id = typeof status?.sessionId === "string" && status.sessionId.startsWith("sess_") ? status.sessionId : null;
      if (id) hostSessionIdByPath.set(key, id);
      return id;
    } catch {
      return null;
    }
  }

  async function setInputStatus(session, text, visible) {
    if (typeof sdk.inputStatus?.set !== "function") return false;
    const sessionId = await resolveHostSessionId(session);
    if (!sessionId) return false;
    try {
      await sdk.inputStatus.set({
        sessionId,
        id: WAITING_STATUS_ID,
        ...(text ? { text } : {}),
        visible,
      });
      return true;
    } catch (error) {
      if (!statusSetWarned) {
        statusSetWarned = true;
        await log(`hana-advisor-mode: 输入栏状态设置失败（${visible ? "显示" : "隐藏"}）：${reasonOf(error)}`);
      }
      return false;
    }
  }

  /** 等待期间显示；返回清除函数（改回 visible:false，静态文案被隐藏）。 */
  async function showWaitingStatus(session, text) {
    const ok = await setInputStatus(session, text, true);
    if (!ok) return null;
    return async () => {
      await setInputStatus(session, null, false);
    };
  }

  /**
   * 等待控制：宿主 signal（停止/停用/撤权）会中止等待；等待期间每秒查一次会话，
   * 有排队消息（用户插话）就以 steered 中止等待，迟到的顾问结果不落盘。
   */
  function createWaitControl(invocation, sessionRef) {
    const controller = new AbortController();
    const hostSignal = invocation?.signal;
    const onHostAbort = () => {
      if (!controller.signal.aborted) controller.abort({ outcome: "cancelled" });
    };
    if (hostSignal) {
      if (hostSignal.aborted) onHostAbort();
      else hostSignal.addEventListener("abort", onHostAbort, { once: true });
    }
    let timer = null;
    let polling = false;
    if (sessionRef?.sessionId || sessionRef?.sessionPath) {
      timer = setInterval(async () => {
        if (controller.signal.aborted || polling) return;
        polling = true;
        try {
          const status = await sdk.sessions.context({
            ...(sessionRef.sessionPath ? { sessionPath: sessionRef.sessionPath } : { sessionId: sessionRef.sessionId }),
            scope: "all",
          });
          const queued = typeof status?.pendingMessageCount === "number" && status.pendingMessageCount > 0;
          if (queued && !controller.signal.aborted) controller.abort({ outcome: "steered" });
        } catch {
          // 查询失败按没有插话处理，继续等顾问。
        } finally {
          polling = false;
        }
      }, WAITING_POLL_MS);
      timer.unref?.();
    }
    return {
      signal: controller.signal,
      dispose() {
        if (timer) clearInterval(timer);
        hostSignal?.removeEventListener?.("abort", onHostAbort);
      },
    };
  }

  /** 同步审阅失败/取消的记账与日志（不抛异常）。 */
  async function recordSyncFailure(st, kind, outcome, reason, startedAt, target = null) {
    if (outcome === "timed_out") st.stats.timeouts += 1;
    if (outcome === "cancelled" || outcome === "steered") {
      st.stats.cancelled += 1;
      st.stats.dropped += 1;
    } else {
      st.stats.errors += 1;
    }
    const model = target?.model ? `${target.provider}/${target.model}` : "";
    recordAdvisorCall(
      st,
      kind,
      { outcome, text: "", usage: null, usageKnown: false, elapsedMs: Date.now() - startedAt, model, error: reason },
      outcome,
    );
    if (outcome === "cancelled" || outcome === "steered") {
      await log(`hana-advisor-mode: 同步审阅已取消（${outcome}）：${reason}`);
    } else {
      await log(`hana-advisor-mode: 同步审阅失败，放行：${reason}`);
    }
  }

  /** agent/pre-request：工具步骤到点后同步等顾问，建议由宿主持久追加并继续下一步。 */
  async function handlePreRequest(invocation) {
    if (!syncHooksReady) return undefined;
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const cfg = await readConfirmedConfig("agent/pre-request");
    if (!cfg) return configChangedResult();
    setToolWanted(cfg);
    void syncAdvisorTool();
    if (!cfg.syncReview || cfg.mode !== "periodic") {
      if (cfg.debug) await log(`hana-advisor-mode debug: sync pre-request skipped reason=config mode=${cfg.mode}`);
      return undefined;
    }

    // 注册成功不等于已授权：能可靠读到授权且未授权时交给后台路径接管（不在这里计数）。
    const runtime = await resolveReviewRuntime(cfg);
    if (runtime.syncDenied) {
      if (cfg.debug) await log(`hana-advisor-mode debug: sync pre-request skipped reason=not-authorized count=unchanged`);
      return undefined;
    }

    if (!config.validate(cfg)) return configChangedResult();
    const results = Array.isArray(invocation?.toolResults) ? invocation.toolResults : [];
    // 本 App 自己的 advisor 结果（含 tool_call 桥接）不计入批次；纯 assistant 消息（无工具结果）也不计。
    const countedResults = results.filter((result) => !isOwnToolInvocation(result));
    if (countedResults.length === 0) {
      if (cfg.debug) {
        await log(`hana-advisor-mode debug: sync pre-request batch=0 raw=${results.length} skipped=no-counted-tool-results`);
      }
      return undefined;
    }

    const key = sessionPath || sessionId;
    const st = state.for(key);
    const before = st.toolCount;
    const after = before + countedResults.length;
    st.toolCount = after;
    const every = cfg.reviewEverySteps;
    const crossed = Math.floor(after / every) > Math.floor(before / every);
    if (cfg.debug) {
      await log(
        `hana-advisor-mode debug: sync pre-request batch=${countedResults.length} raw=${results.length} count=${before}->${after} every=${every} crossed=${crossed} error=${countedResults.some((result) => result?.isError === true)}`,
      );
    }
    void store.save();
    if (!crossed) return undefined;

    if (st.reviewing) {
      st.stats.skipped += 1;
      if (cfg.debug) await log(`hana-advisor-mode debug: sync pre-request skipped reason=reviewing count=${after} every=${every}`);
      void store.save();
      return undefined;
    }
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      if (cfg.debug) await log(`hana-advisor-mode debug: sync pre-request skipped reason=concurrency count=${after} every=${every}`);
      void store.save();
      return undefined;
    }
    if (cfg.debug) {
      await log(`hana-advisor-mode debug: sync pre-request triggered count=${after} every=${every} threshold=${Math.floor(after / every)}`);
    }

    st.reviewing = true;
    const startedAt = Date.now();
    const sessionRef = { sessionId, sessionPath };
    const wait = createWaitControl(invocation, sessionRef);
    let clearWaiting = null;
    try {
      clearWaiting = await showWaitingStatus(sessionRef, "顾问审阅中");
      const target = await config.resolveModel(cfg);
      if (!config.validate(cfg)) return configChangedResult();
      if (target.error) {
        await recordSyncFailure(st, "review", "model_unavailable", target.error, startedAt, target);
        return { action: "fail", reason: target.error };
      }

      let messages;
      try {
        const { entries, leafId } = await readSessionEntries(invocation.session);
        messages = withTurnMessages(linearizeEntries(entries, leafId), invocation);
      } catch (error) {
        await recordSyncFailure(st, "review", "unknown", `读取会话失败（${reasonOf(error)}）`, startedAt, target);
        return { action: "fail", reason: "读取会话失败" };
      }

      const input = buildAdvisorInput(messages, { cfg, target, promptFn: patrolPrompt });
      if (!input.projection.count) {
        await recordSyncFailure(st, "review", "unknown", "没有可审阅的记录", startedAt, target);
        return { action: "fail", reason: "没有可审阅的记录" };
      }

      if (!config.validate(cfg)) return configChangedResult();
      const effectiveCfg = { ...cfg, timeoutMs: effectiveHookTimeoutMs(cfg.timeoutMs) };
      const result = await runAdvisor({
        sessionKey: key,
        kind: "review",
        target,
        cfg: effectiveCfg,
        systemPrompt: input.systemPrompt,
        prompt: input.projection.text,
        images: input.images,
        signal: wait.signal,
      });

      if (wait.signal.aborted) {
        const outcome = wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
        await recordSyncFailure(st, "review", outcome, "等待期间用户停止或插话", startedAt, target);
        return { action: "cancel" };
      }
      if (!isAnsweredOutcome(result.outcome)) {
        await recordSyncFailure(st, "review", result.outcome, failureText(result.outcome, result), startedAt, target);
        return { action: "fail", reason: failureText(result.outcome, result) };
      }

      const outcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
      st.stats.reviews += 1;
      st.stats.lastAt = Date.now();
      if (outcome === "truncated") st.stats.truncated += 1;
      recordAdvisorCall(st, "review", result, outcome);
      if (outcome === "no_concerns") {
        st.stats.silent += 1;
        return { action: "pass" };
      }

      const entry = reviewEntry({
        customType: TRUSTED_PATROL_CUSTOM_TYPE,
        content: buildPatrolText(result.text, { first: !st.notified, sync: true }),
        phase: "agent/pre-request",
        round: Number.isInteger(invocation?.round) && invocation.round >= 0 ? invocation.round : 0,
        meta: { model: result.model, truncated: outcome === "truncated" },
      });
      st.notified = true;
      st.stats.injected += 1;
      if (cfg.debug) await log(`hana-advisor-mode debug: sync pre-request appended chars=${entry.content.length}`);
      return { action: "append", entries: [entry] };
    } catch (error) {
      await recordSyncFailure(st, "review", "provider_error", reasonOf(error), startedAt, null);
      return { action: "fail", reason: reasonOf(error) };
    } finally {
      wait.dispose();
      if (clearWaiting) await clearWaiting();
      st.reviewing = false;
      gate.release();
      void store.save();
    }
  }

  /** agent/before-delivery：最终答复前同步审顾问；有实质意见就持久追加并让同一次执行继续修订。 */
  async function handleBeforeDelivery(invocation) {
    if (!syncHooksReady) return undefined;
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    const cfg = await readConfirmedConfig("agent/before-delivery");
    if (!cfg) return configChangedResult();
    setToolWanted(cfg);
    void syncAdvisorTool();
    if (!cfg.syncReview || !cfg.deliveryReview || cfg.mode === "off") return undefined;

    // 注册成功不等于已授权：可靠读到未授权时直接放行，把交付审阅交给后台路径。
    const runtime = await resolveReviewRuntime(cfg);
    if (runtime.syncDenied) {
      if (cfg.debug) await log(`hana-advisor-mode debug: sync before-delivery skipped reason=not-authorized`);
      return undefined;
    }

    const message = invocation?.message;
    if (!isFinalAssistantMessage(message)) return undefined;

    if (!config.validate(cfg)) return configChangedResult();
    const hostRound = Number.isInteger(invocation?.round) && invocation.round >= 0 ? invocation.round : null;
    if (hostRound !== null && hostRound >= EARLY_DELIVERY_MAX_ROUNDS) {
      await log(`hana-advisor-mode: 交付修订达到上限（${EARLY_DELIVERY_MAX_ROUNDS} 轮），放行结束`);
      return { action: "pass" };
    }

    const key = sessionPath || sessionId;
    const st = state.for(key);
    if (st.deliveryReviewing) return undefined;
    const startedAt = Date.now();
    let messages;
    try {
      const { entries, leafId } = await readSessionEntries(invocation.session);
      messages = withFinalMessage(linearizeEntries(entries, leafId), message);
    } catch (error) {
      await recordSyncFailure(st, "delivery", "unknown", `读取会话失败（${reasonOf(error)}）`, startedAt, null);
      void store.save();
      return { action: "fail", reason: "读取会话失败" };
    }
    if (!config.validate(cfg)) return configChangedResult();
    const branch = analyzeDeliveryBranch(messages);
    if (st.syncDeliveryRequestKey !== branch.requestKey) {
      st.syncDeliveryRequestKey = branch.requestKey;
      st.syncDeliveryHash = null;
      st.syncDeliveryRounds = 0;
      st.syncBudgetNotified = null;
    }
    const round = hostRound ?? st.syncDeliveryRounds;
    if (round >= EARLY_DELIVERY_MAX_ROUNDS) {
      if (st.syncBudgetNotified !== round) {
        st.syncBudgetNotified = round;
        await log(`hana-advisor-mode: 交付修订达到上限（${EARLY_DELIVERY_MAX_ROUNDS} 轮），放行结束`);
      }
      return { action: "pass" };
    }

    // 同一份最终答复已经审过（模型没有改就再交一次）：不再重复审，避免循环。
    const answerHash = hashText(assistantTextOf(message));
    if (st.syncDeliveryHash === answerHash) {
      if (cfg.debug) await log("hana-advisor-mode debug: sync before-delivery skipped duplicate answer");
      return { action: "pass" };
    }
    if (st.deliveryReviewing) return undefined;
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      void store.save();
      return undefined;
    }

    st.deliveryReviewing = true;
    const sessionRef = { sessionId, sessionPath };
    const wait = createWaitControl(invocation, sessionRef);
    let clearWaiting = null;
    try {
      clearWaiting = await showWaitingStatus(sessionRef, "顾问交付前审阅中");
      const target = await config.resolveModel(cfg);
      if (!config.validate(cfg)) return configChangedResult();
      st.syncDeliveryHash = answerHash;
      if (target.error) {
        await recordSyncFailure(st, "delivery", "model_unavailable", target.error, startedAt, target);
        return { action: "fail", reason: target.error };
      }

      const input = buildAdvisorInput(messages, { cfg, target, focus: DELIVERY_FOCUS, promptFn: deliveryPrompt });
      if (!input.projection.count) {
        await recordSyncFailure(st, "delivery", "unknown", "没有可审阅的记录", startedAt, target);
        return { action: "fail", reason: "没有可审阅的记录" };
      }

      if (!config.validate(cfg)) return configChangedResult();
      const effectiveCfg = { ...cfg, timeoutMs: effectiveHookTimeoutMs(cfg.timeoutMs) };
      const result = await runAdvisor({
        sessionKey: key,
        kind: "delivery",
        target,
        cfg: effectiveCfg,
        systemPrompt: input.systemPrompt,
        prompt: input.projection.text,
        images: input.images,
        signal: wait.signal,
      });

      if (wait.signal.aborted) {
        const outcome = wait.signal.reason?.outcome === "steered" ? "steered" : "cancelled";
        await recordSyncFailure(st, "delivery", outcome, "等待期间用户停止或插话", startedAt, target);
        return { action: "cancel" };
      }
      if (!isAnsweredOutcome(result.outcome)) {
        await recordSyncFailure(st, "delivery", result.outcome, failureText(result.outcome, result), startedAt, target);
        return { action: "fail", reason: failureText(result.outcome, result) };
      }

      const outcome = result.outcome === "advice" && isSilent(result.text) ? "no_concerns" : result.outcome;
      st.stats.deliveries += 1;
      st.stats.lastAt = Date.now();
      if (outcome === "truncated") st.stats.truncated += 1;
      recordAdvisorCall(st, "delivery", result, outcome);
      if (outcome === "no_concerns") {
        st.stats.silent += 1;
        return { action: "pass" };
      }

      st.stats.delivered += 1;
      if (hostRound === null) st.syncDeliveryRounds = round + 1;
      const entry = reviewEntry({
        customType: TRUSTED_DELIVERY_CUSTOM_TYPE,
        content: buildDeliveryText(result.text),
        phase: "agent/before-delivery",
        round,
        meta: { model: result.model, truncated: outcome === "truncated" },
      });
      if (cfg.debug) await log(`hana-advisor-mode debug: sync before-delivery revise round=${round} chars=${entry.content.length}`);
      return { action: "revise", entries: [entry] };
    } catch (error) {
      await recordSyncFailure(st, "delivery", "provider_error", reasonOf(error), startedAt, null);
      return { action: "fail", reason: reasonOf(error) };
    } finally {
      wait.dispose();
      if (clearWaiting) await clearWaiting();
      st.deliveryReviewing = false;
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

    const key = sessionPath || sessionId;
    // 换轮时取消该会话在途的顾问请求（避免旧轮请求继续消耗）；不触碰主模型回合。
    const cancelled = cancelSessionRequests(key, "steered");
    if (cancelled > 0) await log(`hana-advisor-mode: 新一轮开始，取消 ${cancelled} 个在途顾问请求`);
    startTurn(state.for(key));
    void store.save();
    // 新一轮开始时把输入栏等待状态隐藏（上轮异常中断时也不会遗留「顾问审阅中」）。
    void setInputStatus({ sessionId, sessionPath }, null, false);
    // 每轮开始重读一次设置：到了这里应用设置表肯定已登记，切模式后的第一个新轮就能纠正。
    void reconcileAdvisorTool();
    return undefined;
  }

  // 宿主组合里没有会话钩子服务时（例如隔离校验），注册会拒绝。
  // 这时只失去定期审阅和换轮归零，按需咨询和斜杠命令照常工作。
  try {
    await sdk.hooks.onDecision("tools/post-execute", handlePostExecute);
  } catch (error) {
    await log(`hana-advisor-mode: 定期审阅不可用（钩子注册失败）：${reasonOf(error)}`);
  }
  try {
    await sdk.hooks.onDecision("agent/before-start", handleBeforeStart);
  } catch (error) {
    await log(`hana-advisor-mode: 换轮归零不可用（钩子注册失败）：${reasonOf(error)}`);
  }
  try {
    await sdk.hooks.onDecision("messages/post-assistant", handlePostAssistant);
  } catch (error) {
    await log(`hana-advisor-mode: 交付前审阅不可用（钩子注册失败）：${reasonOf(error)}`);
  }
  try {
    await sdk.hooks.onDecision("agent/pre-request", handlePreRequest);
    await sdk.hooks.onDecision("agent/before-delivery", handleBeforeDelivery);
    syncHooksReady = true;
  } catch (error) {
    await log(`hana-advisor-mode: 同步审阅钩子不可用（注册失败），同步审阅退回后台方式：${reasonOf(error)}`);
  }

  // ── 斜杠命令 ─────────────────────────────────────────────────────
  try {
    await sdk.commands.register({
      // 宿主会把命令名里的 - 归一成 _（SlashCommandRegistry 的 twe），菜单里只会显示下划线形式；这里直接写成下划线。
      name: "advisor_models",
      description: "列出可用的顾问模型（provider / id），复制进设置",
      handler: async () => {
        let models;
        try {
          models = await config.listModels();
        } catch (error) {
          return `读取模型目录失败：${reasonOf(error)}\n需要打开 设置 → 安全 → 应用能力 里的 app/models.infer。`;
        }
        if (!models.length) return "模型目录是空的。";
        const lines = models.map((model) => {
          const name = typeof model.name === "string" && model.name && model.name !== model.id ? `  （${model.name}）` : "";
          const current = model.isCurrent === true ? "  ← 当前" : "";
          return `${model.provider} / ${model.id}${name}${current}`;
        });
        return ["把下面某一行的 provider 和 id 原样填进 设置 → 顾问模式：", ...lines].join("\n");
      },
    });

    await sdk.commands.register({
      name: "advisor_stats",
      description: "查看顾问模式的运行统计",
      handler: async () => {
        const cfg = await config.read();
        const runtime = await resolveReviewRuntime(cfg);
        const rows = state.snapshot();
        const syncLabel = !cfg.syncReview
          ? "关"
          : runtime.syncStatus === "active"
            ? "开（钩子可用）"
            : runtime.syncStatus === "fallback"
              ? runtime.fallbackReason === "not-authorized"
                ? "开（未授权，走后台）"
                : "开（钩子不可用，走后台）"
              : "开（授权未确认；本次可能未经审阅）";
        const head = `介入方式：${cfg.mode}；advisor 工具：${toolVisible ? "对主模型可见" : "对主模型隐藏"}；同步审阅：${syncLabel}；计数口径：${runtime.counterUnit}；顾问模型：${cfg.advisorProvider || "未填"} / ${cfg.advisorModel || "未填"}`;
        if (!rows.length) return `${head}\n还没有记录到任何会话。`;
        const lines = rows.map((row) => {
          const s = row.stats;
          const tail = row.sessionId.split(/[\\/]/).pop() || row.sessionId;
          const label = tail.length > 28 ? `${tail.slice(0, 28)}…` : tail;
          return `${label}  工具 ${row.toolCount}  审阅 ${s.reviews}  追加 ${s.injected}  静默 ${s.silent}  问诊 ${s.consults}  交付 ${s.deliveries}  回传 ${s.delivered}  失败 ${s.errors}  跳过 ${s.skipped}  丢弃 ${s.dropped}  待发 ${row.pending}  轮次 ${s.turns}  截断 ${s.truncated}  超时 ${s.timeouts}  取消 ${s.cancelled}`;
        });
        return [head, ...lines].join("\n");
      },
    });

    await sdk.commands.register({
      name: "advisor_cost",
      description: "查看顾问成本看板摘要，并刷新宿主用量账本",
      handler: async () => {
        await refreshLedger({ force: true });
        await publishCostSnapshot();
        const snapshot = buildCostSnapshot({ usage: usage.snapshot(), rows: state.snapshot(), ledger: ledgerState });
        return formatCostSummary(snapshot);
      },
    });
  } catch (error) {
    await log(`hana-advisor-mode: 斜杠命令不可用（注册失败）：${reasonOf(error)}`);
  }

  // 定时对账：设置变更没有任何推送，靠轮询把注册 / 注销对到当前介入方式；顺手按 TTL 刷新成本看板的账本。
  const toolTimer = setInterval(() => {
    void reconcileAdvisorTool();
    void refreshLedger();
  }, TOOL_SYNC_INTERVAL_MS);
  toolTimer.unref?.();

  // 输入栏状态空闲时隐藏：新会话 / 下一轮开始时在 before-start 里隐藏（以及每次等待结束后）；
  // 没来得及隐藏的会话显示清单里的静态文案「顾问待命」。
  await sdk.logger.info("hana-advisor-mode loaded");
});
