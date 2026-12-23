// 输入栏开关批量刷新器：按已刷新状态比对（代际 + 全局 off）跳过，有限并发、失败退避与连续失败淘汰。
export function createToggleRefresher({
  uiStatus,
  refreshToggle,
  warn = null,
  reasonOf = (error) => String(error?.message ?? error),
  intervalMs = 5000,
  concurrency = 4,
  maxFailures = 3,
  maxBackoffMs = 60_000,
  evictRecord = null,
} = {}) {
  const failures = new Map();
  const recordFailure = (record) => {
    const attempts = (failures.get(record.id)?.attempts || 0) + 1;
    if (attempts >= maxFailures) {
      failures.delete(record.id);
      if (evictRecord) evictRecord(record.id);
      return;
    }
    const delay = Math.min(intervalMs * 2 ** (attempts - 1), maxBackoffMs);
    failures.set(record.id, { attempts, nextAt: Date.now() + delay });
  };
  async function refresh(records, ticket, cfg) {
    const live = new Set(records.map((record) => record.id));
    for (const id of failures.keys()) if (!live.has(id)) failures.delete(id);
    const globalOff = cfg?.mode === "off";
    let cursor = 0;
    const worker = async () => {
      while (cursor < records.length) {
        const record = records[cursor];
        cursor += 1;
        const synced = uiStatus.toggleSynced.get(record);
        if (synced && synced.generation === record.generation && synced.globalOff === globalOff) continue;
        const failure = failures.get(record.id);
        if (failure && Date.now() < failure.nextAt) continue;
        try {
          const result = await refreshToggle({ sessionId: record.id, sessionPath: record.sessionPath }, ticket, cfg);
          if (result) failures.delete(record.id);
          else recordFailure(record);
        } catch (error) {
          recordFailure(record);
          if (warn) await warn(`hana-advisor-mode: 输入栏开关刷新失败：${reasonOf(error)}`);
        }
      }
    };
    const workers = Math.min(concurrency, records.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
  }
  return { refresh, failures };
}
