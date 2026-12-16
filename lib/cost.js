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

function num(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** 一个计量桶：调用次数、各类 token、总耗时（毫秒）。 */
export function emptyUsageBucket() {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, elapsedMs: 0 };
}

/** 把 askAdvisor 返回的 usage（App 模型契约的 AppModelUsageV2 形状）整理成桶要累计的字段。 */
export function normalizeAdvisorUsage(usage, elapsedMs = 0) {
  const source = usage && typeof usage === "object" ? usage : {};
  const input = num(source.input);
  const output = num(source.output);
  const cacheRead = num(source.cacheRead);
  const cacheWrite = num(source.cacheWrite);
  const totalTokens = num(source.totalTokens) || input + output + cacheRead + cacheWrite;
  return { input, output, cacheRead, cacheWrite, totalTokens, elapsedMs: num(elapsedMs) };
}

export function addToBucket(bucket, usage) {
  bucket.calls += 1;
  for (const field of USAGE_FIELDS) bucket[field] += usage[field] || 0;
  return bucket;
}

/** 存储里读回来的桶：只认非负有限数，其他一律当 0。 */
export function restoreUsageBucket(raw) {
  const bucket = emptyUsageBucket();
  if (!raw || typeof raw !== "object") return bucket;
  bucket.calls = num(raw.calls);
  for (const field of USAGE_FIELDS) bucket[field] = num(raw[field]);
  return bucket;
}

export function dayKey(at) {
  const date = new Date(at);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 顾问用量的本地累计：总量、按类型、按天（保留最近 14 天）、最近 30 次调用明细。
 * 只记成功拿到返回的调用（失败时没有 usage）；失败次数看常规统计里的「失败」。
 */
export function createUsageTracker({ keepRecent = RECENT_KEEP, keepDays = DAYS_KEEP, now = () => Date.now() } = {}) {
  let total = emptyUsageBucket();
  let byKind = {};
  let days = {};
  let recent = [];

  function reset() {
    total = emptyUsageBucket();
    byKind = Object.fromEntries(USAGE_KINDS.map((kind) => [kind, emptyUsageBucket()]));
    days = {};
    recent = [];
  }
  reset();

  function pruneDays() {
    const keys = Object.keys(days).sort();
    while (keys.length > keepDays) {
      const oldest = keys.shift();
      delete days[oldest];
    }
  }

  /** 记录一次顾问调用。kind 不在三类里时记到 consult。 */
  function record({ kind, model, usage, elapsedMs, outcome = "ok", at } = {}) {
    const normalizedKind = USAGE_KINDS.includes(kind) ? kind : "consult";
    const atMs = typeof at === "number" && Number.isFinite(at) ? at : now();
    const measured = normalizeAdvisorUsage(usage, elapsedMs);
    addToBucket(total, measured);
    addToBucket(byKind[normalizedKind], measured);
    const day = dayKey(atMs);
    if (!days[day]) days[day] = emptyUsageBucket();
    addToBucket(days[day], measured);
    pruneDays();
    recent.unshift({
      at: atMs,
      kind: normalizedKind,
      model: typeof model === "string" ? model : "",
      input: measured.input,
      output: measured.output,
      cacheRead: measured.cacheRead,
      totalTokens: measured.totalTokens,
      elapsedMs: measured.elapsedMs,
      outcome,
    });
    if (recent.length > keepRecent) recent.length = keepRecent;
  }

  function snapshot() {
    return {
      version: 1,
      total: { ...total },
      byKind: Object.fromEntries(USAGE_KINDS.map((kind) => [kind, { ...byKind[kind] }])),
      days: Object.keys(days).sort().map((day) => ({ day, ...days[day] })),
      recent: recent.map((entry) => ({ ...entry })),
    };
  }

  /** 从存储恢复；形状不对时保持空并从零开始，返回是否恢复。 */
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
      .map((entry) => ({
        at: num(entry.at),
        kind: USAGE_KINDS.includes(entry.kind) ? entry.kind : "consult",
        model: typeof entry.model === "string" ? entry.model : "",
        input: num(entry.input),
        output: num(entry.output),
        cacheRead: num(entry.cacheRead),
        totalTokens: num(entry.totalTokens),
        elapsedMs: num(entry.elapsedMs),
        outcome: typeof entry.outcome === "string" ? entry.outcome : "ok",
      }));
    return true;
  }

  return { record, snapshot, hydrate };
}

/**
 * 账本条目按子系统归类：主模型（session）、宿主辅助（utility）、子代理（subagent）、其他（compaction、带会话归属的 App 推理等）。
 */
export function summarizeLedger(entries) {
  const empty = () => ({ requests: 0, totalTokens: 0 });
  const result = { requests: 0, totalTokens: 0, main: empty(), utility: empty(), subagent: empty(), other: empty() };
  for (const entry of Array.isArray(entries) ? entries : []) {
    const subsystem = entry?.source?.subsystem;
    const group = subsystem === "session" ? result.main : subsystem === "utility" ? result.utility : subsystem === "subagent" ? result.subagent : result.other;
    const tokens = num(entry?.usage?.totalTokens);
    group.requests += 1;
    group.totalTokens += tokens;
    result.requests += 1;
    result.totalTokens += tokens;
  }
  return result;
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
      const key = row.sessionId;
      const advisor = restoreUsageBucket(row.advisorUsage);
      const entry = ledgerSessions[key];
      const failed = !entry || entry.error;
      const zero = () => ({ requests: 0, totalTokens: 0 });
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
        advisor: { calls: advisor.calls, totalTokens: advisor.totalTokens },
        ledger: ledgerRow,
        share: ledgerRow.available && denominator > 0 ? advisor.totalTokens / denominator : null,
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
    usage: usage || { version: 1, total: emptyUsageBucket(), byKind: {}, days: [], recent: [] },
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

const OUTCOME_LABELS = { ok: "已返回", silent: "静默", error: "失败" };

/** /advisor_cost 的文本摘要，跟看板页同一个快照。 */
export function formatCostSummary(snapshot, { today } = {}) {
  const usage = snapshot?.usage || {};
  const total = restoreUsageBucket(usage.total);
  const byKind = usage.byKind || {};
  const days = Array.isArray(usage.days) ? usage.days : [];
  const day = today || dayKey(Date.now());
  const todayEntry = days.find((item) => item?.day === day);
  const todayBucket = restoreUsageBucket(todayEntry);
  const lines = [];
  const stamp = formatClock(snapshot?.generatedAt);
  lines.push(`顾问成本（快照 ${stamp}）`);
  lines.push(
    `顾问调用：今日 ${todayBucket.calls} 次 / 累计 ${total.calls} 次，tokens 合计 ${formatTokens(total.totalTokens)}，平均耗时 ${formatSeconds(total.elapsedMs, total.calls)}`,
  );
  const kindParts = USAGE_KINDS.map((kind) => {
    const bucket = restoreUsageBucket(byKind[kind]);
    return `${USAGE_KIND_LABELS[kind]} ${bucket.calls} 次 / ${formatTokens(bucket.totalTokens)} tokens`;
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
      const l = row.ledger || {};
      const main = l.available ? formatTokens(l.main?.totalTokens) : "—";
      const utility = l.available ? formatTokens(l.utility?.totalTokens) : "—";
      const subagent = l.available ? formatTokens(l.subagent?.totalTokens) : "—";
      const share = typeof row.share === "number" ? (row.share === 0 ? "0%" : row.share < 0.001 ? "<0.1%" : `${(row.share * 100).toFixed(1)}%`) : "—";
      const tail = l.available ? `顾问占比 ${share}${l.truncated ? "（账本仅取最近 " + formatTokens(snapshot?.ledger?.limit) + " 条）" : ""}` : `账本：${l.error || "不可用"}`;
      lines.push(`  ${row.label}  顾问 ${formatTokens(advisorTokens)}（${calls} 次）｜主模型 ${main}｜辅助 ${utility}｜子代理 ${subagent}｜${tail}`);
    }
  }

  const recent = Array.isArray(usage.recent) ? usage.recent.slice(0, 5) : [];
  if (recent.length) {
    lines.push("最近顾问调用：");
    for (const entry of recent) {
      const model = entry.model ? `  ${entry.model}` : "";
      lines.push(
        `  ${formatClock(entry.at)}  ${USAGE_KIND_LABELS[entry.kind] || entry.kind}  ${formatTokens(entry.totalTokens)} tokens  ${formatSeconds(entry.elapsedMs, 1)}  ${OUTCOME_LABELS[entry.outcome] || entry.outcome}${model}`,
      );
    }
  }
  lines.push("看板入口：卡片中心的「顾问成本看板」（整页，像配方工坊一样占右侧区域；不默认在侧栏，待真实宿主确认），或输入 /advisor_cost。");
  return lines.join("\n");
}
