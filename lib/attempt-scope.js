// 审阅尝试名额作用域：统一三条审阅路径的 claim 认领/结算/释放样板。
// claim 来自 decideReviewAttempt；只结算或释放本次自己的 claim，最多生效一次。
import { releaseOwnAttempt, settleOwnAttempt } from "./review-helpers.js";

export function createAttemptScope({
  st,
  turn,
  kind,
  getContextHash = () => "",
  onSettle = null,
  onRelease = null,
} = {}) {
  let claim = null;
  const context = (own) => ({ turn, kind, contextHash: getContextHash(), claim: own });
  return {
    get claim() {
      return claim;
    },
    /** 记录 decideReviewAttempt 返回的本次名额。 */
    take(next) {
      claim = next;
    },
    /** 已得到模型结局（含失败/取消）：结算本次名额并清空本地引用。 */
    settle(outcome, error = null) {
      onSettle?.(outcome);
      const own = claim;
      claim = null;
      if (!own) return { settled: false, status: "unclaimed" };
      return settleOwnAttempt(st, context(own), outcome, error);
    },
    /** 未真正消费名额（设置失效/异常/未发起模型）：释放名额，允许同上下文再次尝试。 */
    release(error = null) {
      onRelease?.();
      const own = claim;
      claim = null;
      if (!own) return { settled: false, status: "unclaimed" };
      return releaseOwnAttempt(st, context(own), error);
    },
    /** 兜底退出：只释放仍未结算的名额，不改变调用方的结局标记。 */
    releaseUnsettled(error = "unsettled-exit") {
      const own = claim;
      claim = null;
      if (!own) return { settled: false, status: "unclaimed" };
      return releaseOwnAttempt(st, context(own), error);
    },
  };
}
