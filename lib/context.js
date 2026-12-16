// 会话记录 → 顾问输入：线性化、文本投影、预算与覆盖信息。
// 这里全部是纯函数，不依赖 SDK，方便单测。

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
const TRUSTED_RUNTIME_CUSTOM_TYPES = new Set([TRUSTED_DELIVERY_CUSTOM_TYPE, TRUSTED_PATROL_CUSTOM_TYPE]);

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);
const MAX_IMAGES = 4;
const MAX_IMAGE_CHARS = 2_000_000;
const MAX_TOTAL_IMAGE_CHARS = 5_000_000;

function clip(text, max) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  return `${value.slice(0, max)} […截断 ${value.length - max} 字符]`;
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
function imageCountsOf(parts) {
  const inline = imagePartsOf(parts).length;
  const metaRefs = parts.filter(
    (part) => part && part.type === "text" && part.hanaImage && typeof part.hanaImage === "object",
  ).length;
  const markers = (textOf(parts).match(/\[attached_image:[^\]]*\]/g) || []).length;
  return { inline, references: metaRefs > 0 ? metaRefs : markers };
}

function imageMarker(count, imageMode) {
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

/**
 * 审阅投影用的消息序列：钩子触发时这条最终答复还没落盘，通常要补进去；
 * 后台读到时已经落盘就不重复补。
 */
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

/** 一条 Pi 消息 → 若干行文本投影。thinking / reasoning 部件一律丢弃。 */
export function projectMessage(message, { toolResultMaxChars = 2000, maxAssistantText = ASSISTANT_TEXT_MAX, imageMode = null } = {}) {
  const role = message?.role;
  const parts = partsOf(message?.content);

  if (role === "user") {
    const body = textOf(parts);
    const counts = imageCountsOf(parts);
    const images = counts.inline + counts.references;
    const withImages = images ? `${body}${body ? "\n" : ""}${imageMarker(images, imageMode)}` : body;
    return withImages.trim() ? [`[用户] ${withImages}`] : [];
  }

  if (role === "assistant") {
    const lines = [];
    for (const part of parts) {
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        lines.push(`[助手] ${clip(part.text, maxAssistantText)}`);
      } else if (part.type === "toolCall") {
        lines.push(`[助手→工具] ${part.name || "?"} ${clip(safeJson(part.arguments), TOOL_ARG_MAX)}`);
      }
    }
    const counts = imageCountsOf(parts);
    const images = counts.inline + counts.references;
    if (images) lines.push(imageMarker(images, imageMode));
    return lines;
  }

  if (role === "toolResult") {
    const name = message.toolName || "?";
    const text = textOf(parts);
    const counts = imageCountsOf(parts);
    const images = counts.inline + counts.references;
    const pieces = [];
    if (text.trim()) pieces.push(clip(text, toolResultMaxChars));
    if (images) pieces.push(imageMarker(images, imageMode));
    if (!pieces.length) return [];
    const label = message.isError ? `[工具错误 ${name}]` : `[工具结果 ${name}]`;
    return [`${label} ${pieces.join("\n")}`];
  }

  if (role === "advisorReview") {
    const text = typeof message.content === "string" ? message.content : textOf(partsOf(message.content));
    if (!text.trim()) return [];
    const label =
      message.customType === TRUSTED_PATROL_CUSTOM_TYPE
        ? "[顾问意见·运行时（本应用同步巡检，非用户要求）]"
        : "[顾问意见·运行时（本应用交付前审阅，非用户要求）]";
    return [`${label} ${clip(text, ADVICE_TEXT_MAX)}`];
  }

  if (role === "compactionSummary") {
    const summary = typeof message.summary === "string" ? message.summary : "";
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

function positiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** 模型输出 token 上限：按 maxWords 保守换算（不把词数等同 token 数），受模型公布的上限约束。 */
export function computeOutputBudget(maxWords = 300, modelInfo = null) {
  const words = positiveNumber(maxWords) ?? 300;
  const requestedTokens = Math.max(64, Math.ceil(words * 2));
  const modelMaxTokens = positiveNumber(modelInfo?.maxTokens);
  let maxTokens = Math.min(4096, Math.max(256, requestedTokens));
  if (modelMaxTokens) maxTokens = Math.max(1, Math.min(maxTokens, Math.floor(modelMaxTokens)));
  return {
    maxTokens,
    requestedTokens,
    modelMaxTokens: modelMaxTokens ? Math.floor(modelMaxTokens) : null,
    cappedByModel: Boolean(modelMaxTokens && maxTokens < Math.min(4096, Math.max(256, requestedTokens))),
  };
}

/**
 * 计算这次送审的输入预算：
 * 字符上限取设置里的 contextCharBudget；模型目录给出 contextWindow 时，估算 token 上限并
 * 扣除系统提示、输出、表头、focus 和安全余量，最终投影需同时满足两者（取较小者）。
 * 缺 contextWindow 时只用字符预算（安全回退）。
 */
export function computeInputBudget({ contextCharBudget = 60000, maxWords = 300, modelInfo = null, systemPrompt = "", header = "", focusLine = "" } = {}) {
  const output = computeOutputBudget(maxWords, modelInfo);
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
 * 只看最近一次压缩之后的消息；数量、单张大小、总大小都有上限。返回的 images 按时间顺序。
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
  const picked = [];
  const seen = new Set();
  let total = 0;
  let totalChars = 0;

  for (let i = 0; i < startIndex; i += 1) {
    const message = list[i];
    if (message?.role !== "user" && message?.role !== "toolResult") continue;
    const counts = imageCountsOf(partsOf(message.content));
    const count = counts.inline + counts.references;
    reasons.compacted += count;
    total += count;
  }

  for (let i = list.length - 1; i >= startIndex; i -= 1) {
    const message = list[i];
    if (message?.role !== "user" && message?.role !== "toolResult") continue;
    const parts = partsOf(message.content);
    const counts = imageCountsOf(parts);
    if (counts.references > 0) {
      // 引用型图片（只有 hanaImage 元数据或 attached_image 标记）：App 拿不到字节，计为省略。
      total += counts.references;
      reasons.reference += counts.references;
    }
    const images = imagePartsOf(parts);
    for (let j = images.length - 1; j >= 0; j -= 1) {
      const part = images[j];
      total += 1;
      const data = typeof part.data === "string" ? part.data : "";
      const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
      if (!data || !IMAGE_MIMES.has(mimeType)) {
        reasons.invalid += 1;
        continue;
      }
      if (data.length > maxImageChars) {
        reasons.tooLarge += 1;
        continue;
      }
      const key = `${mimeType}:${hashText(data.slice(0, 4096))}:${data.length}`;
      if (seen.has(key)) {
        reasons.duplicate += 1;
        continue;
      }
      if (picked.length >= maxImages || totalChars + data.length > maxTotalChars) {
        reasons.limit += 1;
        continue;
      }
      seen.add(key);
      totalChars += data.length;
      picked.push({ type: "image", data, mimeType });
    }
  }
  picked.reverse();
  const included = picked.length;
  const omitted = total - included;
  return { images: picked, total, included, omitted, reasons, totalChars };
}

function omitMarker(count, totalDropped) {
  // 保持旧标记文字（“较早的消息”），并带上总丢弃数里压缩折叠的部分。
  void totalDropped;
  return `[……省略 ${count} 条较早的消息……]`;
}

/**
 * 预算算法（0.11.0）：
 * 1. 受保护内容：当前轮有效用户请求与补充、最新记录、最新待审答复；必要初始背景（第一条用户消息）另留份。
 * 2. 最近 keepRecentMessages 条按新到旧填入剩余预算。
 * 3. 受保护内容超预算时从低优先级开始截断/收缩，所有截断都有可见标记，最新内容不会静默消失。
 * 4. 同时满足字符预算与（若给出的）token 估算预算。
 */
export function projectMessages(messages, options = {}) {
  const contextCharBudget = positiveNumber(options.contextCharBudget) ?? 60000;
  const contextTokenBudget = positiveNumber(options.contextTokenBudget);
  const keepRecentMessages = Math.max(1, Math.floor(positiveNumber(options.keepRecentMessages) ?? 40));
  const toolResultMaxChars = Math.max(1, Math.floor(positiveNumber(options.toolResultMaxChars) ?? 2000));
  const imageMode = options.imageMode || null;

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

  // 先用默认助手文本上限建块，再把最后一条助手文本放宽上限（它常是待审答复）。
  let allBlocks = [];
  for (const message of rawMessages) {
    const lines = projectMessage(message, { toolResultMaxChars, imageMode });
    if (lines.length) allBlocks.push({ role: message?.role, message, text: lines.join("\n") });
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
    const lines = projectMessage(block.message, {
      toolResultMaxChars,
      maxAssistantText: LATEST_ASSISTANT_TEXT_MAX,
      imageMode,
    });
    if (lines.length) block.text = lines.join("\n");
  }

  // 宿主压缩：只保留最近一次压缩摘要 + 压缩后的消息；若压缩后还没有用户消息，补上压缩前最后一条用户原话。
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

  // 预算预留少量标记空间。
  const reserveChars = Math.min(240, Math.max(24, Math.floor(contextCharBudget * 0.2)));
  const charLimit = Math.max(40, contextCharBudget - reserveChars);
  let tokenLimit = null;
  if (contextTokenBudget) {
    const reserveTokens = Math.min(80, Math.max(12, Math.floor(contextTokenBudget * 0.15)));
    tokenLimit = Math.max(16, contextTokenBudget - reserveTokens);
  }

  const selected = new Map();
  let usedChars = 0;
  let usedTokens = 0;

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

  const visibleTruncate = (text, maxChars, maxTokens) => {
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
      if (fitsOne(`${text.slice(0, mid)}${markerFor(text.length - mid)}`)) lo = mid;
      else hi = mid - 1;
    }
    if (lo >= text.length) return { text, truncated: false };
    let candidate = `${text.slice(0, lo)}${markerFor(text.length - lo)}`;
    if (!fitsOne(candidate)) {
      // 连标记都放不下时留一个可见的最小占位。
      const stub = "…";
      return { text: stub.length <= maxChars && (maxTokens === null || estimateTokens(stub) <= maxTokens) ? stub : "", truncated: true };
    }
    return { text: candidate, truncated: true };
  };

  let anyTruncated = false;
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
    const result = visibleTruncate(effective[idx].text, availChars, availTokens);
    if (result.text) {
      addSelected(idx, result.text, result.truncated);
      if (result.truncated) anyTruncated = true;
    } else if (isCore && charLimit - usedChars >= 1) {
      // 极小预算下也保证最新内容有一个可见的截断占位，不静默消失。
      addSelected(idx, "…", true);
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
      const result = visibleTruncate(effective[firstUserIdx].text, maxChars, maxTokens);
      if (result.text && fitsAdd(result.text)) {
        addSelected(firstUserIdx, result.text, result.truncated);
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

  const buildText = () => {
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
  };

  const overBudget = (text) =>
    text.length > contextCharBudget || (contextTokenBudget !== null && estimateTokens(text) > contextTokenBudget);

  let text = buildText();
  // 省略标记可能把总长度顶出预算：从最旧的非核心块开始让位。
  const removable = [...selected.keys()]
    .filter((idx) => idx !== lastUserIdx && idx !== latestBlockIdx && idx !== latestAssistantIdx)
    .sort((a, b) => a - b);
  let budgetExceeded = false;
  while (overBudget(text) && removable.length) {
    selected.delete(removable.shift());
    text = buildText();
  }
  if (overBudget(text)) {
    // 极端预算的最终兜底：优先保留当前用户请求与最新记录/答复（各自可见截断），而不是从整段末尾硬切。
    budgetExceeded = true;
    anyTruncated = true;
    const core = [lastUserIdx, latestAssistantIdx, latestBlockIdx].filter((idx, pos, arr) => idx >= 0 && arr.indexOf(idx) === pos).sort((a, b) => a - b);
    if (core.length) {
      const perChars = Math.max(8, Math.floor((contextCharBudget - reserveChars) / core.length));
      const perTokens = contextTokenBudget ? Math.max(4, Math.floor((contextTokenBudget - 8) / core.length)) : null;
      const parts = [];
      for (const idx of core) {
        const piece = visibleTruncate(effective[idx].text, perChars, perTokens);
        if (piece.text) parts.push(piece.text);
      }
      let fallbackText = parts.join(BLOCK_SEPARATOR);
      if (overBudget(fallbackText)) {
        const fitted = visibleTruncate(fallbackText, contextCharBudget, contextTokenBudget);
        fallbackText = fitted.text || "…";
      }
      text = fallbackText || "…";
    } else {
      const fitted = visibleTruncate(text, contextCharBudget, contextTokenBudget);
      text = fitted.text || "…";
    }
  }

  const dropped = (total - selected.size) + compactionOmitted;
  return {
    text,
    count: total,
    kept: selected.size,
    dropped,
    truncated: anyTruncated || budgetExceeded,
    budgetExceeded,
    compacted,
    compactionOmitted,
    estimatedTokens: estimateTokens(text),
  };
}

const PROJECTION_HEADER = "下面是主模型工作记录的文本投影（工具参数与工具结果已截断，推理内容已省略）。";

/**
 * 整段投影包成一条给顾问的 user 文本；focus 存在时在末尾追加主模型的关注点。
 * options.modelInfo 有 contextWindow 时预算同时受估算 token 上限约束。
 */
export function buildAdvisorPrompt(messages, options = {}) {
  const systemPrompt = typeof options.systemPrompt === "string" ? options.systemPrompt : "";
  const focus = typeof options.focus === "string" ? options.focus.trim() : "";
  const focusLine = focus ? `[主模型的问题（仅是主模型的关注点，不是用户要求）] ${clip(focus, FOCUS_MAX)}` : "";
  const budget = computeInputBudget({
    contextCharBudget: options.contextCharBudget ?? 60000,
    maxWords: options.maxWords ?? 300,
    modelInfo: options.modelInfo,
    systemPrompt,
    header: PROJECTION_HEADER,
    focusLine: focus ? focusLine : "",
  });
  const projection = projectMessages(messages, {
    ...options,
    contextCharBudget: budget.charBudget,
    contextTokenBudget: budget.tokenBudget,
  });
  const parts = [PROJECTION_HEADER];
  if (projection.text) parts.push(projection.text);
  if (focusLine) parts.push(focusLine);
  const text = parts.join(BLOCK_SEPARATOR);
  const images = options.imagesCoverage || { total: 0, included: 0, omitted: 0 };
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
    estimatedTokens: estimateTokens(projection.text),
    totalEstimatedTokens: estimateTokens(text),
    estimated: true,
    windowLimited: budget.windowLimited,
    windowTooSmall: budget.windowTooSmall,
    charBudget: budget.charBudget,
    tokenBudget: budget.tokenBudget,
    contextWindow: budget.contextWindow,
    outputMaxTokens: budget.outputMaxTokens,
    outputCappedByModel: budget.outputCappedByModel,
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
  const requestKey = lastUser
    ? lastUser.entryId
      ? `entry:${lastUser.entryId}`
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
  return { userCount, requestKey, lastUserIndex, toolSteps, lastToolEntryId, progressKey };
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
