import { hana } from "./sdk.js";
import { renderMarkdown } from "./markdown.js";

const CARD = document.getElementById("card");
const STATUS = document.getElementById("startup-status");
const BODY = document.getElementById("body");
const META = document.getElementById("meta");
const TOGGLE = document.getElementById("toggle");
const ITEM_PREFIX = "advice:item:";
const LATEST_KEY = "advice:latest";
const sessionKey = (sessionId) => `advice:session:${sessionId}`;
const ADVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const COLLAPSED_LINES = 3;
const OUTCOME_LABELS = {
  advice: "已返回",
  ok: "已返回",
  truncated: "已截断",
  no_concerns: "无意见",
  silent: "无意见",
  timed_out: "超时",
  cancelled: "已取消",
  steered: "被打断",
  model_unavailable: "模型不可用",
  context_overflow: "上下文超限",
  provider_error: "提供方错误",
  unknown: "未知结局",
};
// 送审结论与模型结果分开展示；旧记录缺值显示「历史未记录」。
const DECISION_LABELS = {
  approved: "已签发通过回执",
  revision_requested: "已请求修订",
  incomplete: "未确认（覆盖或证据不足）",
  failed: "未确认（审阅失败）",
  skipped: "未确认（未送审）",
  cancelled: "未确认（已取消）",
};
const DECISION_REASON_LABELS = {
  explicit_no_concerns: "顾问明确返回无意见",
  advisor_advice: "顾问提出实质建议",
  silent_but_not_exact: "顾问静默但不是精确的 NO_CONCERNS",
  advisor_truncated: "顾问回复被输出上限截断",
  final_answer_incomplete: "待审终稿未完整送审",
  request_incomplete: "当前用户请求未完整送审",
  request_unverified: "当前用户请求完整性未核实",
  evidence_incomplete: "图片或附件证据不足",
  coverage_unknown: "无法确认送审覆盖范围",
  model_not_completed: "顾问模型未正常完成",
  model_not_started: "顾问模型未真正发起",
  execution_not_current: "本次执行身份已失效",
  unchanged_after_revision: "要求修订后原样返回",
  duplicate_answer: "同一答复已处理过",
  policy_skipped: "策略跳过，未调用顾问",
  review_failed: "顾问调用失败",
  review_cancelled: "顾问调用已取消",
  max_rounds: "已达到修订轮次上限",
  insufficient_budget: "剩余预算不足最低调用预算",
};
const IMAGE_REASON_LABELS = {
  unsupported: "模型不支持图片",
  "unavailable-or-limit": "无法读取或超出限制",
  "compacted": "图片位于最近一次压缩之前",
  "reference-only": "会话只保存图片引用",
  partial: "部分省略",
  "resource-denied": "资源读取被拒绝",
  "resource-not-found": "图片资源不存在或已过期",
  "resource-not-file": "图片资源不是文件",
  "resources-unavailable": "宿主资源接口不可用",
  "resource-stat-failed": "图片资源检查失败",
  "resource-read-failed": "图片资源读取失败",
  "too-large": "图片超过读取大小限制",
  "unsupported-version": "图片元数据版本不符",
  "size-mismatch": "图片大小与元数据不符",
  "mime-mismatch": "图片类型与元数据不符",
  "hash-mismatch": "图片内容校验不符",
  "projection-omitted": "原消息未进入本次投影",
  "projection-clipped": "原消息在投影中被裁剪",
  unknown: "无法确定图片引用位置",
};

/** false 只在本次 evidence 确有缺失/裁剪证据时才算「未完整送审」；旧记录或未知一律说不完整未核实。 */
function requestEvidenceShowsLoss(evidence) {
  if (!evidence || typeof evidence !== "object") return false;
  if (evidence.partClipped === true || evidence.budgetClipped === true) return true;
  if (evidence.omitted === true) {
    // 旧记录缺 targetId 的 block-missing 可能只是定位失败，不当作确证缺失。
    if (evidence.reason === "block-missing") return typeof evidence.targetId === "string" && evidence.targetId.length > 0;
    return true;
  }
  return false;
}

/** 完整 coverage 卡的旧记录：requestComplete=false 但缺本次缺失/裁剪证据，只能按未核实。 */
function legacyRequestIncomplete(record) {
  const coverage = record && record.coverage && typeof record.coverage === "object" ? record.coverage : null;
  return Boolean(coverage) && coverage.requestComplete === false && !requestEvidenceShowsLoss(coverage.requestEvidence);
}

/** 结论明细：旧卡 request_incomplete 与覆盖行统一成中性历史文案，避免标题不完整/明细未知矛盾。 */
function decisionReasonDetail(record) {
  if (!record || typeof record.decisionReason !== "string" || !record.decisionReason) return "";
  if (record.decisionReason === "request_incomplete" && legacyRequestIncomplete(record)) return "请求完整性未核实（历史记录）";
  return DECISION_REASON_LABELS[record.decisionReason] || record.decisionReason;
}

/** 覆盖摘要片段：只说已有布尔与原因码，不推算百分比，也不把预算提示说成撞窗口。 */
function coverageBits(coverage) {
  const bits = [];
  if (Number.isFinite(coverage.kept) && Number.isFinite(coverage.messages)) {
    bits.push(`保留 ${coverage.kept}/${coverage.messages} 条`);
    if (Number(coverage.dropped) > 0) bits.push(`省略 ${coverage.dropped} 条`);
  }
  if (coverage.truncated) bits.push("文本已截断");
  if (coverage.compacted) bits.push("含宿主压缩摘要");
  if (coverage.windowLimited) bits.push("已按模型窗口计算输入预算");
  if (coverage.windowTooSmall) bits.push("模型窗口过小");
  if (coverage.budgetExceeded) bits.push("输入超出预算");
  // 待审对象级覆盖：终稿与用户请求是否完整送审（只证明 App 构造的内容）。
  const finalAnswer = coverage.finalAnswer && typeof coverage.finalAnswer === "object" ? coverage.finalAnswer : null;
  if (finalAnswer) bits.push(finalAnswer.complete === true ? "终稿完整送审" : "终稿未完整送审");
  if (coverage.requestComplete === true) bits.push("用户请求完整送审");
  else if (coverage.requestComplete === false && requestEvidenceShowsLoss(coverage.requestEvidence)) bits.push("用户请求未完整送审");
  else bits.push("用户请求完整性未核实");
  if (coverage.evidenceIncomplete === true) bits.push("图片或附件证据不足");
  return bits;
}

let collapsed = false;

/** 上报卡片内容高度：#card 的实际高度，不是视口高度。 */
function reportHeight() {
  const height = Math.ceil(CARD.getBoundingClientRect().height);
  if (height > 0) hana.ui.resize({ height });
}

function scheduleHeight() {
  requestAnimationFrame(reportHeight);
}

function formatTime(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 本次卡片绑定的建议 id，来自 details.card.route 的 ?advice=<id>。 */
function adviceFromLocation() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (!params.has("advice")) return { bound: false, id: null };
    const id = params.get("advice");
    return { bound: true, id: typeof id === "string" && ADVICE_ID.test(id) ? id : null };
  } catch {
    return { bound: false, id: null };
  }
}

function showStatus(text) {
  STATUS.textContent = text;
  STATUS.hidden = false;
}

/** 内容超过三行才出现收起/展开按钮；收起与展开只改 body 的 class。 */
function updateToggle() {
  if (BODY.hidden) {
    TOGGLE.hidden = true;
    return;
  }
  const style = getComputedStyle(BODY);
  const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.7 || 23.8;
  const overflowing = BODY.scrollHeight > lineHeight * COLLAPSED_LINES + 1;
  TOGGLE.hidden = !overflowing;
  if (!overflowing) {
    collapsed = false;
    BODY.classList.remove("collapsed");
  }
  BODY.classList.toggle("collapsed", collapsed);
  TOGGLE.textContent = collapsed ? "展开" : "收起";
  TOGGLE.setAttribute("aria-expanded", String(!collapsed));
}

function toggleCollapsed() {
  collapsed = !collapsed;
  updateToggle();
  scheduleHeight();
}

function render(record) {
  if (!record || typeof record.text !== "string" || !record.text.trim()) {
    showStatus("暂无顾问建议。");
    BODY.hidden = true;
    BODY.textContent = "";
    META.hidden = true;
    META.replaceChildren();
    TOGGLE.hidden = true;
    scheduleHeight();
    return;
  }

  STATUS.hidden = true;
  STATUS.textContent = "";
  renderMarkdown(BODY, record.text.trim());
  BODY.hidden = false;

  META.replaceChildren();
  if (typeof record.model === "string" && record.model.trim()) {
    const model = document.createElement("span");
    model.textContent = `顾问模型：${record.model.trim()}`;
    META.append(model);
  }
  const time = formatTime(record.createdAt);
  if (time) {
    const stamp = document.createElement("span");
    stamp.textContent = `时间：${time}`;
    META.append(stamp);
  }
  if (typeof record.outcome === "string" && record.outcome) {
    const outcome = document.createElement("span");
    outcome.textContent = `模型结果：${OUTCOME_LABELS[record.outcome] || record.outcome}`;
    META.append(outcome);
  }
  if (typeof record.decisionStatus === "string" && record.decisionStatus) {
    const decision = document.createElement("span");
    const head = DECISION_LABELS[record.decisionStatus] || record.decisionStatus;
    const detail = decisionReasonDetail(record);
    decision.textContent = `送审结论：${head}${detail ? `（${detail}）` : ""}`;
    META.append(decision);
  }
  if (typeof record.elapsedMs === "number" && Number.isFinite(record.elapsedMs) && record.elapsedMs >= 0) {
    const elapsed = document.createElement("span");
    elapsed.textContent = `耗时：${(record.elapsedMs / 1000).toFixed(1)} 秒`;
    META.append(elapsed);
  }
  const coverage = record.coverage && typeof record.coverage === "object" ? record.coverage : null;
  if (coverage) {
    const bits = coverageBits(coverage);
    if (bits.length) {
      const node = document.createElement("span");
      node.textContent = `覆盖：${bits.join("，")}`;
      META.append(node);
    }
  }
  const images = record.images && typeof record.images === "object" ? record.images : null;
  if (images && Number(images.total) > 0) {
    const node = document.createElement("span");
    const included = Number(images.included) || 0;
    const omitted = Number(images.omitted) || 0;
    let text = `图片：附带 ${included} / 共 ${images.total}`;
    if (omitted > 0) {
      const reason = images.reason && IMAGE_REASON_LABELS[images.reason] ? `（${IMAGE_REASON_LABELS[images.reason]}）` : "";
      text += `，省略 ${omitted}${reason}`;
    }
    node.textContent = text;
    META.append(node);
  }
  META.hidden = META.childElementCount === 0;
  updateToggle();
  scheduleHeight();
  // 字体或图片稍后到齐时高度可能变化：再补两次上报，避免宿主留着旧高度。
  try {
    document.fonts?.ready?.then(scheduleHeight);
  } catch {
    // 字体就绪观察失败不影响渲染。
  }
  window.setTimeout(scheduleHeight, 80);
  window.setTimeout(scheduleHeight, 240);
}

async function getRecord(key) {
  try {
    const result = await hana.storage.global.get(key);
    const value = result && typeof result === "object" ? result.value : undefined;
    return value && typeof value === "object" && typeof value.text === "string" ? value : null;
  } catch {
    // 读不到这个键就试下一个来源。
    return null;
  }
}

/**
 * 带了 advice 参数（哪怕格式不对）就只认这次建议自己的快照，读不到就当作已过期，绝不回退到别的建议；
 * 没有 advice 参数时（0.3.0 的旧卡或手工从卡片中心打开）才退回会话键与全局最新。
 */
async function readRecord(advice, sessionId) {
  if (advice.bound) return advice.id ? getRecord(`${ITEM_PREFIX}${advice.id}`) : null;
  if (sessionId) {
    const item = await getRecord(sessionKey(sessionId));
    if (item) return item;
  }
  return getRecord(LATEST_KEY);
}

function waitForContext() {
  const current = hana.surface.getContext();
  if (current) return Promise.resolve(current);
  return new Promise((resolve) => {
    let settled = false;
    let off = () => {};
    const finish = (value) => {
      if (settled) return;
      settled = true;
      off();
      resolve(value);
    };
    off = hana.surface.onContextChanged((next) => {
      if (next) finish(next);
    });
    setTimeout(() => finish(hana.surface.getContext()), 1500);
  });
}

async function main() {
  hana.ready();
  TOGGLE.addEventListener("click", toggleCollapsed);
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(scheduleHeight).observe(CARD);
  }
  const advice = adviceFromLocation();
  const context = await waitForContext();
  const sessionId = context?.originSessionId || context?.embeddedSessionId || null;
  const record = await readRecord(advice, sessionId);
  if (!record && advice.bound) {
    showStatus("这条建议已过期（只保留最近 20 份）。");
    scheduleHeight();
    return;
  }
  render(record);
  window.addEventListener("resize", scheduleHeight);
}

main().catch((error) => {
  showStatus(`读取顾问建议失败：${error instanceof Error ? error.message : String(error)}`);
  scheduleHeight();
});
