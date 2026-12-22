// 文本截断工具（纯函数，不依赖 SDK）。

/**
 * 截断到最多 max 个 UTF-16 码元；切点落在代理对中间时退 1 位，避免产生孤立高位代理。
 * 长度不超过 max 时原样返回。
 */
export function safeSlice(text, max) {
  const value = String(text ?? "");
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  if (value.length <= limit) return value;
  let cut = limit;
  const last = value.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return value.slice(0, cut);
}
