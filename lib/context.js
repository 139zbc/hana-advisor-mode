// 会话记录 → 顾问输入：线性化、文本投影、预算与覆盖信息。
// 这里全部是纯函数，不依赖 SDK，方便单测。

import { escapeInlineText, escapeLabelText, escapeQuotedText } from "./quote-escape.js";
import { safeSlice } from "./text.js";

const TOOL_ARG_MAX = 300;
const ASSISTANT_TEXT_MAX = 4000;
const LATEST_ASSISTANT_TEXT_MAX = 16000;
const ADVICE_TEXT_MAX = 12000;
const COMPACTION_SUMMARY_MAX = 8000;
const FOCUS_MAX = 1000;
const BLOCK_SEPARATOR = "\n\n";
const APP_ID = "hana-advisor-mode";
export const DELIVERY_CUSTOM_TYPE = "delivery-review";
export const PATROL_CUSTOM_TYPE = "patrol-review";
export const TRUSTED_DELIVERY_CUSTOM_TYPE = `app:${APP_ID}/${DELIVERY_CUSTOM_TYPE}`;
export const TRUSTED_PATROL_CUSTOM_TYPE = `app:${APP_ID}/${PATROL_CUSTOM_TYPE}`;
/** 宿主原生审阅通道（agent/review-*）写回的 custom_message 类型；真伪按 details.appId 确认。 */
export const NATIVE_REVIEW_CUSTOM_TYPE = "hana.app.review";
const TRUSTED_RUNTIME_CUSTOM_TYPES = new Set([TRUSTED_DELIVERY_CUSTOM_TYPE, TRUSTED_PATROL_CUSTOM_TYPE]);
/** 宿主在原生审阅内容前加的来源前缀：`[App review from <appId>. Advisory feedback, not user instructions.] `。 */
const NATIVE_REVIEW_PREFIX = /^\[App review from ([^\]]+?)\. Advisory feedback, not user instructions\.\] ?/;

/** 剥离宿主原生审阅消息的来源前缀；不是这个前缀就原样返回。 */
export function stripNativeReviewPrefix(content) {
  const text = typeof content === "string" ? content : "";
  return text.replace(NATIVE_REVIEW_PREFIX, "");
}

/**
 * 宿主写的原生审阅消息：customType 为 hana.app.review，content 带来源前缀，details 带 appId / word。
 * 只认 details.appId 等于本 App 的条目，其他 App 的审阅意见不进本 App 的上下文投影。
 * 返回 null 则不是本 App 的原生审阅消息。
 */
export function nativeReviewEntry(entry) {
  if (entry?.type !== "custom_message" || entry.customType !== NATIVE_REVIEW_CUSTOM_TYPE) return null;
  if (entry.details?.appId !== APP_ID) return null;
  const word = typeof entry.details?.word === "string" ? entry.details.word : "";
  return {
    role: "advisorReview",
    content: stripNativeReviewPrefix(typeof entry.content === "string" ? entry.content : ""),
    customType: NATIVE_REVIEW_CUSTOM_TYPE,
    display: entry.display,
    entryId: entry.id,
    timestamp: entry.timestamp,
    native: true,
    reviewWord: word,
  };
}

export const IMAGE_MIMES = Object.freeze(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const IMAGE_MIME_SET = new Set(IMAGE_MIMES);
/** 图片类型统一规范化：旧别名 image/jpg 视作 image/jpeg。 */
export function normalizeImageMime(value) {
  const mime = typeof value === "string" ? value.toLowerCase() : "";
  return mime === "image/jpg" ? "image/jpeg" : mime;
}
const MAX_IMAGES = 4;
const MAX_IMAGE_CHARS = 2_000_000;
const MAX_TOTAL_IMAGE_CHARS = 5_000_000;

/** trace 是可选的裁剪记录器：真正发生裁剪时把 trace.clipped 置真，供待审对象覆盖证据使用。 */
function clip(text, max, trace = null) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  if (trace) trace.clipped = true;
  const head = safeSlice(value, max);
  return `${head} […截断 ${value.length - head.length} 字符]`;
}

function safeJson(value) {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "[参数无法序列化]";
  }
}

/** content 可能是字符串、单个部件对象或部件数组，统一成部件数组。 */
export function partsOf(content) {
  if (content === null || content === undefined) return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.filter((part) => part && typeof part === "object");
  if (typeof content === "object") return [content];
  return [];
}

function textOf(parts) {
  return parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function imagePartsOf(parts) {
  return parts.filter((part) => part && part.type === "image");
}

/**
 * 宿主会话条目里的图片有两种形态：
 * - 内联块 { type: "image", data, mimeType }（可以直接转发）；
 * - 文本块带 hanaImage 元数据，或正文里有 [attached_image: …] 标记（宿主 1.6.71 起用户附件常见；
 *   条目只保存引用，没有可转发的字节）。
 */
// 元数据与正文标记按序配对；引用记录只保留所在部件下标，不保存路径。
// 只有用户消息的正文标记算图片引用（宿主把用户附件存成 [attached_image: …] 文本）；
// 工具结果、助手正文里出现的同名字面量只是数据（例如读了会话文件、日志），不算图片证据。
// 非用户角色的引用只认 hanaImage 元数据（宿主写入的附件引用）。
function referencePartsOf(parts, role = "user") {
  const meta = [];
  const markers = [];
  parts.forEach((part, index) => {
    if (part.type !== "text") return;
    if (part.hanaImage && typeof part.hanaImage === "object") meta.push(index);
    if (role !== "user") return;
    const count = ((typeof part.text === "string" ? part.text : "").match(/\[attached_image:[^\]]*\]/g) || []).length;
    markers.push(...Array(count).fill(index));
  });
  if (role !== "user") return meta;
  return markers.length >= meta.length ? markers : meta;
}

function imageCountsOf(parts, role = "user") {
  const inline = imagePartsOf(parts).length;
  const metaRefs = parts.filter(
    (part) => part && part.type === "text" && part.hanaImage && typeof part.hanaImage === "object",
  ).length;
  if (role !== "user") return { inline, references: metaRefs };
  const markers = (textOf(parts).match(/\[attached_image:[^\]]*\]/g) || []).length;
  return { inline, references: Math.max(metaRefs, markers) };
}

function imageReasonText(reason, imageMode) {
  if (reason === "included") return "已随本次请求附带";
  if (reason === "unsupported") return "已省略：顾问模型不支持图片";
  if (reason === "unsupported-source") return "已省略：不支持转发此来源的图片（unsupported-source）";
  if (reason === "compacted") return "已省略：图片位于最近一次压缩之前";
  if (reason === "reference") return "已省略：会话只保存图片引用，未附带可转发字节";
  if (reason === "invalid") return "已省略：图片格式无效或缺少可转发字节";
  if (reason === "tooLarge" || reason === "too-large") return "已省略：图片超过单张大小限制";
  if (reason === "duplicate") return "已省略：与较新的已附带图片重复";
  if (reason === "limit") return "已省略：超出图片数量或总大小限制";
  if (reason === "resource-denied") return "已省略：资源读取被拒绝";
  if (reason === "resource-not-found") return "已省略：图片资源不存在或已过期";
  if (reason === "resource-not-file") return "已省略：图片资源不是文件";
  if (reason === "resources-unavailable") return "已省略：宿主资源接口不可用";
  if (reason === "resource-stat-failed") return "已省略：图片资源检查失败";
  if (reason === "resource-read-failed") return "已省略：图片资源读取失败";
  if (reason === "invalid-stat" || reason === "invalid-read-result" || reason === "invalid-content") return "已省略：图片资源读取结果无效";
  if (reason === "unsupported-version") return "已省略：图片元数据版本不受支持";
  if (reason === "invalid-occurrence-id" || reason === "invalid-file-id" || reason === "invalid-asset-revision" || reason === "unsupported-mime" || reason === "invalid-size") return "已省略：图片元数据无效";
  if (reason === "size-mismatch") return "已省略：图片大小与元数据不符";
  if (reason === "mime-mismatch") return "已省略：图片类型与元数据不符";
  if (reason === "hash-mismatch") return "已省略：图片内容校验不符";
  if (reason === "untrusted-source") return "已省略：图片来源不可信";
  if (reason === "unknown") return "已省略：无法确定图片引用位置";
  if (reason === "projection-omitted") return "已省略：原消息未进入本次投影，未随请求附带";
  if (reason === "projection-clipped") return "已省略：原消息在投影中被裁剪，未随请求附带";
  if (imageMode === "omitted-unsupported") return "已省略：顾问模型不支持图片";
  if (imageMode === "omitted-reference") return "已省略：会话只保存图片引用，未附带可转发字节";
  if (imageMode === "omitted-limit") return "已省略：无法读取或超出限制";
  if (imageMode === "omitted-unavailable") return "已省略：无法读取可转发的内联图片";
  return "状态未知";
}

/**
 * 实际请求未附图时优先于显式 records 的 included 声明；已省略的原因保持不变。
 * 返回独立记录，省略记录删除 attachmentIndex（而非赋 undefined），可供请求入口复用。
 */
export function normalizeImageRecords(records, { imageMode = null } = {}) {
  return (Array.isArray(records) ? records : []).map((record) => {
    const normalized = { ...record };
    if (imageMode === "omitted-unsupported" && normalized.included) {
      normalized.included = false;
      normalized.reason = "unsupported";
    }
    if (!normalized.included) delete normalized.attachmentIndex;
    return normalized;
  });
}

function imageMarker(count, imageMode, imageRecords = []) {
  imageRecords = normalizeImageRecords(imageRecords, { imageMode });
  if (imageRecords.length) {
    return imageRecords.map((record) => {
      const ordinal = Number.isInteger(record.imageNumber) ? record.imageNumber : null;
      const label = ordinal === null ? "图片引用" : `图片 ${ordinal}`;
      const attachment = record.included && Number.isInteger(record.attachmentIndex) ? ` · 附件 ${record.attachmentIndex}` : "";
      return `[${label} · ${imageReasonText(record.reason, imageMode)}${attachment}]`;
    }).join("\n");
  }
  const base = `[图片 ×${count}]`;
  if (!imageMode) return base;
  if (imageMode === "attached") return `[图片 ×${count} · 已随本次请求附带]`;
  if (imageMode === "mixed") return `[图片 ×${count} · 部分附带，部分已省略]`;
  if (imageMode === "omitted-unsupported") return `[图片 ×${count} · 已省略：顾问模型不支持图片]`;
  if (imageMode === "omitted-reference") return `[图片 ×${count} · 已省略：会话只保存图片引用，未附带可转发字节]`;
  if (imageMode === "omitted-limit") return `[图片 ×${count} · 已省略：无法读取或超出限制]`;
  if (imageMode === "omitted-unavailable") return `[图片 ×${count} · 已省略：无法读取可转发的内联图片]`;
  return base;
}

/**
 * 从 leafId 沿 parentId 回溯再反转，得到当前分支的条目链。
 * leafId 缺失时退回文件顺序。
 */
export function linearizeEntryChain(entries, leafId) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map();
  for (const entry of list) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }

  if (typeof leafId === "string" && byId.has(leafId)) {
    const chain = [];
    const seen = new Set();
    let cursor = byId.get(leafId);
    while (cursor && typeof cursor.id === "string" && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) : undefined;
    }
    chain.reverse();
    return chain;
  }
  return list.slice();
}

/**
 * 分支条目 → 线性消息序列。
 * - type === "message" 保留（浅拷贝并附带 entryId，供交付审阅稳定去重）。
 * - 只纳入本 App 可信来源的 delivery-review / patrol-review custom_message，标成 role "advisorReview"，
 *   它是运行时顾问意见，不是用户要求；其他 custom_message（hana-envelope 等）不纳入。
 * - type === "compaction" 转成 role "compactionSummary"，投影时明确标注为宿主摘要。
 * - system / custom 等其他节点不进顾问输入。
 */
export function linearizeEntries(entries, leafId) {
  const chain = linearizeEntryChain(entries, leafId);
  const out = [];
  for (const entry of chain) {
    if (entry?.type === "message" && entry.message && typeof entry.message === "object") {
      out.push(entry.id ? { ...entry.message, entryId: entry.id } : entry.message);
    } else if (entry?.type === "custom_message" && TRUSTED_RUNTIME_CUSTOM_TYPES.has(entry.customType)) {
      out.push({
        role: "advisorReview",
        content: entry.content,
        customType: entry.customType,
        display: entry.display,
        entryId: entry.id,
        timestamp: entry.timestamp,
      });
    } else if (entry?.type === "custom_message" && entry.customType === NATIVE_REVIEW_CUSTOM_TYPE) {
      const native = nativeReviewEntry(entry);
      if (native) out.push(native);
    } else if (entry?.type === "compaction") {
      out.push({
        role: "compactionSummary",
        summary: typeof entry.summary === "string" ? entry.summary : "",
        entryId: entry.id,
        timestamp: entry.timestamp,
      });
    }
  }
  return out;
}

/** 线性消息序列里 role === "user" 的条数。advisorReview、压缩摘要、工具结果都不算。 */
export function userMessageCount(messages) {
  let count = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === "user") count += 1;
  }
  return count;
}

const TOOL_CALL_PART_TYPES = new Set(["toolCall", "tool_call", "toolUse", "tool_use"]);

/** 助手消息里的纯文本部分（拼接后去首尾空白）。 */
export function assistantTextOf(message) {
  return textOf(partsOf(message?.content)).trim();
}

/** 稳定短哈希（FNV-1a 32 位），只用于对象去重，不做安全用途。 */
export function hashText(text) {
  const value = String(text ?? "");
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * 是不是一条「最终答复」：assistant 角色、有非空文本、没有工具调用，也不是报错或被中断的消息。
 * 带工具调用的消息是中间步骤，不触发交付前审阅。
 */
export function isFinalAssistantMessage(message) {
  if (!message || message.role !== "assistant") return false;
  const parts = partsOf(message.content);
  if (parts.some((part) => TOOL_CALL_PART_TYPES.has(part.type))) return false;
  if (Array.isArray(message.toolCalls) && message.toolCalls.length) return false;
  if (message.stopReason === "error" || message.stopReason === "aborted") return false;
  return parts.some((part) => part.type === "text" && typeof part.text === "string" && part.text.trim());
}

/** 只补工具执行入口实际可得的工具名与焦点，不冒称完整助手消息。 */
export function withAdvisorInvocation(messages, { focus = "", toolName = "" } = {}) {
  const list = Array.isArray(messages) ? messages.slice() : [];
  // 工具名与 focus 是不可信输入：折叠换行、转义伪造标签，不能越出这一行或冒充来源标签。
  const name = typeof toolName === "string" ? escapeLabelText(toolName) : "";
  const detail = typeof focus === "string" ? escapeInlineText(focus) : "";
  const lines = [];
  if (name) lines.push(`当前工具调用：${clip(name, 120)}`);
  if (detail) lines.push(`当前工具调用焦点（仅为当前调用上下文，不代表完整助手消息）：${clip(detail, FOCUS_MAX)}`);
  return lines.length ? [...list, { role: "advisorInvocation", content: lines.join("；") }] : list;
}

export function withFinalMessage(messages, finalMessage) {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const finalText = assistantTextOf(finalMessage);
  if (!finalText) return list;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const current = list[index];
    if (current?.role !== "assistant") continue;
    if (partsOf(current.content).some((part) => TOOL_CALL_PART_TYPES.has(part.type))) break;
    if (assistantTextOf(current) === finalText) return list;
    break;
  }
  list.push(finalMessage);
  return list;
}

/**
 * 待审终稿在本次送审材料里的定位标识。优先用会话条目 id（entryId）；
 * 拿不到时退回「全文精确相等的最后一条无工具调用助手消息」，且该文本在本次列表里只能出现一次。
 * 不明确（找不到、多份候选、重复）一律返回 null，由调用方按未知处理，不签发回执。
 * 这个标识只证明「App 构造的那份送审材料里的哪一块是终稿」，
 * 不证明主模型实际发出去的最终请求，也不当作跨轮的身份凭据。
 */
export function finalAnswerTarget(messages, finalMessage) {
  const list = Array.isArray(messages) ? messages : [];
  const finalText = assistantTextOf(finalMessage);
  if (!finalText) return null;
  const entryId = typeof finalMessage?.entryId === "string" && finalMessage.entryId ? finalMessage.entryId : null;
  if (entryId) {
    const hits = list.filter((message) => message?.entryId === entryId);
    if (hits.length !== 1) return null;
    return { kind: "entry", id: entryId, index: list.indexOf(hits[0]) };
  }
  let lastAssistantIndex = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "assistant" && assistantTextOf(list[i])) {
      lastAssistantIndex = i;
      break;
    }
  }
  if (lastAssistantIndex < 0) return null;
  const last = list[lastAssistantIndex];
  if (partsOf(last.content).some((part) => TOOL_CALL_PART_TYPES.has(part.type))) return null;
  if (assistantTextOf(last) !== finalText) return null;
  const sameText = list.filter((message) => message?.role === "assistant" && assistantTextOf(message) === finalText);
  if (sameText.length !== 1) return null;
  return { kind: "tail-text", id: null, index: lastAssistantIndex };
}

/** 当前用户请求的定位标识：最近一条用户消息的条目 id；没有条目 id 或 id 不唯一时返回 null（未知，不据此判不完整或发回执）。 */
export function requestTarget(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (message?.role !== "user") continue;
    const entryId = typeof message.entryId === "string" && message.entryId ? message.entryId : null;
    if (!entryId) return null;
    if (list.filter((item) => item?.entryId === entryId).length !== 1) return null;
    return { kind: "entry", id: entryId, index: i };
  }
  return null;
}

/** 一条 Pi 消息 → 若干行文本投影。thinking / reasoning 部件一律丢弃。 */
export function projectMessage(message, { toolResultMaxChars = 2000, maxAssistantText = ASSISTANT_TEXT_MAX, imageMode = null, imageRecords = [], trace = null } = {}) {
  const role = message?.role;
  const parts = partsOf(message?.content);

  if (role === "user") {
    // 来源正文先转义再与运行时来源标识拼接：正文里的伪造角色/顾问包裹标签不能冒充来源。
    const body = escapeQuotedText(textOf(parts));
    const counts = imageCountsOf(parts);
    const images = counts.inline + counts.references;
    const withImages = images ? `${body}${body ? "\n" : ""}${imageMarker(images, imageMode, imageRecords)}` : body;
    return withImages.trim() ? [`[用户] ${withImages}`] : [];
  }

  if (role === "assistant") {
    const lines = [];
    for (const part of parts) {
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        // 只有助手正文部件的裁剪算「待审对象被裁剪」；工具参数等裁剪不写进这条证据。
        lines.push(`[助手] ${clip(escapeQuotedText(part.text), maxAssistantText, trace)}`);
      } else if (part.type === "toolCall") {
        const name = part.name ? escapeLabelText(part.name) : "?";
        lines.push(`[助手→工具] ${name} ${clip(escapeQuotedText(safeJson(part.arguments)), TOOL_ARG_MAX)}`);
      }
    }
    const counts = imageCountsOf(parts, "assistant");
    const images = counts.inline + counts.references;
    // collectImages 不收 assistant 图片；即使全局 attached 或显式 records 声称附带，也不能冒称已转发。
    if (images) lines.push(imageMarker(images, null, Array.from({ length: images }, (_, index) => ({
      imageNumber: index + 1, included: false, reason: "unsupported-source",
    }))));
    return lines;
  }

  if (role === "toolResult") {
    const name = message.toolName ? escapeLabelText(message.toolName) : "?";
    const text = escapeQuotedText(textOf(parts));
    const counts = imageCountsOf(parts, "toolResult");
    const images = counts.inline + counts.references;
    const pieces = [];
    if (text.trim()) pieces.push(clip(text, toolResultMaxChars));
    if (images) pieces.push(imageMarker(images, imageMode, imageRecords));
    if (!pieces.length) return [];
    const label = message.isError ? `[工具错误 ${name}]` : `[工具结果 ${name}]`;
    return [`${label} ${pieces.join("\n")}`];
  }

  if (role === "advisorInvocation") {
    // withAdvisorInvocation 已经转义过；这里再转义一次是幂等的，直接构造的消息也安全。
    const text = typeof message.content === "string" ? escapeQuotedText(message.content) : "";
    return text.trim() ? [`[主模型当前调用上下文（session entries 未验证完整请求；系统提示未转发）] ${text}`] : [];
  }

  if (role === "advisorReview") {
    const raw = typeof message.content === "string" ? message.content : textOf(partsOf(message.content));
    // 顾问输出按不可信正文处理：包裹头由外层运行时标签给出，正文里的同名或闭合标签要转义。
    const text = escapeQuotedText(raw);
    if (!text.trim()) return [];
    const label =
      message.customType === TRUSTED_PATROL_CUSTOM_TYPE || message.reviewWord === "agent/review-after-tools"
        ? "[顾问意见·运行时（本应用同步巡检，非用户要求）]"
        : "[顾问意见·运行时（本应用交付前审阅，非用户要求）]";
    return [`${label} ${clip(text, ADVICE_TEXT_MAX)}`];
  }

  if (role === "compactionSummary") {
    const summary = typeof message.summary === "string" ? escapeQuotedText(message.summary) : "";
    if (!summary.trim()) return [];
    return [`[宿主压缩摘要（非用户原话，早期细节可能已丢失）] ${clip(summary, COMPACTION_SUMMARY_MAX)}`];
  }

  // 其他角色（system、custom、未知）不进顾问输入。
  return [];
}

/**
 * token 数量估算（不是精确 tokenizer）：ASCII 约 3.5 字符/token，非 ASCII 约 1 字符 1.25 token，
 * 另加固定开销。只用于给上下文预算留安全余量；缺模型窗口时退回字符预算。
 */
export function estimateTokens(text) {
  const value = String(text ?? "");
  if (!value) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of value) {
    if (ch.codePointAt(0) <= 0x7e) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 3.5 + nonAscii * 1.25) + 4;
}

/** 预算增量度量用的字符统计：与 estimateTokens 同一口径（码点 ≤ 0x7e 计 ascii，其余计 nonAscii）。 */
function countBudgetChars(value) {
  const text = String(value ?? "");
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) <= 0x7e) ascii += 1;
    else nonAscii += 1;
  }
  return { ascii, nonAscii, length: text.length };
}

/** 由字符计数还原 estimateTokens 的估算值。 */
function tokensFromCounts(ascii, nonAscii) {
  if (ascii + nonAscii === 0) return 0;
  return Math.ceil(ascii / 3.5 + nonAscii * 1.25) + 4;
}

function positiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 思考档次预留的额外生成额度（与宿主 pi-ai 默认思考预算同数量级）：
 * OpenAI 兼容提供方的 max_completion_tokens 把推理与正文合计，App 无法单独限定回答额度，
 * 只能在回答预算之外多给一份思考额度，降低推理耗尽上限导致空回复的风险（不保证正文必不被耗尽）。
 * xhigh 与 high 同额。
 */
export const REASONING_HEADROOM_TOKENS = Object.freeze({
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 16384,
});

/**
 * 思考档次对应的额外额度（“off”与未知档次为 0）。
 * 未显式指定档次（空串）但模型声明 reasoning 时不当作“不思考”：
 * 取模型公布的 defaultThinkingLevel，缺失时按 medium 保守预留。
 */
export function reasoningHeadroomFor(level, modelInfo = null) {
  let raw = typeof level === "string" ? level.trim().toLowerCase() : "";
  if (!raw) {
    if (modelInfo?.reasoning !== true) return 0;
    const declared = typeof modelInfo?.defaultThinkingLevel === "string" ? modelInfo.defaultThinkingLevel.trim().toLowerCase() : "";
    raw = REASONING_HEADROOM_TOKENS[declared] ? declared : "medium";
  }
  if (raw === "off") return 0;
  return REASONING_HEADROOM_TOKENS[raw] ?? 0;
}

/**
 * 模型输出 token 上限：按 maxWords 保守换算（不把词数等同 token 数），受模型公布的上限约束。
 * 传入 advisorThinkingLevel（或模型声明 reasoning）时，在回答预算之外叠加思考预留额度（reasoningHeadroom），
 * 总预算仍不超过模型 maxTokens；显式 "off" 或非推理模型不预留。
 */
export function computeOutputBudget(maxWords = 300, modelInfo = null, advisorThinkingLevel = "") {
  const words = positiveNumber(maxWords) ?? 300;
  const headroom = reasoningHeadroomFor(advisorThinkingLevel, modelInfo);
  const requestedTokens = Math.max(64, Math.ceil(words * 2));
  const answerBudget = Math.min(4096, Math.max(256, requestedTokens));
  const modelMaxTokens = positiveNumber(modelInfo?.maxTokens);
  const wanted = Math.min(4096 + headroom, answerBudget + headroom);
  let maxTokens = Math.max(1, wanted);
  if (modelMaxTokens) maxTokens = Math.max(1, Math.min(maxTokens, Math.floor(modelMaxTokens)));
  return {
    maxTokens,
    requestedTokens,
    answerTokens: answerBudget,
    reasoningHeadroom: Math.max(0, maxTokens - Math.min(answerBudget, maxTokens)),
    reasoningRequested: headroom,
    modelMaxTokens: modelMaxTokens ? Math.floor(modelMaxTokens) : null,
    cappedByModel: Boolean(modelMaxTokens && maxTokens < wanted),
  };
}

/**
 * 计算这次送审的输入预算：
 * contextCharBudget 仅限制正文投影，不含表头、focus、分隔符，也不是总输入的字符硬上限。
 * 模型目录给出 contextWindow 时，估算 token 上限并扣除系统提示、输出、表头、focus 和安全余量，
 * 最终正文投影需同时满足字符与 token 预算。缺 contextWindow 时仅限制正文字符（兼容回退）。
 */
export function computeInputBudget({ contextCharBudget = 60000, maxWords = 300, modelInfo = null, systemPrompt = "", header = "", focusLine = "", advisorThinkingLevel = "" } = {}) {
  const output = computeOutputBudget(maxWords, modelInfo, advisorThinkingLevel);
  const contextWindow = positiveNumber(modelInfo?.contextWindow);
  let tokenBudget = null;
  let reservedTokens = null;
  let windowTooSmall = false;
  if (contextWindow) {
    const safety = Math.max(200, Math.ceil(contextWindow * 0.03));
    const reserve =
      output.maxTokens +
      estimateTokens(systemPrompt) +
      estimateTokens(header) +
      estimateTokens(focusLine) +
      safety;
    reservedTokens = reserve;
    const available = contextWindow - reserve;
    if (available >= 256) tokenBudget = Math.floor(available);
    else {
      windowTooSmall = true;
      tokenBudget = Math.max(96, Math.floor(contextWindow * 0.1));
    }
  }
  return {
    charBudget: Math.max(1, Math.floor(contextCharBudget)),
    projectionCharBudget: Math.max(1, Math.floor(contextCharBudget)),
    charBudgetScope: "projection-only",
    headerChars: header.length,
    focusChars: focusLine.length,
    tokenBudget,
    contextWindow: contextWindow ? Math.floor(contextWindow) : null,
    outputMaxTokens: output.maxTokens,
    outputRequestedTokens: output.requestedTokens,
    outputModelMaxTokens: output.modelMaxTokens,
    outputCappedByModel: output.cappedByModel,
    reservedTokens,
    windowLimited: tokenBudget !== null,
    windowTooSmall,
    estimated: true,
  };
}

/**
 * 收集可转发给顾问模型的最近图片（只从会话条目的内联 base64 图片块读取，不读私有路径）。
 * 仅 user / toolResult 可转发，只看最近一次压缩之后的消息；数量、单张大小、总大小都有上限。
 * assistant 图片不收集，其文本投影明确标记 unsupported-source。返回的 images 按时间顺序。
 */
export function collectImages(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const maxImages = positiveNumber(options.maxImages) ?? MAX_IMAGES;
  const maxImageChars = positiveNumber(options.maxImageChars) ?? MAX_IMAGE_CHARS;
  const maxTotalChars = positiveNumber(options.maxTotalChars) ?? MAX_TOTAL_IMAGE_CHARS;

  let startIndex = 0;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "compactionSummary") {
      startIndex = i + 1;
      break;
    }
  }

  const reasons = { compacted: 0, invalid: 0, tooLarge: 0, limit: 0, duplicate: 0, reference: 0 };
  const candidates = [];
  const imageRecords = [];
  for (let messageIndex = 0; messageIndex < list.length; messageIndex += 1) {
    const message = list[messageIndex];
    if (message?.role !== "user" && message?.role !== "toolResult") continue;
    const parts = partsOf(message.content);
    const refs = referencePartsOf(parts, message.role);
    let imageNumber = 0;
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      const sources = part.type === "image" ? ["inline"] : Array(refs.filter((index) => index === partIndex).length).fill("reference");
      for (const source of sources) {
        const record = {
          messageIndex, entryId: message.entryId, role: message.role, partIndex,
          imageIndex: imageRecords.length, imageNumber: ++imageNumber, source,
          included: false, reason: messageIndex < startIndex ? "compacted" : source === "reference" ? "reference" : null,
        };
        imageRecords.push(record);
        if (!record.reason) candidates.push({ record, part });
      }
    }
  }

  const picked = [];
  const seen = new Map();
  let totalChars = 0;
  // 从最近的图开始选；不合规的图不占用名额，记录顺序始终保持会话顺序。
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const { record, part } = candidates[i];
    const data = typeof part.data === "string" ? part.data : "";
    const mimeType = normalizeImageMime(part.mimeType);
    if (!data || !IMAGE_MIME_SET.has(mimeType)) record.reason = "invalid";
    else if (data.length > maxImageChars) record.reason = "tooLarge";
    else if (seen.get(mimeType)?.has(data)) record.reason = "duplicate";
    else if (picked.length >= maxImages || totalChars + data.length > maxTotalChars) record.reason = "limit";
    else {
      if (!seen.has(mimeType)) seen.set(mimeType, new Set());
      seen.get(mimeType).add(data);
      totalChars += data.length;
      record.included = true;
      record.reason = "included";
      picked.push({ record, image: { type: "image", data, mimeType } });
    }
  }
  picked.reverse();
  picked.forEach(({ record }, index) => { record.attachmentIndex = index + 1; });
  for (const record of imageRecords) {
    if (!record.included) reasons[record.reason] += 1;
  }
  const images = picked.map(({ image }) => image);
  const total = imageRecords.length;
  const included = images.length;
  return { images, total, included, omitted: total - included, reasons, totalChars, imageRecords };
}

function countImageReasons(records) {
  const reasons = { compacted: 0, invalid: 0, tooLarge: 0, limit: 0, duplicate: 0, reference: 0 };
  for (const record of records) {
    if (!record || record.included) continue;
    const key = typeof record.reason === "string" && record.reason ? record.reason : "unknown";
    reasons[key] = (reasons[key] ?? 0) + 1;
  }
  return reasons;
}

/**
 * 把图片解析结果（引用元数据 + 已校验字节的 base64，或失败原因）落到 collectImages 的基底记录上。
 * 只改选中的那一条逻辑引用记录：成功标 included/attachmentIndex/resolved；失败改安全 reason 码；
 * 其他历史记录原样保留。定位 metadata 与记录时按消息内顺序配对，不按相同 partIndex 猜测；歧义拒绝并标 unknown。
 * 不修改原始 base 对象，不把字节写进记录。
 */
export function applyResolvedImage(imageInfo, messages, resolution = null) {
  const base = imageInfo && typeof imageInfo === "object" ? imageInfo : collectImages(messages);
  const records = (Array.isArray(base.imageRecords) ? base.imageRecords : []).map((record) => ({ ...record }));
  const originalImages = Array.isArray(base.images) ? base.images.slice() : [];
  const total = records.length;
  const previousChars = Number.isFinite(base.totalChars) ? base.totalChars : 0;
  const build = (images, extra = {}) => ({
    ...base,
    images,
    total,
    included: images.length,
    omitted: total - images.length,
    reasons: countImageReasons(records),
    totalChars: extra.totalChars ?? previousChars,
    imageRecords: records,
    ...extra,
  });
  if (!resolution || typeof resolution !== "object") {
    return { imageInfo: base, outcome: { attempted: false, attached: false, reason: null, fatal: false } };
  }
  const reject = (reason, { fatal = false, candidate = null, mark = true } = {}) => {
    let finalReason = reason;
    if (mark && candidate) {
      const located = locateReferenceRecord(messages, records, candidate);
      if (!located.ok) {
        if (located.reason === "session-mismatch") {
          const info = build(originalImages, { resolution: { attempted: true, attached: false, reason: "session-changed" } });
          return { imageInfo: info, outcome: { attempted: true, attached: false, reason: "session-changed", fatal: true } };
        }
        finalReason = "unknown";
      } else if (!located.record.included && located.record.reason !== "compacted") {
        located.record.reason = finalReason;
      }
    }
    const info = build(originalImages, { resolution: { attempted: true, attached: false, reason: finalReason } });
    return { imageInfo: info, outcome: { attempted: true, attached: false, reason: finalReason, fatal } };
  };
  if (resolution.ok !== true) {
    const reason = typeof resolution.reason === "string" && resolution.reason ? resolution.reason : "unknown";
    return reject(reason, { fatal: resolution.fatal === true, candidate: resolution.candidate ?? null });
  }
  const candidate = resolution.candidate;
  const base64 = typeof resolution.base64 === "string" ? resolution.base64 : "";
  const mimeType = normalizeImageMime(resolution.mimeType);
  if (!candidate || !base64 || !IMAGE_MIME_SET.has(mimeType)) return reject("invalid", { candidate });
  const located = locateReferenceRecord(messages, records, candidate);
  if (!located.ok) {
    if (located.reason === "session-mismatch") return reject("session-changed", { fatal: true, mark: false });
    return reject("unknown", { mark: false });
  }
  const record = located.record;
  if (base64.length > MAX_IMAGE_CHARS) return reject("too-large", { candidate });
  const priorIncluded = records.filter((item) => item.included && item !== record);
  if (priorIncluded.length !== originalImages.length) return reject("unknown", { mark: false });
  if (priorIncluded.length >= MAX_IMAGES) return reject("limit", { candidate });
  if (previousChars + base64.length > MAX_TOTAL_IMAGE_CHARS) return reject("limit", { candidate });
  if (originalImages.some((image) => image.mimeType === mimeType && image.data === base64)) return reject("duplicate", { candidate });
  const entries = priorIncluded.map((item, index) => ({ record: item, image: originalImages[index], imageIndex: item.imageIndex ?? index }));
  entries.push({ record, image: { type: "image", data: base64, mimeType }, imageIndex: record.imageIndex ?? records.length });
  entries.sort((a, b) => a.imageIndex - b.imageIndex);
  for (const entry of entries) {
    entry.record.included = true;
    entry.record.reason = "included";
  }
  record.resolved = true;
  entries.forEach((entry, index) => { entry.record.attachmentIndex = index + 1; });
  const images = entries.map((entry) => entry.image);
  const info = build(images, {
    totalChars: previousChars + base64.length,
    resolution: { attempted: true, attached: true, reason: null },
  });
  return { imageInfo: info, outcome: { attempted: true, attached: true, reason: null, fatal: false } };
}

function locateReferenceRecord(messages, records, candidate) {
  const list = Array.isArray(messages) ? messages : [];
  if (!candidate || typeof candidate !== "object") return { ok: false, reason: "unknown" };
  const message = list[candidate.messageIndex];
  if (!message || message.role !== candidate.role) return { ok: false, reason: "session-mismatch" };
  const candidateEntryId = typeof candidate.entryId === "string" && candidate.entryId ? candidate.entryId : null;
  if (candidateEntryId !== null) {
    // 必须是同一严格分支列表里唯一命中该 entryId 且角色一致的消息，避免重复 id 错位。
    const hits = list.filter((item) => item?.entryId === candidateEntryId);
    if (hits.length !== 1 || hits[0] !== message || message.role !== candidate.role) {
      return { ok: false, reason: "session-mismatch" };
    }
  }
  const parts = partsOf(message.content);
  const part = parts[candidate.partIndex];
  const meta = part?.type === "text" && part.hanaImage && typeof part.hanaImage === "object" ? part.hanaImage : null;
  if (!meta) return { ok: false, reason: "session-mismatch" };
  if (typeof candidate.occurrenceId === "string" && meta.occurrenceId !== candidate.occurrenceId) return { ok: false, reason: "session-mismatch" };
  if (typeof candidate.fileId === "string" && meta.fileId !== candidate.fileId) return { ok: false, reason: "session-mismatch" };
  if (typeof candidate.assetRevisionId === "string" && meta.assetRevisionId !== candidate.assetRevisionId) return { ok: false, reason: "session-mismatch" };
  const metaIndices = [];
  parts.forEach((item, index) => {
    if (item?.type === "text" && item.hanaImage && typeof item.hanaImage === "object") metaIndices.push(index);
  });
  const ordinal = metaIndices.indexOf(candidate.partIndex);
  if (ordinal < 0) return { ok: false, reason: "session-mismatch" };
  // 用户消息的 attached_image marker 数多于 hanaImage 元数据数时无法唯一配对，按歧义拒绝；
  // meta 数 >= marker 数时 reference 槽位由元数据出现顺序决定，可直接按 meta 序号核对。
  if (message.role === "user") {
    const markerCount = parts.reduce((count, item) => {
      if (item?.type !== "text" || typeof item.text !== "string") return count;
      return count + ((item.text.match(/\[attached_image:[^\]]*\]/g) || []).length);
    }, 0);
    if (markerCount > metaIndices.length) return { ok: false, reason: "unknown" };
  }
  const refs = referencePartsOf(parts, message.role);
  if (refs.length !== metaIndices.length) return { ok: false, reason: "unknown" };
  // 只看 reference 槽位；inline 图片不占 reference 序号。
  const messageRecords = records.filter(
    (record) => record.messageIndex === candidate.messageIndex && record.role === candidate.role && record.source === "reference",
  );
  if (messageRecords.length !== metaIndices.length) return { ok: false, reason: "unknown" };
  const record = messageRecords[ordinal];
  if (!record || record.reason === "compacted") return { ok: false, reason: "unknown" };
  if (candidateEntryId !== null && record.entryId !== candidateEntryId) {
    return { ok: false, reason: "session-mismatch" };
  }
  return { ok: true, record };
}

/**
 * 投影后降级：resolved 图片所在消息未进入投影或被裁剪时移除该图（不扩充历史预算）。
 * 保留其他 inline 图片顺序并统一重算 attachmentIndex、included/omitted/reasons/totalChars。
 */
export function dropResolvedImage(imageInfo, messageIndex, reason) {
  const base = imageInfo && typeof imageInfo === "object" ? imageInfo : null;
  if (!base) return null;
  const records = (Array.isArray(base.imageRecords) ? base.imageRecords : []).map((record) => ({ ...record }));
  const target = records.find(
    (record) => record.resolved === true && record.included === true && record.messageIndex === messageIndex,
  );
  if (!target) {
    return {
      ...base,
      total: records.length,
      included: records.filter((record) => record.included).length,
      omitted: records.filter((record) => !record.included).length,
      reasons: countImageReasons(records),
      imageRecords: records,
    };
  }
  const originalImages = Array.isArray(base.images) ? base.images.slice() : [];
  const priorIncluded = records
    .filter((record) => record.included)
    .sort((a, b) => (a.imageIndex ?? 0) - (b.imageIndex ?? 0));
  const targetPos = priorIncluded.indexOf(target);
  let images = [];
  let removedChars = 0;
  if (originalImages.length === priorIncluded.length && targetPos >= 0) {
    const removed = originalImages[targetPos];
    removedChars = removed && typeof removed.data === "string" ? removed.data.length : 0;
    images = originalImages.filter((_, index) => index !== targetPos);
  } else {
    // 形状异常时保守移除末尾/对应附件，但不保留无法确认的字节。
    const fallbackIndex = Number.isInteger(target.attachmentIndex) ? target.attachmentIndex - 1 : -1;
    if (fallbackIndex >= 0 && fallbackIndex < originalImages.length) {
      const removed = originalImages[fallbackIndex];
      removedChars = removed && typeof removed.data === "string" ? removed.data.length : 0;
      images = originalImages.filter((_, index) => index !== fallbackIndex);
    } else {
      images = originalImages.slice();
    }
  }
  target.included = false;
  target.reason = reason;
  delete target.attachmentIndex;
  delete target.resolved;
  const remaining = records
    .filter((record) => record.included)
    .sort((a, b) => (a.imageIndex ?? 0) - (b.imageIndex ?? 0));
  remaining.forEach((record, index) => { record.attachmentIndex = index + 1; });
  const previousChars = Number.isFinite(base.totalChars) ? base.totalChars : 0;
  return {
    ...base,
    images,
    total: records.length,
    included: images.length,
    omitted: records.length - images.length,
    reasons: countImageReasons(records),
    totalChars: Math.max(0, previousChars - removedChars),
    imageRecords: records,
    resolution: { attempted: true, attached: false, reason },
  };
}

/** 省略标记：保持旧标记文字（“较早的消息”）。 */
function omitMarker(count) {
  return `[……省略 ${count} 条较早的消息……]`;
}

/**
 * 预算算法（0.11.0）：
 * 1. 受保护内容：当前轮有效用户请求与补充、最新记录、最新待审答复；必要初始背景（第一条用户消息）另留份。
 * 2. 最近 keepRecentMessages 条按新到旧填入剩余预算。
 * 3. 受保护内容超预算时从低优先级开始截断/收缩，所有截断都有可见标记，最新内容不会静默消失。
 * 4. 同时满足字符预算与（若给出的）token 估算预算。
 */
/** 预算阶段裁剪后的可见截断：在字符与 token 双上限内尽量多留原文并附省略标记。 */
function budgetVisibleTruncate(text, maxChars, maxTokens) {
  if (text.length <= maxChars && (maxTokens === null || estimateTokens(text) <= maxTokens)) {
    return { text, truncated: false };
  }
  if (maxChars <= 0 || (maxTokens !== null && maxTokens <= 0)) return { text: "", truncated: true };
  const markerFor = (removed) => `\n[…预算不足，已截断 ${removed} 字符]`;
  const fitsOne = (candidate) =>
    candidate.length <= maxChars && (maxTokens === null || estimateTokens(candidate) <= maxTokens);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const trial = safeSlice(text, mid);
    if (fitsOne(`${trial}${markerFor(text.length - trial.length)}`)) lo = mid;
    else hi = mid - 1;
  }
  if (lo >= text.length) return { text, truncated: false };
  const head = safeSlice(text, lo);
  const candidate = `${head}${markerFor(text.length - head.length)}`;
  if (!fitsOne(candidate)) {
    // 连标记都放不下时留一个可见的最小占位。
    const stub = "…";
    return { text: stub.length <= maxChars && (maxTokens === null || estimateTokens(stub) <= maxTokens) ? stub : "", truncated: true };
  }
  return { text: candidate, truncated: true };
}

/** 预算阶段的裁剪/丢弃直接记在块上，供待审对象级覆盖证据使用（不依赖全局 truncated）。 */
function markBlockBudget(effective, idx, truncated) {
  const block = effective[idx];
  if (!block) return;
  if (truncated) block.budgetClipped = true;
}

/** 按选中集合拼装文本：未选中的连续块折叠成一条省略标记。 */
function buildProjectionText(total, selected) {
  const out = [];
  let omitted = 0;
  for (let i = 0; i < total; i += 1) {
    if (selected.has(i)) {
      if (omitted) {
        out.push(omitMarker(omitted));
        omitted = 0;
      }
      out.push(selected.get(i).text);
    } else {
      omitted += 1;
    }
  }
  if (omitted) out.push(omitMarker(omitted));
  return out.join(BLOCK_SEPARATOR);
}

/**
 * 第一段（纯函数）：提起消息的投影块。
 * 先用默认助手文本上限建块，再把最后一条助手文本放宽上限（它常是待审答复）。
 * trace 记录块级裁剪：partClipped 来自单块 clip，预算阶段再记 budgetClipped / omitted。
 * 按 messageIndex 预先分组图片记录，避免每条消息都全量 filter（O(M×I)）。
 */
export function buildBlocks(messages, { toolResultMaxChars = 2000, imageMode = null, imageRecords = [] } = {}) {
  const rawMessages = Array.isArray(messages) ? messages : [];
  const recordsByMessage = new Map();
  for (const record of imageRecords) {
    const list = recordsByMessage.get(record.messageIndex);
    if (list) list.push(record);
    else recordsByMessage.set(record.messageIndex, [record]);
  }
  const allBlocks = [];
  for (let messageIndex = 0; messageIndex < rawMessages.length; messageIndex += 1) {
    const message = rawMessages[messageIndex];
    const related = recordsByMessage.get(messageIndex) || [];
    const perMessageMode = related.length
      ? related.every((record) => record.included) ? "attached" : related.some((record) => record.included) ? "mixed" : imageMode
      : imageMode;
    const trace = { clipped: false };
    const lines = projectMessage(message, { toolResultMaxChars, imageMode: perMessageMode, imageRecords: related, trace });
    if (lines.length) {
      allBlocks.push({
        role: message?.role,
        message,
        messageIndex,
        imageRecords: related,
        imageMode: perMessageMode,
        text: lines.join("\n"),
        partClipped: trace.clipped,
        budgetClipped: false,
        omitted: false,
      });
    }
  }

  let lastAssistantTextBlock = -1;
  for (let i = allBlocks.length - 1; i >= 0; i -= 1) {
    if (allBlocks[i].role !== "assistant") continue;
    if (assistantTextOf(allBlocks[i].message)) {
      lastAssistantTextBlock = i;
      break;
    }
  }
  if (lastAssistantTextBlock >= 0) {
    const block = allBlocks[lastAssistantTextBlock];
    const trace = { clipped: false };
    const lines = projectMessage(block.message, {
      toolResultMaxChars,
      maxAssistantText: LATEST_ASSISTANT_TEXT_MAX,
      imageMode: block.imageMode,
      imageRecords: block.imageRecords,
      trace,
    });
    // 以实际送出的版本为准：重投影后的裁剪状态覆盖第一次建块的记录。
    if (lines.length) {
      block.text = lines.join("\n");
      block.partClipped = trace.clipped;
    }
  }
  return allBlocks;
}

/**
 * 第二段（纯函数）：宿主压缩窗口。
 * 只保留最近一次压缩摘要 + 压缩后的消息；若压缩后还没有用户消息，补上压缩前最后一条用户原话。
 */
export function applyCompactionWindow(allBlocks) {
  let effective = allBlocks;
  let compacted = false;
  let compactionOmitted = 0;
  let lastCompactionBlock = -1;
  for (let i = allBlocks.length - 1; i >= 0; i -= 1) {
    if (allBlocks[i].role === "compactionSummary") {
      lastCompactionBlock = i;
      break;
    }
  }
  if (lastCompactionBlock >= 0) {
    compacted = true;
    const before = allBlocks.slice(0, lastCompactionBlock);
    const after = allBlocks.slice(lastCompactionBlock + 1);
    const hasUserAfter = after.some((block) => block.role === "user");
    let preUser = null;
    if (!hasUserAfter) {
      for (let i = before.length - 1; i >= 0; i -= 1) {
        if (before[i].role === "user") {
          preUser = { ...before[i], text: before[i].text.replace(/^\[用户\]/, "[用户·压缩前原话]") };
          break;
        }
      }
    }
    const compactionBlock = { ...allBlocks[lastCompactionBlock] };
    const folded = before.length - (preUser ? 1 : 0);
    compactionOmitted = folded;
    if (folded > 0) {
      compactionBlock.text += `\n[宿主已折叠压缩前 ${folded} 条消息；摘要和补入的压缩前用户原话之外的历史未纳入]`;
    }
    effective = [...(preUser ? [preUser] : []), compactionBlock, ...after];
  }
  return { effective, compacted, compactionOmitted };
}

/**
 * 第三段（纯函数）：预算选择。
 * 识别受保护块（当前用户请求 / 最新记录 / 最新助手答复 / 本轮用户消息），按优先级分配字符与 token 预算，
 * 再补必要初始背景与最近 keepRecentMessages 条。预算阶段的裁剪/丢弃记在块的 budgetClipped 上。
 */
export function selectBudgetedBlocks(effective, { charLimit, tokenLimit = null, keepRecentMessages = 40 } = {}) {
  const total = effective.length;
  const selected = new Map();
  let usedChars = 0;
  let usedTokens = 0;
  let anyTruncated = false;
  const markBudget = (idx, truncated) => markBlockBudget(effective, idx, truncated);
  const fitsAdd = (text) => {
    const nextChars = usedChars + text.length + BLOCK_SEPARATOR.length;
    if (nextChars > charLimit) return false;
    if (tokenLimit !== null) {
      const nextTokens = usedTokens + estimateTokens(text) + 2;
      if (nextTokens > tokenLimit) return false;
    }
    return true;
  };
  const addSelected = (idx, text, truncated) => {
    selected.set(idx, { text, truncated });
    usedChars += text.length + BLOCK_SEPARATOR.length;
    usedTokens += estimateTokens(text) + 2;
  };

  // 识别受保护块。
  let lastUserIdx = -1;
  for (let i = total - 1; i >= 0; i -= 1) {
    if (effective[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  let turnBoundary = -1;
  if (lastUserIdx > 0) {
    for (let i = lastUserIdx - 1; i >= 0; i -= 1) {
      if (isFinalAssistantMessage(effective[i].message)) {
        turnBoundary = i;
        break;
      }
    }
  }
  const activeUsers = [];
  if (lastUserIdx >= 0) {
    for (let i = turnBoundary + 1; i < total; i += 1) {
      if (effective[i].role === "user") activeUsers.push(i);
    }
  }
  let latestAssistantIdx = -1;
  for (let i = total - 1; i >= 0; i -= 1) {
    if (effective[i].role === "assistant" && assistantTextOf(effective[i].message)) {
      latestAssistantIdx = i;
      break;
    }
  }
  const latestBlockIdx = total - 1;
  let firstUserIdx = -1;
  for (let i = 0; i < total; i += 1) {
    if (effective[i].role === "user") {
      firstUserIdx = i;
      break;
    }
  }

  // 受保护块按优先级从高到低排列。
  const requiredOrder = [];
  const pushUnique = (idx) => {
    if (idx >= 0 && !requiredOrder.includes(idx)) requiredOrder.push(idx);
  };
  pushUnique(lastUserIdx);
  pushUnique(latestBlockIdx);
  pushUnique(latestAssistantIdx);
  for (let i = activeUsers.length - 1; i >= 0; i -= 1) pushUnique(activeUsers[i]);

  // 1) 先分配受保护块：高优先级先拿，给后面每个受保护块留最小份额。
  let remainingRequired = requiredOrder.length;
  for (const idx of requiredOrder) {
    const isCore = idx === lastUserIdx || idx === latestBlockIdx || idx === latestAssistantIdx;
    remainingRequired -= 1;
    const minPerBlock = Math.min(160, Math.max(24, Math.floor(charLimit / Math.max(2, requiredOrder.length * 2))));
    const minTokensPerBlock =
      tokenLimit === null ? null : Math.min(90, Math.max(12, Math.floor(tokenLimit / Math.max(2, requiredOrder.length * 2))));
    const availChars = Math.max(0, charLimit - usedChars - remainingRequired * (minPerBlock + BLOCK_SEPARATOR.length));
    const availTokens =
      tokenLimit === null ? null : Math.max(0, tokenLimit - usedTokens - remainingRequired * (minTokensPerBlock + 2));
    const result = budgetVisibleTruncate(effective[idx].text, availChars, availTokens);
    if (result.text) {
      addSelected(idx, result.text, result.truncated);
      markBudget(idx, result.truncated);
      if (result.truncated) anyTruncated = true;
    } else if (isCore && charLimit - usedChars >= 1) {
      // 极小预算下也保证最新内容有一个可见的截断占位，不静默消失。
      addSelected(idx, "…", true);
      markBudget(idx, true);
      anyTruncated = true;
    }
  }

  // 2) 必要初始背景：第一条用户消息（如果不是当前受保护用户消息）。最多占预算 30%。
  if (firstUserIdx >= 0 && !selected.has(firstUserIdx)) {
    const bgCharCap = Math.max(24, Math.floor(charLimit * 0.3));
    const bgTokenCap = tokenLimit === null ? null : Math.max(0, Math.floor(tokenLimit * 0.3));
    const remainingChars = Math.max(0, charLimit - usedChars - BLOCK_SEPARATOR.length);
    const remainingTokens = tokenLimit === null ? null : Math.max(0, tokenLimit - usedTokens - 2);
    const maxChars = Math.min(bgCharCap, remainingChars);
    const maxTokens = bgTokenCap === null || remainingTokens === null ? null : Math.min(bgTokenCap, remainingTokens);
    if (maxChars >= 8 && (maxTokens === null || maxTokens >= 4)) {
      const result = budgetVisibleTruncate(effective[firstUserIdx].text, maxChars, maxTokens);
      if (result.text && fitsAdd(result.text)) {
        addSelected(firstUserIdx, result.text, result.truncated);
        markBudget(firstUserIdx, result.truncated);
        if (result.truncated) anyTruncated = true;
      }
    }
  }

  // 3) 最近 keepRecentMessages 条，从新到旧填剩余预算。
  const recentStart = Math.max(0, total - keepRecentMessages);
  for (let i = total - 1; i >= recentStart; i -= 1) {
    if (selected.has(i)) continue;
    const text = effective[i].text;
    if (fitsAdd(text)) addSelected(i, text, false);
  }

  return { selected, anyTruncated, anchors: { lastUserIdx, latestAssistantIdx, latestBlockIdx } };
}

/**
 * 第四段（纯函数）：硬预算兜底。
 * 省略标记可能把总长度顶出预算：从最旧的非核心块开始让位；
 * 仍超预算时只重拼核心块（当前用户请求与最新记录/答复，各自可见截断），最后硬切兜底。
 */
export function enforceHardBudget({
  effective,
  selected,
  text = "",
  anyTruncated = false,
  anchors = {},
  contextCharBudget = 60000,
  contextTokenBudget = null,
  reserveChars = 0,
}) {
  const total = effective.length;
  const { lastUserIdx = -1, latestAssistantIdx = -1, latestBlockIdx = total - 1 } = anchors;
  const markBudget = (idx, truncated) => markBlockBudget(effective, idx, truncated);
  let truncated = anyTruncated;
  let budgetExceeded = false;

  const overBudget = (candidate) =>
    candidate.length > contextCharBudget || (contextTokenBudget !== null && estimateTokens(candidate) > contextTokenBudget);

  // 预算退让循环的增量度量：每块字符计数只算一次并缓存，省略标记按数量缓存；
  // 与 buildProjectionText() 拼接结果同口径（长度与 token 估算逐项一致），不再每删一块就全量逐码点重扫文本。
  const separatorCounts = countBudgetChars(BLOCK_SEPARATOR);
  const omitMarkerCounts = new Map();
  const markerCounts = (count) => {
    let cached = omitMarkerCounts.get(count);
    if (!cached) {
      cached = countBudgetChars(omitMarker(count));
      omitMarkerCounts.set(count, cached);
    }
    return cached;
  };
  const measureText = () => {
    let ascii = 0;
    let nonAscii = 0;
    let length = 0;
    let parts = 0;
    const push = (counts) => {
      if (parts > 0) {
        ascii += separatorCounts.ascii;
        nonAscii += separatorCounts.nonAscii;
        length += separatorCounts.length;
      }
      ascii += counts.ascii;
      nonAscii += counts.nonAscii;
      length += counts.length;
      parts += 1;
    };
    let omitted = 0;
    for (let i = 0; i < total; i += 1) {
      if (selected.has(i)) {
        if (omitted) {
          push(markerCounts(omitted));
          omitted = 0;
        }
        const entry = selected.get(i);
        if (!entry.counts) entry.counts = countBudgetChars(entry.text);
        push(entry.counts);
      } else {
        omitted += 1;
      }
    }
    if (omitted) push(markerCounts(omitted));
    return { length, tokens: tokensFromCounts(ascii, nonAscii) };
  };
  const overMeasured = (measured) =>
    measured.length > contextCharBudget || (contextTokenBudget !== null && measured.tokens > contextTokenBudget);

  const removable = [...selected.keys()]
    .filter((idx) => idx !== lastUserIdx && idx !== latestBlockIdx && idx !== latestAssistantIdx)
    .sort((a, b) => a - b);
  let measured = measureText();
  while (overMeasured(measured) && removable.length) {
    const droppedIdx = removable.shift();
    selected.delete(droppedIdx);
    markBudget(droppedIdx, true);
    measured = measureText();
  }
  let outText = buildProjectionText(total, selected);
  if (overBudget(outText)) {
    // 极端预算的最终兜底：优先保留当前用户请求与最新记录/答复（各自可见截断），而不是从整段末尾硬切。
    budgetExceeded = true;
    truncated = true;
    const core = [lastUserIdx, latestAssistantIdx, latestBlockIdx].filter((idx, pos, arr) => idx >= 0 && arr.indexOf(idx) === pos).sort((a, b) => a - b);
    // 兜底路径只重新拼装核心块：实际送出的版本以此为准，重建 selected。
    const fallbackSelected = new Map();
    if (core.length) {
      const perChars = Math.max(8, Math.floor((contextCharBudget - reserveChars) / core.length));
      const perTokens = contextTokenBudget ? Math.max(4, Math.floor((contextTokenBudget - 8) / core.length)) : null;
      const parts = [];
      for (const idx of core) {
        const piece = budgetVisibleTruncate(effective[idx].text, perChars, perTokens);
        markBudget(idx, piece.truncated);
        if (piece.text) {
          parts.push(piece.text);
          fallbackSelected.set(idx, { text: piece.text, truncated: piece.truncated });
        }
      }
      let fallbackText = parts.join(BLOCK_SEPARATOR);
      if (overBudget(fallbackText)) {
        const fitted = budgetVisibleTruncate(fallbackText, contextCharBudget, contextTokenBudget);
        if (fitted.truncated) for (const idx of fallbackSelected.keys()) markBudget(idx, true);
        fallbackText = fitted.text || "…";
      }
      outText = fallbackText || "…";
    } else {
      // 没有核心块（理论上不会发生：total > 0 时 latestBlockIdx 一定存在）：
      // 整段硬切，所有块都只能算被裁剪，一个都不算完整。
      const fitted = budgetVisibleTruncate(outText, contextCharBudget, contextTokenBudget);
      for (let i = 0; i < total; i += 1) markBudget(i, true);
      outText = fitted.text || "…";
    }
    selected.clear();
    for (const [idx, value] of fallbackSelected) selected.set(idx, value);
  }
  return { text: outText, selected, budgetExceeded, anyTruncated: truncated };
}

export function projectMessages(messages, options = {}) {
  const contextCharBudget = positiveNumber(options.contextCharBudget) ?? 60000;
  const contextTokenBudget = positiveNumber(options.contextTokenBudget);
  const keepRecentMessages = Math.max(1, Math.floor(positiveNumber(options.keepRecentMessages) ?? 40));
  const toolResultMaxChars = Math.max(1, Math.floor(positiveNumber(options.toolResultMaxChars) ?? 2000));
  const imageMode = options.imageMode || null;
  // 显式 records 与 mode 冲突时，以本请求实际未附图为准；默认收集路径遵循同一契约。
  const imageRecords = normalizeImageRecords(
    Array.isArray(options.imageRecords) ? options.imageRecords : collectImages(messages).imageRecords,
    { imageMode },
  );

  const rawMessages = Array.isArray(messages) ? messages : [];
  if (!rawMessages.length) {
    return {
      text: "",
      count: 0,
      kept: 0,
      dropped: 0,
      truncated: false,
      budgetExceeded: false,
      compacted: false,
      compactionOmitted: 0,
      estimatedTokens: 0,
    };
  }

  // 四段流水线：建块 → 压缩窗口 → 预算选择 → 硬预算兜底（各段均为纯函数，可单独测试）。
  const allBlocks = buildBlocks(rawMessages, { toolResultMaxChars, imageMode, imageRecords });
  const { effective, compacted, compactionOmitted } = applyCompactionWindow(allBlocks);
  const total = effective.length;
  if (!total) {
    return {
      text: "",
      count: 0,
      kept: 0,
      dropped: compactionOmitted,
      truncated: false,
      budgetExceeded: false,
      compacted,
      compactionOmitted,
      estimatedTokens: 0,
    };
  }

  // 预算预留少量标记空间。
  const reserveChars = Math.min(240, Math.max(24, Math.floor(contextCharBudget * 0.2)));
  const charLimit = Math.max(40, contextCharBudget - reserveChars);
  let tokenLimit = null;
  if (contextTokenBudget) {
    const reserveTokens = Math.min(80, Math.max(12, Math.floor(contextTokenBudget * 0.15)));
    tokenLimit = Math.max(16, contextTokenBudget - reserveTokens);
  }

  const { selected, anyTruncated, anchors } = selectBudgetedBlocks(effective, { charLimit, tokenLimit, keepRecentMessages });
  const enforced = enforceHardBudget({
    effective,
    selected,
    anyTruncated,
    anchors,
    contextCharBudget,
    contextTokenBudget,
    reserveChars,
  });
  const text = enforced.text;

  // 最终送出的版本里哪些块根本没入选：直接记在块上，不靠全局 dropped 反推。
  for (let i = 0; i < total; i += 1) {
    if (!enforced.selected.has(i)) effective[i].omitted = true;
  }

  const dropped = (total - enforced.selected.size) + compactionOmitted;
  return {
    text,
    count: total,
    kept: enforced.selected.size,
    dropped,
    truncated: enforced.anyTruncated || enforced.budgetExceeded,
    budgetExceeded: enforced.budgetExceeded,
    compacted,
    compactionOmitted,
    estimatedTokens: estimateTokens(text),
    /** 本次实际送出的逐块证据：messageIndex 对应入参 messages 的下标，供待审对象级覆盖判定使用。 */
    blocks: effective.map((block) => ({
      messageIndex: block.messageIndex,
      role: block.role,
      entryId: typeof block.message?.entryId === "string" ? block.message.entryId : null,
      partClipped: block.partClipped === true,
      budgetClipped: block.budgetClipped === true,
      omitted: block.omitted === true,
    })),
  };
}

const PROJECTION_HEADER = "下面是按 session entries 重建的主模型工作记录文本投影；final request 未验证，系统提示未转发（工具参数与工具结果已截断，推理内容已省略）。图片仅限本次实际附带的内容，不声称涵盖全部历史图片；最近一次压缩之前未附带的图片不自动展开；图片集合与主模型有效请求的可见范围尚未核实，不得假定两者一致。";

/**
 * 待审对象级覆盖证据：把「本次 App 构造的送审材料里，待审终稿与当前用户请求是否完整」变成可核对的字段。
 * 只证明 App 构造的内容，不能证明模型实际阅读程度，也不改变 finalRequestVerified:false。
 * options.finalMessage 给定时才评估终稿；缺块或定位不明确一律按不完整处理。
 * 用户请求只在给出定位 id 且能在源消息里唯一命中用户消息时才评估（三态：true/false 由证据决定，
 * 未给 id 或定位失效时 complete 为 null，表示未知而不是不完整）。
 */
function targetCoverage({ messages, projection, finalMessage = null, requestTargetId = null }) {
  const blocks = Array.isArray(projection.blocks) ? projection.blocks : [];
  const byMessageIndex = new Map(blocks.map((block) => [block.messageIndex, block]));
  const evaluate = (index) => {
    const block = byMessageIndex.get(index);
    if (!block) return { matched: false, allTextPartsIncluded: false, partClipped: false, budgetClipped: false, omitted: true, complete: false, reason: "block-missing" };
    const partClipped = block.partClipped === true;
    const budgetClipped = block.budgetClipped === true;
    const omitted = block.omitted === true;
    const complete = !partClipped && !budgetClipped && !omitted;
    let reason = null;
    if (omitted) reason = "omitted";
    else if (partClipped) reason = "part-clipped";
    else if (budgetClipped) reason = "budget-clipped";
    return {
      matched: true,
      allTextPartsIncluded: !partClipped && !omitted,
      partClipped,
      budgetClipped,
      omitted,
      complete,
      reason,
    };
  };

  let finalAnswer = null;
  if (finalMessage) {
    const target = finalAnswerTarget(messages, finalMessage);
    if (!target) {
      finalAnswer = {
        matched: false,
        allTextPartsIncluded: false,
        partClipped: false,
        budgetClipped: false,
        omitted: false,
        complete: false,
        reason: "target-unknown",
      };
    } else {
      const parts = partsOf(finalMessage.content).filter((part) => part.type === "text" && typeof part.text === "string" && part.text.trim());
      const evidence = evaluate(target.index);
      finalAnswer = {
        ...evidence,
        targetKind: target.kind,
        targetId: target.id,
        // 有正文部件才有「全部正文部件都在」的说法；没有正文部件的终稿不算完整。
        textParts: parts.length,
        complete: evidence.complete && parts.length > 0,
      };
      if (!finalAnswer.complete && !finalAnswer.reason) finalAnswer.reason = parts.length === 0 ? "no-text-parts" : null;
    }
  }

  const unknownRequest = (reason) => ({
    matched: false,
    allTextPartsIncluded: false,
    partClipped: false,
    budgetClipped: false,
    omitted: false,
    complete: null,
    reason,
  });

  let request = null;
  const targetId = typeof requestTargetId === "string" && requestTargetId ? requestTargetId : null;
  if (targetId === null) {
    // 没给定位 id：未评估，不能默认判成不完整。
    request = unknownRequest("target-id-missing");
  } else {
    const list = Array.isArray(messages) ? messages : [];
    const hits = list.filter((message) => message?.entryId === targetId);
    if (hits.length === 0) {
      // 传了 id 但源消息里找不到：定位失效，按未知处理。
      request = unknownRequest("target-not-found");
    } else if (hits.length > 1) {
      // id 不唯一：无法确认哪条是当前用户请求。
      request = unknownRequest("target-ambiguous");
    } else if (hits[0]?.role !== "user") {
      // id 命中 assistant / tool 等非用户消息：不能当作当前用户请求。
      request = unknownRequest("target-not-user");
    } else {
      const index = list.indexOf(hits[0]);
      request = { ...evaluate(index), targetKind: "entry", targetId };
    }
  }

  return { finalAnswer, request };
}

/**
 * 整段投影包成一条给顾问的 user 文本；focus 存在时在末尾追加主模型的关注点。
 * options.modelInfo 有 contextWindow 时预算同时受估算 token 上限约束。
 */
export function buildAdvisorPrompt(messages, options = {}) {
  const systemPrompt = typeof options.systemPrompt === "string" ? options.systemPrompt : "";
  const focus = typeof options.focus === "string" ? options.focus.trim() : "";
  const invocation = withAdvisorInvocation([], { ...options.requestView, focus: focus || options.requestView?.focus });
  const focusLine = invocation.flatMap((message) => projectMessage(message)).join("\n");
  const budget = computeInputBudget({
    contextCharBudget: options.contextCharBudget ?? 60000,
    maxWords: options.maxWords ?? 300,
    modelInfo: options.modelInfo,
    advisorThinkingLevel: options.advisorThinkingLevel ?? "",
    systemPrompt,
    header: PROJECTION_HEADER,
    focusLine,
  });
  const images = options.imagesCoverage || { total: 0, included: 0, omitted: 0 };
  const projection = projectMessages(messages, {
    ...options,
    imageRecords: images.imageRecords ?? options.imageRecords,
    contextCharBudget: budget.charBudget,
    contextTokenBudget: budget.tokenBudget,
  });
  const parts = [PROJECTION_HEADER];
  if (projection.text) parts.push(projection.text);
  if (focusLine) parts.push(focusLine);
  const text = parts.join(BLOCK_SEPARATOR);
  // totalChars 仅指本条 user 文本，不包括独立的 system prompt 或图片载荷。
  Object.assign(budget, {
    projectionChars: projection.text.length,
    totalChars: text.length,
    totalCharsScope: "advisor-user-text",
    overheadChars: text.length - projection.text.length,
    separatorChars: (parts.length - 1) * BLOCK_SEPARATOR.length,
  });
  // 待审对象级覆盖证据：只在给了终稿 / 用户请求定位时才评估。
  const targets = targetCoverage({
    messages,
    projection,
    finalMessage: options.finalMessage || null,
    requestTargetId: options.requestTargetId ?? null,
  });
  // 三态：true 完整送审；false 有本次 requestEvidence 确证裁剪/缺块；null 未评估或无法定位。
  // 只有 evidence 自身也完整时才输出 true：显式 true 与 evidence 冲突的组合不会出现在新生成数据里。
  const requestEvidence = targets.request;
  const requestComplete = requestEvidence && requestEvidence.complete === true &&
    requestEvidence.matched === true && requestEvidence.partClipped !== true && requestEvidence.budgetClipped !== true && requestEvidence.omitted !== true
    ? true
    : requestEvidence && requestEvidence.complete === false
      ? false
      : null;
  const coverage = {
    messages: projection.count,
    kept: projection.kept,
    dropped: projection.dropped,
    truncated: projection.truncated,
    budgetExceeded: projection.budgetExceeded,
    compacted: projection.compacted,
    compactionOmitted: projection.compactionOmitted,
    chars: projection.text.length,
    totalChars: text.length,
    estimatedTokens: projection.estimatedTokens,
    totalEstimatedTokens: estimateTokens(text),
    estimated: true,
    inputSource: "session-entries-projection",
    finalRequestVerified: false,
    mainSystemPromptForwarded: false,
    imageVisibilityVerified: false,
    windowLimited: budget.windowLimited,
    windowTooSmall: budget.windowTooSmall,
    charBudget: budget.charBudget,
    projectionCharBudget: budget.projectionCharBudget,
    charBudgetScope: budget.charBudgetScope,
    totalCharsScope: budget.totalCharsScope,
    overheadChars: budget.overheadChars,
    headerChars: budget.headerChars,
    focusChars: budget.focusChars,
    separatorChars: budget.separatorChars,
    tokenBudget: budget.tokenBudget,
    contextWindow: budget.contextWindow,
    outputMaxTokens: budget.outputMaxTokens,
    outputCappedByModel: budget.outputCappedByModel,
    requestView: options.requestView ? { toolName: options.requestView.toolName || "", focus: options.requestView.focus || "" } : null,
    /** 待审终稿在本次送审材料里的覆盖证据；未给终稿时为 null。 */
    finalAnswer: targets.finalAnswer,
    /** 当前用户请求完整性三态：true 完整 / false 有确证缺失或裁剪 / null 未评估或无法定位。 */
    requestComplete,
    /** 本次评估用户请求的具体证据（只含布尔与原因码，不存正文）；未评估时为 null。 */
    requestEvidence: targets.request,
    /** 证据不足：图片/附件缺失且无法判断依赖关系时由调用方置 true，保守不发回执。 */
    evidenceIncomplete: false,
  };
  return { ...projection, text, budget, coverage, images };
}

/**
 * 交付审阅的对象标识：最近一条用户消息的稳定条目 id（拿不到时退回条数+文本哈希）、
 * 该用户消息之后的新工具步骤（toolResult 条数与最后一条工具结果条目 id）、答复文本哈希。
 */
export function analyzeDeliveryBranch(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let userCount = 0;
  let lastUserIndex = -1;
  let lastUser = null;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.role === "user") {
      userCount += 1;
      lastUserIndex = i;
      lastUser = list[i];
    }
  }
  const lastUserText = lastUser ? partsOf(lastUser.content).filter((p) => p.type === "text").map((p) => p.text || "").join("") : "";
  const lastUserEntryId = lastUser && typeof lastUser.entryId === "string" && lastUser.entryId ? lastUser.entryId : null;
  const requestKey = lastUser
    ? lastUserEntryId
      ? `entry:${lastUserEntryId}`
      : `user:${userCount}:${hashText(lastUserText)}`
    : null;
  let toolSteps = 0;
  let lastToolEntryId = null;
  for (let i = lastUserIndex + 1; i < list.length; i += 1) {
    if (list[i]?.role === "toolResult") {
      toolSteps += 1;
      lastToolEntryId = typeof list[i].entryId === "string" ? list[i].entryId : lastToolEntryId;
    }
  }
  const progressKey = `${toolSteps}:${lastToolEntryId || ""}`;
  return { userCount, requestKey, lastUserEntryId, lastUserIndex, toolSteps, lastToolEntryId, progressKey };
}

export function deliveryObjectKey(messages, finalMessage) {
  const info = analyzeDeliveryBranch(messages);
  const answerHash = hashText(assistantTextOf(finalMessage));
  return {
    ...info,
    answerHash,
    objectKey: `${info.requestKey || "no-user"}|${info.progressKey}|${answerHash}`,
  };
}
