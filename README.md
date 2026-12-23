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

**子代理不使用顾问（0.12.0-early.22 起）：**`subagent-sessions/` 与 `workflow-sessions/` 下的子代理会话不参与顾问模式。宿主工具目录全宿主共享，App 进程无法按会话注销目录项，因此 `advisor`、`advisor_image_probe`、`advisorToggle` 的执行入口统一 fail-closed：会话路径命中这两段就返回拒绝文案，不读配置、不建状态、不读资源、不发模型，也不改 per-session 设置；定期审阅的 post-execute、before-start、post-assistant、legacy pre-request 与 before-delivery 钩子同样跳过子代理。这只是执行入口的拒绝，不等于工具从子代理看到的全局目录中消失。缺路径或主会话路径的调用保持原有行为。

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
| `app/resources.read` | 用于 `advisor_image_probe` 诊断及按需咨询解析当前会话最新 1 张可信引用图片；宿主权限本身仍是通用资源读取能力，本 App 只在执行入口按当前会话与可信元数据收窄调用范围，不表示宿主授予的权限被缩窄 |

十六项能力按实际需要在设置的安全页授权，没有单独声明 App 网络权限；顾问模型请求仍会向所选提供方发送材料。缺少执行钩子时，依赖该钩子的后台巡检也不能运行，不能把“同步未接管”理解为“后台一定可用”。后台最终审阅还依赖表中的触发、写回和起轮权限。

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
- 回复上限：默认 300 词，同时约按 1 词 2 token 估算回答预算，受模型公布的输出上限约束。配置了思考档次（或模型声明 reasoning 但未指定档次，按模型默认档次；缺省按 medium）时，回答预算之外再叠加思考预留额度（minimal 1024 / low 2048 / medium 8192 / high 16384 / xhigh 16384 token，总预算仍不超过模型 maxTokens）；思考与正文在提供方 max_completion_tokens 内合计，此预留只能降低推理耗尽上限导致空回复的风险，不能保证正文一定不被截断。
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

图片只从 user/toolResult 的有效内联块选取，最多 4 张、png/jpeg/webp/gif，并受体积与压缩边界限制。引用型附件默认不私自读路径，标为省略；按需咨询在模型支持视觉且宿主提供正式资源接口时，仅额外尝试解析当前分支最近 1 张可信引用图（见下节）。顾问不支持视觉时既不读资源也不发图。图片集合与主模型实际可见范围未验证一致。无图提示禁止顾问假装看图或反复索取自己仍收不到的截图。

### 图片读取最小诊断（0.12.0-early.20）

`advisor_image_probe` 是独立诊断工具，不接入常规 advisor 输入，不调用任何模型，也不记录到顾问用量。它不带任何模型可填参数（拒绝 fileId/path/sessionId 等额外参数），只在用户明确要求诊断当前会话图片读取时调用，不自动调用；执行时必须为按需咨询模式、会话顾问未关闭、配置身份已确认且存在真实 callToken。

- 只使用宿主盖章的稳定 `sess_` 会话身份与真实 `callToken`，不信任模型参数；资源 ref 显式带上调用上下文的 `sessionId`，`sdk.sessions.entries` 若返回非当前会话即拒绝。资源调用只使用正式 `sdk.resources.stat/read({ kind: "session-file", fileId, sessionId })`，不附加自造 SDK options，也不回退裸文件系统。
- 分支必须能严格确认：`leafId` 非空、存在、条目 id 唯一且父链无环/无断链；任一不满足直接 `branch-unconfirmed`，不会退回全量条目或 `linearizeEntries` 的顺序 fallback，也不读资源。
- 从当前分支压缩后的最近一条可信 `hanaImage` 元数据（`user` + `source=user` 或 `toolResult` + `source=tool`）选一张；文本里的 `[attached_image: …]` 或伪造 JSON 不算图片引用，压缩前图片、assistant 图片与来源不匹配都拒绝。
- 读前校验元数据形状（version/occurrenceId/fileId/assetRevisionId/mimeType/encodedBytes）且单张上限 512 KiB；stat 必须存在、非目录、`version.size` 为安全正整数且与 `encodedBytes` 一致；read 返回内容只接受 Buffer / Uint8Array / 严格 Buffer JSON，不猜 base64，其他形状拒绝；字节长度、图片魔数与 sha256 必须分别与元数据一致。
- 读取前后重查配置代际、会话控制代际与条目叶节点/最近用户（包含换用户与分支切换）；最后一次配置确认后再做最终 entries 复核（最后一个 await），之后只做同步校验与哈希/魔数比较再返回；取消或变更期间结果不会成功。
- 成功只返回 `success/status/readable/mimeType/bytes/hashMatched/entryId/occurrenceId/assetRevisionId/fileId` 等安全字段；失败返回独立 `reason`（如 `resource-denied`、`no-image`、`compacted`、`too-large`、`size-mismatch`、`mime-mismatch`、`hash-mismatch`、`config-changed`、`session-changed`）。结果、文本与日志不包含图片字节/base64、文件路径、callToken 或原始错误路径。

`app/resources.read` 在本 App 仅用于诊断链路与按需咨询最近 1 张引用图片解析，但宿主批准的是全局 always 通用资源读取权限，不是宿主级同会话隔离；本 App 只是在代码里自限为当前调用会话（显式 sessionId + 元数据来源 + 前后控制/叶节点核对），这不等于权限本身被缩窄。

本诊断走通用 ResourceIO 通道，不声称与宿主完整图片/媒体校验等价：没有专用 symlink 校验，也不解析完整图片容器或像素；只做大小、sha256、魔数验证。读取成功只说明该引用可通过资源接口取回并匹配元数据，不代表图片被发送给顾问或模型看到。

### 按需咨询引用图片（0.12.0-early.21）

仅按需咨询（`ondemand`）用户调用 `advisor` 的路径会把当前分支压缩后最近 1 张可信 `hanaImage` 引用图接入本次顾问请求；定期审阅、后台巡检、交付审阅与同步通道全部保持原 `collectImages` 行为，不读取图片资源。

- 仅在顾问模型 `input` 声明图片且宿主提供正式 `sdk.resources.stat/read` 时尝试；模型不支持图片就不读资源。读取器与 `advisor_image_probe` 共用同一严格核心：稳定 `sess_` 会话、真实 `callToken`、strict branch、512 KiB 上限、`stat` 大小/类型、`read` 字节长度/魔数/sha256 与控制代际/turn/最终 entries 复核。不解析正文路径/URL/SessionFile `fileId`，不绕过认证，不回退裸文件系统。
- 只取最新 1 张，不额外提取其他历史引用；最多仍为 4 张且单张 base64 与总大小沿用原限制。成功时在 `collectImages` 基底上只把对应那一条逻辑引用记录原地标 `included:true / reason:"included" / attachmentIndex / resolved:true`，`source` 仍为 `reference`；按消息内顺序配对 metadata 与记录（`attached_image` marker 常在 part0、`hanaImage` 在 part1，不按相同 partIndex 猜测或添加重复图片）。映射歧义拒绝附图并标 `unknown`。其他历史 `compacted`/`reference` 记录原因保留。
- 投影占位、图片系统提示、`coverage.evidenceIncomplete` 均由最终实际 `imageInfo` 生成；`images.resolution` 记录是否尝试与安全原因码，`images.reason` 失败时给出具体代码（如 `resource-denied`、`too-large`、`hash-mismatch`、`unsupported-version`、`unknown`、`projection-omitted`/`projection-clipped`），卡片提供可读映射。
- 入口 read 的严格分支快照作为基线：附图准备器的二次 read 必须与入口完全同份，模型前最终守卫对成功与资源失败降级两条路径都重新 confirmConfig 再 entries 并比对同一快照；生命周期、配置、换轮或分支失效时不发任何模型请求。
- 新 resolved 图片只在承载消息真实进入最终投影且未被 omitted/partClipped/budgetClipped 时才附带；否则降级该记录为 `projection-omitted`/`projection-clipped`，移除该图、重排 attachmentIndex 并重建一次 prompt，不扩充历史预算；原 inline 行为不动。投影头说明已改为“图片仅限本次实际附带的内容”，不把引用图误称为内联块。
- 资源拒绝/缺失/过大/大小/魔数/哈希不符等失败仍继续文字咨询并在 `images` 记录具体原因，不标 `included`、不默默假装看图。
- 实际读取产生的 `filePath`、`error.message`、字节/base64 不送入顾问、卡片存储或日志；字节只进入本次模型请求与去重指纹。模型前最终守卫顺序为 confirmConfig 后 entries，最后 `await` 是 entries 快照复核，之后只做同步校验再启动模型流。限制：该链路不是宿主级原子事务，不能声称与主模型最终请求完全一致。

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
