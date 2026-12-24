// 顾问成本看板：顾问用量的本地累计与宿主用量账本的汇总。全部是纯函数，不依赖 SDK，方便单测。
// 金额（costTotal）在宿主账本里通常是 0（模型没配单价），所以第一版以 token 计量为准。

export const USAGE_KINDS = ["consult", "review", "delivery"];
export const USAGE_KIND_LABELS = Object.freeze({
  consult: "按需咨询",
  review: "定期审阅",
  delivery: "交付前审阅",
});

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "elapsedMs"];
const DAYS_KEEP = 14;
const RECENT_KEEP = 30;
export const RECENT_SESSIONS = 5;
const ANSWERED_OUTCOMES = new Set(["ok", "silent", "advice", "truncated", "no_concerns"]);

export const RESULT_STATUS_LABELS = Object.freeze({
  completed: "已完成",
  incomplete: "未完成",
  cancelled: "已取消",
  skipped: "已跳过",
});

export const SKIP_REASON_LABELS = Object.freeze({
  already_reviewed: "相同上下文在本轮已经审阅过",
  in_flight: "相同上下文在本轮正在审阅中",
  retry_exhausted: "相同上下文在本轮已连续两次技术失败，不再重复调用",
  max_reviews: "已达到每个请求的审阅次数上限",
  no_new_steps: "没有新的实质工具步骤",
  retry_backoff: "同对象失败重试仍在退避间隔内",
  legacy_reviewed: "旧存档已审过该用户消息范围",
  max_rounds: "已达到修订轮次上限",
  prior_incomplete: "相同上下文上次审阅未完成（不冒充已审）",
  stale_request: "审阅期间用户发了新消息",
  session_busy: "会话不空闲，交付前建议没有送出",
  previous_failure: "同答复上次审阅未完成，本轮不重复调用",
});

export const OUTCOME_LABELS = Object.freeze({
  ok: "已返回",
  advice: "有建议",
  truncated: "已截断",
  silent: "静默",
  no_concerns: "无意见",
  timed_out: "超时",
  cancelled: "已取消",
  steered: "被打断",
  model_unavailable: "模型不可用",
  context_overflow: "上下文超限",
  provider_error: "提供方错误",
  unknown: "未知结局",
  error: "失败",
  pending: "进行中",
  skipped_duplicate: "重复跳过",
  retry_exhausted: "重试已达上限",
  not_triggered: "未触发",
});

const SKIPPED_OUTCOMES = new Set(["skipped_duplicate", "retry_exhausted", "not_triggered"]);

export function isAnsweredOutcomeValue(outcome) {
  return ANSWERED_OUTCOMES.has(outcome);
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** 一个计量桶：调用次数、各类 token、总耗时（毫秒）、成功返回但用量未知的次数。 */
export function emptyUsageBucket() {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, elapsedMs: 0, unknownUsageCalls: 0, budgetUnknownCalls: 0 };
}

/**
 * 把 askAdvisor 返回的 usage（App 模型契约的 AppModelUsageV2 形状）整理成桶要累计的字段。
 * totalTokens 优先用提供方给的值；缺失时保守取 input + output，不把 cacheRead / cacheWrite
 * 重复计入总量（不同提供方对 input 是否含缓存的语义不一致，无法确认时只报分量）。
 */
export function normalizeAdvisorUsage(usage, elapsedMs = 0) {
  const source = usage && typeof usage === "object" ? usage : {};
  const input = num(source.input);
  const output = num(source.output);
  const cacheRead = num(source.cacheRead);
  const cacheWrite = num(source.cacheWrite);
  const totalTokens = num(source.totalTokens) || input + output;
  return { input, output, cacheRead, cacheWrite, totalTokens, elapsedMs: num(elapsedMs) };
}

export function addToBucket(bucket, usage) {
  bucket.calls += 1;
  for (const field of USAGE_FIELDS) bucket[field] += usage[field] || 0;
  return bucket;
}

/** 成功返回但没拿到用量：记调用与耗时，token 不编造，单列 unknownUsageCalls。 */
export function addUnknownUsageToBucket(bucket, elapsedMs) {
  bucket.calls += 1;
  bucket.elapsedMs += num(elapsedMs);
  bucket.unknownUsageCalls = num(bucket.unknownUsageCalls) + 1;
  return bucket;
}

/**
 * 实际启动了顾问模型流但结果失败/取消、未返回 usage：不伪造 token，也不计入已返回 calls，
 * 单独记 budgetUnknownCalls，供 token 软预算判为 unknown（与成功返回但缺用量的 unknownUsageCalls 分开）。
 */
export function markUnknownUsageAttempt(bucket, elapsedMs) {
  bucket.elapsedMs += num(elapsedMs);
  bucket.budgetUnknownCalls = num(bucket.budgetUnknownCalls) + 1;
  return bucket;
}

/** 存储里读回来的桶：只认非负有限数，其他一律当 0。 */
export function restoreUsageBucket(raw) {
  const bucket = emptyUsageBucket();
  if (!raw || typeof raw !== "object") return bucket;
  bucket.calls = num(raw.calls);
  for (const field of USAGE_FIELDS) bucket[field] = num(raw[field]);
  bucket.unknownUsageCalls = num(raw.unknownUsageCalls);
  bucket.budgetUnknownCalls = num(raw.budgetUnknownCalls);
  return bucket;
}

export function dayKey(at) {
  const date = new Date(at);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function emptyAttemptStats(kind = null) {
  const base = { total: 0, elapsedMs: 0, byOutcome: {} };
  if (kind) return { kind, ...base };
  return {
    ...base,
    byKind: Object.fromEntries(USAGE_KINDS.map((item) => [item, { total: 0, elapsedMs: 0, byOutcome: {} }])),
  };
}

function addAttempt(target, outcome, elapsedMs) {
  const key = typeof outcome === "string" && outcome ? outcome : "unknown";
  target.total += 1;
  target.elapsedMs += num(elapsedMs);
  target.byOutcome[key] = num(target.byOutcome[key]) + 1;
}

function restoreAttemptStats(raw, fallbackTotal = null, fallbackElapsed = 0) {
  const result = emptyAttemptStats();
  if (!raw || typeof raw !== "object") {
    // 0.10.4 旧数据没有 attempts：用已有成功调用桶回填，明确只代表已记录调用。
    const calls = fallbackTotal ? num(fallbackTotal.calls) : 0;
    if (calls > 0) {
      result.total = calls;
      result.elapsedMs = num(fallbackElapsed || fallbackTotal.elapsedMs);
      result.byOutcome.ok = calls;
    }
    return result;
  }
  result.total = num(raw.total);
  result.elapsedMs = num(raw.elapsedMs);
  const outcomes = raw.byOutcome && typeof raw.byOutcome === "object" ? raw.byOutcome : {};
  for (const [key, value] of Object.entries(outcomes)) {
    const count = num(value);
    if (count > 0) result.byOutcome[key] = count;
  }
  const kinds = raw.byKind && typeof raw.byKind === "object" ? raw.byKind : {};
  for (const kind of USAGE_KINDS) {
    const item = kinds[kind] && typeof kinds[kind] === "object" ? kinds[kind] : {};
    const target = result.byKind[kind];
    target.total = num(item.total);
    target.elapsedMs = num(item.elapsedMs);
    const itemOutcomes = item.byOutcome && typeof item.byOutcome === "object" ? item.byOutcome : {};
    for (const [key, value] of Object.entries(itemOutcomes)) {
      const count = num(value);
      if (count > 0) target.byOutcome[key] = count;
    }
  }
  return result;
}

/**
 * 顾问用量的本地累计：总量、按类型、按天（保留最近 14 天）、最近 30 次调用明细、尝试与结局统计。
 * 口径分两层：
 * - 已知消耗（calls / tokens / 平均耗时桶）：模型给出用量的调用，无论最终是否送达都累计一次；
 *   模型已完成但最终取消/超时/打断的调用只算已知消耗，不算已返回；
 * - 尝试与结局（attempts）：每次结算记一次；已返回（advice/ok/silent/no_concerns/truncated）由结局统计单独体现。
 * 没有用量证据的失败尝试只进 attempts 与最近明细，不编造 token；已返回但缺用量的调用记入 unknownUsageCalls。
 */
export function createUsageTracker({ keepRecent = RECENT_KEEP, keepDays = DAYS_KEEP, now = () => Date.now() } = {}) {
  let total = emptyUsageBucket();
  let byKind = {};
  let days = {};
  let recent = [];
  let attempts = emptyAttemptStats();

  function reset() {
    total = emptyUsageBucket();
    byKind = Object.fromEntries(USAGE_KINDS.map((kind) => [kind, emptyUsageBucket()]));
    days = {};
    recent = [];
    attempts = emptyAttemptStats();
  }
  reset();

  function pruneDays() {
    const keys = Object.keys(days).sort();
    while (keys.length > keepDays) {
      const oldest = keys.shift();
      delete days[oldest];
    }
  }

  /** 记录一次顾问尝试。kind 不在三类里时记到 consult。 */
  function record({ kind, model, usage, elapsedMs, outcome = "ok", at, usageKnown } = {}) {
    const normalizedKind = USAGE_KINDS.includes(kind) ? kind : "consult";
    const atMs = typeof at === "number" && Number.isFinite(at) ? at : now();
    const outcomeKey = typeof outcome === "string" && outcome ? outcome : "unknown";
    addAttempt(attempts, outcomeKey, elapsedMs);
    addAttempt(attempts.byKind[normalizedKind], outcomeKey, elapsedMs);

    const answered = isAnsweredOutcomeValue(outcomeKey);
    const hasUsage = usage && typeof usage === "object" && usageKnown !== false;
    let entry;
    if (hasUsage) {
      // 模型给出用量：已知消耗累计一次（无论最终是否送达）；是否算「已返回」由 attempts 的结局统计体现。
      const day = dayKey(atMs);
      if (!days[day]) days[day] = emptyUsageBucket();
      const measured = normalizeAdvisorUsage(usage, elapsedMs);
      addToBucket(total, measured);
      addToBucket(byKind[normalizedKind], measured);
      addToBucket(days[day], measured);
      entry = {
        at: atMs,
        kind: normalizedKind,
        model: typeof model === "string" ? model : "",
        input: measured.input,
        output: measured.output,
        cacheRead: measured.cacheRead,
        cacheWrite: measured.cacheWrite,
        totalTokens: measured.totalTokens,
        elapsedMs: measured.elapsedMs,
        outcome: outcomeKey,
        usageKnown: true,
      };
      pruneDays();
    } else if (answered) {
      // 已返回但缺用量：记调用与耗时，不编造 token，单列 unknownUsageCalls。
      const day = dayKey(atMs);
      if (!days[day]) days[day] = emptyUsageBucket();
      addUnknownUsageToBucket(total, elapsedMs);
      addUnknownUsageToBucket(byKind[normalizedKind], elapsedMs);
      addUnknownUsageToBucket(days[day], elapsedMs);
      entry = {
        at: atMs,
        kind: normalizedKind,
        model: typeof model === "string" ? model : "",
        input: null,
        output: null,
        cacheRead: null,
        cacheWrite: null,
        totalTokens: null,
        elapsedMs: num(elapsedMs),
        outcome: outcomeKey,
        usageKnown: false,
      };
      pruneDays();
    } else {
      // 未返回且没有用量证据：只进 attempts 与最近明细，用量标未知。
      entry = {
        at: atMs,
        kind: normalizedKind,
        model: typeof model === "string" ? model : "",
        input: null,
        output: null,
        cacheRead: null,
        cacheWrite: null,
        totalTokens: null,
        elapsedMs: num(elapsedMs),
        outcome: outcomeKey,
        usageKnown: false,
      };
    }
    recent.unshift(entry);
    if (recent.length > keepRecent) recent.length = keepRecent;
  }

  function snapshot() {
    return {
      version: 1,
      total: { ...total },
      byKind: Object.fromEntries(USAGE_KINDS.map((kind) => [kind, { ...byKind[kind] }])),
      days: Object.keys(days).sort().map((day) => ({ day, ...days[day] })),
      recent: recent.map((entry) => ({ ...entry })),
      attempts: structuredCloneSafe(attempts),
    };
  }

  /** 从存储恢复；形状不对时保持原状态并返回 false。兼容 0.10.4 无 attempts / 无 cacheWrite 的旧数据。 */
  function hydrate(raw) {
    if (!raw || typeof raw !== "object" || raw.version !== 1) return false;
    reset();
    total = restoreUsageBucket(raw.total);
    const kinds = raw.byKind && typeof raw.byKind === "object" ? raw.byKind : {};
    for (const kind of USAGE_KINDS) byKind[kind] = restoreUsageBucket(kinds[kind]);
    for (const item of Array.isArray(raw.days) ? raw.days : []) {
      if (!item || typeof item.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.day)) continue;
      days[item.day] = restoreUsageBucket(item);
    }
    pruneDays();
    recent = (Array.isArray(raw.recent) ? raw.recent : [])
      .filter((entry) => entry && typeof entry === "object")
      .slice(0, keepRecent)
      .map((entry) => {
        const usageKnown = entry.usageKnown === false || entry.totalTokens === null ? false : true;
        return {
          at: num(entry.at),
          kind: USAGE_KINDS.includes(entry.kind) ? entry.kind : "consult",
          model: typeof entry.model === "string" ? entry.model : "",
          input: usageKnown ? num(entry.input) : null,
          output: usageKnown ? num(entry.output) : null,
          cacheRead: usageKnown ? num(entry.cacheRead) : null,
          cacheWrite: usageKnown ? num(entry.cacheWrite) : null,
          totalTokens: usageKnown ? num(entry.totalTokens) : null,
          elapsedMs: num(entry.elapsedMs),
          outcome: typeof entry.outcome === "string" ? entry.outcome : "ok",
          usageKnown,
        };
      });
    attempts = restoreAttemptStats(raw.attempts, total, total.elapsedMs);
    if (!raw.attempts && total.calls > 0) {
      // 旧数据没有按类型 attempts：至少把每类已记录的 calls 回填为 ok（只用于展示尝试数）。
      for (const kind of USAGE_KINDS) {
        const calls = byKind[kind].calls;
        if (!calls) continue;
        attempts.byKind[kind].total = calls;
        attempts.byKind[kind].elapsedMs = byKind[kind].elapsedMs;
        attempts.byKind[kind].byOutcome.ok = calls;
      }
    }
    return true;
  }

  return { record, snapshot, hydrate };
}

function structuredCloneSafe(value) {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/**
 * 账本条目按子系统归类：主模型（session）、宿主辅助（utility）、子代理（subagent）、其他（compaction、带会话归属的 App 推理等）。
 * 每组保留真实 cacheRead / cacheWrite（缺失按 0）。
 */
export function summarizeLedger(entries) {
  const empty = () => ({ requests: 0, totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const result = {
    requests: 0,
    totalTokens: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    main: empty(),
    utility: empty(),
    subagent: empty(),
    other: empty(),
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    const subsystem = entry?.source?.subsystem;
    const group = subsystem === "session" ? result.main : subsystem === "utility" ? result.utility : subsystem === "subagent" ? result.subagent : result.other;
    const usage = entry?.usage && typeof entry.usage === "object" ? entry.usage : {};
    const tokens = num(usage.totalTokens);
    const input = num(usage.input);
    const output = num(usage.output);
    const cacheRead = num(usage.cacheRead);
    const cacheWrite = num(usage.cacheWrite);
    group.requests += 1;
    group.totalTokens += tokens;
    group.input += input;
    group.output += output;
    group.cacheRead += cacheRead;
    group.cacheWrite += cacheWrite;
    result.requests += 1;
    result.totalTokens += tokens;
    result.input += input;
    result.output += output;
    result.cacheRead += cacheRead;
    result.cacheWrite += cacheWrite;
  }
  return result;
}

function sanitizeLastResults(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  let any = false;
  for (const kind of ["consult", "review", "delivery"]) {
    const item = raw[kind];
    if (!item || typeof item !== "object" || typeof item.outcome !== "string") {
      out[kind] = null;
      continue;
    }
    any = true;
    out[kind] = {
      outcome: item.outcome,
      status: typeof item.status === "string" ? item.status : "unknown",
      at: typeof item.at === "number" && Number.isFinite(item.at) ? item.at : 0,
      elapsedMs: num(item.elapsedMs),
      model: typeof item.model === "string" ? item.model : "",
      error: typeof item.error === "string" ? item.error : null,
      reason: typeof item.reason === "string" ? item.reason : null,
      // 送审结论：与模型结果分开展示；旧记录缺值时为 null。
      decisionStatus: typeof item.decisionStatus === "string" && item.decisionStatus ? item.decisionStatus : null,
      decisionReason: typeof item.decisionReason === "string" && item.decisionReason ? item.decisionReason : null,
      coverageSummary: item.coverageSummary && typeof item.coverageSummary === "object" ? item.coverageSummary : null,
    };
  }
  return any ? out : null;
}

/** 最近结构化结果一行：定期/交付/咨询，失败与跳过都有各自标签。 */
export function formatLastResults(lastResults) {
  const source = lastResults && typeof lastResults === "object" ? lastResults : null;
  if (!source) return "";
  const label = (kind) => {
    const item = source[kind];
    if (!item || typeof item.outcome !== "string") return "—";
    const status = RESULT_STATUS_LABELS[item.status] || item.status || "未知";
    const outcome = OUTCOME_LABELS[item.outcome] || item.outcome;
    const detail = item.error || (item.status === "skipped" ? (SKIP_REASON_LABELS[item.reason] || item.reason) : null);
    return `${status}·${outcome}${detail ? `（${String(detail).slice(0, 60)}）` : ""}`;
  };
  return `最近[定期 ${label("review")}｜交付 ${label("delivery")}｜咨询 ${label("consult")}]`;
}

function sessionLabel(key) {
  const tail = String(key || "").split(/[\\/]/).pop() || String(key || "");
  return tail.length > 40 ? `${tail.slice(0, 40)}…` : tail;
}

/**
 * 拼出给看板页用的快照。
 * rows: state.snapshot() 的行（按最近使用顺序，最后一个是最近用的），取最后 sessions 个、倒序排。
 * ledger: { status, error, fetchedAt, sessions: { [sessionKey]: summarizeLedger 结果或 { error } } }。
 */
export function buildCostSnapshot({ usage = null, rows = [], ledger = null, now = Date.now(), sessions = RECENT_SESSIONS } = {}) {
  const ledgerSessions = ledger && ledger.sessions && typeof ledger.sessions === "object" ? ledger.sessions : {};
  const ledgerStatus = ledger?.status || "idle";
  const list = (Array.isArray(rows) ? rows : [])
    .slice(-sessions)
    .reverse()
    .map((row) => {
      const key = row.sessionKey ?? row.sessionId;
      const advisor = restoreUsageBucket(row.advisorUsage);
      const entry = ledgerSessions[key];
      const failed = !entry || entry.error;
      const zero = () => ({ requests: 0, totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      const ledgerRow = failed
        ? {
            available: false,
            error: entry?.error || (ledgerStatus === "denied" ? "未授权 app/usage.read" : null),
            requests: 0,
            totalTokens: 0,
            main: zero(),
            utility: zero(),
            subagent: zero(),
            other: zero(),
            truncated: false,
          }
        : {
            available: true,
            error: null,
            requests: entry.requests || 0,
            totalTokens: entry.totalTokens || 0,
            main: { ...zero(), ...entry.main },
            utility: { ...zero(), ...entry.utility },
            subagent: { ...zero(), ...entry.subagent },
            other: { ...zero(), ...entry.other },
            truncated: entry.truncated === true,
          };
      const mainTokens = ledgerRow.main.totalTokens;
      const denominator = advisor.totalTokens + mainTokens;
      return {
        key,
        label: sessionLabel(key),
        advisor: {
          calls: advisor.calls,
          totalTokens: advisor.totalTokens,
          input: advisor.input,
          output: advisor.output,
          cacheRead: advisor.cacheRead,
          cacheWrite: advisor.cacheWrite,
          unknownUsageCalls: advisor.unknownUsageCalls,
          budgetUnknownCalls: advisor.budgetUnknownCalls,
        },
        ledger: ledgerRow,
        share: ledgerRow.available && denominator > 0 ? advisor.totalTokens / denominator : null,
        lastResults: sanitizeLastResults(row.lastResults),
      };
    });

  return {
    version: 1,
    generatedAt: now,
    ledger: {
      status: ledgerStatus,
      error: ledger?.error ?? null,
      fetchedAt: typeof ledger?.fetchedAt === "number" ? ledger.fetchedAt : null,
      limit: typeof ledger?.limit === "number" ? ledger.limit : null,
    },
    usage: usage || { version: 1, total: emptyUsageBucket(), byKind: {}, days: [], recent: [], attempts: emptyAttemptStats() },
    sessions: list,
  };
}

function trimZero(value) {
  return value.replace(/\.0$/, "");
}

/** token 数量：不到 1000 原样，千级用 K，百万级用 M。 */
export function formatTokens(value) {
  const n = num(value);
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    if (k >= 999.5) return `${trimZero((n / 1_000_000).toFixed(1))}M`;
    return `${trimZero(k >= 100 ? k.toFixed(0) : k.toFixed(1))}K`;
  }
  return `${trimZero((n / 1_000_000).toFixed(1))}M`;
}

export function formatSeconds(ms, calls) {
  if (!calls) return "—";
  return `${(num(ms) / calls / 1000).toFixed(1)} 秒`;
}

export function formatClock(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 尝试结局摘要（命令与看板同一口径）：已返回 = 有建议 + 静默/无意见 + 截断；未知结局计入失败。 */
export function summarizeOutcomes(attempts) {
  const byOutcome = attempts?.byOutcome && typeof attempts.byOutcome === "object" ? attempts.byOutcome : {};
  let returned = 0;
  let silent = 0;
  let truncated = 0;
  let timedOut = 0;
  let failed = 0;
  let cancelled = 0;
  let skipped = 0;
  for (const [key, value] of Object.entries(byOutcome)) {
    const count = num(value);
    if (!count) continue;
    if (key === "ok" || key === "advice") returned += count;
    else if (key === "silent" || key === "no_concerns") silent += count;
    else if (key === "truncated") truncated += count;
    else if (key === "timed_out") timedOut += count;
    else if (key === "cancelled" || key === "steered") cancelled += count;
    else if (SKIPPED_OUTCOMES.has(key)) skipped += count;
    else failed += count;
  }
  const total = num(attempts?.total);
  return { total, returned, silent, truncated, answered: returned + silent + truncated, timedOut, failed, cancelled, skipped };
}

function formatOutcomeLine(attempts) {
  const s = summarizeOutcomes(attempts);
  const answered = [];
  if (s.returned) answered.push(`有建议 ${s.returned}`);
  if (s.silent) answered.push(`静默 ${s.silent}`);
  if (s.truncated) answered.push(`截断 ${s.truncated}`);
  const parts = [answered.length ? `已返回 ${s.answered}（${answered.join(" / ")}）` : `已返回 ${s.answered}`];
  if (s.timedOut) parts.push(`超时 ${s.timedOut}`);
  if (s.failed) parts.push(`失败 ${s.failed}`);
  if (s.cancelled) parts.push(`取消/打断 ${s.cancelled}`);
  if (s.skipped) parts.push(`策略跳过 ${s.skipped}`);
  if (!s.total) return "尝试 0 次";
  return `尝试 ${s.total} 次：${parts.join(" · ")}`;
}

/** /advisor_cost 的文本摘要，跟看板页同一个快照。 */
export function formatCostSummary(snapshot, { today } = {}) {
  const usage = snapshot?.usage || {};
  const total = restoreUsageBucket(usage.total);
  const byKind = usage.byKind || {};
  const days = Array.isArray(usage.days) ? usage.days : [];
  const day = today || dayKey(Date.now());
  const todayEntry = days.find((item) => item?.day === day);
  const todayBucket = restoreUsageBucket(todayEntry);
  const attempts = restoreAttemptStats(usage.attempts, total, total.elapsedMs);
  const lines = [];
  const stamp = formatClock(snapshot?.generatedAt);
  lines.push(`顾问成本（快照 ${stamp}）`);
  const unknownPart = total.unknownUsageCalls > 0 ? ` · 已返回但用量未知 ${total.unknownUsageCalls} 次` : "";
  lines.push(
    `顾问调用：今日 ${todayBucket.calls} 次 / 累计 ${total.calls} 次（按已知消耗计，含模型完成后取消/超时的调用；${formatOutcomeLine(attempts)}），tokens 合计 ${formatTokens(total.totalTokens)}（已知消耗：输入 ${formatTokens(total.input)} · 输出 ${formatTokens(total.output)} · 缓存读 ${formatTokens(total.cacheRead)} · 缓存写 ${formatTokens(total.cacheWrite)}${unknownPart}），平均耗时 ${formatSeconds(total.elapsedMs, total.calls)}（按已记录调用计）`,
  );
  const kindParts = USAGE_KINDS.map((kind) => {
    const bucket = restoreUsageBucket(byKind[kind]);
    return `${USAGE_KIND_LABELS[kind]} ${bucket.calls} 次 / ${formatTokens(bucket.totalTokens)} tokens（缓存读 ${formatTokens(bucket.cacheRead)} · 写 ${formatTokens(bucket.cacheWrite)}）`;
  });
  lines.push(`按类型：${kindParts.join(" ｜ ")}`);

  const ledger = snapshot?.ledger || {};
  if (ledger.status === "ok") lines.push("账本：已读取" + (ledger.fetchedAt ? `（${formatClock(ledger.fetchedAt)}）` : ""));
  else if (ledger.status === "denied") lines.push("账本：未授权 app/usage.read（设置 → 安全 → 应用能力 打开后再看）");
  else if (ledger.status === "error") lines.push(`账本：读取失败：${ledger.error || "未知原因"}`);
  else lines.push("账本：还没有读到（宿主刚启动时几秒后自动重试，或运行 /advisor_cost）");

  const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
  if (!sessions.length) {
    lines.push("还没有任何会话的顾问用量。");
  } else {
    lines.push("最近会话（顾问 / 主模型 / 宿主辅助 / 子代理 tokens）：");
    for (const row of sessions) {
      const advisorTokens = row.advisor?.totalTokens || 0;
      const calls = row.advisor?.calls || 0;
      const cache = row.advisor?.cacheRead || row.advisor?.cacheWrite ? ` 缓存读 ${formatTokens(row.advisor.cacheRead)}/写 ${formatTokens(row.advisor.cacheWrite)}` : "";
      const l = row.ledger || {};
      const main = l.available ? formatTokens(l.main?.totalTokens) : "—";
      const utility = l.available ? formatTokens(l.utility?.totalTokens) : "—";
      const subagent = l.available ? formatTokens(l.subagent?.totalTokens) : "—";
      const share = typeof row.share === "number" ? (row.share === 0 ? "0%" : row.share < 0.001 ? "<0.1%" : `${(row.share * 100).toFixed(1)}%`) : "—";
      const tail = l.available ? `顾问占比 ${share}${l.truncated ? "（账本仅取最近 " + formatTokens(snapshot?.ledger?.limit) + " 条）" : ""}` : `账本：${l.error || "不可用"}`;
      const last = formatLastResults(row.lastResults);
      lines.push(`  ${row.label}  顾问 ${formatTokens(advisorTokens)}（${calls} 次${cache}）｜主模型 ${main}｜辅助 ${utility}｜子代理 ${subagent}｜${tail}${last ? `｜${last}` : ""}`);
    }
  }

  const recent = Array.isArray(usage.recent) ? usage.recent.slice(0, 5) : [];
  if (recent.length) {
    lines.push("最近顾问调用：");
    for (const entry of recent) {
      const model = entry.model ? `  ${entry.model}` : "";
      const known = entry.usageKnown !== false && entry.totalTokens !== null && entry.totalTokens !== undefined;
      const tokenText = known
        ? `${formatTokens(entry.totalTokens)} tokens（缓存读 ${formatTokens(entry.cacheRead)} · 写 ${formatTokens(entry.cacheWrite)}）`
        : "用量未知";
      lines.push(
        `  ${formatClock(entry.at)}  ${USAGE_KIND_LABELS[entry.kind] || entry.kind}  ${tokenText}  ${formatSeconds(entry.elapsedMs, 1)}  ${OUTCOME_LABELS[entry.outcome] || entry.outcome}${model}`,
      );
    }
  }
  lines.push("看板入口：卡片中心的「顾问成本看板」（整页，像配方工坊一样占右侧区域），或输入 /advisor_cost。");
  return lines.join("\n");
}
