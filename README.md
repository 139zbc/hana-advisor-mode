# 顾问模式（hana-advisor-mode）

让便宜的主模型继续跑 Agent 循环，在关键节点向更强的顾问模型问诊。顾问不挂任何工具，只读当前对话，返回一段短建议后立即释放。

| 介入方式 | 触发 | 实现 |
| --- | --- | --- |
| 按需咨询 | 主模型在四个路口主动调用 `advisor` | 模型循环工具 |
| 定期审阅 | 运行时每满 N 步自动送审 | `agent/pre-step` 裁决钩子 |

## 安装

1. 把整个目录拷到 `<HANA_HOME>/apps/hana-advisor-mode/`，目录名必须等于 manifest 的 `id`。
2. 重启 Hana，在市场「已安装」页 App 类目顶部的「待批准」区块批准。
3. 打开 设置 → 安全 → 应用能力，逐项打开：
   - `app/tools.expose-to-model`：没有它，`advisor` 工具不进模型工具列表。
   - `app/models.infer`：读模型目录、调顾问模型。
   - `app/hooks.agent-pre-step`：定期审阅。关掉后主循环不受影响，只是不会自动送审。
   - `app/sessions.read`：按需咨询读取会话记录。
4. 在会话里输入 `/advisor-models`，把某一行的 provider 和 id 原样填进 设置 → 顾问模式 的「顾问 Provider」「顾问模型 ID」。
5. 把「介入方式」改成「按需咨询」或「定期审阅」。

本地改完代码，在 App 详情页点 Reload。

## 设置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| 介入方式 | 按需咨询 | 关闭 / 按需咨询 / 定期审阅 |
| 顾问 Provider、顾问模型 ID | 空 | 原样填写目录里的值，可含 `/` |
| 审阅间隔（步） | 10 | 一步 = 一次模型调用 |
| 建议重放步数 | 0 | 首次注入之后再重放几步；0 表示只注入一次 |
| 顾问回复上限（词） | 300 | 写进两套提示词 |
| 顾问超时（毫秒） | 45000 | 超时后放行 |
| 送审上下文字符预算 | 60000 | |
| 单条工具结果截断 | 2000 | |
| 保留最近消息条数 | 40 | 第一条用户消息永远保留 |
| 注入消息形状 | custom | custom 隐藏不进聊天记录；user 是退回方案 |
| 探针日志 | 关 | 打印 pre-step 消息形状和注入后的持久性 |

## 斜杠命令

- `/advisor-models`：列出模型目录里的 `provider / id / name`。
- `/advisor-stats`：每个会话的步数、审阅、注入、静默、重放、问诊、失败、跳过。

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

**两套提示词不混用**。按需咨询用验收型（需求核对、风险、下一步、前序建议落实情况）；定期审阅用途中巡检型，方向正常时只回 `NO_CONCERNS`，这种回复不注入，只记一次「静默」。

**注入只追加在尾部**。宿主会拒绝改写「最后一条 assistant 及其之前」的消息，所以本 App 从不改已提交前缀，只在尾部追加。最后一条 assistant 的 toolCall 还没配齐 toolResult 时不注入，避免供应商请求配不上。

**重放**。`agent/pre-step` 的改写只影响这一次模型调用，不落盘（见 `docs/开发计划.md` 的探针 P2）。所以一条建议在首次注入后还可以重放几步。默认不重放：宿主的缓存契约检查要求相邻两次请求的 messages 是纯追加，重放的每一步都会在日志里留下一条 `cache_contract_violation`。一轮审阅只注入一次时留一条，重放 3 步时留 4 条。

**失败放行**。顾问超时、模型不存在、撤权、并发已满时，主循环照常进行。按需咨询会把失败原因写进工具结果，让主模型知道顾问没答上。

**并发**。单 App 最多 8 个并发模型请求。定期审阅全局超过 6 个并发就跳过本次，每个会话另有自己的在途锁。

## 验证

```powershell
node <server>/scripts/validate-app.mjs --dir <本目录> --json
node <server>/scripts/validate-app.mjs --dir <本目录> --smoke --json
node --test ../tests
```

`../tests` 里是 `node:test` 单测和一个用假宿主跑通 `index.js` 的集成测试，不打进安装包。`node --test` 会给每个文件派生子进程；环境禁止派生子进程时，逐个文件直接跑 `node ../tests/<文件>.test.mjs`。

## v1 不做

UI 卡片与成本看板、模型选择器界面、按 Agent 的差异化配置、对主模型隐藏 `advisor` 工具、交付前自动审阅。

## 目录

```
manifest.json
index.js                 注册工具、钩子、斜杠命令
lib/config.js            设置、默认值、校验、短 TTL 缓存
lib/context.js           entries / pre-step messages → 顾问输入
lib/advisor.js           调模型、解析事件、超时
lib/prompts.js           两套提示词、静默判定、注入消息与追加位置
lib/state.js             每会话状态、换轮检测、并发闸
assets/icon.png
skills/advisor-protocol/SKILL.md
```
