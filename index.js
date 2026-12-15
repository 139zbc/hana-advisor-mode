import { defineApp } from "./sdk/app-contract/server-client.js";
import { askAdvisor } from "./lib/advisor.js";
import { createConfigReader, reasonOf } from "./lib/config.js";
import { buildAdvisorPrompt, describeShape, linearizeEntries } from "./lib/context.js";
import {
  acceptancePrompt,
  appendAdvisorMessage,
  buildInjection,
  isAdvisorMessage,
  isSilent,
  patrolPrompt,
} from "./lib/prompts.js";
import { createConcurrencyGate, createSessionState, detectNewTurn, userMessageCount } from "./lib/state.js";

export const name = "hana-advisor-mode";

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
        if (sessionId) state.for(sessionId).stats.consults += 1;
        return textResult(`[顾问建议]\n${result.text}`, {
          model: result.model,
          usage: result.usage,
          elapsedMs: result.elapsedMs,
          messages: projection.count,
          dropped: projection.dropped,
        });
      } catch (error) {
        // 失败要可见，但不能把主模型卡在这里。
        const reason = reasonOf(error);
        await log(`hana-advisor-mode: 按需咨询失败：${reason}`);
        return textResult(`顾问暂不可用：${reason}。${KEEP_GOING}`, { error: reason });
      }
    },
  });

  // ── 定期审阅：每满 N 步在尾部追加一条顾问建议 ──────────────────────
  async function handlePreStep(invocation) {
    const messages = Array.isArray(invocation?.messages) ? invocation.messages : null;
    const sessionId = invocation?.session?.sessionId || null;
    if (!messages || !sessionId) return undefined;

    const cfg = await config.read();
    if (cfg.mode !== "periodic") return undefined;

    const st = state.for(sessionId);
    if (cfg.debug) {
      if (!st.shapeLogged) {
        st.shapeLogged = true;
        await log(`hana-advisor-mode probe P1: ${describeShape(messages)}`);
      }
      if (st.injectedAtStep !== null) {
        const kept = messages.some(isAdvisorMessage);
        await log(
          `hana-advisor-mode probe P2: 第 ${st.injectedAtStep} 步注入的建议${kept ? "仍在" : "不在"}这一步的 messages 里`,
        );
        st.injectedAtStep = null;
      }
    }

    detectNewTurn(st, { userCount: userMessageCount(messages), length: messages.length });
    st.step += 1;

    // 1) 重放上一条还没被主模型消化的建议。
    // 默认不重放：宿主的缓存契约检查要求相邻两次请求的 messages 是纯追加，
    // 重放会把建议重新放到尾部，让上一步尾部的建议和这一步尾部的 assistant 对不上，
    // 每重放一步留一条 cache_contract_violation。
    let out = messages;
    if (st.pending) {
      if (messages.some(isAdvisorMessage)) {
        // 宿主把上一条建议留在了上下文里，不需要重放。
        st.pending = null;
      } else {
        const replayed = appendAdvisorMessage(out, st.pending.message);
        if (replayed) {
          out = replayed;
          st.stats.replays += 1;
          st.pending.remaining -= 1;
          if (st.pending.remaining <= 0) st.pending = null;
        } else {
          st.pending = null;
        }
      }
    }

    // 2) 到点审阅
    if (st.step % cfg.reviewEverySteps === 0 && !st.inFlight) {
      if (!gate.tryAcquire()) {
        st.stats.skipped += 1;
      } else {
        st.inFlight = true;
        try {
          const target = await config.resolveModel();
          if (target.error) throw new Error(target.error);
          const projection = buildAdvisorPrompt(messages, cfg);
          if (!projection.count) throw new Error("没有可审阅的记录");
          const result = await askAdvisor(sdk, {
            cfg,
            model: target,
            systemPrompt: patrolPrompt(cfg.maxWords),
            prompt: projection.text,
            signal: invocation?.signal,
          });
          st.stats.reviews += 1;
          st.stats.lastAt = Date.now();
          if (invocation?.signal?.aborted) return undefined;

          if (isSilent(result.text)) {
            st.stats.silent += 1;
          } else {
            const message = buildInjection(result.text, { shape: cfg.injectionShape, first: !st.notified });
            const injected = appendAdvisorMessage(out, message);
            if (injected) {
              out = injected;
              st.notified = true;
              st.pending = cfg.replaySteps > 0 ? { message, remaining: cfg.replaySteps } : null;
              st.stats.injected += 1;
              st.injectedAtStep = st.step;
              if (result.stopReason === "length") {
                await log("hana-advisor-mode: 顾问回复被输出上限截断，可调大 maxWords 或换模型");
              }
            } else {
              st.stats.skipped += 1;
            }
          }
        } catch (error) {
          // 失败放行：主循环不能因为顾问出错而停住。
          st.stats.errors += 1;
          await log(`hana-advisor-mode: 定期审阅失败，放行：${reasonOf(error)}`);
        } finally {
          st.inFlight = false;
          gate.release();
        }
      }
    }

    return out === messages ? undefined : { messages: out };
  }

  // 宿主组合里没有会话钩子服务时（例如隔离校验），注册会拒绝。
  // 这时只失去定期审阅，按需咨询和斜杠命令照常工作。
  try {
    await sdk.hooks.onDecision("agent/pre-step", handlePreStep);
  } catch (error) {
    await log(`hana-advisor-mode: 定期审阅不可用（钩子注册失败）：${reasonOf(error)}`);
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
          return `${row.sessionId.slice(0, 8)}…  步数 ${row.step}  审阅 ${s.reviews}  注入 ${s.injected}  静默 ${s.silent}  重放 ${s.replays}  问诊 ${s.consults}  失败 ${s.errors}  跳过 ${s.skipped}`;
        });
        return [head, ...lines].join("\n");
      },
    });
  } catch (error) {
    await log(`hana-advisor-mode: 斜杠命令不可用（注册失败）：${reasonOf(error)}`);
  }

  await sdk.logger.info("hana-advisor-mode loaded");
});
