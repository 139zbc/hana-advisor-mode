// 统计持久化：把每个会话的计数与统计（以及全局的顾问用量累计）写进 sdk.storage.global 的一个键，App 进程重启后恢复。
// 写回不阻塞钩子：发出一次写，在途期间再有变更只标脏，等这次写完补一次；失败只记一条警告，等下一次变更再试。

import { reasonOf } from "./config.js";

export const STATS_STORAGE_KEY = "stats:v1";

export function createStatsStore({ storage, state, usage = null, log }) {
  let writing = null;
  let dirty = false;
  let failing = false;

  function serialize() {
    const payload = state.serialize();
    if (usage) payload.usage = usage.snapshot();
    return payload;
  }

  /** 启动时读一次。读不到返回 0；读失败或格式不认识记一条警告并返回 0。 */
  async function load() {
    let raw;
    try {
      raw = await storage.get(STATS_STORAGE_KEY, null);
    } catch (error) {
      await log(`hana-advisor-mode: 读取统计失败，从零开始：${reasonOf(error)}`);
      return 0;
    }
    if (raw === null || raw === undefined) return 0;
    const restored = state.hydrate(raw);
    if (restored === null) {
      await log("hana-advisor-mode: 存储里的统计格式不认识，已忽略");
      return 0;
    }
    if (usage && raw.usage && usage.hydrate(raw.usage) === false) {
      await log("hana-advisor-mode: 存储里的顾问用量格式不认识，已忽略");
    }
    return restored;
  }

  async function drain() {
    while (dirty) {
      dirty = false;
      try {
        await storage.set(STATS_STORAGE_KEY, serialize());
        failing = false;
      } catch (error) {
        if (!failing) {
          failing = true;
          await log(`hana-advisor-mode: 保存统计失败：${reasonOf(error)}`);
        }
      }
    }
  }

  /** 安排一次写回；返回当前这次写回的 promise，调用方不需要等它。 */
  function save() {
    dirty = true;
    if (!writing) {
      writing = drain().finally(() => {
        writing = null;
        if (dirty) save();
      });
    }
    return writing;
  }

  return { load, save };
}
