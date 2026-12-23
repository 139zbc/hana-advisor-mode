// 斜杠命令：/advisor_models、/advisor_stats、/advisor_cost（报告 #7 拆出的 commands 模块）。
// 只做格式化与注册，配置、状态、账本与运行时判定由 index.js 通过参数注入。
import { isValidAdvisorProvider, reasonOf } from "./config.js";
import { outcomeLabel } from "./review-policy.js";
import { describeResultCompact } from "./review-decision.js";
import { buildCostSnapshot, formatCostSummary } from "./cost.js";

/** /advisor_models：列出可用顾问模型（含不可用供应商标注）。 */
export async function formatModelsCommand({ config }) {
  let models;
  try {
    models = await config.listModels();
  } catch (error) {
    return `读取模型目录失败：${reasonOf(error)}\n需要打开 设置 → 安全 → 应用能力 里的 app/models.infer。`;
  }
  if (!models.length) return "模型目录是空的。";
  const lines = models.map((model) => {
    const name = typeof model.name === "string" && model.name && model.name !== model.id ? `  （${model.name}）` : "";
    const current = model.isCurrent === true ? "  ← 当前" : "";
    const unavailable = isValidAdvisorProvider(model.provider) ? "" : "  （不可用，宿主不接受此供应商标识）";
    return `${model.provider} / ${model.id}${name}${current}${unavailable}`;
  });
  return ["请选择未标为不可用的模型，将 provider 和 id 原样填进 设置 → 顾问模式：", ...lines].join("\n");
}

/** /advisor_stats：一眼能看完的运行摘要（斜杠命令输出可能把换行折成空格，摘要不依赖多行）。 */
export async function formatStatsCommand({ config, state, resolveReviewRuntime }) {
  const cfg = await config.read();
  const runtime = await resolveReviewRuntime(cfg);
  const rows = state.snapshot();
  // 命令只给一眼能看完的摘要；完整统计、费用与最近调用看卡片中心「顾问成本看板」或 /advisor_cost。
  // 斜杠命令输出在某些界面会把换行折成空格，所以摘要不依赖多行：一整段用分隔符隔开。
  const modeShort = cfg.mode === "ondemand" ? "按需咨询" : cfg.mode === "periodic" ? "定期审阅" : "关闭";
  const syncShort = cfg.mode !== "periodic"
    ? "关"
    : runtime.syncStatus === "active"
      ? "开"
      : runtime.syncStatus === "fallback"
        ? "退后台"
        : "未确认";
  const modelShort = `${cfg.advisorProvider || "未填"}/${cfg.advisorModel || "未填"}`;
  const head = `顾问模式 ${modeShort} ｜ 同步审阅 ${syncShort} ｜ 顾问 ${modelShort}`;
  if (!rows.length) return `${head} ｜ 还没有记录到任何会话`;
  const KINDS = [["review", "定期"], ["delivery", "交付"], ["consult", "咨询"]];
  // 只保非零计数（零值省略）：没有发生的事不占屏。
  const countersOf = (row) => {
    const s = row.stats || {};
    const pairs = [
      ["工具", row.toolCount], ["审阅", s.reviews], ["追加", s.injected], ["静默", s.silent],
      ["问诊", s.consults], ["交付", s.deliveries], ["回传", s.delivered], ["失败", s.errors],
      ["跳过", s.skipped], ["丢弃", s.dropped], ["待发", row.pending], ["轮次", s.turns],
      ["截断", s.truncated], ["超时", s.timeouts], ["取消", s.cancelled], ["重复", s.duplicates],
      ["未触发", s.notTriggered], ["预算告警", s.budgetWarnings], ["预算未知", s.budgetUnknown], ["未审提示", s.notices],
    ];
    return pairs.filter(([, n]) => Number(n) > 0).map(([label, n]) => `${label} ${n}`);
  };
  // 轮次（turns）只记「这个会话开过几轮」，不代表发生过审阅；有真实计数或最近结果才算活动会话。
  const hasActivity = (row) => countersOf(row).some((part) => !part.startsWith("轮次 ")) || KINDS.some(([kind]) => Boolean(row.lastResults?.[kind]));
  // 最近一次结果：只列有结果的种类，每类一个短标签；完整描述看成本看板。
  const lastBits = (row) => KINDS
    .filter(([kind]) => row.lastResults?.[kind])
    .map(([kind, label]) => `${label} ${describeResultCompact(row.lastResults[kind]) || outcomeLabel(row.lastResults[kind].outcome)}`);
  // 会话标签：从会话文件名前的时间戳取「MM-DD HH:MM」，取不到就用尾巴。
  const labelOf = (row) => {
    const tail = row.sessionKey.split(/[\\/]/).pop() || row.sessionKey;
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})/.exec(tail);
    return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : tail.length > 14 ? `${tail.slice(0, 14)}…` : tail;
  };
  const MAX_LISTED = 4;
  // 按最近活动时间倒序；同一时间保留 snapshot 的最近使用顺序。
  const recentFirst = rows
    .map((row, index) => ({ row, index, at: Number(row.stats?.lastAt) || 0 }))
    .sort((a, b) => b.at - a.at || b.index - a.index)
    .map((item) => item.row);
  const active = recentFirst.filter(hasActivity);
  const quiet = recentFirst.length - active.length;
  const listed = active.slice(0, MAX_LISTED);
  const omitted = active.length - listed.length;
  const intro = active.length
    ? `共 ${rows.length} 个会话：${active.length} 个有审阅记录${quiet > 0 ? `、${quiet} 个无` : ""}${omitted > 0 ? `（列最近 ${listed.length} 个）` : ""}`
    : `共 ${rows.length} 个会话，均无审阅记录`;
  const CIRCLED = ["①", "②", "③", "④"];
  const items = listed.map((row, index) => {
    const counters = countersOf(row);
    const last = lastBits(row);
    const parts = [labelOf(row), ...counters];
    if (last.length) parts.push(`最近 ${last.join("／")}`);
    return `${CIRCLED[index] || `${index + 1}.`} ${parts.join(" · ")}`;
  });
  const footer = "详情看卡片中心「顾问成本看板」或 /advisor_cost";
  return [head, intro, ...items, footer].join(" ｜ ");
}

/** /advisor_cost：刷新账本与看板快照后返回成本摘要。 */
export async function formatCostCommand({ refreshLedger, publishCostSnapshot, usage, state, getLedger }) {
  await refreshLedger({ force: true });
  await publishCostSnapshot();
  const snapshot = buildCostSnapshot({ usage: usage.snapshot(), rows: state.snapshot(), ledger: getLedger() });
  return formatCostSummary(snapshot);
}

/**
 * 注册三个斜杠命令。宿主会把命令名里的 - 归一成 _（SlashCommandRegistry 的 twe），
 * 菜单里只会显示下划线形式；这里直接写成下划线。
 */
export async function registerCommands(sdk, deps) {
  await sdk.commands.register({
    name: "advisor_models",
    description: "列出可用的顾问模型（provider / id），复制进设置",
    handler: async () => formatModelsCommand(deps),
  });
  await sdk.commands.register({
    name: "advisor_stats",
    description: "查看顾问模式的运行统计",
    handler: async () => formatStatsCommand(deps),
  });
  await sdk.commands.register({
    name: "advisor_cost",
    description: "查看顾问成本看板摘要，并刷新宿主用量账本",
    handler: async () => formatCostCommand(deps),
  });
}
