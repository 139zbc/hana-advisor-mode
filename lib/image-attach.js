// 按需顾问的附图解析器：复用 image-probe 的严格选择/资源校验，只取当前分支最新 1 张可信引用。
// 返回的 imageInfo 仅内部用于构造本次顾问输入；字节/base64 只进模型请求，不进记录、卡片、日志或错误。
import { applyResolvedImage, collectImages } from "./context.js";
import { IMAGE_PROBE_MAX_BYTES, readLatestTrustedImage } from "./image-probe.js";

export async function prepareAdvisorImageInfo({
  sdk,
  messages,
  sessionId,
  sessionPath = null,
  callToken,
  control,
  ticket = null,
  validateConfig,
  confirmConfig,
  turnOf = () => null,
  onConfigConfirmed = null,
  maxBytes = IMAGE_PROBE_MAX_BYTES,
  expectedFingerprint = null,
  baselineBranch = null,
  meter = null,
} = {}) {
  const base = collectImages(messages);
  const result = await readLatestTrustedImage({
    sdk,
    sessionId,
    sessionPath,
    callToken,
    control,
    ticket,
    validateConfig,
    confirmConfig,
    turnOf,
    onConfigConfirmed,
    maxBytes,
    expectedFingerprint,
    baselineBranch,
    meter,
  });
  const resolved = result.ok
    ? applyResolvedImage(base, messages, {
        ok: true,
        candidate: result.candidate,
        base64: result.bytes.toString("base64"),
        mimeType: result.candidate.mimeType,
      })
    : applyResolvedImage(base, messages, {
        ok: false,
        reason: result.reason,
        fatal: result.fatal === true,
        candidate: result.candidate ?? null,
      });
  // 把资源触碰/读后复核标记带给调用方：成功路径已复核过分支；未触碰资源时无需再做全量 finalGuard。
  return {
    ...resolved,
    outcome: {
      ...resolved.outcome,
      touchedResources: result.ok === true || result.touchedResources === true,
      postVerified: result.ok === true,
    },
  };
}
