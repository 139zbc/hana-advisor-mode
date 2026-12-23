// 顾问读取图片最小验证：独立诊断工具 advisor_image_probe。
// 不调用模型、不把图片接入常规顾问输入、不保存或返回图片字节/路径；
// 只读取当前会话压缩后最近一张可信 hanaImage 引用的安全元数据，并核对资源读取结果。
import crypto from "node:crypto";

import { IMAGE_MIMES, linearizeEntries, normalizeImageMime, partsOf } from "./context.js";

export const IMAGE_PROBE_TOOL_NAME = "advisor_image_probe";
/** 诊断只读取不超过 512 KiB 的压缩图，避免把单张图片拉成 1 MiB 级 IPC。 */
export const IMAGE_PROBE_MAX_BYTES = 512 * 1024;

export const IMAGE_PROBE_DESCRIPTION = [
  "仅用于诊断当前会话最近一张压缩后图片能否通过正式资源接口读取；不接受任何参数。",
  "只读取当前会话（宿主盖章的会话上下文）最近一条压缩后的可信图片引用元数据，并向宿主资源接口核对字节大小、图片类型与内容哈希。",
  "不调用顾问或其他模型，不返回图片字节、文件路径或调用令牌；结果只含安全元数据与独立诊断原因。",
  "仅在用户明确要求诊断当前会话图片读取时调用，不要自动调用；该工具与顾问咨询、成本和用量统计无关，读成功也不代表顾问或模型看到了图片。",
  "子代理与 workflow 子会话不使用顾问模式：子代理调用会在执行入口被拒绝，不读取任何资源。",
].join("\n");

const FILE_ID_PATTERN = /^sf_[A-Za-z0-9_-]+$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeId(value, maxLength = 256) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value;
}

function safeEntryId(value) {
  const id = safeId(value);
  return id === undefined ? null : id;
}

/**
 * 从当前分支线性化后的消息里选最近一条压缩后的可信 hanaImage 引用。
 * 只认 role=user + source=user 或多工具结果 toolResult + source=tool 的文本部件 hanaImage；
 * 正文里的 [attached_image: …] 标记或伪造 JSON 只是文本，不算图片引用。
 * 返回 { ok:true, candidate } 或 { ok:false, reason }。
 */
export function selectLatestImageCandidate(messages, { maxBytes = IMAGE_PROBE_MAX_BYTES } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  let compactionIndex = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "compactionSummary") {
      compactionIndex = i;
      break;
    }
  }

  let compactedSeen = false;
  for (let i = 0; i < compactionIndex; i += 1) {
    const message = list[i];
    if (message?.role !== "user" && message?.role !== "toolResult") continue;
    for (const part of partsOf(message.content)) {
      if (part?.type === "text" && isPlainObject(part.hanaImage)) {
        compactedSeen = true;
        break;
      }
    }
    if (compactedSeen) break;
  }

  let latest = null;
  let untrustedSeen = false;
  for (let i = compactionIndex + 1; i < list.length; i += 1) {
    const message = list[i];
    if (!message || typeof message !== "object") continue;
    const parts = partsOf(message.content);
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      if (!part || part.type !== "text" || !isPlainObject(part.hanaImage)) continue;
      const meta = part.hanaImage;
      const trustedPair =
        (message.role === "user" && meta.source === "user") ||
        (message.role === "toolResult" && meta.source === "tool");
      if (!trustedPair) {
        untrustedSeen = true;
        continue;
      }
      latest = {
        meta,
        role: message.role,
        entryId: message.entryId ?? null,
        partIndex,
        messageIndex: i,
      };
    }
  }

  if (!latest) {
    if (untrustedSeen) return { ok: false, reason: "untrusted-source" };
    if (compactedSeen) return { ok: false, reason: "compacted" };
    return { ok: false, reason: "no-image" };
  }

  const meta = latest.meta;
  const locationCandidate = () => {
    const candidate = {
      role: latest.role,
      entryId: latest.entryId,
      partIndex: latest.partIndex,
      messageIndex: latest.messageIndex,
    };
    if (typeof meta.occurrenceId === "string") candidate.occurrenceId = meta.occurrenceId;
    if (typeof meta.fileId === "string") candidate.fileId = meta.fileId;
    if (typeof meta.assetRevisionId === "string") candidate.assetRevisionId = meta.assetRevisionId;
    if (typeof meta.source === "string") candidate.source = meta.source;
    if (typeof meta.mimeType === "string") candidate.mimeType = normalizeImageMime(meta.mimeType);
    if (Number.isSafeInteger(meta.encodedBytes)) candidate.encodedBytes = meta.encodedBytes;
    return candidate;
  };
  const failed = (reason) => ({ ok: false, reason, candidate: locationCandidate() });
  if (meta.version !== 1) return failed("unsupported-version");
  if (typeof meta.occurrenceId !== "string" || !meta.occurrenceId.trim()) {
    return failed("invalid-occurrence-id");
  }
  if (typeof meta.fileId !== "string" || !FILE_ID_PATTERN.test(meta.fileId)) {
    return failed("invalid-file-id");
  }
  if (typeof meta.assetRevisionId !== "string" || !SHA256_PATTERN.test(meta.assetRevisionId)) {
    return failed("invalid-asset-revision");
  }
  const mimeType = normalizeImageMime(meta.mimeType);
  if (typeof meta.mimeType !== "string" || !IMAGE_MIMES.includes(mimeType)) {
    return failed("unsupported-mime");
  }
  if (!Number.isSafeInteger(meta.encodedBytes) || meta.encodedBytes <= 0) {
    return failed("invalid-size");
  }
  if (meta.encodedBytes > maxBytes) {
    return failed("too-large");
  }

  return {
    ok: true,
    candidate: {
      fileId: meta.fileId,
      occurrenceId: meta.occurrenceId,
      assetRevisionId: meta.assetRevisionId,
      mimeType,
      encodedBytes: meta.encodedBytes,
      source: meta.source,
      role: latest.role,
      entryId: latest.entryId,
      partIndex: latest.partIndex,
      messageIndex: latest.messageIndex,
    },
  };
}

/** 把资源读回的 content 限定为 Buffer / Uint8Array / 严格 Buffer JSON；其他形状与 base64 猜测一律拒绝。 */
export function decodeResourceBytes(content, maxBytes = IMAGE_PROBE_MAX_BYTES) {
  if (Buffer.isBuffer(content)) {
    if (content.length > maxBytes) return { ok: false, reason: "too-large" };
    return { ok: true, bytes: content };
  }
  if (content instanceof Uint8Array) {
    if (content.byteLength > maxBytes) return { ok: false, reason: "too-large" };
    return { ok: true, bytes: Buffer.from(content.buffer, content.byteOffset, content.byteLength) };
  }
  if (!isPlainObject(content)) return { ok: false, reason: "invalid-content" };
  if (content.type === "Buffer" && Array.isArray(content.data)) {
    if (content.data.length > maxBytes) return { ok: false, reason: "too-large" };
    for (const value of content.data) {
      if (!Number.isInteger(value) || value < 0 || value > 255) {
        return { ok: false, reason: "invalid-content" };
      }
    }
    return { ok: true, bytes: Buffer.from(content.data) };
  }
  return { ok: false, reason: "invalid-content" };
}

/** 只看图片容器魔数，不解析像素；与宿主记录的 mimeType 必须一致。 */
export function sniffImageMime(bytes) {
  if (!bytes || typeof bytes.length !== "number") return null;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const head = bytes.subarray(0, 6).toString("latin1");
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12) {
    const riff = bytes.subarray(0, 4).toString("latin1");
    const webp = bytes.subarray(8, 12).toString("latin1");
    if (riff === "RIFF" && webp === "WEBP") return "image/webp";
  }
  return null;
}

/** 稳定序列化用于内部哈希：对象键排序，忽略 undefined，不向输出暴露正文。 */
function canonicalJson(value, seen = new Set()) {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return JSON.stringify(value);
  if (kind === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (kind === "bigint") return JSON.stringify(String(value));
  if (kind !== "object") return "null";
  if (seen.has(value)) return "\"[Circular]\"";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item, seen))).join(",")}]`;
    }
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined && typeof value[key] !== "function" && typeof value[key] !== "symbol")
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`).join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * 用于比较的严格快照指纹：形状摘要 + 父链有序 id/parentId/type + 有效 messages 内容 SHA256。
 * 只返回哈希/结构摘要，不把正文写进结果或日志；同形但改正文/metadata/parentId 也会被检测。
 */
function branchFingerprint(entries, leafId, messages, chain) {
  let lastUserEntryId = null;
  let lastMessageEntryId = null;
  let userCount = 0;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (typeof message.entryId === "string") lastMessageEntryId = message.entryId;
    if (message.role === "user") {
      userCount += 1;
      lastUserEntryId = typeof message.entryId === "string" ? message.entryId : null;
    }
  }
  let lastEntryId = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (typeof entries[i]?.id === "string") {
      lastEntryId = entries[i].id;
      break;
    }
  }
  const chainShape = (Array.isArray(chain) ? chain : []).map((entry) => [
    entry.id,
    entry.parentId ?? null,
    typeof entry.type === "string" ? entry.type : null,
  ]);
  const messagesDigest = crypto.createHash("sha256").update(canonicalJson(messages)).digest("hex");
  return JSON.stringify([
    [entries.length, leafId, lastEntryId, lastMessageEntryId, lastUserEntryId, userCount],
    chainShape,
    messagesDigest,
  ]);
}

/**
 * 严格定位当前分支：必须给出稳定非空 leafId、id 唯一、父链完整无环。
 * 任一条件不满足直接 branch-unconfirmed，绝不退回全量条目或 linearizeEntries 的文件顺序 fallback。
 * 验证通过后才调用共用 linearizeEntries（不修改共用函数），此时它必然走 leaf 父链。
 */
export function strictBranchSnapshot(entries, leafId) {
  if (typeof leafId !== "string" || !leafId.trim() || leafId.trim() !== leafId) {
    return { ok: false, reason: "branch-unconfirmed" };
  }
  if (!Array.isArray(entries)) return { ok: false, reason: "branch-unconfirmed" };
  const byId = new Map();
  for (const entry of entries) {
    if (!isPlainObject(entry)) return { ok: false, reason: "branch-unconfirmed" };
    if (typeof entry.id !== "string" || !entry.id.trim() || entry.id.trim() !== entry.id) {
      return { ok: false, reason: "branch-unconfirmed" };
    }
    if (byId.has(entry.id)) return { ok: false, reason: "branch-unconfirmed" };
    byId.set(entry.id, entry);
  }
  if (!byId.has(leafId)) return { ok: false, reason: "branch-unconfirmed" };
  const chain = [];
  const visited = new Set();
  let cursor = byId.get(leafId);
  while (cursor) {
    if (visited.has(cursor.id)) return { ok: false, reason: "branch-unconfirmed" };
    visited.add(cursor.id);
    chain.push(cursor);
    const parentId = cursor.parentId;
    if (parentId === undefined || parentId === null) break;
    if (typeof parentId !== "string" || !byId.has(parentId)) {
      return { ok: false, reason: "branch-unconfirmed" };
    }
    cursor = byId.get(parentId);
  }
  chain.reverse();
  const messages = linearizeEntries(entries, leafId);
  return {
    ok: true,
    leafId,
    entries,
    messages,
    fingerprint: branchFingerprint(entries, leafId, messages, chain),
  };
}

function classifyResourceError(error, fallback) {
  const code = typeof error?.code === "string" ? error.code : "";
  const status = Number(error?.status);
  const message = typeof error?.message === "string" ? error.message : "";
  if (code === "app_resource_call_token_invalid" || /call token is invalid or expired/i.test(message)) {
    return "call-token-invalid";
  }
  if (
    code === "APP_CAPABILITY_DENIED" || code === "resource_access_denied" || code === "capability_denied" ||
    status === 403 || /not permitted|not authorized|not granted/i.test(message)
  ) {
    return "resource-denied";
  }
  if (
    code === "resource_not_found" || code === "resource_expired" || code === "ENOENT" || code === "ENOTDIR" ||
    status === 404 || status === 410
  ) {
    return "resource-not-found";
  }
  if (code === "resource_not_file" || status === 409) return "resource-not-file";
  return fallback;
}

function probeResult(ok, reason, info = {}) {
  if (ok) {
    return {
      content: [{ type: "text", text: `图片读取诊断：通过（${info.mimeType}，${info.bytes} 字节，哈希一致）。` }],
      details: {
        success: true,
        status: "success",
        readable: true,
        mimeType: info.mimeType,
        bytes: info.bytes,
        hashMatched: true,
        entryId: info.entryId ?? null,
        occurrenceId: info.occurrenceId ?? null,
        assetRevisionId: info.assetRevisionId,
        fileId: info.fileId,
      },
    };
  }
  const details = {
    success: false,
    status: "rejected",
    readable: false,
    hashMatched: false,
    reason,
  };
  if (info.entryId !== undefined) details.entryId = info.entryId;
  if (info.occurrenceId !== undefined) details.occurrenceId = info.occurrenceId;
  return {
    content: [{ type: "text", text: `图片读取诊断：未通过（${reason}）。` }],
    details,
  };
}

/** 守卫类失败：不能继续发顾问模型请求；其余失败只影响附图，仍可文字咨询。 */
const FATAL_GUARD_REASONS = new Set([
  "config-unconfirmed",
  "config-changed",
  "session-mismatch",
  "session-off",
  "mode-off",
  "mode-not-ondemand",
  "session-changed",
  "session-entries-failed",
  "branch-unconfirmed",
  "call-token-invalid",
]);

function failedRead(reason, candidate = null) {
  const result = { ok: false, reason, fatal: FATAL_GUARD_REASONS.has(reason) };
  if (candidate) result.candidate = candidate;
  return result;
}

/**
 * 共用的严格图片读取核心：诊断工具与按需顾问的附图解析都走这里。
 * 成功时返回内部候选项与已校验字节（调用方不得把字节写进结果/存储/日志）；
 * 失败返回固定 reason 与 fatal 标记，不重试、不回退裸 fs，不泄露路径/原始错误/令牌/base64。
 */
export async function readLatestTrustedImage({
  sdk,
  sessionId,
  sessionPath = null,
  callToken,
  control,
  validateConfig,
  confirmConfig,
  turnOf = () => null,
  onConfigConfirmed = null,
  maxBytes = IMAGE_PROBE_MAX_BYTES,
  ticket: suppliedTicket = null,
  expectedFingerprint = null,
  baselineBranch = null,
  meter = null,
} = {}) {
  let touchedResources = false;
  const failRead = (reason, candidate = null) => {
    const result = failedRead(reason, candidate);
    result.touchedResources = touchedResources;
    return result;
  };
  if (typeof callToken !== "string" || !callToken.trim()) return failRead("missing-call-token");
  const suppliedId = sessionId;
  if (
    typeof suppliedId !== "string" || !suppliedId.startsWith("sess_") ||
    suppliedId.trim() !== suppliedId || suppliedId.length > 256 || /[\\/]/.test(suppliedId)
  ) {
    return failRead("missing-session");
  }
  const sessionPathValue = typeof sessionPath === "string" && sessionPath ? sessionPath : null;
  if (typeof sdk?.sessions?.entries !== "function") return failRead("session-entries-failed");
  if (typeof sdk?.resources?.stat !== "function" || typeof sdk?.resources?.read !== "function") {
    return failRead("resources-unavailable");
  }
  if (!control || typeof control.ticket !== "function") return failRead("config-unconfirmed");

  const ticket = typeof suppliedTicket === "number" ? suppliedTicket : control.ticket();
  let cfg = null;
  try {
    cfg = await confirmConfig({ sessionId: suppliedId, sessionPath: sessionPathValue }, ticket);
  } catch {
    cfg = null;
  }
  if (!cfg || !validateConfig(cfg)) return failRead("config-unconfirmed");
  if (onConfigConfirmed) {
    try {
      onConfigConfirmed(cfg);
    } catch {
      // 对账失败不影响本次诊断的安全判定。
    }
  }
  const recordId = cfg?.control?.record?.id;
  if (recordId !== suppliedId) return failRead("session-mismatch");
  if (cfg.sessionAdvisor === "off") return failRead("session-off");
  if (cfg.mode !== "ondemand") {
    return failRead(cfg.mode === "off" ? "mode-off" : "mode-not-ondemand");
  }

  let turnBefore = null;
  try {
    turnBefore = turnOf(cfg);
  } catch {
    turnBefore = null;
  }
  const sessionGuard = () => {
    if (!validateConfig(cfg)) return "config-changed";
    if (cfg?.control?.record?.generation !== cfg?.control?.generation) return "config-changed";
    let turnNow = null;
    try {
      turnNow = turnOf(cfg);
    } catch {
      return "session-changed";
    }
    if (turnNow !== turnBefore) return "session-changed";
    return null;
  };

  let beforeBranch;
  let beforeFingerprint;
  if (baselineBranch && typeof baselineBranch.fingerprint === "string" && Array.isArray(baselineBranch.messages)) {
    // 调用方已持有同一分支的严格快照：直接复用，省掉一次全量 entries 读取与整树哈希。
    beforeBranch = { ok: true, messages: baselineBranch.messages };
    beforeFingerprint = baselineBranch.fingerprint;
  } else {
    let before;
    try {
      meter?.hit("sessions.entries");
      before = await sdk.sessions.entries({ sessionId: recordId, scope: "all" });
    } catch {
      return failRead("session-entries-failed");
    }
    if (!isPlainObject(before) || !Array.isArray(before.entries) || before.sessionId !== recordId) {
      return failRead("session-entries-failed");
    }
    beforeBranch = strictBranchSnapshot(before.entries, before.leafId);
    if (!beforeBranch.ok) return failRead(beforeBranch.reason);
    beforeFingerprint = beforeBranch.fingerprint;
  }
  // 调用方（按需顾问）用入口 read 的严格分支快照作基线：二次 read 必须完全同份分支。
  if (typeof expectedFingerprint === "string" && beforeFingerprint !== expectedFingerprint) {
    return failRead("session-changed");
  }
  const selected = selectLatestImageCandidate(beforeBranch.messages, { maxBytes });
  if (!selected.ok) return failRead(selected.reason);
  const candidate = selected.candidate;

  let guardReason = sessionGuard();
  if (guardReason) return failRead(guardReason, candidate);

  const ref = { kind: "session-file", fileId: candidate.fileId, sessionId: suppliedId };

  touchedResources = true;
  let stat;
  try {
    stat = await sdk.resources.stat(ref);
  } catch (error) {
    return failRead(classifyResourceError(error, "resource-stat-failed"), candidate);
  }
  guardReason = sessionGuard();
  if (guardReason) return failRead(guardReason, candidate);
  if (!isPlainObject(stat)) return failRead("invalid-stat", candidate);
  if (stat.exists === false) return failRead("resource-not-found", candidate);
  if (stat.exists !== true) return failRead("invalid-stat", candidate);
  if (stat.isDirectory === true) return failRead("resource-not-file", candidate);
  if (stat.isDirectory !== false) return failRead("invalid-stat", candidate);
  if (!isPlainObject(stat.version)) return failRead("invalid-stat", candidate);
  const statSize = stat.version.size;
  if (!Number.isSafeInteger(statSize) || statSize <= 0) return failRead("invalid-stat", candidate);
  if (statSize > maxBytes) return failRead("too-large", candidate);
  if (statSize !== candidate.encodedBytes) return failRead("size-mismatch", candidate);

  guardReason = sessionGuard();
  if (guardReason) return failRead(guardReason, candidate);

  let read;
  try {
    read = await sdk.resources.read(ref);
  } catch (error) {
    return failRead(classifyResourceError(error, "resource-read-failed"), candidate);
  }
  guardReason = sessionGuard();
  if (guardReason) return failRead(guardReason, candidate);
  if (!isPlainObject(read)) return failRead("invalid-read-result", candidate);
  if (isPlainObject(read.version) && read.version.size !== undefined && read.version.size !== null) {
    const readSize = read.version.size;
    if (!Number.isSafeInteger(readSize) || readSize <= 0) return failRead("invalid-read-result", candidate);
    if (readSize > maxBytes) return failRead("too-large", candidate);
    if (readSize !== candidate.encodedBytes) return failRead("size-mismatch", candidate);
  }

  // 最后再向设置/会话控制确认一次：读取期间的外部设置变更或会话控制变更不得被成功结果掩盖。
  let finalCfg = null;
  try {
    finalCfg = await confirmConfig({ sessionId: suppliedId, sessionPath: sessionPathValue }, ticket);
  } catch {
    finalCfg = null;
  }
  if (!finalCfg || !validateConfig(cfg) || !validateConfig(finalCfg)) {
    return failRead("config-changed", candidate);
  }
  // 最后一个 await：再复核当前分支。之后只做同步校验/比较，不再等待外部调用。
  let after;
  try {
    meter?.hit("sessions.entries");
    after = await sdk.sessions.entries({ sessionId: recordId, scope: "all" });
  } catch {
    return failRead("session-changed", candidate);
  }
  if (!isPlainObject(after) || !Array.isArray(after.entries) || after.sessionId !== recordId) {
    return failRead("session-changed", candidate);
  }
  const afterBranch = strictBranchSnapshot(after.entries, after.leafId);
  if (!afterBranch.ok || afterBranch.fingerprint !== beforeFingerprint) {
    return failRead("session-changed", candidate);
  }
  guardReason = sessionGuard();
  if (guardReason) return failRead(guardReason, candidate);

  const decoded = decodeResourceBytes(read.content, maxBytes);
  if (!decoded.ok) return failRead(decoded.reason, candidate);
  const bytes = decoded.bytes;
  if (bytes.length !== candidate.encodedBytes) return failRead("size-mismatch", candidate);
  if (sniffImageMime(bytes) !== candidate.mimeType) return failRead("mime-mismatch", candidate);
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  if (digest !== candidate.assetRevisionId) return failRead("hash-mismatch", candidate);
  guardReason = sessionGuard();
  if (guardReason) return failRead(guardReason, candidate);

  return { ok: true, reason: "success", candidate, bytes, touchedResources: true, postVerified: true };
}

/**
 * 执行一次最小图片读取诊断。调用方负责提供当前 SDK、宿主盖章的 execute 参数与配置确认回调。
 * 失败一律返回独立的 reason，不重试、不回退裸 fs，也不把原始错误、路径、base64 或令牌写进结果/日志。
 */
export async function runImageProbe({
  sdk,
  args,
  control,
  validateConfig,
  confirmConfig,
  turnOf = () => null,
  onConfigConfirmed = null,
  maxBytes = IMAGE_PROBE_MAX_BYTES,
  meter = null,
}) {
  if (!isPlainObject(args)) return probeResult(false, "rejected-arguments");
  const extraKeys = Object.keys(args).filter((key) => key !== "context");
  if (extraKeys.length > 0) return probeResult(false, "rejected-arguments");

  const context = isPlainObject(args.context) ? args.context : null;
  if (!context) return probeResult(false, "missing-session");
  if (typeof context.callToken !== "string" || !context.callToken.trim()) {
    return probeResult(false, "missing-call-token");
  }
  const suppliedId = context.sessionId;
  if (
    typeof suppliedId !== "string" || !suppliedId.startsWith("sess_") ||
    suppliedId.trim() !== suppliedId || suppliedId.length > 256 || /[\\/]/.test(suppliedId)
  ) {
    return probeResult(false, "missing-session");
  }
  const sessionPath = typeof context.sessionPath === "string" && context.sessionPath ? context.sessionPath : null;
  if (typeof sdk?.sessions?.entries !== "function") return probeResult(false, "session-entries-failed");
  if (typeof sdk?.resources?.stat !== "function" || typeof sdk?.resources?.read !== "function") {
    return probeResult(false, "resources-unavailable");
  }

  const result = await readLatestTrustedImage({
    sdk,
    sessionId: suppliedId,
    sessionPath,
    callToken: context.callToken,
    control,
    validateConfig,
    confirmConfig,
    turnOf,
    onConfigConfirmed,
    maxBytes,
    meter,
  });
  if (!result.ok) {
    const info = {};
    const candidate = result.candidate;
    if (candidate) {
      if (safeEntryId(candidate.entryId) !== null) info.entryId = safeEntryId(candidate.entryId);
      const outputOccurrence = safeId(candidate.occurrenceId);
      if (outputOccurrence !== undefined) info.occurrenceId = outputOccurrence;
    }
    return probeResult(false, result.reason, info);
  }
  const candidate = result.candidate;
  const outputOccurrence = safeId(candidate.occurrenceId);
  return probeResult(true, "success", {
    mimeType: candidate.mimeType,
    bytes: result.bytes.length,
    hashMatched: true,
    entryId: safeEntryId(candidate.entryId),
    occurrenceId: outputOccurrence ?? null,
    assetRevisionId: candidate.assetRevisionId,
    fileId: candidate.fileId,
  });
}
