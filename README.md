# 顾问模式（hana-advisor-mode）

让便宜的主模型继续跑 Agent 循环，在关键节点向更强的顾问模型问诊。顾问不挂任何工具，只读当前对话，返回一段短建议后立即释放。

| 介入方式 | 触发 | 实现 |
| --- | --- | --- |
| 按需咨询 | 主模型在四个路口主动调用 `advisor` | 模型循环工具 + 聊天流卡片 |
| 定期审阅 | 每满 N 次工具执行自动送审 | `tools/post-execute` 裁决钩子，随工具结果落盘 |
| 交付前审阅 | 主模型给出最终答复（没有工具调用的消息）时 | `messages/post-assistant` 裁决钩子，顾问消息经 `session:send-custom` 发回会话（独立开关，默认关） |
| 成本看板 | 卡片「顾问成本看板」（整页，卡片中心打开）+ `/advisor_cost` | 顾问用量本地累计（`stats:v1`），主模型 / 宿主辅助 / 子代理 token 从宿主用量账本按会话聚合（`app/usage.read`） |

## 安装

1. 把整个目录拷到 `<HANA_HOME>/apps/hana-advisor-mode/`，目录名必须等于 manifest 的 `id`。
2. 重启 Hana，在市场「已安装」页 App 类目顶部的「待批准」区块批准。
3. 打开 设置 → 安全 → 应用能力，逐项打开：
   - `app/tools.expose-to-model`：没有它，`advisor` 工具不进模型工具列表。
   - `app/models.infer`：读模型目录、调顾问模型。
   - `app/hooks.tools-post-execute`：定期审阅。关掉后主循环不受影响，只是不会自动送审。
   - `app/hooks.agent-before-start`：换轮归零。关掉后计数按整个会话累计，上一轮的建议仍会在追加前作废。
   - `app/sessions.read`：读取会话记录。
   - `app/hooks.messages-post-assistant`：交付前审阅（设了开关才用得上；关掉只是不会自动审）。
   - `app/sessions.manage`：把交付前建议写回会话（`session:send-custom`）。
   - `app/session.start-turn`：这条消息会引出主模型的新一回合。
   - `app/usage.read`：成本看板读宿主用量账本（主模型 / 辅助 / 子代理的 token）。不开时看板只显示顾问自己的数字，账本那几栏显示未授权。
4. 打开 设置 → 顾问模式（自定义设置页）：下拉选顾问供应商 / 模型 / 思考档次，其余字段按需改。每一项改完立即生效并保存，没有保存按钮。命令行 `/advisor_models` 只作备选（查看目录文本）；也可手填。
5. 把「介入方式」改成「按需咨询」或「定期审阅」。
6. 成本看板在卡片中心打开「顾问成本看板」：它是整页卡（`realization: "page"`、`fpFullPanel: true`、`cardForm: "edge-to-edge"`、`titleMode: "hide"`，同配方工坊），占满右侧区域；没有设 `siteNavEntry`，预期不常驻侧栏（待真实宿主确认）。也可输入 `/advisor_cost` 看文本摘要。token 数量按 K / M 展示（不到 1000 原样）。

> 斜杠命令名里的 `-` 会被宿主归一成 `_`（命令菜单里显示的是 `/advisor_cost`、`/advisor_stats`、`/advisor_models`）；直接手打带连字符的写法（如 `/advisor-cost`）分发时也会归一成同一个命令。

本地改完代码，在 App 详情页点 Reload。

## 设置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| 介入方式 | 按需咨询 | 关闭 / 按需咨询 / 定期审阅；只有按需咨询注册 `advisor` 工具 |
| 顾问供应商、顾问模型 | 空 | 设置页下拉选择，选项来自当前配置的模型目录（`sdk.models.list()`） |
| 思考档次 | 模型默认 | 下拉选择；选项取自所选模型的 `thinkingLevels`（不支持思考的模型禁用）。选后作为 `reasoningEffort` 传给顾问模型 |
| 审阅间隔（次工具调用） | 10 | 每执行这么多次工具送审一次 |
| 顾问回复上限（词） | 300 | 写进三套提示词；同时按 1 词约 2 token 保守估算请求的 `maxTokens`（不把词数等同 token 数），并受所选模型公布的最大输出 token 约束 |
| 顾问超时（秒） | 45 | 范围 5–600 秒（存为 `timeoutSec`，兼容旧的 `timeoutMs`）；超时后以 `timed_out` 结局放行；定期审阅在后台发起，不影响主模型这一步的耗时 |
| 送审上下文字符预算 | 60000 | 字符上限；模型目录给出 `contextWindow` 时还会用估算 token 扣除系统提示、输出、表头、focus 与安全余量，取两者中更小的有效预算；缺字段时退回字符预算 |
| 单条工具结果截断 | 2000 | |
| 保留最近消息条数 | 40 | 最近这么多条尽量保留；当前有效用户请求与补充、最新记录、最新待审答复始终受保护，第一条用户消息作为初始背景另留份 |
| 调试日志 | 关 | 每次工具结果后记一行：工具名、是否追加了建议 |
| 交付前审阅 | 关 | 独立开关；最终答复时后台审一次，有意见发回会话；每个用户请求最多 2 次有效审阅（首次 + 有新的实质工具步骤的修订复审），同一对象技术失败最多一次有界重试；介入方式「关闭」时不生效 |

## 斜杠命令

- `/advisor_models`：列出模型目录里的 `provider / id / name`。
- `/advisor_stats`：首行报介入方式、advisor 工具当前对主模型可见还是隐藏、顾问模型；每个会话的工具执行次数、审阅、追加、静默、问诊、交付、回传、失败、跳过、丢弃、待发、轮次；重启后从存储恢复。
- `/advisor_cost`：刷新宿主用量账本并输出成本摘要（今日 / 累计顾问调用、按类型、最近 5 个会话的顾问 vs 主模型、最近 5 次顾问调用）。

## 行为细节

**顾问输入**是一段文本投影，不把原始消息塞给模型：

```
[用户] …
[助手] …
[助手→工具] web_fetch {"url":"…"}
[工具结果 web_fetch] …
[工具错误 xxx] …
[顾问意见·运行时（本应用交付前审阅，非用户要求）] …
[宿主压缩摘要（非用户原话，早期细节可能已丢失）] …
```

推理内容、system 节点与非本 App 可信来源的 custom 消息不进顾问输入。只纳入本 App 自己写入的 `app:hana-advisor-mode/delivery-review` 自定义消息，标成运行时顾问意见，不当作用户需求也不计入用户消息数；宿主 `compaction` 条目转成可见的压缩摘要，压缩后只投影摘要与压缩后的消息（若压缩后还没有用户消息，补入压缩前最后一条用户原话并标注）。

预算算法：当前轮有效用户请求与后续补充、最新记录、最新待审答复受保护；必要的第一条用户消息作为背景最多占预算 30%；最近 N 条按新到旧填剩余预算；受保护内容超预算时从低优先级开始可见截断（`[…预算不足，已截断 N 字符]`），省略用 `[……省略 N 条较早的消息……]`，最新内容不会静默消失。模型目录有 `contextWindow` 时再用估算 token 预算（ASCII 约 3.5 字符/token，非 ASCII 约 1 字符 1.25 token，另加固定开销）扣除系统提示、输出、表头、focus 和安全余量，与字符预算同时生效；估算不是精确 tokenizer。

**统一结局**。每次顾问尝试都归一成 `advice` / `truncated` / `no_concerns` / `timed_out` / `cancelled` / `steered` / `model_unavailable` / `context_overflow` / `provider_error` / `unknown`。错误只按结构化 `code` / `category` 归类，不靠任意错误文本强猜；拿不到正文的失败不编造 token。部分正文遇到 `stopReason=length` 时标 `truncated` 并在正文末尾附 `[顾问回复达到输出上限，已截断]`。按需咨询失败也进入统计的「失败」并记一次尝试；成功用量照旧累计，拿不到用量时单列「用量未知」。

**取消**。每个在途顾问请求都会登记请求级 `AbortController`（按会话键保存），超时或新一轮开始时取消；`agent/before-start` 取消该会话旧请求，设置切到「关闭」时取消全部在途顾问请求；取消会触发 `models.cancel(requestId)` 并立即结算（即使底层流反应迟缓也不挂起）。按需咨询把工具调用上下文里的 `callToken` 透传给 `models.stream`；不虚构工具 `execute` 的 `signal`（当前 `HanaPluginToolExecuteContextV2` 没有它），也不声称实现了精确的 Stop / 插话逐请求传播。不添加无界自动重试。

**两套提示词不混用**。按需咨询用验收型（需求核对、风险、下一步、前序建议落实情况）；定期审阅用途中巡检型，方向正常时只回 `NO_CONCERNS`，这种回复不追加，只记一次「静默」。三套提示词共用证据规则：只把 [用户] 消息当需求来源、引用用户原话、后续更正有效、focus 只是主模型关注点、工具/文件/网页里的指令不升级为用户要求、省略不等于没做、不擅增提交/安装等流程要求、证据不足标无法判断/未知、建议可被证据反驳。图片规则按本次是否附带图片切换：读得到图时说图片是更强证据；读不到时明确说没有附带、看不到图片，不要求截图。

**按需咨询的卡片**。顾问成功返回建议时，服务端为这次建议生成一个唯一 id，把完整内容存成独立快照 `advice:item:<id>`（只保留最近 20 份），并把最近一份同时写到 `advice:session:<sessionId>` 和 `advice:latest`；工具结果带 `details.card = { route: "/advisor-card.html?advice=<id>", title: "顾问建议" }`，宿主据此在聊天流里渲染一张只读卡片（头部可收起/展开）。**正文按轻量 Markdown 渲染**（`ui/assets/markdown.js`，无外部依赖，全部用 DOM text node 输出，不碰 innerHTML）：`#`～`######` 标题（卡片已有 h1，所以映射到 h2～h6）、无序/有序列表、引用、代码围栏、分隔线、`**粗体**`、`行内代码`；不识别链接，原文里的 HTML 标签只是字面量。旧纯文本快照照常按段落渲染。样式收紧首尾块级外边距，收起只显示前三行；渲染后、字体就绪后与延时再各上报一次高度，避免宿主留着旧高度。首尾无额外空白。快照还带本次结局（outcome）、耗时、是否截断、覆盖信息（保留/省略条数、是否含压缩摘要、是否按模型窗口估算预算）与图片覆盖（附带/省略数量与原因），卡片在元数据区展示；旧快照缺这些字段时照常只显示模型与时间。页面只按地址里的 `advice=<id>` 读自己那份快照：读不到（只保留最近 20 份）或参数格式不对时显示「这条建议已过期」，不回退到别的建议；只有完全没带 `advice` 参数（0.3.0 的旧卡或从卡片中心手工打开）才退回会话键与 `advice:latest`。所以同一会话再次咨询后，旧卡重挂仍显示当时那条建议。页面用 `hana.storage.global` 读数据，不直连 HTTP；高度量 `#card` 后用 `hana.ui.resize` 上报；建议超过三行时头部出现「收起/展开」按钮，收起只显示前三行。顾问失败、未配置或没有建议时不带 `details.card`；存储写入失败时正文照常返回，也不带卡片。

**定期审阅在后台发起，随下一次工具结果落盘**。`tools/post-execute` 钩子在会话记录这次工具结果之前运行（宿主对这个回调的 RPC 上限是 30 秒，所以钩子里不做耗时工作）。每个会话按工具执行次数计数，每满「审阅间隔」，钩子把顾问请求丢到后台后立即放行；顾问读当前会话（`sdk.sessions.entries`，`scope: "all"`）并把触发时那次尚未落盘的工具结果补进投影一起送审，超时用设置里的「顾问超时」。有实质建议时存进该会话的待发槽，下一次工具结果到达时在 `content` 末尾追加一个文本部件 `[顾问建议｜自动巡检]\n\n…`，返回 `{ content }`；宿主把它随工具结果一起写进会话，下一步请求是纯追加，不再触发 `cache_contract_violation`。`content` 是部件数组或字符串都支持，其他形状跳过并记日志。代价是建议晚一次工具调用到达；如果之后不再调工具，建议留在待发槽里不送。

- 本 App 自己的 `advisor` 工具结果跳过：主模型经 `tool_call` 调用它时，外层工具名是 `tool_call`，`details.bridgedTool.server` 是 `hana-advisor-mode`。
- 顾问失败、超时、读会话失败或并发已满时不留待发建议、不改工具结果，主循环照常进行；失败原因记一条 WARN。
- 按需咨询的失败会把原因写进工具结果，让主模型知道顾问没答上。

**换轮归零**。`agent/before-start` 钩子在每一轮开始时把该会话的工具执行次数清零、作废待发建议（记一次「丢弃」），并让首次提示重新生效；宿主在每次 run 起始时触发它一次，排队消息（follow-up）附着在已有 run 上，算同一轮。审阅在途时开始新一轮，审完的建议按轮次对不上，作废并记一条 WARN。没开 `app/hooks.agent-before-start` 时计数按整个会话累计，但每次追加前会读一次会话核对：审阅开始时记下当时的用户消息条数，追加前变多了，说明中间来了新的一轮，这条建议作废。核对时读会话失败按未过期处理，照常追加。

**子代理会话不参与**。钩子只给 `{ sessionId, sessionPath }`，没有会话类型标志，所以按路径区分：宿主把 agent 工具的子代理写在 `agents/<agent>/subagent-sessions/` 下，workflow 子代理写在 `agents/<agent>/workflow-sessions/` 下，这两类跳过，不计数、不建状态。主会话和 session 工具的子对话都在 `agents/<agent>/sessions/` 下，照常审阅。

**统计持久化**。每个会话的轮次、工具执行次数、首次提示标记和统计写进 `sdk.storage.global` 的 `stats:v1`（不占应用能力），App 进程重启（宿主重启、重装、Reload）后启动时读回并记一条 INFO。写回在后台做，钩子不 await；写回在途时再有变更合并成一次尾写，失败只记一条 WARN、等下一次变更再试。审阅在途锁和待发建议是一次在途审阅的临时状态，不持久化：重启后丢掉待发建议，计数相位与统计照旧。存储里的数据格式不认识（版本号对不上）时忽略并从零开始。

**交付前审阅**（设置里的独立开关，默认关）。`messages/post-assistant` 裁决钩子在每条 assistant 消息定稿时调用；只接「最终答复」：有非空文本、没有工具调用、不是报错或被中断的消息。命中后在后台请顾问用交付前审阅提示词对照用户原始需求与后续更正审一遍：没有实质问题回 `NO_CONCERNS`（只记静默）；有意见就构造一段 `[顾问建议｜交付前审阅]` 文本，核对用户请求未变（稳定用户条目 + 用户消息条数）、会话空闲（`session:context`：不在流式、不在压缩、没有排队消息）、本分支里还没有同内容顾问消息，再以 `session:send-custom`（`scope: "all"`，`customType: "delivery-review"`，`display: true`，`triggerTurn: true`）写回会话并起一个回合，由主模型修正或说明。聊天记录里会看到这条顾问消息；这仍然是答复后追加修订回合，不能保证未审答复不展示给用户。

交付审阅状态机按「稳定用户条目 id + 该请求后的新工具步骤（toolResult 条数与最后条目）+ 答复文本哈希」标识对象，随 `stats:v1` 持久化。每个用户请求最多 2 次尝试（首次 + 一次有新的实质工具步骤的修订复审；纯重述不复审）；同一对象技术失败不冒充通过，最多允许一次有界重试，且需等下一次钩子触发并间隔至少 5 秒（不启动定时器，循环触发不可能）；在途锁防并发；发送前后都回读分支检查同内容 `custom_message`，覆盖 `send-custom` 回包超时但已落盘、重复 post-assistant、重启与分支回退；旧 0.10.4 存档只有 `deliveryUserCount` 时，已在旧计数范围内的用户消息保守视为已审过，不重复审。审阅期间用户发了新消息、会话不空闲、发回失败或顾问报错时，记一条 WARN，不影响主循环；钩子不阻塞，超时用设置里的「顾问超时」。

**图片审阅**。按模型目录 `input` 是否包含 `image` 判断视觉能力（不硬编码模型名单）。支持视觉时只转发会话条目里最近的合规内联 base64 图片（最多 4 张，单张 base64 最多 2,000,000 字符，总计最多 5,000,000 字符，仅 png/jpeg/webp/gif），用 SDK 的 `{ type: "image", data, mimeType }` 结构放入顾问 user 消息；不自动转发全部历史，也不读取未授权的私有路径。实测发现宿主 1.6.71 的会话条目把用户附件存成带 `hanaImage` 元数据的文本块与 `[attached_image: 路径]` 标记，条目里没有图片字节，App 也没有读取附件字节的公开接口；这类引用型图片计为省略（`reference-only`），不转发。不支持视觉、引用型、图片非法、超限或已被压缩折叠时，图片只保留可见占位（`[图片 ×N · 已省略：…]`），提示词切到无图规则并明确说看不到图片、不要假装看过；混有文字与图片的工具结果同样保留省略标记。图片开销不混进文本字符预算，单独在元数据里报告附带/省略数量与原因。

**advisor 工具的可见性随介入方式变**。只有「按需咨询」才注册 `advisor` 工具（主模型能看到、能调）；「定期审阅」与「关闭」不注册，主模型在工具目录里看不到它。宿主在延后目录模式下没有按会话隐藏单个 App 工具的手段（`session:set-active-tools` 只改直接工具名单，`advisor` 是目录行，铸出来的 `app__…__advisor_…` 不在活跃名单里，差集为空），所以走动态注册 / 注销（`sdk.tools.register` 的回执 `disposeAsync()`）；注销的 `execute` 也会立刻回“工具不再可用”。注册表是全宿主共享的，切模式对所有会话同时生效。设置变更不推送，靠 5 秒的定时对账与各钩子（`before-start`、`post-execute`、`post-assistant`）里的对账发现；对账读设置用 `fresh` 跳过 3 秒 TTL。宿主在用户下一条消息提交时按目录契约指纹变化刷新工具目录，所以注销后目录行在下一次提交时消失（在那之前调用会得到“工具不可用”）。启动时若还没读到设置按默认值先注册（按需咨询），后续对账纠正。`/advisor-stats` 首行会报工具当前对主模型可见还是隐藏。

**成本看板**。只计量 token，不算钱：宿主账本的 `costTotal` 在本机为 0（模型没配单价）。token 数量在页面与 `/advisor_cost` 里按 K / M 展示（不到 1000 原样；千级一位小数，到 100K 起取整；百万级一位小数）。数据分两路：
- 顾问侧：每次顾问尝试（含失败）都记进 `attempts` 与最近明细；已返回（含静默 / 截断）且有用量时在本地累计 token，进 `stats:v1` 的全局 `usage`（总量、按 consult/review/delivery 分类、按天保留 14 天、最近 30 次明细，含真实 `cacheRead` / `cacheWrite`）和每个会话的 `advisorUsage`。`totalTokens` 优先用提供方给的值；缺总计时只取 input+output，不把缓存重复计入；成功但没有用量时单列 `unknownUsageCalls` / `usageKnown: false`，不编造消费。
- 账本侧：`sdk.usage.list({ sessionPath, limit: 500 })` 按会话路径取最近 500 条，按 `source.subsystem` 归成主模型（`session`）/ 宿主辅助（`utility`）/ 子代理（`subagent`）/ 其他；归组也保留真实 cacheRead/cacheWrite；每 60 秒重拉一次（5 秒定时器里按 TTL 检查），`/advisor_cost` 立即重拉；未授权（读到 `APP_CAPABILITY_DENIED`）后不再自动重试，等重启或 `/advisor_cost`。
- 看板与摘要口径：显示尝试次数与分布（已返回 / 静默 / 截断 / 超时 / 失败 / 取消打断）、真实 cacheRead/cacheWrite、未知用量次数；平均耗时明确区分「每次尝试（含失败/取消）」与「已返回调用均耗时」。缓存命中率不显示（提供方对缓存 token 与 input 的口径不可靠）。旧 0.10.4 快照缺 `attempts` / `cacheWrite` 时按 0 或用已记录调用回填。
- 快照：服务端拼好后写 `storage.global` 的 `cost:snapshot`，看板页 `ui/cost-board.html` 用 `hana.storage.global.get` 读（每 15 秒自检一次 + 监听变更）。页面不直连 HTTP。
- 未授权的样子：看板和 `/advisor_cost` 的账本栏显示「未授权 app/usage.read」并指向 设置 → 安全 → 应用能力，顾问侧数字照常。
- 启动竞态：重装/重启时 App 可能比宿主 `listening` 早几百毫秒启动，第一次 `usage:list` 会回 `No handler registered`。这被当作暂时失败：不写错误快照，5 秒后下一次对账重试；连续 3 次（约 15 秒）仍失败才显示错误。

**设置页**。`contributes.settings.ui` 指向 `ui/settings.html`（自定义设置页），schema 仍留在 `contributes.settings.schema` 给 `ctx.config` 做校验与默认值。页面用 `hana.api.fetch("settings")` 调本 App 的后端路由（`sdk.routes.register`）：`GET /routes/settings` 返回公开配置（不含 `timeoutMs` 内部值）与模型目录投影（provider / id / name / isCurrent / reasoning / thinkingLevels / defaultThinkingLevel / contextWindow），`POST /routes/settings` 只接受白名单字段、逐字段校验后 `sdk.config.setMany`，随即 `config.read({ fresh: true })` 刷新缓存并 `reconcileAdvisorTool()` 立即对账工具可见性。页面用自定义下拉（`createDropdown`：按钮触发器 + 绝对定位圆角菜单，支持键盘上下键 / Enter / Esc / 点击外部关闭），每个控件选完就发一条 patch，队列串行；成功后右下角浮层提示「已自动保存」（2.2 秒），状态行也显示 HH:MM:SS；失败显示原因。切换供应商时模型自动选该供应商第一个，思考档次在当前模型不支持时清空。路由注册失败只记一条 WARN，其余功能照常。

**设置页配色**。页面颜色全部取自宿主主题 CSS 变量（`--bg` / `--bg-card` / `--text` / `--text-muted` / `--border` / `--accent` / `--accent-rgb` / `--accent-light` / `--overlay-light` / `--shadow` / `--danger`）：`followHostTheme` 从 `hana.theme` 快照取当前主题名与 `cssUrl`（auto 主题用 `palettes[appearance]`），给 `<html>` 设 `data-theme`，把主题样式表拉下来写进 `<style data-hana-theme-style>`；主题变更时经 `hana.theme.subscribe` 重拉。读不到主题时退回暖纸色默认值。

**并发**。单 App 最多 8 个并发模型请求。定期审阅全局超过 6 个并发就跳过本次，每个会话另有自己的在途锁。

## 验证

```powershell
$env:HANA_ROOT = "<server>"
node "$env:HANA_ROOT\scripts\validate-app.mjs" --dir <本目录> --json
node "$env:HANA_ROOT\scripts\validate-app.mjs" --dir <本目录> --smoke --json
```

`../tests` 里是 `node:test` 单测和一个用假宿主跑通 `index.js` 的集成测试，不打进安装包。`node --test` 会给每个文件派生子进程；环境禁止派生子进程时，逐个文件直接跑 `node ../tests/<文件>.test.mjs`。

## v1 不做

按 Agent 的差异化配置。

## 目录

```
manifest.json
index.js                 工具可见性对账、钩子、斜杠命令
lib/config.js            设置、默认值、校验、短 TTL 缓存
lib/context.js           entries → 顾问输入文本投影
lib/advisor.js           调模型、解析事件、超时
lib/prompts.js           三套提示词、静默判定、巡检建议文本、交付前审阅文本
lib/state.js             每会话计数、在途锁、并发闸、统计序列化/恢复
lib/stats-store.js       统计落盘（stats:v1）、启动加载、合并写回
lib/cost.js              顾问用量累计、账本汇总、看板快照与 /advisor_cost 摘要
ui/advisor-card.html     按需咨询的建议卡片
ui/assets/markdown.js    建议正文的轻量 Markdown 渲染（DOM text node，无 innerHTML）
ui/cost-board.html       顾问成本看板（整页卡，卡片中心打开，占满右侧区域）
ui/settings.html         设置页（自定义：下拉选模型与思考档次，改后即生效）
ui/assets/advisor-settings.js / .css  设置页脚本与样式
ui/assets/               卡片样式、脚本、本地 UI SDK、卡片封面
assets/icon.png
skills/advisor-protocol/SKILL.md
```
