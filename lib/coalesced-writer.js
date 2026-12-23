// 串行合并写入器（从 index.js / stats-store.js 的重复样板中抽出）：
// 写回不阻塞调用方；在途期间再有变更只标脏，等这次写完补写最新一份；失败只记一条日志，成功一次后恢复记日志。
export function createCoalescedWriter({ write, onError } = {}) {
  let writing = null;
  let dirty = false;
  let failing = false;

  async function drain() {
    while (dirty) {
      // 让出微任务：同一同步调用栈内连续多次 schedule() 合并为一次实际写入。
      await Promise.resolve();
      if (!dirty) continue;
      dirty = false;
      try {
        await write();
        failing = false;
      } catch (error) {
        if (!failing) {
          failing = true;
          if (onError) {
            try {
              await onError(error);
            } catch {
              // 回调异常也必须隔离，不能中断 drain 或产生未捕获拒绝。
            }
          }
        }
      }
    }
  }

  /** 安排一次写回；返回当前这次写回的 promise（调用方不需要等它）。 */
  function schedule() {
    dirty = true;
    if (!writing) {
      writing = drain().finally(() => {
        writing = null;
        if (dirty) schedule();
      });
    }
    return writing;
  }

  return { schedule };
}
