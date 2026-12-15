import { hana } from "./sdk.js";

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
  BODY.textContent = record.text.trim();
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
  META.hidden = META.childElementCount === 0;
  updateToggle();
  scheduleHeight();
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
