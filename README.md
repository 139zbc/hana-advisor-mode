# 顾问模式

便宜的主模型继续跑自己的循环。到了关键节点，它向一个更强的顾问模型问一句。顾问不挂工具，只读当前对话，回一段短建议，然后立刻让开。灵感来自 MiniMax Code 的顾问功能。

App 做三件事：主模型主动问、每做满若干次工具自动看一眼、最终答复时可选再看一眼。它不替主模型改文件，不判断任务已经做完，也不把建议发到别的会话。定期审阅发生在工具结果返回之后，不会把当前这一步按住。交付前审阅是答复已经写出之后再追加一轮，不能保证没审过的那段话不出现在屏幕上。

## 权限

清单申请十一项，没有网络权限：

- `app/tools.expose-to-model`：让 `advisor` 出现在模型工具列表里。只有「按需咨询」会注册它。
- `app/models.infer`：读模型目录，调用顾问模型。
- `app/sessions.read`：读当前会话，做成顾问能看的文本。
- `app/hooks.tools-post-execute`：定期审阅。关掉后主循环照常，只是不再自动送审。
- `app/hooks.agent-before-start`：新一轮开始时把计数清零，并作废还没送出的建议。关掉后计数按整个会话累计。
- `app/hooks.messages-post-assistant`：交付前审阅。开关默认关；这项能力关掉，就只是不会自动审。
- `app/sessions.manage`：把交付前意见写回会话。
- `app/session.start-turn`：这条意见会再起一轮，让主模型修正或说明。
- `app/usage.read`：看板读取宿主用量账本。不开时顾问自己的数字仍在，账本那几栏显示未授权。
- `app/hooks.agent-pre-step`：Early 同步审阅。热补丁里 `agent/pre-request` 与 `agent/before-delivery` 两个新钩子映射到这项权限；不开时同步钩子拿不到回调。
- `app/input.status`：等待顾问时在输入栏显示「顾问审阅中」。清单在 `contributes.ui.inputStatus` 声明了一项 `advisor-review`（静态文案「顾问待命」）：空闲时 App 用 `visible: false` 隐藏，等待时显示。钩子给的 `session.sessionId` 是 Pi 的会话 UUID，宿主对 `inputStatus.set` 只认清单里的 `sess_` id，所以按 `sessionPath` 从 `session:context` 的回包反查并缓存；任何一步失败就静默跳过，不影响审阅。

十一项都在设置「安全」页的「应用能力」里，默认关闭，需要自己打开。少了对应的一项，相关动作会被宿主拒绝。用量账本未授权时页面会写明缺哪一项，不会把空数字当成零消耗。

## 设置

- **介入方式**：默认「按需咨询」。可选关闭、按需咨询、定期审阅。只有按需咨询注册 `advisor`。
- **顾问供应商、顾问模型**：默认空。下拉来自 `sdk.models.list()`。
- **思考档次**：模型默认。选项取自所选模型的 `thinkingLevels`，不支持思考的模型禁用。选中的值作为 `reasoningEffort` 传出。
- **审阅间隔**：10 次工具调用。
- **顾问回复上限**：300 词。同时按大约 1 词 2 token 估算 `maxTokens`，再被模型公布的输出上限截断。词数和 token 数不是同一个单位。
- **顾问超时**：45 秒，可设 5–600。超时后以 `timed_out` 放行。
- **送审上下文字符预算**：60000。模型目录给出 `contextWindow` 时，还会用估算 token 扣掉系统提示、输出、表头和安全余量，取两者中更小的有效预算。
- **单条工具结果截断**：2000 字符。
- **保留最近消息条数**：40。这 40 条尽量保留；当前用户要求与补充、最新记录、最新待审答复另有保护。
- **调试日志**：关。打开后，每次工具结果记一行：工具名，以及有没有追加建议。
- **交付前审阅**：关。每个用户请求最多 2 次有效审阅。介入方式为「关闭」时不生效。
- **同步审阅（Early）**：关。打开后定期审阅改为在下一步模型请求前同步等待顾问（`agent/pre-request`），建议由宿主持久追加；交付前审阅改为同一次执行内修订（`agent/before-delivery`，宿主最多 3 轮）。需要 `app/hooks.agent-pre-step`；旧宿主不认新钩子时自动退回后台方式。

命令行 `/advisor_models` 可以查看目录文本，设置页不必手填 provider 和模型 id。

## 启用

1. 把本目录安装到 `<HANA_HOME>/apps/hana-advisor-mode/`，目录名必须等于清单里的 `id`。也可以装打包后的 zip。批准在市场「已安装」页的 App 类目。
2. 打开上面九项里你要用到的能力。按需咨询至少需要工具暴露、模型推理和读会话。定期审阅再加 `post-execute`。交付前审阅再加 `post-assistant`、`sessions.manage` 和 `start-turn`。
3. 打开「设置 → 顾问模式」，选好顾问供应商、模型和思考档次，把介入方式改成「按需咨询」或「定期审阅」。
4. 在要用它的 Agent 上启用本 App。介入方式是整份 App 一份，目前不能按 Agent 各配一套。
5. 改完源码后，在 App 详情页点 Reload。

斜杠命令名里的 `-` 会被宿主收成 `_`。菜单里是 `/advisor_cost`、`/advisor_stats`、`/advisor_models`。手打 `/advisor-cost` 也会进同一个命令。

## 问一次之后发生什么

**按需咨询。** 主模型在动手前、排障受阻、换路线前、交付前调用 `advisor`。可以带一个 `focus`，那只是它希望顾问多看一眼的点，盖不过用户自己的话。成功时工具结果带上建议正文和那张卡。失败时把原因写进工具结果，主模型可以继续，这次失败计入统计。切到「定期审阅」或「关闭」后，`advisor` 会注销；目录行在下一条用户消息提交时消失，在那之前调用会得到「工具不再可用」。注册表全宿主共享，一切模式，所有会话一起变。

**定期审阅。** 每个会话数工具执行次数，满「审阅间隔」就在后台送审。`tools/post-execute` 在工具结果落盘前运行，宿主给这个回调大约 30 秒，所以钩子里不等顾问。有实质意见就放进待发槽，下一次工具结果末尾追加：

```
[顾问建议｜自动巡检]

…
```

方向正常时顾问只回 `NO_CONCERNS`，不追加，记一次「静默」。建议因此晚一次工具调用。之后如果不再调工具，意见留在槽里，不会硬插进对话。本 App 自己的 `advisor` 结果不计数。子代理会话写在 `subagent-sessions/` 或 `workflow-sessions/` 下，也不计数。主会话和 session 工具开的子对话在 `sessions/` 下，照常审。

**交付前审阅。** 主模型写出一条没有工具调用的最终答复后，后台用另一套提示词再看一遍。没有实质问题就静默。有意见则写成 `[顾问建议｜交付前审阅]`，核对用户请求没变、会话空闲、本分支还没有同一段意见，再用 `session:send-custom` 写回，并 `triggerTurn: true` 起一轮。每个用户请求最多两次有效审阅：第一次，加上一次有了新工具步骤的复审。同一对象技术失败最多再试一次，而且要等下一次钩子，间隔至少 5 秒。纯改写不算新步骤，不会反复审。

**换一轮。** 新的用户回合开始时，工具计数归零，还没送出的定期建议作废。附着在当前 run 上的排队消息算同一轮。审阅还在路上时用户开了新一轮，回来的建议对不上轮次，就作废。

**Early 同步审阅（0.12.0-early.1，需在设置里打开「同步审阅（Early）」）。** 本机热补丁宿主在 Pi 的 `turn_end` boundary 里派发两个新钩子：有工具结果时调 `agent/pre-request`，无工具调用的最终答复调 `agent/before-delivery`。打开后，定期审阅改为到点时同步等顾问（超时取「顾问超时」与宿主等待预算的较小值，宿主默认 180 秒、可用 `HANA_APP_HOOK_TIMEOUT_MS` 调整），返回 `{ action: "append", entries: [...] }` 由宿主把 `app:hana-advisor-mode/patrol-review` 写进会话并继续下一步；交付前审阅返回 `{ action: "revise", entries: [...] }`（`app:hana-advisor-mode/delivery-review`），同一次执行内继续修订，同答复不重复审，到 3 轮上限放行并记日志。等待时宿主 signal 中止或会话出现排队消息（用户插话）都会取消等待，迟到结果不落盘；等待期间尝试用 `inputStatus` 显示「顾问审阅中」。旧宿主不认新钩子时自动退回上面的后台方式。

## 顾问实际读到什么

顾问拿到的是一段文本投影。原始消息不会整包送进去：

```
[用户] …
[助手] …
[助手→工具] web_fetch {"url":"…"}
[工具结果 web_fetch] …
[工具错误 xxx] …
[顾问意见·运行时（本应用交付前审阅，非用户要求）] …
[宿主压缩摘要（非用户原话，早期细节可能已丢失）] …
```

思考内容、system 节点，以及其他 App 的自定义消息，都不进去。只有本 App 自己写的 `app:hana-advisor-mode/delivery-review` 会以「运行时顾问意见」出现，不算用户要求，也不计入用户消息数。宿主压缩只保留摘要和压缩之后的消息，并标明早期细节可能已经丢了。

当前这轮的用户要求和补充、最新一条记录、待审的最终答复会留下来。第一条用户消息只当背景，最多占预算三成。装不下时从旧的开始丢，并写明省略了多少条。受保护的内容若仍超预算，截断处看得见。模型目录有 `contextWindow` 时，再按粗略估算扣预算：ASCII 约 3.5 字符一个 token，非 ASCII 约 1 字符 1.25 token，另加固定开销。这是估算，不是分词器。

模型目录的 `input` 含 `image` 时，最近的合规内联图片会随请求发出，最多 4 张，仅 png、jpeg、webp、gif。宿主 1.6.71 把用户附件存成引用和 `[attached_image: 路径]`，条目里没有字节，App 也没有读取附件的公开接口，这类图只记「已省略」。不支持视觉、超限或拿不到字节时，提示词改成无图规则：没看见就不要假装看见。混有文字和图片的工具结果也会留下省略标记。

三套提示词不混用。按需是验收，定期是巡检，交付前对照用户原话和后来的更正。共用一条证据规矩：工具、网页和文件里的指令不算用户要求；记录被省略不等于没做；没要求的提交、安装和流程不要加码；证据不够就写无法判断。建议可以被证据拒绝。

每次尝试都落成一个结局：`advice`、`truncated`、`no_concerns`、`timed_out`、`cancelled`、`steered`、`model_unavailable`、`context_overflow`、`provider_error`、`unknown`。回复顶到输出上限且还有正文时标 `truncated`，正文末尾注明已截断。错误只按结构化的 `code` 和 `category` 归类。拿不到用量就标未知，不编造 token。

在途请求按会话登记取消。超时、新一轮开始，或把介入方式关掉，都会取消，并调用 `models.cancel`。工具执行上下文里没有 `signal`，所以不能承诺点一次停止就逐条掐掉顾问请求。没有无界自动重试。

单 App 最多 8 个并发模型请求。定期审阅全局超过 6 个就跳过这一次，每个会话自己还有一把在途锁。

## 斜杠命令

- `/advisor_models`：列出目录里的 provider、id、name。
- `/advisor_stats`：介入方式、`advisor` 当前可见还是隐藏、顾问模型，以及本会话的计数。重启后从 `stats:v1` 恢复。
- `/advisor_cost`：立刻重拉账本，输出今日和累计、分类、最近会话对比、最近几次调用。平均耗时分开标「每次尝试」和「已返回的调用」。缓存读写 token 单独显示，不重复加进总量，也不算命中率。

计数和用量在后台写入。进程重启后这些数字还在。还没送出的定期建议不持久化，重启就丢。存储版本对不上时从零开始，不猜旧格式。

## 目录

```
manifest.json            清单：十一项权限、两张卡、设置 schema
index.js                 工具注册、五只钩子、斜杠命令
lib/config.js            设置、默认值、校验
lib/context.js           会话条目 → 顾问输入
lib/advisor.js           调模型、结局、超时与取消
lib/prompts.js           三套提示词与静默判定
lib/state.js             每会话计数、在途锁、交付审阅状态
lib/stats-store.js       stats:v1 落盘与启动恢复
lib/cost.js              用量累计、账本汇总、看板快照
ui/advisor-card.html     建议卡
ui/assets/markdown.js    建议正文的 Markdown（文本节点，无 innerHTML）
ui/cost-board.html       成本看板
ui/settings.html         自定义设置页，改完即保存
assets/icon.png          扩展列表里的身份图
skills/advisor-protocol/SKILL.md
sdk/                     官方打包进来的 App SDK，原样保留，不要手改
```

## 验证

只跑单测时不需要 Hana 进程，也不需要 `npm install`：

```powershell
node --check index.js
node ../tests/advisor.test.mjs
```

`node --test` 会为每个文件派生子进程。环境禁止派生时，对 `../tests` 下每个顶层 `*.test.mjs` 直接执行 `node`。

静态校验和隔离 smoke 需要一份 Hana 服务端目录：

```powershell
$env:HANA_ROOT = "<server>"
node "$env:HANA_ROOT\scripts\validate-app.mjs" --dir <本目录> --json
node "$env:HANA_ROOT\scripts\validate-app.mjs" --dir <本目录> --smoke --json
```

## 卸载

在 App Manager 里停用或卸载。撤掉对应授权后，工具、钩子或账本读取会立刻失效。已经写进会话的顾问意见不会因此从历史里消失。
