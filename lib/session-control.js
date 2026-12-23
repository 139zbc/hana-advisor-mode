import { reviewPolicyFor } from "./config.js";

// Stable host identity, scoped write barriers and invocation-time ABA fences.
// 盘符路径与反斜杠 UNC 沿用 Windows 历史键。双正斜杠在 POSIX 上也合法，
// 仅在 Windows 宿主上把它和混合分隔符前缀视作 UNC 别名。
const WINDOWS_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\)/;
export const pathKeyOf = (path, platform = process.platform) => {
  if (typeof path !== "string") return "";
  const windowsUnc = platform === "win32" && /^[\\/]{2}/.test(path);
  return WINDOWS_PATH.test(path) || windowsUnc ? path.replace(/\//g, "\\").toLowerCase() : path;
};
const stable = (id) => typeof id === "string" && id.startsWith("sess_");

export function createSessionControl(sdk, config, onChange, restoredKey = () => null, options = {}) {
  const maxSessions = Number.isFinite(options.maxSessions) && options.maxSessions > 0 ? Math.floor(options.maxSessions) : 200;
  const onEvict = typeof options.onEvict === "function" ? options.onEvict : null;
  const meter = options && options.meter && typeof options.meter.hit === "function" ? options.meter : null;
  const sessions = new Map();
  const paths = new Map();
  let serial = 0;
  let lastError = null;
  const lastErrors = new Map();
  const errorKeyOf = (session) => {
    const pathKey = pathKeyOf(session?.sessionPath);
    if (pathKey) return `path:${pathKey}`;
    if (stable(session?.sessionId)) return `id:${session.sessionId}`;
    return null;
  };

  function noteError(op, error, session = null) {
    const entry = { op, reason: error?.message ? String(error.message) : String(error ?? "未知错误"), at: Date.now() };
    lastError = entry;
    const key = errorKeyOf(session);
    if (key) {
      lastErrors.set(key, entry);
      if (lastErrors.size > 500) lastErrors.delete(lastErrors.keys().next().value);
    }
  }

  function lastErrorFor(session = null) {
    if (!session) return lastError;
    const key = errorKeyOf(session);
    return key ? lastErrors.get(key) ?? null : null;
  }

  /** 访问即刷新 LRU：把记录移到 Map 尾部；超过容量时淘汰最久未用的记录并清掉路径索引。 */
  function touch(record) {
    if (sessions.get(record.id) === record) {
      sessions.delete(record.id);
      sessions.set(record.id, record);
    }
  }

  function evictOverflow() {
    while (sessions.size > maxSessions) {
      const oldestId = sessions.keys().next().value;
      if (oldestId === undefined) break;
      const oldest = sessions.get(oldestId);
      sessions.delete(oldestId);
      if (oldest?.pathKey && paths.get(oldest.pathKey) === oldestId) paths.delete(oldest.pathKey);
      try { onEvict?.(oldest); } catch { /* 清理回调失败不影响控制表 */ }
    }
  }

  function known(session) {
    const id = paths.get(pathKeyOf(session?.sessionPath)) || (stable(session?.sessionId) ? session.sessionId : null);
    const record = sessions.get(id);
    if (!record || (stable(session?.sessionId) && session.sessionId !== id) ||
        (session?.sessionPath && record.pathKey && pathKeyOf(session.sessionPath) !== record.pathKey)) return null;
    return record;
  }

  async function resolve(session, ticket = serial) {
    const path = session?.sessionPath;
    const suppliedId = session?.sessionId;
    if (!path && !stable(suppliedId)) return null;
    let status;
    try {
      meter?.hit("sessions.context");
      status = await sdk.sessions.context({ ...(path ? { sessionPath: path } : { sessionId: suppliedId }), scope: "all" });
    } catch (error) {
      noteError("sessions.context", error, session);
      return null;
    }
    const id = status?.sessionId;
    if (!stable(id) || (stable(suppliedId) && suppliedId !== id)) return null;
    const pathKey = pathKeyOf(path);
    const returnedPath = status?.sessionPath ?? status?.path;
    if (returnedPath && pathKey && pathKeyOf(returnedPath) !== pathKey) return null;
    if (pathKey && paths.has(pathKey) && paths.get(pathKey) !== id) return null;
    let record = sessions.get(id);
    if (record && pathKey && record.pathKey && record.pathKey !== pathKey) return null;
    if (!record) {
      record = { id, key: restoredKey(pathKey) || path || id, pathKey, sessionPath: path || returnedPath || null, generation: 0, changedAt: 0, writing: 0, loading: null, confirmed: null };
      sessions.set(id, record);
      evictOverflow();
    } else {
      touch(record);
    }
    if (pathKey) {
      paths.set(pathKey, id);
      if (!record.pathKey) { record.pathKey = pathKey; record.sessionPath = path; }
    }
    if (record.changedAt > ticket) return null;
    return record;
  }

  async function read(session, ticket = serial, options = {}) {
    const record = await resolve(session, ticket);
    if (!record || record.writing) return null;
    const generation = record.generation;
    // 调用方刚读到的已确认全局快照可直接复用，避免同一 tick 内重复 getAll；无法确认时照常重读。
    const supplied = options && options.globalCfg && config.validateSnapshot(options.globalCfg) ? options.globalCfg : null;
    const global = supplied || await config.read({ fresh: true });
    if (!config.validateSnapshot(global) || record.generation !== generation || record.writing) return null;
    // Concurrent readers of one bucket share a read; A's failures never invalidate B.
    if (!record.loading) {
      const task = Promise.resolve().then(() => {
        meter?.hit("config.get");
        return sdk.config.get("sessionAdvisor", { sessionId: record.id });
      })
        .then((value) => value === "inherit" || value === "off" ? value : null)
        .catch((error) => { noteError("config.get(sessionAdvisor)", error, session); return null; });
      record.loading = task;
      void task.finally(() => { if (record.loading === task) record.loading = null; });
    }
    const value = await record.loading;
    if (value === null || record.generation !== generation || record.writing || !config.validateSnapshot(global)) {
      if (record.generation === generation && value === null) changed(record);
      return null;
    }
    if (record.confirmed !== null && record.confirmed !== value) changed(record);
    record.confirmed = value;
    // 生效配置的派生策略必须跟着生效的 mode 走：本会话 off 时不再继承全局 periodic 的 deliveryReview / syncReview。
    const mode = value === "off" ? "off" : global.mode;
    return { ...global, globalMode: global.mode, mode, sessionAdvisor: value, ...reviewPolicyFor(mode), control: { record, generation: record.generation, global } };
  }

  function validate(cfg) {
    if (!cfg?.control) return config.validate(cfg);
    const { record, generation, global } = cfg.control;
    return !record.writing && record.generation === generation && record.confirmed === cfg.sessionAdvisor && config.validateSnapshot(global);
  }

  function changed(record) {
    record.generation += 1;
    record.changedAt = ++serial;
    record.confirmed = null;
    record.loading = null;
    onChange(record);
  }

  async function set(record, value) {
    record.writing += 1;
    changed(record);
    try {
      meter?.hit("config.set");
      await sdk.config.set("sessionAdvisor", value, { sessionId: record.id });
    }
    finally { record.writing -= 1; changed(record); }
  }

  /** 主动淘汰一条会话记录（失效会话长期读不到时由对账循环调用）。 */
  function evict(id) {
    const record = sessions.get(id);
    if (!record) return false;
    sessions.delete(id);
    if (record.pathKey && paths.get(record.pathKey) === id) paths.delete(record.pathKey);
    try { onEvict?.(record); } catch { /* 清理回调失败不影响控制表 */ }
    return true;
  }

  return { ticket: () => serial, known, resolve, read, validate, set, evict, records: () => [...sessions.values()], lastError: lastErrorFor,
    stale: (cfg) => !!cfg?.control && cfg.control.record.generation !== cfg.control.generation };
}
