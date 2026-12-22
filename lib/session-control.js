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

export function createSessionControl(sdk, config, onChange, restoredKey = () => null) {
  const sessions = new Map();
  const paths = new Map();
  let serial = 0;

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
      status = await sdk.sessions.context({ ...(path ? { sessionPath: path } : { sessionId: suppliedId }), scope: "all" });
    } catch { return null; }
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
    }
    if (pathKey) {
      paths.set(pathKey, id);
      if (!record.pathKey) { record.pathKey = pathKey; record.sessionPath = path; }
    }
    if (record.changedAt > ticket) return null;
    return record;
  }

  async function read(session, ticket = serial) {
    const record = await resolve(session, ticket);
    if (!record || record.writing) return null;
    const generation = record.generation;
    const global = await config.read({ fresh: true });
    if (!config.validateSnapshot(global) || record.generation !== generation || record.writing) return null;
    // Concurrent readers of one bucket share a read; A's failures never invalidate B.
    if (!record.loading) {
      const task = Promise.resolve().then(() => sdk.config.get("sessionAdvisor", { sessionId: record.id }))
        .then((value) => value === "inherit" || value === "off" ? value : null)
        .catch(() => null);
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
    try { await sdk.config.set("sessionAdvisor", value, { sessionId: record.id }); }
    finally { record.writing -= 1; changed(record); }
  }

  return { ticket: () => serial, known, resolve, read, validate, set, records: () => [...sessions.values()],
    stale: (cfg) => !!cfg?.control && cfg.control.record.generation !== cfg.control.generation };
}
