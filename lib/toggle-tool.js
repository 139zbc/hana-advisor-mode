// 输入栏顾问开关工具（advisorToggle）的注册：只接受输入栏会话操作，切换 per-session 顾问开关。
// 从 index.js 拆出；宿主/会话控制/输入栏刷新等依赖由 registerAdvisorToggle 注入。

/**
 * 注册 advisorToggle 工具。deps：sdk、control、validateConfig、refreshToggle、warn、reasonOf、
 * rejectSubagentCall、textResult、SUBAGENT_REJECT_TEXT。
 */
export async function registerAdvisorToggle({
  sdk,
  control,
  validateConfig,
  refreshToggle,
  warn,
  reasonOf,
  rejectSubagentCall,
  textResult,
  SUBAGENT_REJECT_TEXT,
}) {
  await sdk.tools.register({
    name: "advisorToggle",
    description: "输入栏：切换本会话顾问；模型调用被拒绝；子代理会话拒绝。",
    parameters: { type: "object", properties: {} },
    execute: async (args) => {
      const context = args?.context;
      // 子代理会话拒绝，不读也不写 per-session 设置。
      if (rejectSubagentCall(context?.sessionPath, "advisorToggle")) return textResult(`${SUBAGENT_REJECT_TEXT}未更改设置。`);
      if (!context || Object.hasOwn(context, "callToken") || context.messageId !== null || context.messageText !== null ||
          ["agentId", "document", "selectionText"].some((key) => Object.hasOwn(context, key)) ||
          typeof context.sessionId !== "string" || !context.sessionId.startsWith("sess_") || !context.sessionPath) {
        return textResult("顾问开关只接受输入栏会话操作，未更改设置。");
      }
      const ticket = control.ticket();
      const cfg = await control.read(context, ticket);
      if (!cfg || !validateConfig(cfg)) return textResult("顾问状态未确认，未更改设置。");
      if (cfg.globalMode === "off") {
        await refreshToggle(context);
        return textResult("顾问：关（全局关闭）；请先在全局设置开启。");
      }
      try {
        await control.set(cfg.control.record, cfg.sessionAdvisor === "off" ? "inherit" : "off");
      } catch (error) {
        await warn(`hana-advisor-mode: 会话设置写入失败：${reasonOf(error)}`);
        await refreshToggle(context);
        return textResult("会话顾问设置保存失败，未确认生效。");
      }
      const next = await refreshToggle(context);
      return textResult(next ? next.sessionAdvisor === "off" ? "本会话顾问已关闭。" : "本会话顾问已恢复跟随全局，仅后续步骤生效。" : "设置已保存，但状态尚未确认。");
    },
  });
}
