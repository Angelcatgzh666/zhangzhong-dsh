// 本地用量聚合：读取会话日志里的 assistant/message usage 字段（按文件 size+mtime 缓存），
// 平台未提供公开用量 API，因此手机端“用量”页以本机日志为准（仅统计能读到的本机会话）。
import { scanSessionFiles, readSessionEvents, listSessions } from "./store.mjs";

const usageCache = new Map(); // `${file}:${size}:${mtimeMs}` -> [{t, model, provider, u}]

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function extractEntries(item) {
  const key = `${item.file}:${item.size}:${item.mtimeMs}`;
  const cached = usageCache.get(key);
  if (cached) return cached;
  const entries = [];
  let events;
  try {
    events = readSessionEvents(item);
  } catch {
    events = [];
  }
  for (const ev of events) {
    if (ev.type !== "assistant/message") continue;
    const d = ev.data || {};
    const u = d.usage;
    if (!u || typeof u !== "object") continue;
    const inputTokens = num(u.inputTokens);
    const outputTokens = num(u.outputTokens);
    const cacheReadTokens = num(u.cacheReadTokens);
    const cacheWriteTokens = num(u.cacheWriteTokens);
    const reasoningTokens = num(u.reasoningTokens);
    const totalTokens = num(u.totalTokens) || inputTokens + outputTokens;
    if (!inputTokens && !outputTokens && !totalTokens) continue;
    const src = d.message?.source || {};
    entries.push({
      t: Number(ev.time) || item.mtimeMs,
      model: typeof src.model === "string" && src.model ? src.model : "未知模型",
      provider: typeof src.provider === "string" ? src.provider : "",
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
    });
  }
  usageCache.set(key, entries);
  if (usageCache.size > 300) usageCache.delete(usageCache.keys().next().value);
  return entries;
}

function dayKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function rangeStart(range, now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (range === "today") return d.getTime();
  if (range === "7d") return d.getTime() - 6 * 24 * 3600 * 1000;
  if (range === "30d") return d.getTime() - 29 * 24 * 3600 * 1000;
  return 0;
}

function emptyBucket() {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
}

function addTo(bucket, e) {
  bucket.requests += 1;
  bucket.inputTokens += e.inputTokens;
  bucket.outputTokens += e.outputTokens;
  bucket.cacheReadTokens += e.cacheReadTokens;
  bucket.cacheWriteTokens += e.cacheWriteTokens;
  bucket.reasoningTokens += e.reasoningTokens;
  bucket.totalTokens += e.totalTokens;
}

function withRate(bucket) {
  const denom = bucket.inputTokens + bucket.cacheReadTokens;
  return { ...bucket, cacheHitRate: denom > 0 ? bucket.cacheReadTokens / denom : 0 };
}

export const USAGE_RANGES = new Set(["today", "7d", "30d", "all"]);

/**
 * 聚合本机会话用量。
 * @param {{range?: "today"|"7d"|"30d"|"all", now?: number}} [opts]
 */
export function getUsageStats(opts = {}) {
  const range = USAGE_RANGES.has(opts.range) ? opts.range : "today";
  const now = opts.now || Date.now();
  const from = rangeStart(range, now);

  const visible = listSessions();
  const metaById = new Map(visible.map((s) => [s.sessionId, s]));
  const files = scanSessionFiles().filter((f) => metaById.has(f.sessionId));

  const totals = emptyBucket();
  const bySession = new Map();
  const byModel = new Map();
  const byDay = new Map();
  let earliest = null;
  let latest = null;

  for (const file of files) {
    const sid = file.sessionId;
    const meta = metaById.get(sid);
    const entries = extractEntries(file);
    for (const e of entries) {
      if (e.t < from || e.t > now) continue;
      addTo(totals, e);
      if (earliest === null || e.t < earliest) earliest = e.t;
      if (latest === null || e.t > latest) latest = e.t;

      let sb = bySession.get(sid);
      if (!sb) {
        sb = { ...emptyBucket(), sessionId: sid, title: meta.displayTitle || meta.title || sid, lastAt: 0 };
        bySession.set(sid, sb);
      }
      addTo(sb, e);
      if (e.t > sb.lastAt) sb.lastAt = e.t;

      let mb = byModel.get(e.model);
      if (!mb) {
        mb = { ...emptyBucket(), model: e.model };
        byModel.set(e.model, mb);
      }
      addTo(mb, e);

      const dk = dayKey(e.t);
      let db = byDay.get(dk);
      if (!db) {
        db = { ...emptyBucket(), day: dk };
        byDay.set(dk, db);
      }
      addTo(db, e);
    }
  }

  const sessions = [...bySession.values()]
    .map(withRate)
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 50);
  const models = [...byModel.values()].map(withRate).sort((a, b) => b.totalTokens - a.totalTokens);
  const days = [...byDay.values()].map(withRate).sort((a, b) => a.day.localeCompare(b.day)).slice(-31);

  return {
    range,
    from,
    to: now,
    generatedAt: now,
    coveredSessions: files.length,
    totals: withRate(totals),
    bySession: sessions,
    byModel: models,
    byDay: days,
    firstAt: earliest,
    lastAt: latest,
    note: "统计自电脑端本机会话日志；平台侧计费请以 DeepSeek 开放平台为准。",
  };
}