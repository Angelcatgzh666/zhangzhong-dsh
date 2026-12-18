// 读取 DSH 在本机 ~/.dsh/sessions 下的会话日志（多帧 zstd 压缩的 JSONL v4），
// 为手机端投影会话列表与转录。只读，不修改任何会话文件。
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { SESSIONS_DIR, WORKSPACE_FILE, ALIAS_FILE, TRASH_DIR, MOBILE_HOME } from "./paths.mjs";

const ZSTD_MAGIC_LE = 0xfd2fb528;
const REASONING_LIMIT = 2000;
const ARGS_LIMIT = 2000;
const TOOL_RESULT_LIMIT = 3000;
const SESSION_FILE_RE = /^session\.v(\d+)\.jsonl\.zstd$/;

function clip(text, max) {
  if (typeof text !== "string") return "";
  return text.length > max ? `${text.slice(0, max)}…（已截断，共 ${text.length} 字）` : text;
}

function findMagic(buf, from) {
  for (let i = from; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) return i;
  }
  return -1;
}

/**
 * 顺序解码多个首尾相接的 zstd 帧。
 * Node 的 zstdDecompressSync 只解第一帧，这里按帧边界逐帧解；遇到误判的魔数或
 * 写入中途被截断的尾帧时回退到下一个候选边界，保证已落盘内容尽量读出。
 */
export function decodeZstdFrames(buf) {
  const chunks = [];
  let start = 0;
  while (start + 4 <= buf.length && buf.readUInt32LE(start) === ZSTD_MAGIC_LE) {
    let end = findMagic(buf, start + 4);
    let decoded = false;
    for (;;) {
      const stop = end === -1 ? buf.length : end;
      try {
        chunks.push(zlib.zstdDecompressSync(buf.subarray(start, stop)));
        start = stop;
        decoded = true;
        break;
      } catch {
        if (end === -1) break;
        end = findMagic(buf, end + 4);
      }
    }
    if (!decoded) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseEvents(text) {
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* 跳过损坏或半截的行 */
    }
  }
  return events;
}

function pickSessionFile(dir) {
  let best = null;
  let bestVer = -1;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    const m = SESSION_FILE_RE.exec(name);
    if (!m) continue;
    const ver = Number(m[1]);
    if (ver > bestVer) {
      bestVer = ver;
      best = path.join(dir, name);
    }
  }
  return best;
}

/** 枚举全部会话文件：{ sessionId, file, size, mtimeMs } */
export function scanSessionFiles() {
  const out = [];
  let wsDirs = [];
  try {
    wsDirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const ws of wsDirs) {
    const wsPath = path.join(SESSIONS_DIR, ws.name);
    let sDirs = [];
    try {
      sDirs = fs.readdirSync(wsPath, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const s of sDirs) {
      const file = pickSessionFile(path.join(wsPath, s.name));
      if (!file) continue;
      try {
        const st = fs.statSync(file);
        out.push({ sessionId: s.name, file, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* 会话可能在读取期间被清理 */
      }
    }
  }
  return out;
}

export function findSessionFile(sessionId) {
  for (const item of scanSessionFiles()) {
    if (item.sessionId === sessionId) return item;
  }
  return null;
}

const PERMISSION_PRESETS = new Set(["read-only", "workspace-write", "danger-full-access", "auto"]);

/**
 * 从会话日志折叠权限事实（permission/preset、sandbox/mode、approval/policy）。
 * 这是只读查询；不修改会话文件，也不向运行时发送任何命令。
 */
export function getSessionPermissions(sessionId) {
  const item = findSessionFile(sessionId);
  if (!item) return { sessionId, current: null, preset: null, sandbox: null, approval: null, known: false, updatedAt: null };
  let events = [];
  try {
    const buf = fs.readFileSync(item.file);
    events = parseEvents(decodeZstdFrames(buf));
  } catch {
    return { sessionId, current: null, preset: null, sandbox: null, approval: null, known: false, updatedAt: item.mtimeMs };
  }
  let preset = null;
  let sandbox = null;
  let approval = null;
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "permission/preset" && typeof ev.data?.preset === "string") preset = ev.data.preset;
    else if (ev.type === "sandbox/mode" && typeof ev.data?.mode === "string") sandbox = ev.data.mode;
    else if (ev.type === "approval/policy" && typeof ev.data?.policy === "string") approval = ev.data.policy;
  }
  let current = null;
  if (sandbox === "read-only") current = "read-only";
  else if (sandbox === "workspace-write") current = "workspace-write";
  else if (sandbox === "danger-full-access") current = approval === "ask" ? "auto" : "danger-full-access";
  else if (sandbox) current = "custom";
  else if (preset && PERMISSION_PRESETS.has(preset)) current = preset;
  else if (preset) current = "custom";
  return {
    sessionId,
    current,
    preset,
    sandbox,
    approval,
    known: current !== null,
    updatedAt: item.mtimeMs,
  };
}

// 列表摘要缓存：文件未变（大小+mtime）时不重复解压。只存摘要，不留事件原文。
const summaryCache = new Map();

function buildSummary(item) {
  const key = `${item.file}:${item.size}:${item.mtimeMs}`;
  const cached = summaryCache.get(key);
  if (cached) return cached;

  const buf = fs.readFileSync(item.file);
  const events = parseEvents(decodeZstdFrames(buf));
  const header = events.find((e) => e.type === "session") || {};
  let title = "";
  let turns = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  for (const ev of events) {
    if (ev.type === "session/title" && ev.data?.title) title = ev.data.title;
    else if (ev.type === "turn/end") turns += 1;
    else if (ev.type === "user/message") userMessages += 1;
    else if (ev.type === "assistant/message") assistantMessages += 1;
  }
  const summary = {
    sessionId: header.id || item.sessionId,
    title: title || "（未命名会话）",
    cwd: header.cwd || "",
    createdAt: header.createdAt || item.mtimeMs,
    updatedAt: item.mtimeMs,
    agentPreset: header.agentPreset || null,
    bytes: item.size,
    counts: { turns, userMessages, assistantMessages },
  };
  summaryCache.set(key, summary);
  // 控制缓存规模：仅保留最近 200 条摘要
  if (summaryCache.size > 200) {
    const oldest = summaryCache.keys().next().value;
    summaryCache.delete(oldest);
  }
  return summary;
}

/**
 * 读取桌面端的工作区登记（workspace.json），还原桌面端的会话可见性口径：
 * - 每个 workspace 的 tables.workspaces[id].sessionIds 是桌面上“属于该工作区”的会话；
 * - global.archivedSessionIds 是已归档（桌面主列表不显示）的会话。
 * 文件缺失或无法解析时返回 null（调用方回退为全量列出）。
 */
export function readWorkspaceRegistry(file = WORKSPACE_FILE) {
  try {
    const ws = JSON.parse(fs.readFileSync(file, "utf8"));
    const tables = ws?.tables?.workspaces;
    if (!tables || typeof tables !== "object") return null;
    const archived = new Set((ws.global?.archivedSessionIds || []).map(String));
    const pinned = new Set((ws.global?.pinnedSessionIds || []).map(String));
    const owner = new Map(); // sessionId -> workspaceId
    const rowByPath = new Map(); // 归一化路径 -> workspace 行
    const rows = new Map(); // workspaceId -> row
    for (const [wid, row] of Object.entries(tables)) {
      if (!row || typeof row !== "object") continue;
      rows.set(wid, row);
      if (typeof row.path === "string") rowByPath.set(normalizeFsPath(row.path), row);
      for (const sid of Array.isArray(row.sessionIds) ? row.sessionIds : []) {
        const id = String(sid);
        if (!owner.has(id)) owner.set(id, wid);
      }
    }
    return { raw: ws, archived, pinned, owner, rowByPath, rows };
  } catch {
    return null;
  }
}

function normalizeFsPath(p) {
  return String(p).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/**
 * 把桥新建的会话登记进桌面端的 workspace.json（插到 sessionIds 最前），
 * 这样桌面端会话列表能立即可见；已登记过则不重复写。返回是否写入成功。
 */
export function registerSessionInWorkspace(sessionId, cwd, file = WORKSPACE_FILE) {
  if (!sessionId) return false;
  try {
    return withFileLockSync(file, () => {
      let ws;
      try {
        ws = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        return false;
      }
      const tables = ws?.tables?.workspaces;
      if (!tables || typeof tables !== "object") return false;
      const want = normalizeFsPath(cwd || "");
      let row = null;
      let wid = null;
      for (const [id, r] of Object.entries(tables)) {
        if (r && typeof r.path === "string" && normalizeFsPath(r.path) === want) {
          row = r;
          wid = id;
          break;
        }
      }
      if (!row) {
        wid = ws.global?.defaultWorkspaceId;
        row = wid ? tables[wid] : null;
      }
      if (!row || !wid) return false;
      if (!Array.isArray(row.sessionIds)) row.sessionIds = [];
      // 已出现在任何工作区则不再重复登记
      for (const r of Object.values(tables)) {
        if (Array.isArray(r?.sessionIds) && r.sessionIds.includes(sessionId)) return true;
      }
      row.sessionIds.unshift(sessionId);
      row.updatedAt = new Date().toISOString();
      writeJsonAtomic(file, ws);
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * 按桌面端登记口径过滤会话：仅保留登记在某个 workspace 且未归档的会话。
 * 登记缺失（null 或没有任何 workspace 行）时不做过滤，回退为全量。
 */
export function filterVisibleByRegistry(items, reg) {
  if (!reg || reg.rows.size === 0) return items;
  return items.filter((s) => reg.owner.has(s.sessionId) && !reg.archived.has(s.sessionId));
}

/** 列出全部会话（按最近更新时间倒序），附带 workspace 元数据（若存在）。 */
export function listSessions() {
  const items = scanSessionFiles().map((item) => {
    try {
      return buildSummary(item);
    } catch (e) {
      return {
        sessionId: item.sessionId,
        title: "（读取失败）",
        cwd: "",
        createdAt: item.mtimeMs,
        updatedAt: item.mtimeMs,
        agentPreset: null,
        bytes: item.size,
        counts: { turns: 0, userMessages: 0, assistantMessages: 0 },
        error: String(e.message || e),
      };
    }
  });

  // 桌面端口径：只列出登记在 workspace.json 且未归档的会话；
  // 桌面上已删除（从 workspace.json 移除）或已归档的会话不再出现在手机列表。
  const reg = readWorkspaceRegistry();
  const active = filterVisibleByRegistry(items, reg);
  active.sort((a, b) => b.updatedAt - a.updatedAt);

  const aliases = readAliases();
  let workspaceTitles = new Map();
  let workspaceIdByPath = new Map();
  if (reg) {
    for (const [wid, row] of reg.rows.entries()) {
      if (row?.path) {
        workspaceTitles.set(row.path, row.title || path.basename(row.path));
        workspaceIdByPath.set(normalizeFsPath(row.path), wid);
      }
    }
  }
  const mapped = active.map((s) => {
    const alias = aliases[s.sessionId] || "";
    const pinned = Boolean(reg?.pinned.has(s.sessionId));
    return {
      ...s,
      alias,
      displayTitle: alias || s.title,
      pinned,
      workspaceId: workspaceIdByPath.get(normalizeFsPath(s.cwd)) || null,
      workspaceTitle: workspaceTitles.get(s.cwd) || (s.cwd ? path.basename(s.cwd) : ""),
    };
  });
  // 置顶优先，再按最近更新时间倒序
  mapped.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  return mapped;
}

/** 列出桌面端登记的工作区：[{ id, title, path, isDefault }] */
export function listWorkspaces(file = WORKSPACE_FILE) {
  const reg = readWorkspaceRegistry(file);
  if (!reg) return [];
  const defId = reg.raw?.global?.defaultWorkspaceId || "";
  const out = [];
  for (const [id, row] of reg.rows.entries()) {
    if (!row || typeof row.path !== "string" || !row.path) continue;
    out.push({
      id,
      title: row.title || path.basename(row.path),
      path: row.path,
      isDefault: id === defId,
    });
  }
  out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.title.localeCompare(b.title));
  return out;
}

/** 按工作区 id 或路径解析出真实目录（只允许登记过的工作区）。 */
export function resolveWorkspace(idOrPath, file = WORKSPACE_FILE) {
  const rows = listWorkspaces(file);
  if (!rows.length) return null;
  if (!idOrPath) return rows.find((r) => r.isDefault) || rows[0];
  return rows.find((r) => r.id === idOrPath) || null;
}

// ---------------- 别名（手机端会话重命名） ----------------

export function readAliases(file = ALIAS_FILE) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, 80);
    }
    return out;
  } catch {
    return {};
  }
}

export function writeAliases(map, file = ALIAS_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * 跨进程文件锁（与桌面端/桥自身并发写 workspace.json 时避免互相覆盖）：
 * 用 O_EXCL 创建 `<file>.bridge-lock`，超时 2s；超过 10s 的陈旧锁会被清理。
 */
function withFileLockSync(file, fn, timeoutMs = 2000) {
  const lock = `${file}.bridge-lock`;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  const sleep = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);
  const start = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx");
      fs.writeSync(fd, `${process.pid}\n`);
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > 10_000) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - start > timeoutMs) throw new Error("文件锁超时");
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(lock, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.dsh-bridge-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/** 设置或清除桥侧别名（不改动桌面端会话文件；手机端显示优先用别名）。 */
export function renameSession(sessionId, alias, file = ALIAS_FILE) {
  const trimmed = String(alias ?? "").trim().slice(0, 80);
  withFileLockSync(file, () => {
    const map = readAliases(file);
    if (trimmed) map[sessionId] = trimmed;
    else delete map[sessionId];
    writeAliases(map, file);
  });
  return { sessionId, alias: trimmed };
}

/** 置顶/取消置顶：写桌面端 workspace.json 的 global.pinnedSessionIds。 */
export function setPinned(sessionId, pinned, file = WORKSPACE_FILE) {
  try {
    return withFileLockSync(file, () => {
      let ws;
      try {
        ws = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        throw new Error("读取 workspace.json 失败");
      }
      if (!ws.global || typeof ws.global !== "object") ws.global = {};
      const cur = new Set((ws.global.pinnedSessionIds || []).map(String));
      if (pinned) cur.add(sessionId);
      else cur.delete(sessionId);
      ws.global.pinnedSessionIds = [...cur];
      writeJsonAtomic(file, ws);
      return { sessionId, pinned: Boolean(pinned) };
    });
  } catch (e) {
    throw new Error(e?.message || "更新置顶失败");
  }
}

/**
 * 删除会话（可恢复）：把会话目录软移到 ~/.dsh-mobile/trash/<ts>-<sid>，
 * 同时从 workspace.json 的所有 sessionIds 与别名表移除。只操作登记过的会话目录。
 */
export function deleteSession(sessionId, opts = {}) {
  const regFile = opts.registryFile || WORKSPACE_FILE;
  const aliasFile = opts.aliasFile || ALIAS_FILE;
  const trashDir = opts.trashDir || TRASH_DIR;
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]{4,96}$/.test(sessionId)) {
    throw new Error("sessionId 不合法");
  }
  const item = findSessionFile(sessionId);
  if (!item) throw new Error("未找到该会话");
  const sessionDir = path.dirname(item.file);
  // 安全边界：只允许移动 SESSIONS_DIR 下的会话目录
  const rel = path.relative(SESSIONS_DIR, sessionDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("会话目录不在 sessions 下");
  fs.mkdirSync(trashDir, { recursive: true });
  const dest = path.join(trashDir, `${Date.now()}-${sessionId}`);
  try {
    fs.renameSync(sessionDir, dest);
  } catch (e) {
    if (e && e.code === "EXDEV") {
      fs.cpSync(sessionDir, dest, { recursive: true });
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } else {
      throw e;
    }
  }
  // 从 workspace.json 移出登记（带跨进程锁，先重读最新文件再改）
  try {
    if (fs.existsSync(regFile)) {
      withFileLockSync(regFile, () => {
        const ws = JSON.parse(fs.readFileSync(regFile, "utf8"));
        let changed = false;
        for (const row of Object.values(ws?.tables?.workspaces || {})) {
          if (Array.isArray(row?.sessionIds)) {
            const before = row.sessionIds.length;
            row.sessionIds = row.sessionIds.filter((id) => String(id) !== sessionId);
            if (row.sessionIds.length !== before) changed = true;
          }
        }
        if (ws?.global && Array.isArray(ws.global.pinnedSessionIds)) {
          const before = ws.global.pinnedSessionIds.length;
          ws.global.pinnedSessionIds = ws.global.pinnedSessionIds.filter((id) => String(id) !== sessionId);
          if (ws.global.pinnedSessionIds.length !== before) changed = true;
        }
        if (changed) writeJsonAtomic(regFile, ws);
      });
    }
  } catch {
    /* 登记移出失败不影响回收 */
  }
  try {
    if (fs.existsSync(aliasFile)) {
      withFileLockSync(aliasFile, () => {
        const map = readAliases(aliasFile);
        if (map[sessionId]) {
          delete map[sessionId];
          writeAliases(map, aliasFile);
        }
      });
    }
  } catch {
    /* ignore */
  }
  return { sessionId, trashedTo: dest };
}

/** 读取会话原始事件（用量聚合等使用；只读）。 */
export function readSessionEvents(item) {
  const buf = fs.readFileSync(item.file);
  return parseEvents(decodeZstdFrames(buf));
}

export { MOBILE_HOME };

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => {
      if (!b || typeof b !== "object") return "";
      if (b.type === "text") return b.text || "";
      if (b.type === "image") return "[图片]";
      if (b.type === "reasoning") return "";
      return `[${b.type || "未知块"}]`;
    })
    .filter(Boolean)
    .join("\n");
}

function buildTranscript(sessionId, rawEvents, meta) {
  const items = [];
  const approvals = new Map();
  for (const ev of rawEvents) {
    const d = ev.data || {};
    switch (ev.type) {
      case "user/message": {
        items.push({ kind: "user", seq: ev.seq, time: ev.time, text: contentToText(d.content) });
        break;
      }
      case "assistant/message": {
        const msg = d.message || {};
        const text = [];
        const reasoning = [];
        for (const b of msg.content || []) {
          if (b?.type === "text" && b.text) text.push(b.text);
          else if (b?.type === "reasoning" && b.text) reasoning.push(b.text);
        }
        items.push({
          kind: "assistant",
          seq: ev.seq,
          time: ev.time,
          turn: d.turn,
          step: d.step,
          text: text.join("\n"),
          reasoning: clip(reasoning.join("\n"), REASONING_LIMIT),
        });
        break;
      }
      case "tool/call": {
        items.push({
          kind: "tool_call",
          seq: ev.seq,
          time: ev.time,
          callId: d.callId,
          name: d.name,
          arguments: clip(typeof d.arguments === "string" ? d.arguments : JSON.stringify(d.arguments ?? ""), ARGS_LIMIT),
        });
        break;
      }
      case "tool/result": {
        const msg = d.message || {};
        items.push({
          kind: "tool_result",
          seq: ev.seq,
          time: ev.time,
          callId: d.toolCallId || d.callId,
          isError: Boolean(d.isError || msg.isError),
          text: clip(contentToText(msg.content), TOOL_RESULT_LIMIT),
        });
        break;
      }
      case "approval/asked": {
        const it = {
          kind: "approval",
          seq: ev.seq,
          time: ev.time,
          id: d.id,
          toolName: d.toolName,
          callId: d.callId,
          reason: d.reason || "",
          outcome: null,
        };
        approvals.set(d.id, it);
        items.push(it);
        break;
      }
      case "approval/decided": {
        const it = approvals.get(d.id);
        if (it) it.outcome = d.outcome || null;
        break;
      }
      case "turn/end": {
        items.push({
          kind: "turn_end",
          seq: ev.seq,
          time: ev.time,
          reason: d.reason?.kind || null,
        });
        break;
      }
      default:
        break;
    }
  }
  return { ...meta, items };
}

// 转录缓存（LRU，最多 2 个会话），避免 20MB+ 的展开文本常驻内存
const transcriptCache = new Map();

/** 读取某会话的完整转录（用于手机端查看历史）。 */
export function getTranscript(sessionId) {
  const item = findSessionFile(sessionId);
  if (!item) return null;
  const key = `${item.file}:${item.size}:${item.mtimeMs}`;
  if (transcriptCache.has(key)) {
    const hit = transcriptCache.get(key);
    transcriptCache.delete(key);
    transcriptCache.set(key, hit);
    return hit;
  }
  const buf = fs.readFileSync(item.file);
  const events = parseEvents(decodeZstdFrames(buf));
  const header = events.find((e) => e.type === "session") || {};
  let title = "";
  for (const ev of events) {
    if (ev.type === "session/title" && ev.data?.title) title = ev.data.title;
  }
  const meta = {
    sessionId: header.id || sessionId,
    title: title || "（未命名会话）",
    cwd: header.cwd || "",
    createdAt: header.createdAt || item.mtimeMs,
    updatedAt: item.mtimeMs,
    agentPreset: header.agentPreset || null,
  };
  const transcript = buildTranscript(sessionId, events, meta);
  transcriptCache.set(key, transcript);
  if (transcriptCache.size > 2) transcriptCache.delete(transcriptCache.keys().next().value);
  return transcript;
}