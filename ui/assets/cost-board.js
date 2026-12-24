import { hana } from "./sdk.js";
import { followHostTheme } from "./host-theme.js";
import {
  DECISION_LABELS,
  DECISION_REASON_LABELS,
  OUTCOME_LABELS,
  RESULT_STATUS_LABELS,
  SKIP_REASON_LABELS,
  outcomeSummaryParts,
  summarizeOutcomes,
} from "./shared-labels.js";

const SNAPSHOT_KEY = "cost:snapshot";
const KIND_LABELS = { consult: "按需咨询", review: "定期审阅", delivery: "交付前审阅" };
const KIND_ORDER = ["consult", "review", "delivery"];
// 近期调用里算“失败”的结局，用红色高亮。
const FAILED_OUTCOMES = new Set(["error", "provider_error", "timed_out", "model_unavailable", "context_overflow", "unknown"]);

const $ = (id) => document.getElementById(id);
const BOARD = $("board");

let lastGeneratedAt = 0;

/** 上报卡片内容高度：量 #board 实际高度，变更时重报（与 advisor-card 同一手法）。 */
function reportHeight() {
  const height = Math.ceil(BOARD.getBoundingClientRect().height);
  if (height > 0) hana.ui.resize({ height });
}

function scheduleHeight() {
  requestAnimationFrame(reportHeight);
}

/** token 数量：不到 1000 原样，千级用 K，百万级用 M。与 lib/cost.js 的 formatTokens 同口径。 */
function trimZero(value) {
  return value.replace(/\.0$/, "");
}

function tokens(value) {
  const n = typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    if (k >= 999.5) return `${trimZero((n / 1_000_000).toFixed(1))}M`;
    return `${trimZero(k >= 100 ? k.toFixed(0) : k.toFixed(1))}K`;
  }
  return `${trimZero((n / 1_000_000).toFixed(1))}M`;
}

function seconds(ms, calls) {
  const c = typeof calls === "number" && calls > 0 ? calls : 0;
  if (!c) return "—";
  const value = (typeof ms === "number" && ms > 0 ? ms : 0) / c / 1000;
  return `${value.toFixed(1)} 秒`;
}

function formatShare(share) {
  if (typeof share !== "number" || !Number.isFinite(share) || share < 0) return "—";
  if (share === 0) return "0%";
  if (share < 0.001) return "<0.1%";
  return `${(share * 100).toFixed(1)}%`;
}

function clock(at) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function dayKey(at) {
  const d = new Date(at);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showStatus(text) {
  const status = $("status");
  status.hidden = !text;
  status.textContent = text || "";
}

function renderKinds(usage) {
  const container = $("kinds");
  container.replaceChildren();
  const byKind = usage.byKind && typeof usage.byKind === "object" ? usage.byKind : {};
  const maxTokens = Math.max(1, ...KIND_ORDER.map((k) => Number(byKind[k]?.totalTokens) || 0));
  for (const kind of KIND_ORDER) {
    const b = byKind[kind] && typeof byKind[kind] === "object" ? byKind[kind] : {};
    const calls = Number(b.calls) || 0;
    const total = Number(b.totalTokens) || 0;
    const card = el("article", "kind");
    const top = el("div", "kind-top");
    top.append(el("span", "kind-name", KIND_LABELS[kind]), el("span", "kind-calls", `${calls} 次（已记录用量）`));
    card.append(top);
    card.append(el("div", "kind-tokens", `${tokens(total)} tokens`));
    card.append(el("div", "kind-sub", `均耗时 ${seconds(b.elapsedMs, calls)}（按已记录用量调用，含最终取消/超时的已完成调用） · 输入 ${tokens(b.input)} · 输出 ${tokens(b.output)} · 缓存读 ${tokens(b.cacheRead)} · 写 ${tokens(b.cacheWrite)}${Number(b.unknownUsageCalls) > 0 ? ` · 已返回但用量未知 ${Number(b.unknownUsageCalls)} 次` : ""}`));
    const bar = el("div", "kind-bar");
    const fill = el("i");
    fill.style.width = `${Math.round((total / maxTokens) * 100)}%`;
    bar.append(fill);
    card.append(bar);
    container.append(card);
  }
  $("kinds-section").hidden = false;
}

function part(label, value, extraClass) {
  const node = el("div", `part${extraClass ? ` ${extraClass}` : ""}`);
  node.append(el("div", "part-label", label), el("div", "part-value", value));
  return node;
}

function formatLastResults(lastResults) {
  if (!lastResults || typeof lastResults !== "object") return "";
  const label = (kind) => {
    const item = lastResults[kind];
    if (!item || typeof item.outcome !== "string") return "—";
    const status = RESULT_STATUS_LABELS[item.status] || item.status || "未知";
    const outcome = OUTCOME_LABELS[item.outcome] || item.outcome;
    const detail = item.error || (item.status === "skipped" ? (SKIP_REASON_LABELS[item.reason] || item.reason) : null);
    return `${status}·${outcome}${detail ? `（${String(detail).slice(0, 60)}）` : ""}`;
  };
  return `最近结构化结果：定期 ${label("review")}｜交付 ${label("delivery")}｜咨询 ${label("consult")}`;
}

/** 送审结论一行：与模型结果分开展示；空项用 —，不签发结论的 kind 用「不适用」，旧 delivery 缺字段用「历史未记录」。 */
function formatDecisions(lastResults) {
  if (!lastResults || typeof lastResults !== "object") return "";
  const label = (kind) => {
    const item = lastResults[kind];
    if (!item) return "—";
    if (typeof item.decisionStatus !== "string" || !item.decisionStatus) {
      return kind === "delivery" ? "历史未记录" : "不适用";
    }
    const head = DECISION_LABELS[item.decisionStatus] || item.decisionStatus;
    const detail = item.decisionReason ? DECISION_REASON_LABELS[item.decisionReason] || item.decisionReason : "";
    return `${head}${detail ? `（${detail}）` : ""}`;
  };
  return `送审结论：定期 ${label("review")}｜交付 ${label("delivery")}｜咨询 ${label("consult")}`;
}

function renderSessions(snapshot) {
  const container = $("sessions");
  const note = $("ledger-note");
  container.replaceChildren();
  const ledger = snapshot.ledger && typeof snapshot.ledger === "object" ? snapshot.ledger : {};
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const limit = Number(ledger.limit) || 0;

  let noteText = "";
  let warn = false;
  if (ledger.status === "denied") {
    noteText = "宿主用量账本未授权：在 设置 → 安全 → 应用能力 打开 app/usage.read 后点刷新，才能看到主模型与子代理的 token。顾问侧数字照常。";
    warn = true;
  } else if (ledger.status === "error") {
    noteText = `读取宿主用量账本失败：${ledger.error || "未知原因"}。顾问侧数字照常。`;
    warn = true;
  } else if (ledger.status === "ok") {
    noteText = `账本快照 ${ledger.fetchedAt ? clock(ledger.fetchedAt) : "—"}，每个会话取最近 ${tokens(limit)} 条请求。`;
  } else {
    noteText = "账本还没读到（宿主刚启动时几秒内会自动重试，也可运行 /advisor_cost 立即重试）。";
  }
  note.textContent = noteText;
  note.className = warn ? "note warn" : "note";

  if (!sessions.length) {
    container.append(el("p", "note", "还没有任何会话的顾问用量记录。"));
    $("sessions-section").hidden = false;
    return;
  }

  for (const row of sessions) {
    const box = el("article", "session");
    const head = el("div", "session-head");
    head.append(el("span", "session-label", row.label || row.key || "（未知会话）"));
    const share = formatShare(row.share);
    head.append(el("span", "session-share", `顾问占（顾问+主模型）tokens：${share}`));
    box.append(head);

    const parts = el("div", "session-parts");
    const advisor = row.advisor && typeof row.advisor === "object" ? row.advisor : {};
    const l = row.ledger && typeof row.ledger === "object" ? row.ledger : {};
    const available = l.available === true;
    const cacheText = Number(advisor.cacheRead) || Number(advisor.cacheWrite) ? `，缓存读 ${tokens(advisor.cacheRead)} / 写 ${tokens(advisor.cacheWrite)}` : "";
    parts.append(part(`顾问（${Number(advisor.calls) || 0} 次${cacheText}）`, tokens(advisor.totalTokens), "consult"));
    parts.append(part("主模型", available ? tokens(l.main?.totalTokens) : "—"));
    parts.append(part("宿主辅助", available ? tokens(l.utility?.totalTokens) : "—"));
    parts.append(part("子代理", available ? tokens(l.subagent?.totalTokens) : "—"));
    box.append(parts);

    if (available) {
      const advisorTokens = Number(advisor.totalTokens) || 0;
      const mainTokens = Number(l.main?.totalTokens) || 0;
      const denominator = advisorTokens + mainTokens;
      if (denominator > 0) {
        const bar = el("div", "share-bar");
        const a = el("i", "advisor");
        a.style.width = `${(advisorTokens / denominator) * 100}%`;
        const m = el("i", "main");
        m.style.width = `${(mainTokens / denominator) * 100}%`;
        bar.append(a, m);
        box.append(bar);
      }
      const others = [];
      if (Number(l.other?.totalTokens) > 0) others.push(`其他（压缩 / 带会话归属的 App 推理）${tokens(l.other.totalTokens)}`);
      if (l.truncated) others.push(`账本只取了最近 ${tokens(limit)} 条，可能不全`);
      if (others.length) box.append(el("div", "session-unavailable", others.join("；")));
    } else if (l.error) {
      box.append(el("div", "session-unavailable", `账本：${l.error}`));
    }
    const lastLine = formatLastResults(row.lastResults);
    if (lastLine) box.append(el("div", "session-unavailable", lastLine));
    const decisionLine = formatDecisions(row.lastResults);
    if (decisionLine) box.append(el("div", "session-unavailable", decisionLine));
    container.append(box);
  }
  $("sessions-section").hidden = false;
}

function renderRecent(usage) {
  const list = $("recent");
  list.replaceChildren();
  const recent = Array.isArray(usage.recent) ? usage.recent : [];
  if (!recent.length) {
    $("recent-section").hidden = true;
    return;
  }
  for (const entry of recent) {
    const li = el("li");
    li.append(el("span", "r-time", clock(entry.at)));
    li.append(el("span", "r-kind", KIND_LABELS[entry.kind] || entry.kind || ""));
    li.append(el("span", "r-model", entry.model || ""));
    const right = el("span", "r-tokens");
    const known = entry.usageKnown !== false && entry.totalTokens !== null && entry.totalTokens !== undefined;
    const tokenText = known
      ? `${tokens(entry.totalTokens)} tokens · 缓存读 ${tokens(entry.cacheRead)} / 写 ${tokens(entry.cacheWrite)}`
      : "用量未知";
    right.append(document.createTextNode(`${tokenText} · ${seconds(entry.elapsedMs, 1)} · `));
    const outcome = el("span", `r-outcome${FAILED_OUTCOMES.has(entry.outcome) ? " error" : ""}`, OUTCOME_LABELS[entry.outcome] || entry.outcome || "");
    right.append(outcome);
    li.append(right);
    list.append(li);
  }
  $("recent-section").hidden = false;
}

function render(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.version !== 1) {
    showStatus("还没有成本快照。等一次顾问调用，或运行 /advisor_cost 生成后再刷新。");
    $("summary").hidden = true;
    $("kinds-section").hidden = true;
    $("sessions-section").hidden = true;
    $("recent-section").hidden = true;
    return;
  }
  showStatus("");
  lastGeneratedAt = Number(snapshot.generatedAt) || 0;
  $("stamp").textContent = lastGeneratedAt ? `快照 ${clock(lastGeneratedAt)}` : "快照";

  const usage = snapshot.usage && typeof snapshot.usage === "object" ? snapshot.usage : {};
  const total = usage.total && typeof usage.total === "object" ? usage.total : {};
  const days = Array.isArray(usage.days) ? usage.days : [];
  const today = days.find((item) => item && item.day === dayKey(Date.now()));

  const attemptsRaw = usage.attempts && typeof usage.attempts === "object" ? usage.attempts : null;
  const outcomes = summarizeOutcomes(attemptsRaw || { total: total.calls, byOutcome: { ok: total.calls } });
  $("tile-calls").textContent = tokens(outcomes.total);
  const outcomeBits = outcomeSummaryParts(outcomes, tokens);
  $("tile-calls-sub").textContent = `${outcomeBits.join(" · ")} · 今日已记录用量 ${tokens(today?.calls)} 次`;
  $("tile-tokens").textContent = tokens(total.totalTokens);
  const unknownPart = Number(total.unknownUsageCalls) > 0 ? ` · 已返回但用量未知 ${Number(total.unknownUsageCalls)} 次` : "";
  $("tile-tokens-sub").textContent = `已知消耗（含模型完成后取消/超时的调用）：输入 ${tokens(total.input)} · 输出 ${tokens(total.output)} · 缓存读 ${tokens(total.cacheRead)} · 写 ${tokens(total.cacheWrite)}${unknownPart}`;
  const attemptDuration = Number(attemptsRaw?.elapsedMs) > 0 ? attemptsRaw.elapsedMs : total.elapsedMs;
  const attemptCalls = outcomes.total || total.calls;
  $("tile-latency").textContent = seconds(attemptDuration, attemptCalls);
  $("tile-latency-sub").textContent = `每次尝试（含失败/取消）· 已记录调用均耗时 ${seconds(total.elapsedMs, total.calls)}`;
  $("tile-today").textContent = tokens(today?.totalTokens);
  $("tile-today-sub").textContent = `今日已记录 tokens（${today?.calls ? tokens(today.calls) : 0} 次已记录调用，缓存读 ${tokens(today?.cacheRead)} / 写 ${tokens(today?.cacheWrite)}）`;
  $("summary").hidden = false;

  renderKinds(usage);
  renderSessions(snapshot);
  renderRecent(usage);
  scheduleHeight();
}

let loadSeq = 0;

async function load() {
  const seq = ++loadSeq;
  try {
    const result = await hana.storage.global.get(SNAPSHOT_KEY);
    // 变更事件、手动刷新与轮询可能并发：只应用最新一次请求的结果，迟到的旧响应不覆盖新快照。
    if (seq !== loadSeq) return;
    const value = result && typeof result === "object" ? result.value : undefined;
    render(value);
  } catch (error) {
    if (seq !== loadSeq) return;
    showStatus(`读取成本快照失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main() {
  hana.ready();
  // 首次加载也主动拉一次宿主主题样式表，深色主题下与设置页、建议卡一致。
  followHostTheme(hana);
  $("refresh").addEventListener("click", load);
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(scheduleHeight).observe(BOARD);
  }
  window.addEventListener("resize", scheduleHeight);
  try {
    hana.storage.global.onChanged((keys) => {
      if (Array.isArray(keys) && keys.includes(SNAPSHOT_KEY)) load();
    });
  } catch {
    // 订阅不可用时就靠手动刷新。
  }
  await load();
  // 快照由后台生成时页面已打开：每 15 秒自检一次。
  setInterval(load, 15000);
}

main().catch((error) => {
  showStatus(`看板加载失败：${error instanceof Error ? error.message : String(error)}`);
});
