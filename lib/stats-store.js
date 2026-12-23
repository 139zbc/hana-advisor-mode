// 统计持久化：把每个会话的计数与统计（以及全局的顾问用量累计）写进 sdk.storage.global 的一个键，App 进程重启后恢复。
// 写回不阻塞钩子：发出一次写，在途期间再有变更只标脏，等这次写完补一次；失败只记一条警告，等下一次变更再试。

import { createCoalescedWriter } from "./coalesced-writer.js";
import { reasonOf } from "./config.js";

export const STATS_STORAGE_KEY = "stats:v1";

export function createStatsStore({ storage, state, usage = null, warn }) {
  function serialize() {
    const payload = state.serialize();
    if (usage) payload.usage = usage.snapshot();
    return payload;
  }

  // 写回不阻塞钩子：串行合并写入（lib/coalesced-writer.js）；失败只记一条警告，成功一次后恢复。
  const writer = createCoalescedWriter({
    write: () => storage.set(STATS_STORAGE_KEY, serialize()),
    onError: (error) => warn(`hana-advisor-mode: 保存统计失败：${reasonOf(error)}`),
  });

  /** 启动时读一次。读不到返回 0；读失败或格式不认识记一条警告并返回 0。 */
  async function load() {
    let raw;
    try {
      raw = await storage.get(STATS_STORAGE_KEY, null);
    } catch (error) {
      await warn(`hana-advisor-mode: 读取统计失败，从零开始：${reasonOf(error)}`);
      return 0;
    }
    if (raw === null || raw === undefined) return 0;
    const restored = state.hydrate(raw);
    if (restored === null) {
      await warn("hana-advisor-mode: 存储里的统计格式不认识，已忽略");
      return 0;
    }
    if (usage && raw.usage && usage.hydrate(raw.usage) === false) {
      await warn("hana-advisor-mode: 存储里的顾问用量格式不认识，已忽略");
    }
    return restored;
  }

  return { load, save: writer.schedule };
}
