// 阶段级同步审阅原因文案（单一来源）：后端 resolveReviewRuntime 写入 syncPhases.*.reasonText，
// 设置页按同一函数展示；未知代码返回 null，由两端各自回退（后端 null，设置页用 reasonText 或兜底句）。
// 本文件无浏览器或 Node 依赖：后端从 lib/ 直接 import；设置页静态副本由测试校验与本文本一致。

/**
 * 阶段级可读原因（供设置页与统计展示）：
 * - tools/post-execute 同时驱动同步按需注册与后台定期计数，缺少它时不能把同步不可用说成「退回后台」；
 * - 授权未确认只说不宣称生效、不贸然启用后台补审以避免重复。
 */
export function phaseReasonText(phase, reason, postExecOk) {
  switch (reason) {
    case "post-execute-unavailable":
      return "缺少 tools/post-execute 钩子（注册失败）：同步计数与后台计数共用这个钩子，当前途中定期审阅不可用；检查权限后重载App";
    case "post-execute-not-authorized":
      return "未获 app/hooks.tools-post-execute 授权：同步计数与后台审阅共用该钩子，当前同步与后台途中审阅都不可用；检查权限后重载App";
    case "post-execute-unconfirmed":
      return "app/hooks.tools-post-execute 授权未确认：暂不注册途中审阅；后台是否可用取决于实际授权；检查权限后重载App";
    case "hooks-not-registered":
      if (phase === "delivery") return "同步钩子未注册，最终答复改试后台交付审阅（仍需 messages/post-assistant 钩子可用）";
      return postExecOk === true ? "同步钩子未注册，途中审阅改试后台路径（仍需 tools/post-execute 可用且已授权）" : "同步钩子未注册且 tools/post-execute 不可用：当前途中定期审阅不可用";
    case "delivery-not-registered":
      if (phase === "review") return "原生交付前审阅注册未挂上：途中轮次守卫依赖它，途中审阅改试后台路径（仍需 tools/post-execute 可用且已授权）";
      return "原生交付前审阅未挂上，最终答复改试后台交付审阅（仍需 messages/post-assistant 钩子可用）";
    case "not-authorized":
      if (phase === "delivery") return "同步钩子未授权，最终答复改试后台交付审阅（仍需 messages/post-assistant 钩子可用）";
      return postExecOk === true ? "同步钩子未授权，途中审阅改试后台路径（仍需 tools/post-execute 可用且已授权）" : "同步钩子未授权且 tools/post-execute 不可用：当前途中定期审阅不可用";
    case "capability-unconfirmed":
      return "不宣称已生效，也不贸然启用后台补审以避免重复；后续事件会重新探测，本次可能未经审阅";
    case "no-sync-phase":
      return "当前没有可由同步通道接管的阶段";
    default:
      return null;
  }
}
