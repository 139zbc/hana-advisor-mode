// 后台审阅执行骨架（报告 #7 拆出的 review-runner 模块）：
// 并发名额与归属标记的认领/释放、统一请求生命周期（等待控制 + 总时限 + 在途登记）、
// 后台任务的异常兜底与收尾（停轮询、取消登记、清归属、释放名额、落盘），以及结局归一与统计计数。
// 各审阅路径的上下文准备、策略认领与结果结算差异较大，仍留在 index.js；本模块只收拢它们共同的外壳。

/** 回答结局归一：顾问明确 advice 但正文静默时记为 no_concerns；其余原样返回。 */
export function normalizeAdvisorOutcome(result, isSilent) {
  const outcome = result?.outcome;
  return outcome === "advice" && isSilent(result.text) ? "no_concerns" : outcome;
}

/** 失败/取消结局的会话统计计数（与各路径原有口径一致）。 */
export function applyOutcomeFailureStats(st, outcome) {
  if (outcome === "timed_out") st.stats.timeouts += 1;
  if (outcome === "cancelled" || outcome === "steered") {
    st.stats.cancelled += 1;
    st.stats.dropped += 1;
  } else {
    st.stats.errors += 1;
  }
}

/**
 * 创建审阅执行器。
 * 依赖：并发闸 gate、统计存储 store、等待控制 createWaitControl、生命周期 createLifecycle、
 * 在途请求登记 trackRequest、RPC 计量 meter 与 sdk。
 */
export function createReviewRunner({ gate, store, sdk, meter, createWaitControl, createLifecycle, trackRequest }) {
  /**
   * 认领并发名额与会话归属标记。名额不足时记 skipped + notTriggered 并落盘，返回 false。
   * runningField 例如 "reviewing" / "deliveryReviewing"；ownerField 例如 "reviewOwner" / "deliveryOwner"。
   */
  function claim(st, { runningField, ownerField, ownerSymbol }) {
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      st.stats.notTriggered += 1;
      void store.save();
      return false;
    }
    st[ownerField] = ownerSymbol;
    st[runningField] = true;
    return true;
  }

  /** 释放归属标记与并发名额（不负责落盘，由调用方按原有节奏 store.save）。 */
  function release(st, { runningField, ownerField, ownerSymbol }) {
    if (st[ownerField] === ownerSymbol) st[runningField] = false;
    gate.release();
  }

  /**
   * 打开一次统一请求生命周期：等待控制（插话轮询）、总时限与会话级取消。
   * sessionKey 为空时不登记在途请求（例如无路径会话）。
   */
  function openSession({ sessionKey, sessionRef, invocation = null, deadlineMs }) {
    const wait = createWaitControl({ sdk, invocation, sessionRef, meter });
    const lifecycle = createLifecycle({ deadlineMs, signals: [wait.signal] });
    const untrack = sessionKey ? trackRequest(sessionKey, lifecycle.controller) : () => {};
    return {
      wait,
      lifecycle,
      /** 收尾：停轮询、取消在途登记、释放生命周期定时器与监听。 */
      dispose() {
        wait.dispose();
        untrack();
        lifecycle.dispose();
      },
    };
  }

  /**
   * 启动后台任务：work() 负责该路径自己的 try/catch 主体；本函数保证
   * work 抛出的未捕获异常交给 onError（onError 自身异常不再外泄），
   * finally 一定收尾（释放生命周期、清归属标记、释放名额、落盘）。
   */
  function launch({ st, runningField, ownerField, ownerSymbol, session, work, onError = null }) {
    void (async () => {
      try {
        await work();
      } catch (error) {
        if (onError) {
          try {
            await onError(error);
          } catch {
            // 异常兜底本身再出错也不向后台 Promise 泄露未处理拒绝。
          }
        }
      } finally {
        session.dispose();
        if (st[ownerField] === ownerSymbol) st[runningField] = false;
        gate.release();
        void store.save();
      }
    })();
  }

  return { claim, release, openSession, launch };
}
