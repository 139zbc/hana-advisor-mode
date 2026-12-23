// 统一日志写入器（warn / info / debug 三个入口共用同一套安全写入逻辑）。
// 只调用宿主实际提供的对应日志方法（缺失时不回退到 warn，避免制造的 WARN 噪声）；
// 日志调用失败不抛出，不影响主流程。

/**
 * @param {{ logger?: { warn?: Function, info?: Function, debug?: Function } }} sdk
 * @returns {{ warn: (message: string) => Promise<void>, info: (message: string) => Promise<void>, debug: (message: string) => Promise<void> }}
 */
export function createLogWriter(sdk) {
  async function write(level, message) {
    try {
      const logger = sdk?.logger;
      const fn = logger && typeof logger[level] === "function" ? logger[level] : null;
      if (typeof fn === "function") await fn.call(logger, message);
    } catch {
      // 日志失败不影响主流程。
    }
  }
  /** 警告级：需要关注的失败、降级、数据未确认或覆盖损失。 */
  const warn = (message) => write("warn", message);
  /** 信息级：正常生命周期、策略跳过、用户行为导致的取消/作废与可解释结果。 */
  const info = (message) => write("info", message);
  /** 调试级：仅在 cfg.debug 时输出，不再以 WARN 冒充调试信息。 */
  const debug = (message) => write("debug", message);
  return { warn, info, debug };
}
