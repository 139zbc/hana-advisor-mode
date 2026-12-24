// 顾问模型调用与送审输入组装（从 index.js 拆出的 advisor-run 模块）。
// runAdvisor：问一次顾问模型并按结局记入会话用量与 token 预算；buildAdvisorInput：组装一次送审输入（投影、图片与请求目标）。
// 依赖 sdk、evaluateBudget、noteBudget 由 createAdvisorRunner(deps) 注入。
import { askAdvisor, isAnsweredOutcome } from "./advisor.js";
import { buildAdvisorPrompt, collectImages, dropResolvedImage, normalizeImageRecords, partsOf } from "./context.js";
import { modelSupportsVision } from "./review-helpers.js";
import { markSessionAdvisorUsageUnknown, recordSessionAdvisorUsage } from "./state.js";

export function createAdvisorRunner({ sdk, evaluateBudget, noteBudget }) {
  async function runAdvisor({ st, phase, cfg, target, systemPrompt, prompt, images = [], callToken, signal, deferAuxLogs = false }) {
    // 捕获发起时的轮次，迟到的请求只更新原轮和会话累计。
    const buckets = { advisorUsage: st.advisorUsage, turnUsage: st.turnUsage };
    const result = await askAdvisor(sdk, {
      cfg,
      model: target,
      systemPrompt,
      prompt,
      images,
      signal,
      callToken,
    });
    if (result.started) {
      if (result.usageKnown || isAnsweredOutcome(result.outcome)) {
        recordSessionAdvisorUsage(buckets, result.usage, result.elapsedMs, { unknown: !result.usageKnown });
      } else {
        markSessionAdvisorUsageUnknown(buckets, result.elapsedMs);
      }
      result.budget = evaluateBudget(buckets, cfg);
      result.budget.currentUsageKnown = result.usageKnown;
      const note = noteBudget(st, result.budget, phase);
      // 按需路径的预算告警日志是辅助信息：同步统计已在调用时完成，慢日志不能拖住建议正文。
      if (deferAuxLogs) void Promise.resolve(note).catch(() => {});
      else await note;
    }
    return result;
  }

  /**
   * 组装一次送审输入：图片转发会话条目的内联 base64 图片，以及按需咨询传入的已校验 resolved 引用图片；
   * 模型 input 不含 image 时不转发，改用明确的无图提示词；投影里的图片占位写明附带或省略原因。
   * finalMessage / requestTargetId 只用于生成待审对象级覆盖证据（终稿与用户请求是否完整送审）。
   */
  function buildAdvisorInput(messages, { cfg, target, focus, promptFn, requestView = null, finalMessage = null, requestTargetId = null, imageInfo: imageInfoOverride = null }) {
    const supportsVision = modelSupportsVision(target?.info);
    let imageInfo = imageInfoOverride ?? collectImages(messages);
    const assemble = (info) => {
      const images = supportsVision ? info.images : [];
      const seesImages = images.length > 0;
      const imageRecords = normalizeImageRecords(info.imageRecords, {
        imageMode: supportsVision ? null : "omitted-unsupported",
      });
      const resolution = info?.resolution && typeof info.resolution === "object" ? info.resolution : null;
      const resolutionReason = resolution && resolution.attempted === true && resolution.attached !== true && typeof resolution.reason === "string" && resolution.reason
        ? resolution.reason
        : null;
      const resolutionCoverage = resolution
        ? { attempted: resolution.attempted === true, attached: resolution.attached === true, reason: resolutionReason }
        : null;
      const imagesCoverage = {
        total: info.total,
        included: images.length,
        omitted: info.total - images.length,
        supported: supportsVision,
        imageRecords,
        references: info.reasons.reference || 0,
        reason:
          info.total === 0
            ? null
            : !supportsVision
              ? "unsupported"
              : images.length === 0
                ? resolutionReason ||
                  ((info.reasons.reference || 0) >= info.total
                    ? "reference-only"
                    : (info.reasons.compacted || 0) >= info.total
                      ? "compacted"
                      : "unavailable-or-limit")
                : images.length < info.total
                  ? "partial"
                  : null,
        reasons: info.reasons,
        resolution: resolutionCoverage,
      };
      let imageMode = null;
      if (info.total > 0) {
        if (!supportsVision) imageMode = "omitted-unsupported";
        else if (images.length === 0) {
          imageMode = (resolutionReason || (info.reasons.reference || 0) >= info.total) ? "omitted-reference" : "omitted-limit";
        } else if (images.length < info.total) imageMode = "mixed";
        else imageMode = "attached";
      }
      const systemPrompt = promptFn(cfg.maxWords, { images: seesImages });
      const projection = buildAdvisorPrompt(messages, {
        ...cfg,
        focus,
        modelInfo: target?.info,
        systemPrompt,
        imageMode,
        imagesCoverage,
        ...(requestView ? { requestView } : {}),
        ...(finalMessage ? { finalMessage } : {}),
        ...(requestTargetId ? { requestTargetId } : {}),
      });
      return { images, seesImages, imagesCoverage, imageMode, systemPrompt, projection };
    };
    let assembled = assemble(imageInfo);
    // 新 resolved 图片只在承载它的消息真实进入投影且未被裁剪时才随请求附带；
    // 否则降级该记录并只重建一次 prompt，不为了附图扩充历史预算。旧 inline 行为不动。
    if (supportsVision && Array.isArray(imageInfo?.imageRecords)) {
      const resolvedRecord = imageInfo.imageRecords.find(
        (record) => record?.resolved === true && record.included === true && Number.isInteger(record.messageIndex),
      );
      if (resolvedRecord) {
        const blocks = Array.isArray(assembled.projection?.blocks) ? assembled.projection.blocks : [];
        const block = blocks.find((item) => item?.messageIndex === resolvedRecord.messageIndex);
        let orphanReason = null;
        if (!block || block.omitted === true) orphanReason = "projection-omitted";
        else if (block.partClipped === true || block.budgetClipped === true) orphanReason = "projection-clipped";
        if (orphanReason) {
          const downgraded = dropResolvedImage(imageInfo, resolvedRecord.messageIndex, orphanReason);
          if (downgraded) {
            imageInfo = downgraded;
            assembled = assemble(imageInfo);
          }
        }
      }
    }
    const { images, seesImages, imagesCoverage, imageMode, systemPrompt, projection } = assembled;
    if (requestView) {
      // 请求视图的来源信息由投影默认 requestView 承接：只给来源/叶子等定位字段，不带 callToken、system 提示。
      const projected = projection.coverage?.requestView || {};
      projection.coverage = {
        ...projection.coverage,
        requestView: {
          toolName: projected.toolName ?? (requestView.toolName || ""),
          focus: projected.focus ?? (requestView.focus || ""),
          source: requestView.source || "session-entries",
          leafId: requestView.leafId ?? null,
        },
      };
    }
    // 证据不足：只看真正的视觉证据。
    // 图片采集层（collectImages / projectMessage）已把工具结果、助手正文里的 [attached_image: …] 字面量视为数据，
    // 只有用户消息的正文标记、hanaImage 元数据与内联图片块会生成图片记录；所以这里看记录本身即可。
    // 当前请求范围（最后一条用户消息及其之后）内有缺失 → 不发回执；
    // 跨轮依赖：当前请求文字在要图（上图/截图/这张图…）而会话里存在缺失的视觉证据时，无法判断依赖关系，保守不发回执。
    if (projection.coverage && projection.coverage.evidenceIncomplete === false) {
      const list = Array.isArray(messages) ? messages : [];
      let lastUserIndex = -1;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i]?.role === "user") {
          lastUserIndex = i;
          break;
        }
      }
      const records = Array.isArray(imageInfo.imageRecords) ? imageInfo.imageRecords : [];
      const missing = (record) => Boolean(record) && record.included !== true;
      // 找不到用户消息时保守地按整段评估。
      const inRequestScope = (record) => lastUserIndex < 0 || (typeof record.messageIndex === "number" && record.messageIndex >= lastUserIndex);
      const missingInRequest = records.some((record) => missing(record) && inRequestScope(record));
      const requestText = lastUserIndex >= 0
        ? partsOf(list[lastUserIndex].content)
            .filter((part) => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("\n")
        : "";
      const mentionsImage = /(截图|上图|这张图|那张图|图中|图里|看图|照片|画面|screenshot|attached_image|image\b)/i.test(requestText);
      const missingAnywhere = records.some(missing);
      if (missingInRequest || (mentionsImage && missingAnywhere)) projection.coverage.evidenceIncomplete = true;
    }
    return { images, seesImages, imagesCoverage, imageMode, systemPrompt, projection };
  }


  return { runAdvisor, buildAdvisorInput };
}
