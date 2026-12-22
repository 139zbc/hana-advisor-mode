// 工具可见性对账器（从 index.js 拆出）：把「想要注册」与「实际已注册」对齐。
// 并发调用只跑一份；后到的靠已运行的那份循环收敛。注册/注销失败时保持当前状态，等下一次对账重试。

/**
 * @param {object} options
 * @param {object} options.sdk App SDK（只用 tools.register）
 * @param {() => object} options.spec 返回工具声明的函数
 * @param {boolean} [options.supported=true] 宿主是否支持注册该工具
 * @param {(desired: boolean) => any} [options.onChange] 每次注册/注销成功后回调
 * @param {(error: any) => any} [options.onError] 注册/注销失败时回调（不抛出）
 */
export function createToolReconciler({ sdk, spec, supported = true, onChange = null, onError = null } = {}) {
  let visible = false;
  let wanted = false;
  let receipt = null;
  let syncing = false;

  async function sync() {
    if (!supported || syncing) return;
    syncing = true;
    try {
      while (wanted !== visible) {
        const desired = wanted;
        if (desired) {
          const next = await sdk.tools.register(spec());
          receipt = next;
          visible = true;
        } else {
          const current = receipt;
          if (current && typeof current.disposeAsync === "function") await current.disposeAsync();
          else if (current && typeof current.dispose === "function") await current.dispose();
          receipt = null;
          visible = false;
        }
        if (onChange) await onChange(desired);
      }
    } catch (error) {
      // 注册或注销失败时保持当前状态，下一次对账再试。
      if (onError) await onError(error);
    } finally {
      syncing = false;
    }
  }

  return {
    sync,
    visible: () => visible,
    wanted: () => wanted,
    setWanted(value) {
      wanted = Boolean(value) && supported;
    },
  };
}
