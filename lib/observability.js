// 可观测与持久化（从 index.js 拆出的 observability 模块）：
// 日志分级、统计落盘（structuredResult/persistBeforePublish）、token 软预算、策略跳过与配置确认结果、
// 建议快照写入（rememberAdvice）、成本看板账本（recordAdvisorCall/publishCostSnapshot/refreshLedger）与读会话条目。
// 依赖 sdk、config、control、state、usage、rpcMeter、validateConfig、controlStale 由 createObservability(deps) 注入。
import crypto from "node:crypto";
import { buildCostSnapshot, RECENT_SESSIONS, summarizeLedger } from "./cost.js";
import { buildStructuredResult, describeTokenBudget, evaluateTokenBudget } from "./review-policy.js";
import { isSubagentSession, SUBAGENT_REJECT_TEXT } from "./review-helpers.js";
import { createStatsStore } from "./stats-store.js";
import { createCoalescedWriter } from "./coalesced-writer.js";
import { reasonOf } from "./config.js";
import { createLogWriter } from "./log-writer.js";
export { createLogWriter }; 

const CARD_ROUTE = "/advisor-card.html";
const ADVICE_LATEST_KEY = "advice:latest";
const ADVICE_ITEM_PREFIX = "advice:item:";
const ADVICE_INDEX_KEY = "advice:index";
const ADVICE_KEEP = 20;
const adviceSessionKey = (sessionId) => `advice:session:${sessionId}`;
const adviceRoute = (id) => `${CARD_ROUTE}?advice=${encodeURIComponent(id)}`;
const COST_SNAPSHOT_KEY = "cost:snapshot";
const LEDGER_LIMIT = 500;
const LEDGER_TTL_MS = 60_000;
const TRANSIENT_RETRIES = 3;

export async function createObservability({ sdk, config, control, state, usage, rpcMeter, validateConfig, controlStale }) {
  const { warn, info, debug } = createLogWriter(sdk);

  // 统计持久化：启动时从存储恢复，状态变了之后调一次 store.save()，写回在后台做。
  const store = createStatsStore({ storage: sdk.storage.global, state, usage, warn });
  const restored = await store.load();
  if (restored) await info(`hana-advisor-mode: 已从存储恢复 ${restored} 个会话的统计`);

  /** 保存一次结构化审阅结果（含失败/取消/策略跳过），供统计、成本快照与状态展示。 */
  function structuredResult(st, kind, data, expectedTurn = st?.turn, { persist = true } = {}) {
    if (st && st.turn !== expectedTurn) return null;
    const record = buildStructuredResult({ kind, ...data });
    if (st) {
      if (!st.lastResults || typeof st.lastResults !== "object") st.lastResults = { consult: null, review: null, delivery: null };
      st.lastResults[kind] = record;
    }
    // 结构化先落盘（stats:v1）再发布看板快照：快照与落盘结果同属这一笔。
    if (persist) persistBeforePublish();
    return record;
  }

  /** 串行：stats 写回完成（或失败）后再发布成本快照，避免快照提前于落盘结果。 */
  function persistBeforePublish() {
    const persist = store.save();
    void Promise.resolve(persist)
      .catch(() => {})
      .then(() => publishCostSnapshot());
  }

  /** 当前会话（累计 + 本轮）的 token 软预算评估；未知用量不当 0。 */
  function evaluateBudget(st, cfg) {
    return evaluateTokenBudget({
      turnTokens: st?.turnUsage?.totalTokens || 0,
      turnUnknownCalls: st?.turnUsage?.unknownUsageCalls || 0,
      turnBudgetUnknownCalls: st?.turnUsage?.budgetUnknownCalls || 0,
      sessionTokens: st?.advisorUsage?.totalTokens || 0,
      sessionUnknownCalls: st?.advisorUsage?.unknownUsageCalls || 0,
      sessionBudgetUnknownCalls: st?.advisorUsage?.budgetUnknownCalls || 0,
      turnBudget: cfg?.turnTokenBudget,
      sessionBudget: cfg?.sessionTokenBudget,
    });
  }

  /**
   * 预算告警/未知只记录与提示，不跳过任何审阅（含按需人工咨询）。
   * 口径：每个实际发起模型流的送审尝试各计一次（技术失败后的重试也计）；策略跳过不调用模型，不计；
   * 调用前已中止/配置失效而未发起模型流（assistant.started=false）也不计。
   */
  async function noteBudget(st, budget, phase) {
    if (!st || !budget) return;
    try {
      if (budget.status === "warning") {
        st.stats.budgetWarnings += 1;
        await warn(`hana-advisor-mode: token 软预算告警（${phase}）：${describeTokenBudget(budget)}；只告警，不跳过本次审阅`);
      } else if (budget.status === "unknown" && !budget.currentUsageKnown) {
        st.stats.budgetUnknown += 1;
        await warn(`hana-advisor-mode: token 预算用量未知（${phase}）：${describeTokenBudget(budget)}；不当 0 也不当作通过`);
      }
    } catch (error) {
      // 预算提示是辅助信息：记不进统计也不影响审阅结算与结果返回。
      await warn(`hana-advisor-mode: 记录预算告警失败（${phase}）：${reasonOf(error)}`);
    }
  }

  /** 策略跳过（重复/重试上限/未触发）的统计与结果保存；不冒充失败。 */
  function recordPolicySkip(st, kind, decision, { elapsedMs, model = "", budget = null } = {}) {
    if (st) {
      if (decision.outcome === "skipped_duplicate" || decision.outcome === "retry_exhausted") st.stats.duplicates += 1;
      else st.stats.notTriggered += 1;
      st.stats.lastAt = Date.now();
      structuredResult(st, kind, { outcome: decision.outcome, elapsedMs, model, error: null, reason: decision.reason, budget });
    }
  }

  async function readConfirmedConfig(phase, session, ticket = control.ticket(), { deferLog = false } = {}) {
    const cfg = await control.read(session, ticket);
    if (cfg && validateConfig(cfg)) return cfg;
    // 把会话控制层记录的真实失败原因带进日志（限近期），便于区分权限拒绝与 IPC 故障。
    const lastError = typeof control.lastError === "function" ? control.lastError(session) : null;
    const fresh = lastError && typeof lastError.reason === "string" && lastError.reason && Date.now() - lastError.at < 5000;
    const detail = fresh ? `（最近失败：${lastError.op}：${lastError.reason}）` : "";
    const line = `hana-advisor-mode: ${phase} 暂停：设置或会话身份未确认${detail}`;
    if (deferLog) void Promise.resolve(warn(line)).catch(() => {});
    else await warn(line);
    return null;
  }

  function configChangedResult() {
    return { action: "fail", reason: "设置未确认或已变更，暂停审阅" };
  }

  /**
   * 配置代际失效时的同步审阅返回：确认关闭或设置已变更（无法继续本次审阅）一律返回 undefined，
   * 宿主记为 skipped（未审阅），不冒充 pass。仍是同一代确认配置则按未完成返回 fail。
   */
  async function invalidConfigHookResult(cfg) {
    if (controlStale(cfg)) return undefined;
    const latest = await config.read({ fresh: true });
    if (config.validate(latest) && latest.mode === "off") return undefined;
    return configChangedResult();
  }


  /**
   * 子代理（agent 工具子对话、workflow 子会话）不使用顾问模式。宿主工具目录全宿主共享，App 进程无法按会话
   * 注销目录项，所以 advisor / advisor_image_probe / advisorToggle 的执行入口统一 fail-closed：只看会话路径，
   * 命中即返回统一安全文案，不读配置、不建状态、不读资源、不发模型。
   */
  function rejectSubagentCall(sessionPath, toolName) {
    if (!isSubagentSession(sessionPath)) return null;
    void debug(`hana-advisor-mode debug: tool=${toolName} skipped reason=subagent`);
    return SUBAGENT_REJECT_TEXT;
  }

  /** advice:index 的读-改-写串行化：多会话并发保存建议时不互相覆盖索引，避免遗留孤儿建议键。 */
  let adviceIndexWrites = Promise.resolve();
  /**
   * 建议写入顺序令牌：每次保存单调递增（以 Date.now() 为起点，跨重启也大于此前写入）。
   * 最新键（advice:session:<id> 与 advice:latest）按令牌拒绝倒序覆盖：迟到的旧保存不能盖掉更新的记录。
   */
  let adviceSequence = Date.now();
  const latestCommittedSeq = new Map();
  const latestWriteQueues = new Map();
  /** 每个最新键还在途的建议令牌（从保存开始到本次保存完全结束）：用于判定水位何时可以安全回收。 */
  const activeLatestSaves = new Map();

  function trackLatestSave(key, seq) {
    let set = activeLatestSaves.get(key);
    if (!set) {
      set = new Set();
      activeLatestSaves.set(key, set);
    }
    set.add(seq);
  }

  /**
   * 本次保存结束：移除令牌。该键再无在途保存时一并回收水位：
   * 尚未开始的保存都在集合里，集合为空后不可能再有更早的保存迟到，回收不会放松防倒序保证。
   */
  function untrackLatestSave(key, seq) {
    const set = activeLatestSaves.get(key);
    if (!set) return;
    set.delete(seq);
    if (set.size === 0) {
      activeLatestSaves.delete(key);
      latestCommittedSeq.delete(key);
    }
  }

  /**
   * 按键串行提交最新记录：同一键的写入按调用顺序排队；
   * 真正发出 storage.set 之前依次复查：本次是否已被明确取消（publishAllowed）、是否已有更新的令牌提交。
   * 两项判定都在队列任务内部完成：排队期间发生的取消或更新的记录都不会被旧任务覆盖。
   */
  function commitLatestRecord(key, record, seq, publishAllowed) {
    const previous = latestWriteQueues.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      if (!publishAllowed()) return false;
      const committed = latestCommittedSeq.get(key) || 0;
      if (committed > seq) return false;
      await sdk.storage.global.set(key, record);
      latestCommittedSeq.set(key, seq);
      return true;
    });
    const tail = task.then(() => {}, () => {});
    latestWriteQueues.set(key, tail);
    // 队列排空后回收键引用，避免每个会话键永久占着 Map 条目。
    void tail.then(() => {
      if (latestWriteQueues.get(key) === tail) latestWriteQueues.delete(key);
    });
    return task;
  }

  /**
   * 保存一次建议的快照，返回卡片路线（带 advice=<id>）与记录 id；任何一步失败返回 null。
   * 每次建议一个独立快照（advice:item:<id>），旧卡重挂时不会被同一会话或全局最新建议覆盖。
   * 最新键（advice:session:<id>、advice:latest）与独立快照分开提交：
   * - 按键串行、按生成顺序拒绝倒序覆盖（会话键与全局键分别判定），迟到的旧建议不会盖掉更新的建议；
   * - shouldPublishLatest 返回 false 时（等待期间或排队期间被明确取消、换轮或设置失效）只保留独立快照与索引，
   *   不更新最新键；仅卡片等待到期不算取消，已发起的保存仍会完成最新键提交。
   */
  async function rememberAdvice({ sessionId, text, model, meta = null, shouldPublishLatest = null }) {
    const seq = (adviceSequence += 1);
    const id = crypto.randomUUID();
    const itemKey = `${ADVICE_ITEM_PREFIX}${id}`;
    const record = { id, text, model, createdAt: Date.now(), sessionId: sessionId || null, ...(meta || {}) };
    const publishAllowed = () => (typeof shouldPublishLatest === "function" ? shouldPublishLatest() !== false : true);
    const latestKeys = sessionId ? [adviceSessionKey(sessionId), ADVICE_LATEST_KEY] : [ADVICE_LATEST_KEY];
    for (const key of latestKeys) trackLatestSave(key, seq);
    try {
      await sdk.storage.global.set(itemKey, record);
      if (sessionId) await commitLatestRecord(adviceSessionKey(sessionId), record, seq, publishAllowed);
      await commitLatestRecord(ADVICE_LATEST_KEY, record, seq, publishAllowed);
      const indexTask = adviceIndexWrites.then(async () => {
        const previous = await sdk.storage.global.get(ADVICE_INDEX_KEY, []);
        const list = Array.isArray(previous) ? previous.filter((item) => typeof item === "string") : [];
        list.push(id);
        const evicted = [];
        while (list.length > ADVICE_KEEP) {
          const oldest = list.shift();
          if (oldest) evicted.push(oldest);
        }
        await sdk.storage.global.set(ADVICE_INDEX_KEY, list);
        // 索引落盘成功后再删滑窗旧条目；索引写入失败时旧记录仍可回退，不制造悬空索引。
        for (const oldest of evicted) {
          try {
            await sdk.storage.global.delete(`${ADVICE_ITEM_PREFIX}${oldest}`);
          } catch (error) {
            await warn(`hana-advisor-mode: 清理旧建议失败：${reasonOf(error)}`);
          }
        }
      });
      adviceIndexWrites = indexTask.catch(() => {});
      await indexTask;
      return { id, route: adviceRoute(id) };
    } catch (error) {
      // 保存中断时回滚本次新建的条目，避免留下永不回收的孤儿键；已提交的最新键只可能是不早于本条的记录。
      try {
        await sdk.storage.global.delete(itemKey);
      } catch { /* 回滚失败不掩盖原始保存错误 */ }
      await warn(`hana-advisor-mode: 保存卡片数据失败：${reasonOf(error)}`);
      return null;
    } finally {
      for (const key of latestKeys) untrackLatestSave(key, seq);
    }
  }

  let ledgerState = { status: "idle", error: null, fetchedAt: 0, sessions: {}, limit: LEDGER_LIMIT };
  let ledgerRefreshing = false;
  let ledgerTransientFailures = 0;
  /** 看板快照串行合并写入（lib/coalesced-writer.js）：短时间多次触发只写最新一份，不会乱序覆盖。 */
  const snapshotWriter = createCoalescedWriter({
    write: () => sdk.storage.global.set(COST_SNAPSHOT_KEY, buildCostSnapshot({ usage: usage.snapshot(), rows: state.snapshot(), ledger: ledgerState })),
    onError: (error) => warn(`hana-advisor-mode: 写入成本快照失败：${reasonOf(error)}`),
  });

  /**
   * 记录全局尝试结局并刷新看板。会话预算已在模型流返回时结算一次。
   * 模型已知消耗（usageKnown）与最终送达结局分开：模型已完成但最终取消/超时的调用，已知用量仍累计一次，
   * 计入 tokens 桶；成功送达次数由 attempts 的结局统计（已返回）体现，不把取消算成已返回。
   */
  function recordAdvisorCall(kind, result, outcome = "advice", { persist = true } = {}) {
    const usageKnown = result?.usageKnown === true && result?.usage && typeof result.usage === "object";
    usage.record({
      kind,
      model: result?.model || "",
      usage: usageKnown ? result.usage : null,
      usageKnown,
      elapsedMs: result?.elapsedMs,
      outcome,
    });
    // 同一次结算里紧接着会写结构化结果时，传入 persist:false 合并成一次落盘。
    if (persist) void persistBeforePublish();
    // 账本还没拉过（启动时没有会话，或上次被拒后没重试）：趁这次调用把对比数字补上。
    if (ledgerState.status === "idle") void refreshLedger({ force: true });
  }

  /**
   * 发布看板快照。串行合并写入：短时间多次触发（先记用量，再记结构化结果）只写最新的那一份，
   * 不会因乱序完成让旧快照覆盖新结果；同步审阅失败时宿主不把 reason 送给主模型，状态/成本页靠这里可靠可见。
   */
  function publishCostSnapshot() {
    return snapshotWriter.schedule();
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
    // 会话键可能是磁盘路径，也可能是无路径时的 sess_ 清单 id；从会话控制表取真实路径，
    // 不把 sess_ id 当 sessionPath 传给宿主账本接口；实在没有路径时按 sessionId 查询。
    const recordsByKey = new Map(control.records().map((record) => [record.key, record]));
    ledgerRefreshing = true;
    const next = { status: "ok", error: null, fetchedAt: now, sessions: {}, limit: LEDGER_LIMIT };
    let transient = false;
    try {
      for (const row of rows) {
        const key = row.sessionKey;
        const record = recordsByKey.get(key) || null;
        const fallbackPath = typeof key === "string" && key && !key.startsWith("sess_") ? key : null;
        const sessionPath = record?.sessionPath || fallbackPath;
        const sessionId = record?.id || (typeof key === "string" && key.startsWith("sess_") ? key : null);
        try {
          const filter = { ...(sessionPath ? { sessionPath } : sessionId ? { sessionId } : {}), limit: LEDGER_LIMIT };
          const result = await sdk.usage.list(filter);
          const entries = Array.isArray(result?.entries) ? result.entries : [];
          next.sessions[key] = { ...summarizeLedger(entries), truncated: entries.length >= LEDGER_LIMIT };
        } catch (error) {
          next.sessions[key] = { error: reasonOf(error) };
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
        rpcMeter.hit("sessions.entries");
        const { entries, leafId } = await sdk.sessions.entries({ ...ref, scope: "all" });
        return { entries, leafId };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("无法定位会话");
  }

  return {
    warn,
    info,
    debug,
    store,
    structuredResult,
    persistBeforePublish,
    evaluateBudget,
    noteBudget,
    recordPolicySkip,
    readConfirmedConfig,
    configChangedResult,
    invalidConfigHookResult,
    rejectSubagentCall,
    rememberAdvice,
    recordAdvisorCall,
    publishCostSnapshot,
    refreshLedger,
    readSessionEntries,
    getLedger: () => ledgerState,
  };
}
