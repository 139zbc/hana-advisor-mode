import { hana } from "./sdk.js";

const $ = (id) => document.getElementById(id);

const LEVEL_LABELS = { off: "关闭思考", minimal: "极简", low: "低", medium: "中", high: "高", xhigh: "超高" };
const MODE_HINTS = {
  off: "关闭所有顾问调用。",
  ondemand: "主模型在动手前、受阻、换路线或交付前咨询；需工具可用且已授权。",
  periodic: "按工具次数巡检，并在交付前审阅；不提供主动咨询工具。",
};

const SYNC_UNCONFIRMED_TEXT = "已注册但授权未确认，暂不启用后台补审以免重复，本次可能未经审阅；后续事件会重新探测，可检查应用权限或切换介入方式。";
const SYNC_UNKNOWN_TEXT = "同步状态未知：无法保证本次已审阅，暂不启用后台补审以免重复；后续事件会重新探测，可检查应用权限或切换介入方式。";
const PHASE_LABELS = { review: "途中定期审阅", delivery: "交付前审阅" };
const PHASE_STATUS_LABELS = { off: "关闭", active: "同步生效", fallback: "同步未生效", unconfirmed: "授权未确认" };

function syncRegistrationLabel(runtime) {
  if (runtime?.syncHooksRegistered === true) return "已注册";
  if (runtime?.syncHooksRegistered === false) return "注册不可用";
  return "注册状态未知";
}

/** 同步通道：原生（Hana 1.6.75+）或旧热补丁通道。 */
function syncChannelLabel(runtime) {
  if (runtime?.syncChannel === "native") return "宿主原生审阅通道（agent/review-*）";
  if (runtime?.syncChannel === "legacy") return "旧同步通道（agent/pre-request、agent/before-delivery）";
  return "未注册任何同步审阅通道";
}

/** 交付前修订轮次上限：原生通道用注册选项 maxRevisions（宿主上限 2），旧通道 3。 */
function hostRoundText(runtime) {
  if (runtime?.syncChannel === "native") {
    const limit = runtime?.syncOptions && typeof runtime.syncOptions.maxRevisions === "number" ? runtime.syncOptions.maxRevisions : 2;
    return `原生通道宿主最多 ${limit} 轮`;
  }
  return "宿主最多 3 轮";
}

function syncAuthorizationLabel(runtime) {
  if (runtime?.syncAuthorized === true) return "已授权";
  if (runtime?.syncAuthorized === false) return "未授权";
  const raw = typeof runtime?.syncAuthorization === "string" ? runtime.syncAuthorization : "";
  return raw && raw !== "unknown" ? `未确认（${raw}）` : "未确认";
}

/** 两个阶段都同步生效才算整体生效；没有分阶段状态时退回整体 syncStatus。 */
function syncIsActive(runtime) {
  if (runtime?.syncPhases && typeof runtime.syncPhases === "object") {
    return runtime.syncPhases.review?.status === "active" && runtime.syncPhases.delivery?.status === "active";
  }
  return runtime?.syncStatus === "active" && runtime.syncHooksRegistered === true && runtime.syncAuthorized === true;
}

/** 阶段原因：已知 reason 代码用前端短映射；只有未知代码才退回 runtime 的 reasonText。 */
function phaseReasonLabel(phaseName, phase) {
  switch (phase?.reason) {
    case "post-execute-unavailable":
      return "缺少 tools/post-execute 钩子：同步计数与后台计数共用它，途中审阅不可用；检查权限后重载App";
    case "post-execute-not-authorized":
      return "未获 app/hooks.tools-post-execute 授权：同步与后台途中审阅都不可用；检查权限后重载App";
    case "post-execute-unconfirmed":
      return "app/hooks.tools-post-execute 授权未确认：暂不注册途中审阅；后台是否可用取决于实际授权；检查权限后重载App";
    case "delivery-not-registered":
      return phaseName === "review"
        ? "原生交付前审阅未注册，途中审阅改试后台路径（依赖 tools/post-execute 可用且已授权）"
        : "原生交付前审阅未注册，最终答复改试后台交付审阅（依赖 messages/post-assistant 可用）";
    case "hooks-not-registered":
      return phaseName === "delivery" ? "同步钩子未注册，最终答复改试后台交付审阅（依赖 messages/post-assistant 可用）" : "同步钩子未注册，途中审阅改试后台路径（依赖 tools/post-execute 可用且已授权）";
    case "not-authorized":
      return phaseName === "delivery" ? "同步钩子未授权，最终答复改试后台交付审阅（依赖 messages/post-assistant 可用）" : "同步钩子未授权，途中审阅改试后台路径（依赖 tools/post-execute 可用且已授权）";
    case "capability-unconfirmed":
      return SYNC_UNCONFIRMED_TEXT;
    case "no-sync-phase":
      return "当前没有可由同步通道接管的阶段";
    default:
      return typeof phase?.reasonText === "string" && phase.reasonText ? phase.reasonText : "原因未知，见同步通道、注册与授权状态";
  }
}

/** 一个阶段的展示行：阶段各自判定，不能把一个阶段退后台说成全部后台。 */
function syncPhaseText(phaseName, runtime) {
  const label = PHASE_LABELS[phaseName] || phaseName;
  const phase = runtime?.syncPhases?.[phaseName];
  if (!phase || typeof phase !== "object" || typeof phase.status !== "string") return `${label}：状态未知`;
  if (phase.status === "off") return `${label}：关闭`;
  if (phase.status === "active") {
    if (phaseName === "review") return `${label}：同步生效（到点等待，每批最多 1 审）`;
    return `${label}：同步生效（最终答复前审阅并同次修订，${hostRoundText(runtime)}）`;
  }
  const status = PHASE_STATUS_LABELS[phase.status] || "状态未知";
  return `${label}：${status}（${phaseReasonLabel(phaseName, phase)}）`;
}

/** runtime 只用于展示，不写回 config，也不包含在任何 POST patch 中。 */
function syncRuntimeText(cfg, runtime) {
  if (cfg.mode === "off") return "顾问已关闭。";
  if (cfg.mode !== "periodic") return "按需咨询，不自动巡检或交付审阅。";
  const independent = `同步通道：${syncChannelLabel(runtime)}；注册：${syncRegistrationLabel(runtime)}；授权：${syncAuthorizationLabel(runtime)}。`;
  if (!runtime || typeof runtime !== "object") return `${independent}${SYNC_UNKNOWN_TEXT}。`;
  if (!runtime.syncPhases || typeof runtime.syncPhases !== "object") return `${independent}${SYNC_UNKNOWN_TEXT}。`;
  return `${independent}${syncPhaseText("review", runtime)}；${syncPhaseText("delivery", runtime)}。`;
}

function modeReviewPathText(cfg, runtime) {
  if (cfg.mode === "periodic") return "同步或后台路径按阶段判定。";
  return "";
}

/** 本次预算来源：原生 deadline / 宿主声明策略 / 估算。 */
function budgetSourceText(runtime) {
  switch (runtime?.budgetSource) {
    case "native-deadline": return "原生 deadline";
    case "host-declared": return "宿主声明策略";
    case "env-estimate": return "环境变量估算";
    case "default-estimate": return "默认估算";
    default: return null;
  }
}

/** 本次宿主策略：只在实收声明后展示；原生通道改展注册选项与 deadline 预算。 */
function hostPolicyText(runtime) {
  const policy = runtime?.hostPolicy;
  if (!policy || typeof policy !== "object" || policy.declared !== true) {
    if (runtime?.syncChannel === "native") {
      const options = runtime.syncOptions;
      const rev = options && typeof options.maxRevisions === "number" ? options.maxRevisions : 2;
      const timeout = options && typeof options.timeoutMs === "number" ? Math.round(options.timeoutMs / 1000) : 180;
      const source = budgetSourceText(runtime);
      return `原生通道：宿主按 deadlineMs 给剩余预算，等待上限 ${timeout} 秒、最多 ${rev} 次修订${source ? `；预算来源：${source}` : ""}。`;
    }
    return "宿主策略未声明（按估算预算运行）。";
  }
  if (policy.valid !== true) return `宿主声明无效，按未声明处理（${policy.error || "取值非法"}）。`;
  const seconds = typeof policy.timeoutMs === "number" ? Math.round(policy.timeoutMs / 1000) : "?";
  return `宿主策略：协议 ${policy.protocol} · ${policy.quality === "audit" ? "审计" : "标准"} · 等待上限 ${seconds} 秒 · 最多 ${policy.maxRevisions} 次修订。`;
}

/** 宿主策略只在定期模式附在运行状态后；其他模式仅保留已声明但无效的异常提示。 */
function shouldShowHostPolicy(cfg, runtime) {
  if (cfg.mode === "periodic") return true;
  const policy = runtime?.hostPolicy;
  return Boolean(policy && typeof policy === "object" && policy.declared === true && policy.valid !== true);
}

function updateModeHint(cfg, runtime = state?.runtime) {
  if (stateUnconfirmed) {
    $("mode-hint").textContent = "状态未确认：显示最后确认的设置，请稍后重新打开设置页核实。";
    const runtimeNode = $("runtime-status");
    if (runtimeNode) runtimeNode.textContent = "状态未确认，无法确认当前运行方式。";
    return;
  }
  const base = MODE_HINTS[cfg.mode] || "";
  const path = modeReviewPathText(cfg, runtime);
  $("mode-hint").textContent = [base, path].filter(Boolean).join(" ");
  const runtimeNode = $("runtime-status");
  if (runtimeNode) {
    runtimeNode.textContent = [syncRuntimeText(cfg, runtime), shouldShowHostPolicy(cfg, runtime) ? hostPolicyText(runtime) : ""]
      .filter(Boolean)
      .join(" ");
  }
}
const NUMERIC_KEYS = ["timeoutSec", "reviewEverySteps", "maxWords", "contextCharBudget", "toolResultMaxChars", "keepRecentMessages", "turnTokenBudget", "sessionTokenBudget"];
const CHEVRON = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

let state = null;
let confirmedState = null;
let stateUnconfirmed = false;
let pendingPatch = null;
let saving = false;
let toastTimer = 0;

function clock() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function setStatus(text, cls = "") {
  const node = $("status");
  node.textContent = text;
  node.className = `status${cls ? ` ${cls}` : ""}`;
}

/** 浮层提示：已自动保存 / 保存失败。 */
function showToast(text, kind = "ok") {
  const node = $("toast");
  node.textContent = text;
  node.className = `toast ${kind} show`;
  node.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    node.className = `toast ${kind}`;
  }, 2200);
}

async function request(method, body) {
  const init = { method, headers: { Accept: "application/json" } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await hana.api.fetch("settings", init);
  let data = null;
  try {
    data = await response.json();
  } catch {
    // 非 JSON 响应按失败处理。
  }
  if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
  return data;
}

function modelsOf(provider) {
  return state.models.filter((model) => model.provider === provider);
}

function findModel(provider, id) {
  return state.models.find((model) => model.provider === provider && model.id === id) || null;
}

// ── 自定义下拉（不用原生 select） ────────────────────────────────────
const dropdowns = {};

function createDropdown(host, onChange) {
  host.classList.add("dropdown");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dd-trigger";
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  const valueEl = document.createElement("span");
  valueEl.className = "dd-value";
  const chevron = document.createElement("span");
  chevron.className = "dd-chevron";
  chevron.innerHTML = CHEVRON;
  button.append(valueEl, chevron);

  const menu = document.createElement("div");
  menu.className = "dd-menu";
  menu.setAttribute("role", "listbox");
  menu.hidden = true;

  host.append(button, menu);

  let options = [];
  let current = "";
  let open = false;
  let activeIndex = -1;

  function close() {
    if (!open) return;
    open = false;
    host.classList.remove("open");
    button.setAttribute("aria-expanded", "false");
    menu.hidden = true;
    activeIndex = -1;
    renderMenu();
  }

  function openMenu() {
    if (open || host.classList.contains("disabled")) return;
    closeAll(host);
    open = true;
    host.classList.add("open");
    button.setAttribute("aria-expanded", "true");
    menu.hidden = false;
    activeIndex = Math.max(
      0,
      options.findIndex((item) => item.value === current),
    );
    renderMenu();
    // 把当前项滚进可视区
    const active = menu.querySelector(".dd-option.active");
    if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
  }

  function closeAll(except) {
    for (const other of Object.values(dropdowns)) {
      if (other !== except) other.close();
    }
  }

  function pick(value) {
    const option = options.find((item) => item.value === value);
    const changed = value !== current;
    close();
    if (!option || !changed) return;
    onChange(value);
  }

  function renderMenu() {
    menu.replaceChildren();
    if (!options.length) {
      const empty = document.createElement("div");
      empty.className = "dd-empty";
      empty.textContent = "（无可选项）";
      menu.append(empty);
      return;
    }
    options.forEach((item, index) => {
      const node = document.createElement("button");
      node.type = "button";
      node.className = "dd-option";
      node.setAttribute("role", "option");
      node.dataset.value = item.value;
      node.setAttribute("aria-selected", String(item.value === current));
      if (item.value === current) node.classList.add("selected");
      if (index === activeIndex) node.classList.add("active");
      if (item.sub) {
        const main = document.createElement("span");
        main.className = "dd-option-main";
        main.textContent = item.label;
        const sub = document.createElement("span");
        sub.className = "dd-option-sub";
        sub.textContent = item.sub;
        node.append(main, sub);
      } else {
        node.textContent = item.label;
      }
      if (item.tag) {
        const tag = document.createElement("span");
        tag.className = "dd-option-tag";
        tag.textContent = item.tag;
        node.append(tag);
      }
      node.addEventListener("click", (event) => {
        event.stopPropagation();
        pick(item.value);
      });
      node.addEventListener("mousemove", () => {
        if (activeIndex === index) return;
        activeIndex = index;
        for (const child of menu.children) child.classList.remove("active");
        node.classList.add("active");
      });
      menu.append(node);
    });
  }

  function renderTrigger() {
    const option = options.find((item) => item.value === current) || options[0] || null;
    valueEl.textContent = option ? option.label : "";
    valueEl.classList.toggle("placeholder", !option || option.placeholder === true);
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (open) close();
    else openMenu();
  });

  button.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      activeIndex = (activeIndex + step + options.length) % options.length;
      renderMenu();
      const active = menu.querySelector(".dd-option.active");
      if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) openMenu();
      else if (activeIndex >= 0 && options[activeIndex]) pick(options[activeIndex].value);
    } else if (event.key === "Escape") {
      close();
    }
  });

  document.addEventListener("click", (event) => {
    if (open && !host.contains(event.target)) close();
  });

  const api = {
    set({ options: nextOptions, value, disabled = false }) {
      options = nextOptions;
      current = value;
      host.classList.toggle("disabled", disabled);
      button.disabled = disabled;
      if (disabled) close();
      renderTrigger();
      renderMenu();
    },
    value: () => current,
    close,
  };
  dropdowns[host.id] = api;
  return api;
}

/** 宿主 1.6.73 的 App provider 约束；只用于 provider，不校验模型 id（模型 id 允许 "/" 等字符）。 */
const PROVIDER_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function providerUnavailableReason(provider) {
  if (typeof provider !== "string" || provider === "") return "";
  if (provider.length > 128) return `长度 ${provider.length} 超过 128 个字符`;
  if (!PROVIDER_PATTERN.test(provider)) return "含有宿主不接受的字符";
  return "";
}

function providerOption(provider) {
  const reason = providerUnavailableReason(provider);
  if (!reason) return { value: provider, label: provider };
  return { value: provider, label: provider, sub: `不可用：${reason}`, tag: "不可用" };
}

function providerChoices(models, selectedProvider) {
  const providers = [...new Set(models.map((model) => model.provider))];
  if (selectedProvider && !providers.includes(selectedProvider)) providers.push(selectedProvider);
  const selectedListed = Boolean(selectedProvider) && providers.includes(selectedProvider);
  return {
    providers,
    value: selectedListed ? selectedProvider : "",
    options: [
      ...(selectedListed ? [] : [{ value: "", label: "（请选择供应商）", placeholder: true }]),
      ...providers.map(providerOption),
    ],
  };
}

function providerWarningText(provider) {
  const reason = providerUnavailableReason(provider);
  if (!reason) return "";
  return `已保存的 Provider「${provider}」不可用：${reason}。宿主只接受 1–128 位 ASCII 字母、数字、下划线、点、冒号或连字符；请在下拉里换用合法标识（可用 /advisor_models 查看），当前值会保留，不会自动改写或换供应商。`;
}

/** 按 state.config 重画三个下拉与数值输入（不重建整个 DOM）。 */
function renderAll() {
  const cfg = state.config;

  dropdowns.mode.set({
    value: cfg.mode,
    options: [
      { value: "off", label: "关闭" },
      { value: "ondemand", label: "按需咨询" },
      { value: "periodic", label: "定期审阅" },
    ],
  });
  updateModeHint(cfg, state.runtime);

  // 供应商
  const providerView = providerChoices(state.models, cfg.advisorProvider);
  if (!providerView.providers.length) {
    dropdowns.provider.set({ options: [{ value: "", label: "（目录为空）", placeholder: true }], value: "", disabled: true });
  } else {
    dropdowns.provider.set({ value: providerView.value, options: providerView.options });
  }
  const provider = dropdowns.provider.value();

  // 模型
  const list = modelsOf(provider);
  let modelMissing = false;
  let selectedModel = cfg.advisorModel;
  if (!provider) {
    dropdowns.model.set({ options: [{ value: "", label: "（先选择供应商）", placeholder: true }], value: "", disabled: true });
  } else {
    const known = list.map((model) => model.id);
    const options = list.map((model) => ({ value: model.id, label: modelLabel(model), sub: model.id, tag: model.isCurrent ? "主模型" : "" }));
    // 未保存模型时不隐式选中首项：显式占位，避免把未保存的默认值显示成当前值、首项又点不动。
    if (!selectedModel) options.unshift({ value: "", label: "（请选择模型）", placeholder: true });
    if (selectedModel && !known.includes(selectedModel)) modelMissing = true;
    if (modelMissing) options.push({ value: selectedModel, label: selectedModel, sub: "不在目录中", tag: "?", placeholder: false });
    dropdowns.model.set({ value: selectedModel || "", options });
  }
  const current = findModel(provider, selectedModel);

  // 思考档次
  const levels = current ? current.thinkingLevels : state.thinkingLevels;
  let thinkingMissing = false;
  if (!current) {
    dropdowns.thinking.set({ options: [{ value: "", label: "（先选择模型）", placeholder: true }], value: "", disabled: true });
  } else if (!current.reasoning || !levels.length) {
    dropdowns.thinking.set({ options: [{ value: "", label: "该模型未声明思考档次", placeholder: true }], value: "", disabled: true });
  } else {
    const options = [{ value: "", label: "模型默认", sub: current.defaultThinkingLevel ? `默认 ${LEVEL_LABELS[current.defaultThinkingLevel] || current.defaultThinkingLevel}` : "" }];
    for (const level of levels) {
      options.push({ value: level, label: LEVEL_LABELS[level] ? `${LEVEL_LABELS[level]}` : level, sub: level });
    }
    if (cfg.advisorThinkingLevel && !levels.includes(cfg.advisorThinkingLevel)) {
      options.push({ value: cfg.advisorThinkingLevel, label: cfg.advisorThinkingLevel, sub: "当前值，该模型未声明", tag: "?" });
      thinkingMissing = true;
    }
    dropdowns.thinking.set({ value: cfg.advisorThinkingLevel, options });
  }

  // 数值
  for (const key of NUMERIC_KEYS) {
    const input = $(key);
    if (document.activeElement !== input) input.value = String(cfg[key]);
  }
  $("debug").checked = cfg.debug === true;

  // 提示
  const hints = [];
  let warn = false;
  if (state.modelsError) {
    hints.push(`读取模型目录失败：${state.modelsError}。需在 设置 → 安全 → 应用能力 允许 app/models.infer。`);
    warn = true;
  } else if (!state.models.length) {
    hints.push("模型目录为空，请先在模型设置里配置供应商。");
    warn = true;
  }
  const providerUnavailable = providerWarningText(cfg.advisorProvider);
  if (providerUnavailable) {
    hints.push(providerUnavailable);
    warn = true;
  }
  if (provider && !selectedModel) {
    hints.push("尚未选择顾问模型，顾问暂时无法工作，请在下拉里选择。");
    warn = true;
  }
  if (modelMissing) {
    hints.push(`已保存的模型 ${cfg.advisorProvider} / ${cfg.advisorModel} 不在目录里，顾问无法工作，请重新选择。`);
    warn = true;
  }
  if (thinkingMissing) {
    hints.push(`已保存的思考档次 ${cfg.advisorThinkingLevel} 不在该模型声明的档次里，请重新选择。`);
    warn = true;
  }
  if (current) {
    const ctx = typeof current.contextWindow === "number" ? ` · 上下文 ${Math.round(current.contextWindow / 1000)}K` : "";
    hints.push(`当前：${current.provider} / ${current.id}${current.name && current.name !== current.id ? `（${current.name}）` : ""}${current.reasoning ? " · 支持思考档次" : " · 不支持思考档次"}${ctx}`);
  }
  const modelHint = $("model-hint");
  modelHint.textContent = hints.join(" ");
  modelHint.className = warn ? "hint warn" : "hint";
}

function modelLabel(model) {
  if (model.name && model.name !== model.id) return model.name;
  return model.id;
}

function queueSave(patch) {
  pendingPatch = { ...(pendingPatch || {}), ...patch };
  void drain();
}

async function drain() {
  if (saving) return;
  saving = true;
  try {
    while (pendingPatch) {
      const patch = pendingPatch;
      pendingPatch = null;
      setStatus("保存中…");
      try {
        const next = await request("POST", patch);
        // runtime 只保存在 state.runtime 供展示，不写进 config，也不随设置 POST 提交。
        confirmedState = { ...state, ...next, config: { ...next.config }, runtime: next.runtime ?? state.runtime };
        stateUnconfirmed = false;
        state = { ...confirmedState, config: { ...confirmedState.config, ...pendingPatch } };
        renderAll();
        setStatus(`已保存 ${clock()}`, "ok");
        showToast("已自动保存");
      } catch (error) {
        let message = `保存失败：${error instanceof Error ? error.message : String(error)}`;
        try {
          const next = await request("GET");
          confirmedState = { ...state, ...next, config: { ...next.config }, runtime: next.runtime };
          stateUnconfirmed = false;
          message += "；已回读当前设置";
        } catch {
          stateUnconfirmed = true;
          message += "；状态未确认，已撤回至最后确认的设置";
        }
        state = { ...confirmedState, config: { ...confirmedState.config, ...pendingPatch } };
        renderAll();
        setStatus(message, "err");
        showToast(message, "err");
      }
    }
  } finally {
    // 即使异常分支里的渲染报错，也不能把保存锁永久留在 true。
    saving = false;
  }
}

function onProviderChange(provider) {
  const list = modelsOf(provider);
  const cfg = state.config;
  const keepModel = list.some((model) => model.id === cfg.advisorModel) ? cfg.advisorModel : list.length ? list[0].id : "";
  const nextModel = list.find((model) => model.id === keepModel) || null;
  const keepThinking = nextModel && nextModel.thinkingLevels.includes(cfg.advisorThinkingLevel) ? cfg.advisorThinkingLevel : "";
  state.config = { ...cfg, advisorProvider: provider, advisorModel: keepModel, advisorThinkingLevel: keepThinking };
  renderAll();
  queueSave({ advisorProvider: provider, advisorModel: keepModel, advisorThinkingLevel: keepThinking });
}

function onModelChange(id) {
  const provider = state.config.advisorProvider || dropdowns.provider.value();
  const model = findModel(provider, id);
  const cfg = state.config;
  const keepThinking = model && model.thinkingLevels.includes(cfg.advisorThinkingLevel) ? cfg.advisorThinkingLevel : "";
  state.config = { ...cfg, advisorProvider: provider, advisorModel: id, advisorThinkingLevel: keepThinking };
  renderAll();
  queueSave({ advisorProvider: provider, advisorModel: id, advisorThinkingLevel: keepThinking });
}

function bind() {
  createDropdown($("mode"), (mode) => {
    state.config = { ...state.config, mode };
    updateModeHint(state.config, state.runtime);
    renderAll();
    queueSave({ mode });
  });
  createDropdown($("provider"), onProviderChange);
  createDropdown($("model"), onModelChange);
  createDropdown($("thinking"), (level) => {
    state.config = { ...state.config, advisorThinkingLevel: level };
    renderAll();
    queueSave({ advisorThinkingLevel: level });
  });
  for (const key of NUMERIC_KEYS) {
    const input = $(key);
    input.addEventListener("change", () => {
      const raw = input.value.trim();
      const parsed = raw === "" ? Number.NaN : Number(raw);
      if (!Number.isFinite(parsed)) {
        // 非数字输入直接回退到当前值，不把 NaN 提交给后端。
        input.value = String(state.config[key]);
        return;
      }
      queueSave({ [key]: parsed });
    });
  }
  $("debug").addEventListener("change", () => queueSave({ debug: $("debug").checked }));
}

const THEME_STYLE_ATTR = "data-hana-theme-style";
let appliedThemeKey = "";
/** 主题请求序号：快速切主题时，慢响应不能覆盖新主题。 */
let themeSeq = 0;

/** 从 hana.theme 快照里取当前主题名与样式表样式地址；auto 主题用 palettes[appearance]。 */
function themeSource(snapshot) {
  const scheme = snapshot?.appearance === "dark" ? "dark" : "light";
  const palette = snapshot?.palettes && snapshot.palettes[scheme];
  const cssUrl =
    typeof snapshot?.cssUrl === "string" && snapshot.cssUrl
      ? snapshot.cssUrl
      : palette && typeof palette.cssUrl === "string"
        ? palette.cssUrl
        : "";
  const theme =
    typeof snapshot?.theme === "string" && snapshot.theme
      ? snapshot.theme
      : palette && typeof palette.theme === "string"
        ? palette.theme
        : "";
  return { theme, cssUrl, appearance: snapshot?.appearance };
}

/**
 * 对齐当前 Hana 主题：给 <html> 设 data-theme（主题 CSS 的选择器是 [data-theme="…"]），
 * 再把主题样式表写进 <style data-hana-theme-style>，本页 CSS 里的 --bg / --text / --accent 等就跟着变。
 * 与宿主 SDK 的 followHostTheme 同一手法，但首次加载也主动拉一次（SDK 只在主题变更消息时拉）。
 */
async function applyHostTheme(snapshot) {
  const source = themeSource(snapshot || {});
  const key = `${source.theme}|${source.cssUrl}|${source.appearance || ""}`;
  if (key === appliedThemeKey) return;
  appliedThemeKey = key;
  const seq = ++themeSeq;
  const root = document.documentElement;
  if (source.theme) root.dataset.theme = source.theme;
  if (source.appearance === "light" || source.appearance === "dark") root.dataset.appearance = source.appearance;
  if (!source.cssUrl) return;
  try {
    const response = await fetch(source.cssUrl, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`theme stylesheet ${response.status}`);
    const css = await response.text();
    if (seq !== themeSeq) return;
    let style = document.head.querySelector(`style[${THEME_STYLE_ATTR}]`);
    if (!style) {
      style = document.createElement("style");
      style.setAttribute(THEME_STYLE_ATTR, "");
      document.head.appendChild(style);
    }
    style.textContent = css;
  } catch (error) {
    if (seq === themeSeq) appliedThemeKey = "";
    console.warn("[advisor-settings] 读取宿主主题样式失败，沿用默认配色", error);
  }
}

/** 首次立即按当前主题上色；之后每次主题变更重新拉。 */
function followHostTheme() {
  try {
    const start = (snapshot) => {
      void applyHostTheme(snapshot);
    };
    if (typeof hana.theme?.subscribe === "function") {
      hana.theme.subscribe(start); // subscribe 会立即回送一次当前快照
    } else {
      start(hana.theme?.getSnapshot?.() || {});
    }
  } catch {
    // 主题读不到就用默认配色。
  }
}

async function main() {
  hana.ready();
  followHostTheme();
  bind();

  try {
    state = await request("GET");
    confirmedState = { ...state, config: { ...state.config } };
    stateUnconfirmed = false;
  } catch (error) {
    $("fatal").hidden = false;
    $("fatal").textContent = `读取设置失败：${error instanceof Error ? error.message : String(error)}。确认应用已加载后重新打开设置页。`;
    setStatus("读取失败", "err");
    return;
  }
  $("form").hidden = false;
  renderAll();
  setStatus("修改后立即生效");
}

main().catch((error) => {
  $("fatal").hidden = false;
  $("fatal").textContent = `设置页出错：${error instanceof Error ? error.message : String(error)}`;
});
