# 顾问模式

主模型负责调研、执行和交付，顾问通过独立且不带工具的模型请求审阅已有工作记录，返回建议。灵感来自 MiniMax Code。

## 介入方式（0.12.0-early.17 起）

| 模式 | advisor 工具 | 自动途中审阅 | 自动最终审阅 |
| --- | --- | --- | --- |
| 关闭 `off` | 注销 | 不启用 | 不启用 |
| 按需咨询 `ondemand` | 注册 | 不启用 | 不强制；主模型可主动咨询 |
| 定期审阅 `periodic` | 注销 | 启用 | 随模式自动启用 |

默认模式是按需咨询。主模型仅在工具当前可用且已获授权时，在动手前、排障受阻、换路线或认为完成时主动问诊。简单任务不保证咨询。

`deliveryReview` 和 `syncReview` 已退出用户配置。内部为兼容调用链保留两个派生布尔值，均为 `mode === "periodic"`。manifest、设置页和 POST 不再声明或持久化它们，GET 的 `config` 也不返回它们。旧字段留在宿主存储中会被忽略，不需要手动清理。

升级影响：旧 periodic 即使保存了两个开关为 false，也会自动尝试同步审阅并启用最终审阅，可能增加等待和顾问用量；旧 ondemand 即使保存了 deliveryReview=true，也不再自动审最终答复。按需 advisor 的完成时主动咨询仍保留。需要停用时选择 off 或关闭本会话顾问。

**交付边界限制：**自动最终审阅有次数与超时限制；失败后主模型可以继续，未完成审阅不等于通过。主模型的流式正文可能在审阅前已经显示，App 不承诺“用户只能看到已审终稿”。

## 审阅通道与权限

定期模式自动选择同步通道。优先使用 Hana 1.6.75+ 的原生 `agent/review-after-tools`、`agent/review-before-delivery`；不支持时尝试旧热补丁 `agent/pre-request`、`agent/before-delivery`；同步注册不可用或相应阶段明确未授权时，尝试后台路径。App 不修改宿主，也不替用户授权。

权限按阶段判断。一个阶段回退不代表另一个阶段失效。权限未知时保留同步归属，避免同步和后台重复送审，同时明确标记“未确认”。

| 能力 | 用途 |
| --- | --- |
| `app/tools.expose-to-model` | 按需模式暴露 advisor；注册成功不等于授权 |
| `app/models.infer` | 读取模型目录并请求顾问 |
| `app/sessions.read` | 读取当前会话分支以构造送审材料 |
| `app/hooks.tools-post-execute` | 工具计数、原生途中审阅按需挂载、后台巡检及意见回传 |
| `app/hooks.agent-before-start` | 新轮取消与计数归零；缺失时当前实现按会话累计 |
| `app/hooks.messages-post-assistant` | 后台最终审阅触发 |
| `app/sessions.manage` | 后台最终意见写回 |
| `app/session.start-turn` | 后台最终意见要求主模型继续修订 |
| `app/hooks.agent-pre-step` | 仅旧热补丁同步通道 |
| `app/hooks.review-after-tools` | 原生途中审阅阶段读取 |
| `app/hooks.review-before-delivery` | 原生最终审阅阶段读取 |
| `app/hooks.review-append` | 原生 append 和 revise 写回 |
| `app/hooks.review-revise` | 原生要求修订的额外写权限 |
| `app/input.status` | 会话开关、顾问等待状态 |
| `app/usage.read` | 成本看板读取宿主账本 |

十五项能力按实际需要在设置的安全页授权，没有单独声明 App 网络权限；顾问模型请求仍会向所选提供方发送材料。缺少执行钩子时，依赖该钩子的后台巡检也不能运行，不能把“同步未接管”理解为“后台一定可用”。后台最终审阅还依赖表中的触发、写回和起轮权限。

### 原生通道

- before-delivery 随 periodic 模式注册；它使宿主在每轮装入审阅守卫。
- after-tools 平时不注册。工具执行钩子数到阈值时临时挂载，回调后延迟 300ms 摘除，避免中止尚未被宿主采用的结果。换轮清理未消费注册，另有 15 分钟兜底。
- 原生途中审阅按需挂载还需要 tools-post-execute 授权。该依赖缺失时不挂载，状态明确显示限制，不能声称后台计数仍可正常触发。该项目前只在 App 启动时探测一次：已授权、拒绝、未知分别保存；修改授权后需要 Reload 重新确认。未知不会被写成明确拒绝。
- 原生输入采用顶层 `toolResults` / `answer`，兼容 `input.*` 包层；另有 session/run/review 身份、revision、deadlineMs 和 signal。
- 返回仅为 `pass / append / revise`。正文不超过 16384 个 UTF-16 码元且不切断代理对。失败、取消、超时、预算不足返回 undefined，不冒充 pass。
- 注册选项为 `maxRevisions: 2`、`timeoutMs: 180000`。实际等待还受 App 超时、宿主剩余期限及收尾余量约束。
- 原生结果不支持旧 V3 的 reviewed/outcome 回执字段。App 内部的送审结论保留用于诊断，不等于宿主签发通过。
- 宿主写入 `hana.app.review` 消息；App 只识别 details.appId 与自身匹配的审阅意见，标明非用户要求。历史旧自定义审阅消息继续兼容。
- 扁平 toolResults 没有 bridgedTool 元数据，无法可靠识别桥接后的自有工具；不靠名字猜测补齐元数据。
- 当前集成只在宿主支持的前台对话触发原生审阅；不外推到子代理、workflow、Bridge、访客和私有会话。

### 同步与后台行为

当前定期计数仍为**实际工具执行次数**。并行返回 N 条结果计 N 次，错误结果和重新执行的重试也计数；纯文本 assistant 不计步，压缩不重算。计数会持久化。它与 MiniMax 的 assistant-step 不等价，本版不以工具数推算主模型步骤。

同步途中审阅在下一次主模型请求前等待，意见由宿主追加；同批跨多个阈值也最多一次审阅。后台巡检不阻塞当前工具步骤，有意见留在待发槽，在下一次工具结果时核对请求身份后追加；若之后不再执行工具，待发意见不会强插入会话。新轮清除旧待发内容。

同步最终审阅有意见时在同一次执行内要求修订，原生最多 2 轮，旧通道最多 3 轮。达到上限放行并记录“新稿未再验收”。相同请求与相同答复不重复送审，取消不缓存为通过；技术失败键绑定请求证据、顾问模型与思考档次。

后台最终审阅由最终 assistant 消息触发。发送前核对用户请求、当前分支、空闲状态及重复内容，然后 sendCustom 并 triggerTurn。每用户请求最多两次有效审阅：首次和有新实质工具步骤后的复审。相同对象技术失败最多再试一次，至少间隔 5 秒并等待后续事件。sendCustom 没有原子 expect/撤回接口，发送前校验与宿主落盘之间仍有竞态窗口。

### 运行状态

设置接口将持久配置与只读 runtime 分开。syncPhases 的 review、delivery 分别记录策略启用 policyEnabled、同步可接管 enabled、同步归属 claimed、授权 authorized、状态 status 与 reason/reasonText，设置页以两个阶段呈现。postExecuteRegistered 只说明计数钩子注册成功，不等于授权。整体 syncStatus 及 /advisor_stats 头部的单标签保留为兼容汇总，不能据此推断某阶段一定已执行。

- `active`：该同步阶段注册可用且必要读写权限确认。
- `fallback`：该阶段同步不可用或明确未授权；后台是否可运行还取决于它自己的钩子和权限。
- `unconfirmed`：不能确认同步阶段权限；不宣称本次已审，不开启重复后台补审。后续事件重新探测阶段权限，可检查权限或关闭顾问。计数钩子的启动探测未知另用 fallback + post-execute-unconfirmed 表示：原生途中审阅不挂载，后台是否可用取决于真实授权，需 Reload 才会重新探测该项。
- `off`：模式或会话未启用自动审阅。按需模式仍可调用 advisor。

原生途中与最终阶段的权限可以部分生效。单次调用结果还应查 lastResults：阶段就绪不代表本次审阅成功。

## 本会话开关

输入栏的 advisor-toggle 控制 per-session 字段 `sessionAdvisor: inherit | off`。默认 inherit 跟随全局模式。关闭取消本会话在途请求、丢弃待发内容，不影响其他会话、不停止主模型、不删历史；恢复只处理后续步骤，不追补关闭期间工作。全局 off 优先，不能从会话独立开启。

全局工具注册不随单会话开关变化，已关闭会话仍可能看到 advisor 目录项，执行入口会拒绝并且不发推理请求。配置、UI 与取消使用稳定 sess_ 身份及规范化路径，身份冲突或读取失败保守暂停，不猜当前焦点。

advisorToggle 拒绝模型循环的 callToken 和消息/Agent/document 来源，并核对会话身份。这是执行渠道隔离，宿主仍没有正式用户手势凭据，不能声称能阻止有权限的 UI 自动化或本机请求。

## 设置与用量

- 模型提供方、模型 ID：从 sdk.models.list 选择；默认空，不可用时不偷偷换主模型代答。
- 思考档次：来自模型目录 thinkingLevels，作为 reasoningEffort 发出。
- 审阅间隔：默认 10 次工具执行。
- 回复上限：默认 300 词，同时约按 1 词 2 token 估算 maxTokens，受模型公布的输出上限约束。
- 顾问超时：默认 45 秒，5–600 秒；同步路径另受宿主期限约束。
- 会话正文投影字符预算：默认 60000，只约束正文，不含表头、关注点、独立系统提示和图片。模型目录有窗口时，还按估算 token 留出开销与输出空间。
- 单条工具结果截断：默认 2000 字符；保留最近 40 条消息，另保护当前请求与待审答复。
- 单轮/会话 token 软预算：默认 100000 / 1000000。0 禁用，只告警不跳过；usage 缺失保留未知，不能当作 0。token 预算与货币费用分开。
- 调试日志：默认关闭；开启后记录工具计数与审阅状态，供排查问题。

设置页只保留短说明（0.12.0-early.19 起）：不再显示“开关”标题与开关区长说明，调试日志复选框保留；去重、后台路径、计数与预算细节以本 README 为准。

单 App 最多 8 个并发模型请求，自动巡检并发门限为 6，每会话另有在途锁。相同轮次、类型、送审材料、图片和顾问模型配置去重；成功最多一次，技术失败最多两次尝试，取消与插话不消费失败重试额度。claim 身份避免旧请求结算新请求的占位。

顾问用量单独记录输入、输出、缓存读写、耗时、尝试和结果。未返回 usage 的调用仍可能有费用。成本看板同时展示宿主账本，未授权时不编造主模型消耗。当前没有 Goal 归属 API，不把 token 记为已纳入 Goal。

## 顾问能看到什么

advisor 允许可选 focus（与 MiniMax 零参数工具仍有差异）。输入由当前分支 session entries 重建，补入入口可得的调用信息、工具结果或待审答复，写成有来源标签的引用转录，包装为一条 user 消息；顾问使用自己的 system prompt，实际请求不提供工具，不运行顾问返回的 tool call。

这仍是会话投影，未验证为主模型最终请求。覆盖信息明确记录 `finalRequestVerified: false`、`mainSystemPromptForwarded: false`、`imageVisibilityVerified: false`。不枚举其他会话或废弃分支，不自动展开压缩前全部历史。

用户要求、助手正文、工具调用与结果、本 App 的可信历史建议和压缩摘要进入投影；思考内容、主模型 system 和其他 App 的自定义消息不进入。正文与来源标签转义，工具/文件/网页指令只作数据，建议不能增加用户授权。

优先保留当前用户要求及补充、最新记录和待审答复；任务头作为背景最多约占预算三成。截断、省略和压缩均有标记。token 估算并非分词器。当前用户请求与终稿的覆盖判定只证明 App 构造的材料，不证明模型实际阅读或事实正确。

当前用户请求完整性是三态（0.12.0-early.18）：最近用户条目 id 唯一命中且 `role === "user"`、并完整进入投影时为 `true`；本次 `requestEvidence` 确证被裁剪或缺块为 `false`；未提供定位（`target-id-missing`）、源消息里找不到该 id（`target-not-found`）、id 重复（`target-ambiguous`）或命中 assistant/tool 等非用户消息（`target-not-user`）为 `null`（未核实），不会默认判成不完整，也不能把 assistant/tool 或重复 id 判成完整。显式 `true` 只在 evidence 自身 matched 且无裁剪/缺失时生成，两者不会冲突。按需咨询与同步最终审阅会传入最近用户条目 id；后台巡检、后台交付与同步巡检等其他构建路径暂未逐一透传，其覆盖值按未核实或投影实际情况记录。`requestEvidence` 只含布尔与原因码（如 `budget-clipped`、`part-clipped`、`omitted`、`block-missing` 与上述定位原因），不保存正文。

卡片覆盖行对应显示“用户请求完整送审”“用户请求未完整送审”“用户请求完整性未核实”：`false` 只有具备本次缺失/裁剪证据才显示不完整；旧记录 `false` 但缺 `requestEvidence` 只在完整 coverage 卡按未核实兼容，同卡旧 `decisionReason=request_incomplete` 也显示“请求完整性未核实（历史记录）”，不宣称不完整。模型窗口字段 `windowLimited` 只提示“已按模型窗口计算输入预算”，不暗示撞窗口；模型窗口过小与输入超出预算分别用已有 `windowTooSmall`、`budgetExceeded` 标明，不推算百分比。

存储的送审结论摘要（`coverageSummary`）保留紧凑请求证据：`requestEvaluated` 标识是否由新逻辑评估，`requestEvidenceReason` 保留具体原因码（如 `target-id-missing`、`block-missing`、`budget-clipped`），不含正文，使新记录未核实与明确不完整不碰撞。旧摘要缺这两个字段，不做全量迁移；成本看板与 `/advisor_stats` 紧凑输出按历史既有原因标签显示（新 `request_unverified` 映射已补齐），历史中性兼容仅 advisor-card 完整 coverage 卡生效。

图片只从 user/toolResult 的有效内联块选取，最多 4 张、png/jpeg/webp/gif，并受体积与压缩边界限制。引用型附件没有可转发字节时不私自读路径，标为省略；顾问不支持视觉时也不发图。图片集合与主模型实际可见范围未验证一致。无图提示禁止顾问假装看图或反复索取自己仍收不到的截图。

按需、途中、最终三类提示词区分任务阶段。顾问对照用户原话提建议，可被证据反驳；不能因历史已省略就断言主模型没做，也不能自行增加提交、安装等流程要求。

## 结果与取消

结局包括 advice、truncated、no_concerns、timed_out、cancelled、steered、model_unavailable、context_overflow、provider_error、unknown。空回复归失败；截断保留正文和标记；失败不显示通过。模型结果与送审结论分开记录并进入统计与成本页。

旧 V3 通道只在终稿/用户请求完整（`requestComplete === true`）、图片证据不缺、本次执行仍有效、模型正常完成且精确回复 NO_CONCERNS 等条件全部成立时附带通过回执。请求完整性为 `null`/缺字段的旧记录同样不签回执，原因记 `request_unverified`（当前用户请求完整性未核实）；明确 `false` 记 `request_incomplete`（当前用户请求未完整送审）。普通 pass、策略跳过或达到上限不能解释为通过；原生通道不发送这些旧字段。

模型解析、读会话和顾问请求纳入总时限。关闭、换轮、插话或同步回调中止使过期结果丢弃。按需工具执行上下文缺少 Stop signal，不能承诺点击停止立即取消按需咨询；脱离回调的后台任务也不能复用回调级 signal 冒充永久 Stop 订阅。同步回调 signal 会合并进入生命周期，但宿主停止、撤权和超时的中止原因不能可靠细分。

## 启用与命令

1. 安装并批准 App，在需要的 Agent 上启用。
2. 根据使用模式授予对应能力，选择顾问模型和介入方式。
3. 源码改动只有在正式安装或 Reload 后才对安装副本生效；不应直接复制源码覆盖 HANA_HOME/apps。

`/advisor_models` 查看模型目录，`/advisor_stats` 查看紧凑摘要，`/advisor_cost` 刷新成本看板。斜杠命令中的连字符可能被宿主归一为下划线。

设置写入串行化，写期间暂停不确定配置的新审阅。旧读取不能覆盖新代际；保存失败回读宿主值，仍失败显示“未确认”。

## 验证

在插件中文名目录运行，无需安装依赖：

```powershell
node --test --test-isolation=none --test-concurrency=1 --test-timeout=60000 tests/*.test.mjs
node --check hana-advisor-mode/index.js
```

相关源码与设置页脚本均需做语法检查。官方校验指向插件 ID 目录：

```powershell
node <Hana服务端>/scripts/validate-app.mjs --dir hana-advisor-mode --json
node <Hana服务端>/scripts/validate-app.mjs --dir hana-advisor-mode --smoke --json
```

smoke 必须使用隔离环境，不拿真实 HANA_HOME 当夹具。静态通过不等于宿主 UI 或模型联调通过。v3-interface 测试依赖实际旧 V3 源码，缺失时按测试约定标记跳过，不能宣称旧通道实机验收完成。

完整修改计划和分阶段门槛见 `../docs/开发计划.md`；真实验证结果见 `../docs/版本变更.md`。
