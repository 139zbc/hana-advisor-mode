// 会话记录 → 顾问输入：线性化、文本投影、字符预算。
// 这里全部是纯函数，不依赖 SDK，方便单测。

const TOOL_ARG_MAX = 300;
const ASSISTANT_TEXT_MAX = 4000;
const FOCUS_MAX = 1000;
const BLOCK_SEPARATOR = "\n\n";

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

/**
 * 从 leafId 沿 parentId 回溯再反转，得到当前分支的线性消息序列。
 * 只保留 type === "message" 的节点：system 节点的 toolsAdded 极大，
 * custom / custom_message 不属于主模型的对话记录。
 * leafId 缺失时退回文件顺序。
 */
export function linearizeEntries(entries, leafId) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map();
  for (const entry of list) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }

  let chain;
  if (typeof leafId === "string" && byId.has(leafId)) {
    chain = [];
    const seen = new Set();
    let cursor = byId.get(leafId);
    while (cursor && typeof cursor.id === "string" && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) : undefined;
    }
    chain.reverse();
  } else {
    chain = list.slice();
  }

  return chain
    .filter((entry) => entry?.type === "message" && entry.message && typeof entry.message === "object")
    .map((entry) => entry.message);
}

/** 线性消息序列里 role === "user" 的条数。custom 消息和工具结果都不算。 */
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
export function projectMessage(message, { toolResultMaxChars = 2000 } = {}) {
  const role = message?.role;
  const parts = partsOf(message?.content);

  if (role === "user") {
    let body = textOf(parts);
    const images = parts.filter((part) => part.type === "image").length;
    if (images) body = `${body}${body ? "\n" : ""}[图片 ×${images}]`;
    return body.trim() ? [`[用户] ${body}`] : [];
  }

  if (role === "assistant") {
    const lines = [];
    for (const part of parts) {
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        lines.push(`[助手] ${clip(part.text, ASSISTANT_TEXT_MAX)}`);
      } else if (part.type === "toolCall") {
        lines.push(`[助手→工具] ${part.name || "?"} ${clip(safeJson(part.arguments), TOOL_ARG_MAX)}`);
      }
    }
    return lines;
  }

  if (role === "toolResult") {
    const name = message.toolName || "?";
    let body = textOf(parts);
    if (!body.trim() && parts.some((part) => part.type === "image")) body = "[图片]";
    if (!body.trim()) return [];
    const label = message.isError ? `[工具错误 ${name}]` : `[工具结果 ${name}]`;
    return [`${label} ${clip(body, toolResultMaxChars)}`];
  }

  // user / assistant / toolResult 之外的角色（custom、compactionSummary 等）不进顾问输入。
  return [];
}

/**
 * 预算算法：
 * 1. 永远保留第一条 user 消息（原始需求）。
 * 2. 保留最近 keepRecentMessages 条。
 * 3. 仍超预算时，从第一条 user 之后由旧到新丢，直到达标。
 */
export function projectMessages(messages, options = {}) {
  const contextCharBudget = options.contextCharBudget ?? 60000;
  const keepRecentMessages = options.keepRecentMessages ?? 40;
  const toolResultMaxChars = options.toolResultMaxChars ?? 2000;

  const blocks = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const lines = projectMessage(message, { toolResultMaxChars });
    if (lines.length) blocks.push({ role: message?.role, text: lines.join("\n") });
  }

  const total = blocks.length;
  if (!total) return { text: "", count: 0, kept: 0, dropped: 0 };

  const firstUser = blocks.findIndex((block) => block.role === "user");
  const recentStart = Math.max(0, total - Math.max(1, keepRecentMessages));
  const keep = blocks.map((_, index) => index >= recentStart || index === firstUser);

  let size = blocks.reduce((sum, block, index) => sum + (keep[index] ? block.text.length + BLOCK_SEPARATOR.length : 0), 0);
  if (size > contextCharBudget) {
    for (let index = 0; index < total && size > contextCharBudget; index += 1) {
      if (index === firstUser || !keep[index]) continue;
      keep[index] = false;
      size -= blocks[index].text.length + BLOCK_SEPARATOR.length;
    }
  }

  const out = [];
  let omitted = 0;
  for (let index = 0; index < total; index += 1) {
    if (keep[index]) {
      if (omitted) {
        out.push(`[……省略 ${omitted} 条较早的消息……]`);
        omitted = 0;
      }
      out.push(blocks[index].text);
    } else {
      omitted += 1;
    }
  }
  if (omitted) out.push(`[……省略 ${omitted} 条较早的消息……]`);

  let text = out.join(BLOCK_SEPARATOR);
  if (text.length > contextCharBudget) {
    // 只剩第一条 user 且它本身就超预算时的兜底。
    text = `${text.slice(0, Math.max(0, contextCharBudget - 24))}\n[…预算不足，已截断]`;
  }

  const kept = keep.filter(Boolean).length;
  return { text, count: total, kept, dropped: total - kept };
}

const PROJECTION_HEADER = "下面是主模型工作记录的文本投影（工具参数与工具结果已截断，推理内容已省略）。";

/** 整段投影包成一条给顾问的 user 文本；focus 存在时在末尾追加主模型的问题。 */
export function buildAdvisorPrompt(messages, options = {}) {
  const projection = projectMessages(messages, options);
  const focus = typeof options.focus === "string" ? options.focus.trim() : "";
  const parts = [PROJECTION_HEADER];
  if (projection.text) parts.push(projection.text);
  if (focus) parts.push(`[主模型的问题] ${clip(focus, FOCUS_MAX)}`);
  return { ...projection, text: parts.join(BLOCK_SEPARATOR) };
}
