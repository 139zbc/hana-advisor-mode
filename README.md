# 顾问模式（hana-advisor-mode）

让便宜的主模型继续跑 Agent 循环，在关键节点向更强的顾问模型问诊。顾问不挂任何工具，只读当前对话，返回一段短建议后立即释放。

| 介入方式 | 触发 | 实现 |
| --- | --- | --- |
| 按需咨询 | 主模型在四个路口主动调用 `advisor` | 模型循环工具 + 聊天流卡片 |
| 定期审阅 | 每满 N 次工具执行自动送审 | `tools/post-execute` 裁决钩子，随工具结果落盘 |

## 安装

1. 把整个目录拷到 `<HANA_HOME>/apps/hana-advisor-mode/`，目录名必须等于 manifest 的 `id`。
2. 重启 Hana，在市场「已安装」页 App 类目顶部的「待批准」区块批准。
3. 打开 设置 → 安全 → 应用能力，逐项打开：
   - `app/tools.expose-to-model`：没有它，`advisor` 工具不进模型工具列表。
   - `app/models.infer`：读模型目录、调顾问模型。
   - `app/hooks.tools-post-execute`：定期审阅。关掉后主循环不受影响，只是不会自动送审。
   - `app/hooks.agent-before-start`：换轮归零。关掉后计数按整个会话累计，上一轮的建议仍会在追加前作废。
   - `app/sessions.read`：读取会话记录。
4. 在会话里输入 `/advisor-models`，把某一行的 provider 和 id 原样填进 设置 → 顾问模式 的「顾问 Provider」「顾问模型 ID」。
5. 把「介入方式」改成「按需咨询」或「定期审阅」。

本地改完代码，在 App 详情页点 Reload。

## 设置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| 介入方式 | 按需咨询 | 关闭 / 按需咨询 / 定期审阅 |
| 顾问 Provider、顾问模型 ID | 空 | 原样填写目录里的值，可含 `/` |
| 审阅间隔（次工具调用） | 10 | 每执行这么多次工具送审一次 |
| 顾问回复上限（词） | 300 | 写进两套提示词 |
| 顾问超时（毫秒） | 45000 | 超时后放行；定期审阅在后台发起，不影响主模型这一步的耗时 |
| 送审上下文字符预算 | 60000 | |
| 单条工具结果截断 | 2000 | |
| 保留最近消息条数 | 40 | 第一条用户消息永远保留 |
| 调试日志 | 关 | 每次工具结果后记一行：工具名、是否追加了建议 |

## 斜杠命令

- `/advisor-models`：列出模型目录里的 `provider / id / name`。
- `/advisor-stats`：每个会话的工具执行次数、审阅、追加、静默、问诊、失败、跳过、丢弃、待发、轮次。

## 行为细节

**顾问输入**是一段文本投影，不把原始消息塞给模型：

```
[用户] …
[助手] …
[助手→工具] web_fetch {"url":"…"}
[工具结果 web_fetch] …
[工具错误 xxx] …
```

推理内容、system 节点、custom 消息一律不进顾问输入。预算算法：永远保留第一条用户消息，加上最近 N 条；仍超预算时从第一条用户消息之后由旧到新丢。

**两套提示词不混用**。按需咨询用验收型（需求核对、风险、下一步、前序建议落实情况）；定期审阅用途中巡检型，方向正常时只回 `NO_CONCERNS`，这种回复不追加，只记一次「静默」。

**按需咨询的卡片**。顾问成功返回建议时，服务端为这次建议生成一个唯一 id，把完整内容存成独立快照 `advice:item:<id>`（只保留最近 20 份），并把最近一份同时写到 `advice:session:<sessionId>` 和 `advice:latest`；工具结果带 `details.card = { route: "/advisor-card.html?advice=<id>", title: "顾问建议" }`，宿主据此在聊天流里渲染一张只读卡片（头部可收起/展开）。页面只按地址里的 `advice=<id>` 读自己那份快照：读不到（只保留最近 20 份）或参数格式不对时显示「这条建议已过期」，不回退到别的建议；只有完全没带 `advice` 参数（0.3.0 的旧卡或从卡片中心手工打开）才退回会话键与 `advice:latest`。所以同一会话再次咨询后，旧卡重挂仍显示当时那条建议。页面用 `hana.storage.global` 读数据，不直连 HTTP；高度量 `#card` 后用 `hana.ui.resize` 上报；建议超过三行时头部出现「收起/展开」按钮，收起只显示前三行。顾问失败、未配置或没有建议时不带 `details.card`；存储写入失败时正文照常返回，也不带卡片。

**定期审阅在后台发起，随下一次工具结果落盘**。`tools/post-execute` 钩子在会话记录这次工具结果之前运行（宿主对这个回调的 RPC 上限是 30 秒，所以钩子里不做耗时工作）。每个会话按工具执行次数计数，每满「审阅间隔」，钩子把顾问请求丢到后台后立即放行；顾问读当前会话（`sdk.sessions.entries`，`scope: "all"`）并把触发时那次尚未落盘的工具结果补进投影一起送审，超时用设置里的「顾问超时」。有实质建议时存进该会话的待发槽，下一次工具结果到达时在 `content` 末尾追加一个文本部件 `[顾问建议｜自动巡检]\n\n…`，返回 `{ content }`；宿主把它随工具结果一起写进会话，下一步请求是纯追加，不再触发 `cache_contract_violation`。`content` 是部件数组或字符串都支持，其他形状跳过并记日志。代价是建议晚一次工具调用到达；如果之后不再调工具，建议留在待发槽里不送。

- 本 App 自己的 `advisor` 工具结果跳过：主模型经 `tool_call` 调用它时，外层工具名是 `tool_call`，`details.bridgedTool.server` 是 `hana-advisor-mode`。
- 顾问失败、超时、读会话失败或并发已满时不留待发建议、不改工具结果，主循环照常进行；失败原因记一条 WARN。
- 按需咨询的失败会把原因写进工具结果，让主模型知道顾问没答上。

**换轮归零**。`agent/before-start` 钩子在每一轮开始时把该会话的工具执行次数清零、作废待发建议（记一次「丢弃」），并让首次提示重新生效；宿主在每次 run 起始时触发它一次，排队消息（follow-up）附着在已有 run 上，算同一轮。审阅在途时开始新一轮，审完的建议按轮次对不上，作废并记一条 WARN。没开 `app/hooks.agent-before-start` 时计数按整个会话累计，但每次追加前会读一次会话核对：审阅开始时记下当时的用户消息条数，追加前变多了，说明中间来了新的一轮，这条建议作废。核对时读会话失败按未过期处理，照常追加。

**子代理会话不参与**。钩子只给 `{ sessionId, sessionPath }`，没有会话类型标志，所以按路径区分：宿主把 agent 工具的子代理写在 `agents/<agent>/subagent-sessions/` 下，workflow 子代理写在 `agents/<agent>/workflow-sessions/` 下，这两类跳过，不计数、不建状态。主会话和 session 工具的子对话都在 `agents/<agent>/sessions/` 下，照常审阅。

**并发**。单 App 最多 8 个并发模型请求。定期审阅全局超过 6 个并发就跳过本次，每个会话另有自己的在途锁。

## 验证

```powershell
$env:HANA_ROOT = "<server>"
node "$env:HANA_ROOT\scripts\validate-app.mjs" --dir <本目录> --json
node "$env:HANA_ROOT\scripts\validate-app.mjs" --dir <本目录> --smoke --json
```

`../tests` 里是 `node:test` 单测和一个用假宿主跑通 `index.js` 的集成测试，不打进安装包。`node --test` 会给每个文件派生子进程；环境禁止派生子进程时，逐个文件直接跑 `node ../tests/<文件>.test.mjs`。

## v1 不做

成本看板、模型选择器界面、按 Agent 的差异化配置、对主模型隐藏 `advisor` 工具、交付前自动审阅。

## 目录

```
manifest.json
index.js                 注册工具、钩子、斜杠命令
lib/config.js            设置、默认值、校验、短 TTL 缓存
lib/context.js           entries → 顾问输入文本投影
lib/advisor.js           调模型、解析事件、超时
lib/prompts.js           两套提示词、静默判定、巡检建议文本
lib/state.js             每会话计数、在途锁、并发闸
ui/advisor-card.html     按需咨询的建议卡片
ui/assets/               卡片样式、脚本、本地 UI SDK、卡片封面
assets/icon.png
skills/advisor-protocol/SKILL.md
```
