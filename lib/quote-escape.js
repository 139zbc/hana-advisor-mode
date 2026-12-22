// 引用正文转义：来源正文里的伪造转录标签与闭合标签换成全角定界符，
// 正文无法冒充本应用生成的来源标识。
// 默认策略 QUOTE_ESCAPE_POLICY = "escape-reserved-tags"：
// - 只转义可能被读成转录标记的方括号标签（保留词开头、闭合形式、图片/省略标记）和保留的尖括号/特殊 token；
// - 普通正文（代码下标、Markdown 链接、普通 HTML）原样保留；
// - 定界符 1:1 替换成全角字符，不改变长度与预算；重复调用结果不变（幂等）。

export const QUOTE_ESCAPE_POLICY = "escape-reserved-tags";

// 投影里由本应用生成的方括号标签开头，以及宿主/图片占位标签。
const RESERVED_BRACKET_PREFIXES = [
  "用户",
  "助手",
  "工具结果",
  "工具错误",
  "系统",
  "顾问",
  "宿主",
  "主模型",
  "当前调用上下文",
  "图片",
  "attached_image",
  "……省略",
  "…预算不足",
  "会话",
];

// 尖括号标签里属于角色/顾问包裹的词。闭合标签 </…> 一律转义。
const RESERVED_ANGLE_TAG_NAMES = new Set([
  "user", "assistant", "system", "tool", "toolresult", "tool_result", "tool-result",
  "toolcall", "tool_call", "tool-call", "prompt", "instruction", "instructions",
  "advisor", "adviser", "advice", "review", "patrol", "delivery", "message",
  "messages", "context", "source", "document", "user_message", "system_message",
  "用户", "助手", "系统", "工具", "工具结果", "工具错误", "顾问", "顾问建议", "顾问意见",
  "宿主", "主模型", "上下文",
]);

const BRACKET_TOKEN = /\[[^\[\]\n]{0,160}\]/g;
const UNCLOSED_BRACKET = new RegExp(
  `\\[(?=\\s*(?:[/／]\\s*)?(?:${RESERVED_BRACKET_PREFIXES.map(escapeRegExp).join("|")}|顾问建议|顾问意见))`,
  "g",
);
// 尖括号标签的最大扫描窗口：遇到 '<' 只在下一个最多 MAX_TAG_CHARS 字符内找 '>'，
// 找不到或中途又遇到 '<' 就只按未闭合处理，保证整体是线性扫描（无回溯）。
const MAX_TAG_CHARS = 256;
const MAX_TAG_NAME_CHARS = 64;

const FULLWIDTH = { "[": "［", "]": "］", "<": "＜", ">": "＞" };

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function fullwidthDelimiters(token) {
  return token.replace(/[\[\]<>]/g, (ch) => FULLWIDTH[ch]);
}

function isReservedBracketToken(token) {
  const content = token.slice(1, -1).trim();
  if (!content) return false;
  if (/^[/／]/.test(content)) return true;
  if (content.includes("顾问建议") || content.includes("顾问意见")) return true;
  return RESERVED_BRACKET_PREFIXES.some((prefix) => content.startsWith(prefix));
}

function isNameStartCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 0x4e00 && code <= 0x9fff);
}

function isNameContCode(code) {
  return isNameStartCode(code) || (code >= 48 && code <= 57) || code === 58 || code === 95 || code === 45;
}

function isHorizontalSpace(ch) {
  return ch === " " || ch === "\t";
}

function isWhitespaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** 从 from 开始往后找 '>'，上限到 limit；中途遇到 '<' 表示标签不闭合，返回 -1。 */
function findTagClose(text, from, limit) {
  for (let p = from; p < limit; p += 1) {
    const code = text.charCodeAt(p);
    if (code === 62) return p;
    if (code === 60) return -1;
  }
  return -1;
}

/**
 * 解析从 i（指向 '<'）开始的标签，限定在 MAX_TAG_CHARS 的窗口内；不是标签返回 null。
 * 允许空白变体：</ system >、<user\t>、<system/ >、< user >、<|im_start|> 等。
 */
function parseAngleToken(text, i) {
  const limit = Math.min(text.length, i + MAX_TAG_CHARS);
  let p = i + 1;
  while (p < limit && isHorizontalSpace(text[p])) p += 1;
  const closing = text[p] === "/";
  if (closing) p += 1;
  while (p < limit && isHorizontalSpace(text[p])) p += 1;
  if (p >= limit) return null;
  // 特殊 token：<|…|> 与全角竖线变体。
  if (text[p] === "|" || text[p] === "｜") {
    const close = findTagClose(text, p, limit);
    if (close === -1) return null;
    const tail = text[close - 1];
    if (tail !== "|" && tail !== "｜") return null;
    return { end: close, closing, name: "", special: true };
  }
  if (!isNameStartCode(text.charCodeAt(p))) return null;
  const nameStart = p;
  p += 1;
  while (p < limit && p - nameStart < MAX_TAG_NAME_CHARS && isNameContCode(text.charCodeAt(p))) p += 1;
  const name = text.slice(nameStart, p);
  const close = findTagClose(text, p, limit);
  if (close === -1) return null;
  const remainder = text.slice(p, close);
  // 属性部分必须以空白开头或直接结束（含自闭合的 '/' 或 '/' 后带空白）；否则不是标签。
  if (remainder && !/^[ \t\n\r]/.test(remainder) && !/^[ \t]*\/[ \t]*$/.test(remainder)) return null;
  return { end: close, closing, name, special: false };
}

/**
 * 未闭合 '<' 之后是否紧跟（或隔着空白/斜杠）保留的角色名或特殊 token 开头。
 * 空白不做固定窗口截断（线性预扫描跳过）：每个 '<' 后面的空白区间互不重叠（区间内不会再出现 '<'），
 * 整体仍是 O(n)；避免超过 MAX_TAG_CHARS 的长空白把 system/user 等保留角色名漏掉。
 * 后面的名字扫描仍限制在 MAX_TAG_NAME_CHARS 内。
 */
function startsReservedTag(text, openIndex) {
  const len = text.length;
  let p = openIndex + 1;
  while (p < len && isWhitespaceCode(text.charCodeAt(p))) p += 1;
  if (text[p] === "/" || text[p] === "／") p += 1;
  while (p < len && isWhitespaceCode(text.charCodeAt(p))) p += 1;
  if (text[p] === "|" || text[p] === "｜") return true;
  if (p >= len || !isNameStartCode(text.charCodeAt(p))) return false;
  let q = p + 1;
  while (q < len && q - p < MAX_TAG_NAME_CHARS && isNameContCode(text.charCodeAt(q))) q += 1;
  return RESERVED_ANGLE_TAG_NAMES.has(text.slice(p, q).toLowerCase());
}

/** 尖括号部分：单次线性扫描，遇 '<' 解析限定窗口内的标签，1:1 替换定界符。 */
function escapeAngleTags(text) {
  const len = text.length;
  let out = "";
  let cursor = 0;
  let index = text.indexOf("<");
  while (index !== -1) {
    const token = parseAngleToken(text, index);
    if (token) {
      const shouldEscape = token.closing || token.special || RESERVED_ANGLE_TAG_NAMES.has(token.name.toLowerCase());
      if (shouldEscape) {
        out += text.slice(cursor, index) + fullwidthDelimiters(text.slice(index, token.end + 1));
        cursor = token.end + 1;
        index = text.indexOf("<", cursor);
        continue;
      }
      index = text.indexOf("<", index + 1);
      continue;
    }
    // 未闭合或不是合法标签：只把保留角色/特殊 token 开头的 '<' 转成全角，防伪造。
    if (startsReservedTag(text, index)) {
      out += text.slice(cursor, index) + "＜";
      cursor = index + 1;
    }
    index = text.indexOf("<", index + 1);
  }
  if (cursor === 0) return text;
  return out + text.slice(cursor);
}

/**
 * 来源正文转义：可能被当成转录标签的片段换成全角定界符，其他内容原样保留。
 * 幂等：转义后的全角定界符不会再被匹配。
 */
export function escapeQuotedText(text) {
  const value = String(text ?? "");
  if (!value) return value;
  const withBrackets = value
    .replace(BRACKET_TOKEN, (token) => (isReservedBracketToken(token) ? fullwidthDelimiters(token) : token))
    .replace(UNCLOSED_BRACKET, "［");
  return escapeAngleTags(withBrackets);
}

/**
 * 单行内联字段（focus、工具调用上下文）：折叠换行与行分隔符，再按来源正文转义，
 * 避免伪造值另起一行跑出字段范围。
 */
export function escapeInlineText(text) {
  const flat = String(text ?? "").replace(/\r\n|[\r\n\u2028\u2029]+/g, " ").trim();
  return escapeQuotedText(flat);
}

/**
 * 标签内字段（工具名等）：折叠换行并替换所有方括号/尖括号，
 * 保证不会提前闭合外面的标签或另起一个标签。
 */
export function escapeLabelText(text) {
  const flat = String(text ?? "").replace(/\r\n|[\r\n\u2028\u2029]+/g, " ").trim();
  return flat.replace(/[\[\]<>]/g, (ch) => FULLWIDTH[ch]);
}
