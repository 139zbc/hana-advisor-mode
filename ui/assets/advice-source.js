// 建议卡的数据来源判定（纯逻辑 + 注入式读取，不依赖 DOM 或 hana 运行时，便于单测）。
//
// 规则：
// - 带 advice 参数（哪怕格式不对）：只认这次建议自己的独立快照 advice:item:<id>，读不到按已过期；
// - 已知会话身份（originSessionId / embeddedSessionId）：只读本会话的 advice:session:<id>，并校验记录归属；
//   本会话没有记录就显示暂无建议，绝不回退到全局最新（避免把别的会话的建议显示出来）；
// - 只有明确没有会话身份、且卡片上下文已确认是卡片中心的独立卡片（slot === "card"）时才读全局最新；
//   上下文等待超时（未确认是不是会话内卡片）不算全局入口；
// - 读取异常（暂不可用）与确认没有记录（暂无）分开返回，调用方分别提示。
export const ADVICE_ITEM_PREFIX = "advice:item:";
export const ADVICE_SESSION_PREFIX = "advice:session:";
export const ADVICE_LATEST_KEY = "advice:latest";
export const ADVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** 可展示的建议记录：对象且有非空文本字段（空白文本按无内容处理，与 render 的口径一致）。 */
function isAdviceRecord(value) {
  return Boolean(value) && typeof value === "object" && typeof value.text === "string";
}

/** 解析卡片地址里的 advice 参数：没有参数时 bound=false；有参数但格式不对时 bound=true、id=null。 */
export function adviceFromSearch(search) {
  try {
    const params = new URLSearchParams(search || "");
    if (!params.has("advice")) return { bound: false, id: null };
    const id = params.get("advice");
    return { bound: true, id: typeof id === "string" && ADVICE_ID_PATTERN.test(id) ? id : null };
  } catch {
    return { bound: false, id: null };
  }
}

/**
 * 解析这张卡该显示哪条建议。
 * @param {object} input
 * @param {{bound:boolean, id:string|null}} input.advice 地址里的 advice 绑定
 * @param {string|null} input.sessionId 已知会话 id（originSessionId 或 embeddedSessionId）
 * @param {object|null} input.context 已确认的卡片上下文（slot 等）
 * @param {boolean} input.contextTimedOut 等待上下文是否超时未到
 * @param {(key:string) => Promise<{ok:boolean, value?:unknown}>} input.read 读取一个存储键
 * @returns {Promise<{status:"ok", record:object} | {status:"expired"} | {status:"empty"} | {status:"unavailable", reason:string}>}
 */
export async function resolveAdviceRecord({ advice = { bound: false, id: null }, sessionId = null, context = null, contextTimedOut = false, read } = {}) {
  if (advice?.bound) {
    if (!advice.id) return { status: "expired" };
    const result = await read(`${ADVICE_ITEM_PREFIX}${advice.id}`);
    if (!result?.ok) return { status: "unavailable", reason: "storage-unreadable" };
    return isAdviceRecord(result.value) ? { status: "ok", record: result.value } : { status: "expired" };
  }
  if (sessionId) {
    const result = await read(`${ADVICE_SESSION_PREFIX}${sessionId}`);
    if (!result?.ok) return { status: "unavailable", reason: "storage-unreadable" };
    const record = isAdviceRecord(result.value) ? result.value : null;
    if (!record) return { status: "empty" };
    // 归属校验：记录声明的会话必须就是当前会话，否则不展示。
    if (record.sessionId !== sessionId) return { status: "empty" };
    return { status: "ok", record };
  }
  // 没有会话身份：只有已确认的卡片中心独立卡片才允许读全局最新；上下文等待超时不算明确入口。
  const globalEntry = !contextTimedOut && Boolean(context) && context.slot === "card";
  if (!globalEntry) return { status: "unavailable", reason: "context-unconfirmed" };
  const result = await read(ADVICE_LATEST_KEY);
  if (!result?.ok) return { status: "unavailable", reason: "storage-unreadable" };
  return isAdviceRecord(result.value) ? { status: "ok", record: result.value } : { status: "empty" };
}
