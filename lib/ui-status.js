// 输入栏状态队列与等待/开关状态归属（从 index.js 拆出）。
// 宿主只认清单 contributes.ui.inputStatus 里声明过的 id，且 sessionId 必须是会话清单的 sess_ id；
// 钩子给的 session.sessionId 是 Pi 的会话 UUID，直接拿去 set 会被拒（Input status target session is unavailable），
// 所以按 sessionPath 问 session:context 要清单里的 sessionId 并缓存（由 control.resolve / control.read 负责）。
// 任何失败都静默跳过，不影响审阅。

export const WAITING_STATUS_ID = "advisor-review";
export const TOGGLE_STATUS_ID = "advisor-toggle";

export function createUiStatus({ sdk, control, validateConfig, warn, reasonOf, meter = null } = {}) {
  const uiQueues = new Map();
  const waitingOwners = new Map();
  const toggleOwners = new Map();
  /** 每个会话控制记录上一次已刷新的代际；全局配置未变且代际未变时不重复刷新输入栏开关。 */
  const toggleSynced = new WeakMap();

  function queueStatus(sessionId, id, owner, owners, patch, { force = false } = {}) {
    const key = sessionId + ":" + id;
    const previous = uiQueues.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      if (!force && owners.get(sessionId) !== owner) return;
      try {
        meter?.hit("inputStatus.set");
        await sdk.inputStatus.set({ sessionId, id, ...patch });
      }
      catch (error) { await warn(`hana-advisor-mode: 输入栏状态设置失败：${reasonOf(error)}`); }
    });
    uiQueues.set(key, task);
    void task.finally(() => { if (uiQueues.get(key) === task) uiQueues.delete(key); });
    return task;
  }

  function clearSessionWaiting(id) {
    const old = waitingOwners.get(id);
    old?.stop?.();
    const owner = {};
    waitingOwners.set(id, owner);
    return queueStatus(id, WAITING_STATUS_ID, owner, waitingOwners, { visible: false });
  }

  async function setInputStatus(session, visible) {
    const record = await control.resolve(session);
    if (!record) return false;
    if (!visible) await clearSessionWaiting(record.id);
    return true;
  }

  async function refreshToggle(session, ticket = control.ticket(), globalCfg = null) {
    const cfg = await control.read(session, ticket, globalCfg ? { globalCfg } : undefined);
    if (!cfg) return null;
    const id = cfg.control.record.id;
    const owner = {};
    toggleOwners.set(id, owner);
    toggleSynced.set(cfg.control.record, { generation: cfg.control.generation, globalOff: cfg.globalMode === "off" });
    const text = cfg.globalMode === "off" ? "顾问：关（全局关闭）" : cfg.sessionAdvisor === "off" ? "顾问：关（本会话）" : "顾问：开（跟随全局）";
    await queueStatus(id, TOGGLE_STATUS_ID, owner, toggleOwners, { text, visible: true });
    return cfg;
  }

  async function beginWaitingStatus(session, text, lifecycle, cfg) {
    // The caller already resolved identity. Claim before the first await so late RPCs cannot own newer waits.
    const record = cfg.control.record;
    if (!record || lifecycle.aborted() || !validateConfig(cfg)) return null;
    const id = record.id;
    waitingOwners.get(id)?.stop?.();
    const owner = {};
    waitingOwners.set(id, owner);
    const startedAt = Date.now();
    let timer = null;
    let stopped = false;
    const update = () => queueStatus(id, WAITING_STATUS_ID, owner, waitingOwners, {
      visible: true,
      text: (text + " · " + Math.floor((Date.now() - startedAt) / 1000) + "秒 · " + (cfg.advisorModel || "顾问模型").slice(0, 40) + ((Date.now() - startedAt) >= 15000 ? " · 可插话继续" : "")).slice(0, 80),
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      lifecycle.signal.removeEventListener("abort", stop);
      if (waitingOwners.get(id) === owner) void clearSessionWaiting(id);
    };
    owner.stop = () => { stopped = true; if (timer) clearInterval(timer); lifecycle.signal.removeEventListener("abort", stop); };
    lifecycle.signal.addEventListener("abort", stop, { once: true });
    const pending = update();
    timer = setInterval(() => { if (!stopped) void update(); }, 1000);
    timer.unref?.();
    const step = await lifecycle.guard(pending);
    if (step.aborted || step.error) stop();
    return async () => { stop(); await (uiQueues.get(id + ":" + WAITING_STATUS_ID) || Promise.resolve()); };
  }

  /** 会话控制记录被淘汰时清理归属表：停掉活跃等待定时器并发送隐藏，避免输入栏永久停留。 */
  function clearOwners(id) {
    const old = waitingOwners.get(id);
    const active = Boolean(old?.stop);
    waitingOwners.delete(id);
    toggleOwners.delete(id);
    if (active) old.stop();
    // 记录已脱离控制表，归属校验会拦住常规队列任务：显式强制入队一次隐藏。
    if (active) void queueStatus(id, WAITING_STATUS_ID, old, waitingOwners, { visible: false }, { force: true });
  }

  return { queueStatus, clearSessionWaiting, setInputStatus, refreshToggle, beginWaitingStatus, clearOwners, toggleSynced };
}
