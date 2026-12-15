import crypto from "node:crypto";
import { defineApp } from "./sdk/app-contract/server-client.js";
import { askAdvisor } from "./lib/advisor.js";
import { createConfigReader, reasonOf } from "./lib/config.js";
import { buildAdvisorPrompt, linearizeEntries, userMessageCount } from "./lib/context.js";
import { acceptancePrompt, buildPatrolText, isSilent, patrolPrompt } from "./lib/prompts.js";
import { createConcurrencyGate, createSessionState, startTurn } from "./lib/state.js";

export const name = "hana-advisor-mode";

const APP_ID = "hana-advisor-mode";
const CARD_ROUTE = "/advisor-card.html";
const CARD_TITLE = "顾问建议";
const ADVICE_LATEST_KEY = "advice:latest";
const ADVICE_ITEM_PREFIX = "advice:item:";
const ADVICE_INDEX_KEY = "advice:index";
const ADVICE_KEEP = 20;
const adviceSessionKey = (sessionId) => `advice:session:${sessionId}`;
const adviceRoute = (id) => `${CARD_ROUTE}?advice=${encodeURIComponent(id)}`;

const TOOL_DESCRIPTION = [
  "向更强的顾问模型问诊。顾问没有工具，只读当前对话并返回纠偏建议。",
  "在四个时机调用：",
  "1) 完成前期摸底、准备正式动手前；",
  "2) 排障反复受阻、同一思路失败两次以上；",
  "3) 准备放弃当前方案、切换路线前；",
  "4) 认为任务完成、准备交付前（若产物是网页或图表，先看最新渲染截图再问）。",
  "不要用它做搜索、读文件或执行操作。",
  "开启定期审阅时，顾问会在后台自动巡检；收到 [顾问建议｜自动巡检] 时直接采纳或说明为什么不采纳，不要再调用本工具。",
].join("\n");

const KEEP_GOING = "继续按你的判断推进。";

function textResult(text, details) {
  return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

/** content 的两种合法形状：部件数组或字符串。其他形状返回 null。 */
function contentShape(content) {
  if (typeof content === "string") return { kind: "string", text: content };
  if (Array.isArray(content)) return { kind: "array", parts: content.slice() };
  return null;
}

function shapeName(content) {
  if (content === null) return "null";
  if (Array.isArray(content)) return "array";
  return typeof content;
}

/** 把这次还没落盘的工具结果补进送审投影。 */
function toolResultMessage(invocation) {
  return {
    role: "toolResult",
    toolName: typeof invocation?.toolName === "string" && invocation.toolName ? invocation.toolName : "?",
    isError: invocation?.isError === true,
    content: invocation?.content,
  };
}

/** 主模型经 tool_call 调本 App 的 advisor 工具时，外层工具名是 tool_call，详情里带 bridgedTool。 */
function isOwnToolInvocation(invocation) {
  if (invocation?.toolName === "advisor") return true;
  const bridged = invocation?.details?.bridgedTool;
  return Boolean(bridged && typeof bridged === "object" && bridged.server === APP_ID);
}

/**
 * 钩子只给 { sessionId, sessionPath }，没有会话类型标志。宿主把主会话和 session 工具的子对话都写在
 * agents/<agent>/sessions/ 下，agent 工具的子代理写在 agents/<agent>/subagent-sessions/ 下，
 * workflow 子代理写在 agents/<agent>/workflow-sessions/ 下（宿主清单里三者分别记为
 * domain: desktop / subagent / subagent）。所以按路径里有没有这两段来区分。
 * 拿不到路径时按主会话处理。
 */
function isSubagentSession(sessionPath) {
  if (typeof sessionPath !== "string" || !sessionPath) return false;
  return /(^|[\\/])(subagent-sessions|workflow-sessions)([\\/]|$)/i.test(sessionPath);
}

export default defineApp(async (sdk) => {
  const config = createConfigReader(sdk);
  const state = createSessionState();
  const gate = createConcurrencyGate(6);

  async function log(message) {
    try {
      await sdk.logger.warn(message);
    } catch {
      // 日志失败不影响主流程。
    }
  }

  /**
   * 保存一次建议的快照，返回卡片路线（带 advice=<id>）与记录 id；任何一步失败返回 null。
   * 每次建议一个独立快照，旧卡重挂时不会被同一会话或全局最新建议覆盖。
   * `advice:session:<id>` 与 `advice:latest` 保留为无 route 参数时的退回来源。
   */
  async function rememberAdvice({ sessionId, text, model }) {
    const id = crypto.randomUUID();
    const record = { id, text, model, createdAt: Date.now(), sessionId: sessionId || null };
    try {
      await sdk.storage.global.set(`${ADVICE_ITEM_PREFIX}${id}`, record);
      if (sessionId) await sdk.storage.global.set(adviceSessionKey(sessionId), record);
      await sdk.storage.global.set(ADVICE_LATEST_KEY, record);
      const previous = await sdk.storage.global.get(ADVICE_INDEX_KEY, []);
      const list = Array.isArray(previous) ? previous.filter((item) => typeof item === "string") : [];
      list.push(id);
      while (list.length > ADVICE_KEEP) {
        const oldest = list.shift();
        if (oldest) await sdk.storage.global.delete(`${ADVICE_ITEM_PREFIX}${oldest}`);
      }
      await sdk.storage.global.set(ADVICE_INDEX_KEY, list);
      return { id, route: adviceRoute(id) };
    } catch (error) {
      await log(`hana-advisor-mode: 保存卡片数据失败：${reasonOf(error)}`);
      return null;
    }
  }

  // ── 按需咨询：主模型自己在四个路口调用 ──────────────────────────────
  await sdk.tools.register({
    name: "advisor",
    description: TOOL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        focus: { type: "string", description: "你希望顾问重点看什么，一两句话。可省略。" },
      },
    },
    sessionPermission: { readOnly: true },
    execute: async (args) => {
      const cfg = await config.read();
      if (cfg.mode === "off") {
        return textResult(`顾问模式已关闭（设置 → 顾问模式 → 介入方式）。${KEEP_GOING}`);
      }

      const sessionId = args?.context?.sessionId || null;
      const sessionPath = args?.context?.sessionPath || null;
      if (!sessionId && !sessionPath) {
        return textResult(`顾问暂不可用：无法定位会话。${KEEP_GOING}`);
      }

      const target = await config.resolveModel();
      if (target.error) {
        return textResult(`顾问暂不可用：${target.error}。${KEEP_GOING}`, { error: target.error });
      }

      let projection;
      try {
        const ref = sessionId ? { sessionId } : { sessionPath };
        const { entries, leafId } = await sdk.sessions.entries({ ...ref, scope: "all" });
        projection = buildAdvisorPrompt(linearizeEntries(entries, leafId), { ...cfg, focus: args?.focus });
      } catch (error) {
        const reason = `读取会话失败（${reasonOf(error)}）`;
        return textResult(`顾问暂不可用：${reason}。${KEEP_GOING}`, { error: reason });
      }
      if (!projection.count) {
        return textResult(`顾问暂不可用：会话里还没有可审阅的记录。${KEEP_GOING}`);
      }

      try {
        const result = await askAdvisor(sdk, {
          cfg,
          model: target,
          systemPrompt: acceptancePrompt(cfg.maxWords),
          prompt: projection.text,
        });
        state.for(sessionPath || sessionId).stats.consults += 1;
        const saved = await rememberAdvice({ sessionId, text: result.text, model: result.model });
        return textResult(`[顾问建议]\n${result.text}`, {
          model: result.model,
          usage: result.usage,
          elapsedMs: result.elapsedMs,
          messages: projection.count,
          dropped: projection.dropped,
          ...(saved ? { card: { route: saved.route, title: CARD_TITLE } } : {}),
        });
      } catch (error) {
        // 失败要可见，但不能把主模型卡在这里。
        const reason = reasonOf(error);
        await log(`hana-advisor-mode: 按需咨询失败：${reason}`);
        return textResult(`顾问暂不可用：${reason}。${KEEP_GOING}`, { error: reason });
      }
    },
  });

  /**
   * 读会话条目。钩子给的 session.sessionId 是 Pi 的会话 id（会话文件头里的 UUID），
   * 不是会话清单的 sess_ id；session:entries 的解析器认后者。所以优先用 sessionPath，
   * 失败再退回 sessionId。
   */
  async function readSessionEntries(session) {
    const refs = [];
    if (session?.sessionPath) refs.push({ sessionPath: session.sessionPath });
    if (session?.sessionId) refs.push({ sessionId: session.sessionId });
    let lastError;
    for (const ref of refs) {
      try {
        const { entries, leafId } = await sdk.sessions.entries({ ...ref, scope: "all" });
        return { entries, leafId };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("无法定位会话");
  }

  /**
   * 后台发起一次定期审阅。不阻塞钩子：顾问在 App 进程里自己跑，超时用设置里的 timeoutMs。
   * 有实质建议时存进 st.pendingAdvice，由下一次工具结果的钩子追加；静默就只记一次「静默」。
   * 审阅认领发起时的轮次（st.turn）和当时的用户消息条数：审完发现轮次变了，或者追加前
   * 发现用户消息变多了，都算上一轮的建议，作废。
   */
  function startReview({ sessionKey, st, invocation, cfg }) {
    if (!gate.tryAcquire()) {
      st.stats.skipped += 1;
      return;
    }
    st.reviewing = true;
    const turn = st.turn;
    void (async () => {
      try {
        const target = await config.resolveModel();
        if (target.error) throw new Error(target.error);

        let messages;
        let userCount;
        try {
          const { entries, leafId } = await readSessionEntries(invocation.session);
          messages = linearizeEntries(entries, leafId);
          userCount = userMessageCount(messages);
        } catch (error) {
          throw new Error(`读取会话失败（${reasonOf(error)}）`);
        }
        messages = [...messages, toolResultMessage(invocation)];

        const projection = buildAdvisorPrompt(messages, cfg);
        if (!projection.count) throw new Error("没有可审阅的记录");

        const result = await askAdvisor(sdk, {
          cfg,
          model: target,
          systemPrompt: patrolPrompt(cfg.maxWords),
          prompt: projection.text,
        });
        st.stats.reviews += 1;
        st.stats.lastAt = Date.now();

        if (isSilent(result.text)) {
          st.stats.silent += 1;
          return;
        }
        if (result.stopReason === "length") {
          await log("hana-advisor-mode: 顾问回复被输出上限截断，可调大 maxWords 或换模型");
        }
        if (st.turn !== turn) {
          st.stats.dropped += 1;
          await log("hana-advisor-mode: 审阅期间开始了新一轮，这次建议作废");
          return;
        }
        // 只留最新一条；上一条还没送出去就丢弃并记一次 dropped。
        if (st.pendingAdvice) st.stats.dropped += 1;
        st.pendingAdvice = { text: result.text, at: Date.now(), userCount };
      } catch (error) {
        st.stats.errors += 1;
        await log(`hana-advisor-mode: 定期审阅失败，放行：${reasonOf(error)}`);
      } finally {
        st.reviewing = false;
        gate.release();
      }
    })();
    // sessionKey 目前用不到；保留参数位，方便以后按会话取消。
    void sessionKey;
  }

  /**
   * 待发建议是不是上一轮留下的。审阅开始时记下了当时的用户消息条数；追加前再读一次会话，
   * 条数变多说明中间来了新的一轮。读不到就按没过期处理，不因为一次读失败丢掉有效建议。
   */
  async function isStaleAdvice(advice, session) {
    if (typeof advice?.userCount !== "number") return false;
    try {
      const { entries, leafId } = await readSessionEntries(session);
      return userMessageCount(linearizeEntries(entries, leafId)) > advice.userCount;
    } catch (error) {
      await log(`hana-advisor-mode: 核对建议是否过期时读会话失败，按未过期处理：${reasonOf(error)}`);
      return false;
    }
  }

  // ── 定期审阅：后台发起，下一次工具结果顺手追加（随工具结果落盘） ──
  async function handlePostExecute(invocation) {
    if (isOwnToolInvocation(invocation)) return undefined;

    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;

    const shape = contentShape(invocation?.content);
    if (!shape) {
      await log(`hana-advisor-mode: 工具结果 content 形状不认识（${shapeName(invocation?.content)}），跳过`);
      return undefined;
    }

    const cfg = await config.read();
    if (cfg.mode !== "periodic") return undefined;

    const toolName = typeof invocation?.toolName === "string" && invocation.toolName ? invocation.toolName : "?";

    // 子代理会话不参与：不计数、不建状态，也就不会有建议被追加进去。
    if (isSubagentSession(sessionPath)) {
      if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} subagent=true skipped`);
      return undefined;
    }

    const key = sessionPath || sessionId;
    const st = state.for(key);
    st.toolCount += 1;

    // 1) 把上一次后台审阅的战果送出去。先读一次会话核对它是不是上一轮留下的，不等顾问，不碰宿主 30 秒钩子上限。
    if (st.pendingAdvice) {
      const advice = st.pendingAdvice;
      st.pendingAdvice = null;
      if (await isStaleAdvice(advice, invocation.session)) {
        st.stats.dropped += 1;
        await log("hana-advisor-mode: 待发建议来自上一轮，已作废");
      } else {
        const adviceText = buildPatrolText(advice.text, { first: !st.notified });
        st.notified = true;
        st.stats.injected += 1;
        if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} appended=true`);
        if (shape.kind === "array") {
          return { content: [...shape.parts, { type: "text", text: adviceText }] };
        }
        const separator = shape.text.length === 0 || shape.text.endsWith("\n") ? "" : "\n\n";
        return { content: `${shape.text}${separator}${adviceText}` };
      }
    }

    // 2) 到点就在后台发起下一次审阅，不等结果。
    if (st.toolCount % cfg.reviewEverySteps === 0 && !st.reviewing) {
      startReview({ sessionKey: key, st, invocation: { ...invocation, toolName }, cfg });
    }

    if (cfg.debug) await log(`hana-advisor-mode debug: tool=${toolName} appended=false`);
    return undefined;
  }

  // ── 换轮归零：新一轮开始时计数清零、待发建议作废 ───────────────────
  // 宿主只在用户打开 app/hooks.agent-before-start 时才调用这个钩子。没打开时计数按整个会话累计，
  // 追加前的过期核对仍然拦得住上一轮的建议。
  async function handleBeforeStart(invocation) {
    const sessionId = invocation?.session?.sessionId || null;
    const sessionPath = invocation?.session?.sessionPath || null;
    if (!sessionId && !sessionPath) return undefined;
    if (isSubagentSession(sessionPath)) return undefined;

    startTurn(state.for(sessionPath || sessionId));
    return undefined;
  }

  // 宿主组合里没有会话钩子服务时（例如隔离校验），注册会拒绝。
  // 这时只失去定期审阅和换轮归零，按需咨询和斜杠命令照常工作。
  try {
    await sdk.hooks.onDecision("tools/post-execute", handlePostExecute);
  } catch (error) {
    await log(`hana-advisor-mode: 定期审阅不可用（钩子注册失败）：${reasonOf(error)}`);
  }
  try {
    await sdk.hooks.onDecision("agent/before-start", handleBeforeStart);
  } catch (error) {
    await log(`hana-advisor-mode: 换轮归零不可用（钩子注册失败）：${reasonOf(error)}`);
  }

  // ── 斜杠命令 ─────────────────────────────────────────────────────
  try {
    await sdk.commands.register({
      name: "advisor-models",
      description: "列出可用的顾问模型（provider / id），复制进设置",
      handler: async () => {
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
          return `${model.provider} / ${model.id}${name}${current}`;
        });
        return ["把下面某一行的 provider 和 id 原样填进 设置 → 顾问模式：", ...lines].join("\n");
      },
    });

    await sdk.commands.register({
      name: "advisor-stats",
      description: "查看顾问模式的运行统计",
      handler: async () => {
        const cfg = await config.read();
        const rows = state.snapshot();
        const head = `介入方式：${cfg.mode}；顾问模型：${cfg.advisorProvider || "未填"} / ${cfg.advisorModel || "未填"}`;
        if (!rows.length) return `${head}\n还没有记录到任何会话。`;
        const lines = rows.map((row) => {
          const s = row.stats;
          const tail = row.sessionId.split(/[\\/]/).pop() || row.sessionId;
          const label = tail.length > 28 ? `${tail.slice(0, 28)}…` : tail;
          return `${label}  工具 ${row.toolCount}  审阅 ${s.reviews}  追加 ${s.injected}  静默 ${s.silent}  问诊 ${s.consults}  失败 ${s.errors}  跳过 ${s.skipped}  丢弃 ${s.dropped}  待发 ${row.pending}  轮次 ${s.turns}`;
        });
        return [head, ...lines].join("\n");
      },
    });
  } catch (error) {
    await log(`hana-advisor-mode: 斜杠命令不可用（注册失败）：${reasonOf(error)}`);
  }

  await sdk.logger.info("hana-advisor-mode loaded");
});
