// 会话编排：把手机信封协议的方法映射到 DSH SDK 运行时与只读会话存储，
// 维护未决审批/提问挂起表、超时 fail-closed、运行状态与主动通知生成。
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import os from "node:os";
import { DshRuntime } from "./runtime.mjs";
import {
  listSessions,
  getTranscript,
  registerSessionInWorkspace,
  listWorkspaces,
  resolveWorkspace,
  renameSession,
  setPinned,
  deleteSession,
} from "./store.mjs";
import { fetchAccountOverview, cnyBalance } from "./account.mjs";
import { getUsageStats, USAGE_RANGES } from "./usage.mjs";
import { DEFAULT_WORKSPACE_DIR } from "./paths.mjs";
import { appendAudit, readAudit, isSessionAllowable } from "./audit.mjs";
import { classifyApprovalRisk } from "./risk.mjs";
import { getSessionPermissions } from "./store.mjs";

const PERMISSION_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2, auto: 2 };
const PERMISSION_TARGETS = new Set(["read-only", "workspace-write"]);
import {
  BRIDGE_VERSION,
  DSH_VERSION_TARGET,
  PROTOCOL_VERSION,
  BridgeError,
  normalizeBlocks,
  normalizeAnswers,
  errorPayload,
} from "./protocol.mjs";

const RESTART_BASE_MS = 1000;
const RESTART_MAX_MS = 30_000;

function normalizePathForCompare(p) {
  return String(p).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/** 从审批请求里尽量提取可供手机端展示的完整操作细节（命令/路径等），限长 4000 字。 */
function approvalDetails(p) {
  if (!p || typeof p !== "object") return "";
  for (const k of ["details", "arguments", "args", "input", "toolInput", "params", "command", "preview"]) {
    if (p[k] === undefined || p[k] === null) continue;
    let s;
    try {
      s = typeof p[k] === "string" ? p[k] : JSON.stringify(p[k]);
    } catch {
      continue;
    }
    if (s && s !== "{}" && s !== "null") return s.length > 4000 ? `${s.slice(0, 4000)}…` : s;
  }
  return "";
}

export class Orchestrator extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {string} [opts.workspace]  新建会话使用的工作目录
   * @param {number} [opts.approvalTimeoutMs] 审批未决超时（默认 120s，超时自动拒绝）
   * @param {number} [opts.questionTimeoutMs] 提问未决超时（默认 180s，超时自动取消）
   * @param {Function} [opts.runtimeFactory] 便于测试注入假运行时
   * @param {Function} [opts.logger]
   */
  constructor(opts = {}) {
    super();
    this.opts = {
      workspace: opts.workspace || DEFAULT_WORKSPACE_DIR,
      workspaceRegistryFile: opts.workspaceRegistryFile, // 仅测试覆盖；默认用 ~/.dsh/storages/workspace.json
      provider: opts.provider,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
      approvalTimeoutMs: opts.approvalTimeoutMs ?? 120_000,
      questionTimeoutMs: opts.questionTimeoutMs ?? 180_000,
      runtimeFactory: opts.runtimeFactory || ((o) => new DshRuntime(o)),
      logger: opts.logger || (() => {}),
      lowBalanceCny: Number.isFinite(Number(opts.lowBalanceCny)) ? Number(opts.lowBalanceCny) : 5,
      accountCacheMs: opts.accountCacheMs ?? 60_000,
      fetchAccount: opts.fetchAccount || fetchAccountOverview,
      accountNow: opts.accountNow || (() => Date.now()),
    };
    this.workspace = this.opts.workspace;
    this.startedAt = Date.now();
    this._accountCache = { at: 0, data: null };
    this._lowBalanceNotifiedAt = 0;
    this._subagents = new Map(); // "sessionId:name" -> { name, sessionId, startedAt }
    this.rt = null;
    this.runtimeState = "stopped"; // stopped | starting | ready | down
    this._starting = null;
    this._stopping = false;
    this._restartTimer = null;
    this._restartAttempt = 0;

    this.pendingApprovals = new Map(); // requestId -> { resolve, meta, timer }
    this.pendingQuestions = new Map(); // requestId -> { resolve, meta, timer }
    this._approvalSeq = 0;
    this._questionSeq = 0;

    this.sessionStatus = new Map(); // sessionId -> "running" | "idle"
    this.lastTurnEnd = new Map(); // sessionId -> { kind }
    this._titles = new Map(); // sessionId -> title
    this._titlesAt = 0;
    this._promptLock = new Set(); // 发送中的 sessionId
    this._sessionApprovals = new Map(); // sessionId -> Set(toolName)，本会话同类放行
    this._auditFile = opts.auditFile;
  }

  log(...args) {
    this.opts.logger(...args);
  }

  _emitEvent(name, data) {
    this.emit("event", name, data);
  }

  _notify(kind, sessionId, title, body) {
    this._emitEvent("notify", {
      kind,
      sessionId: sessionId || null,
      title: String(title || "DSH 通知").slice(0, 80),
      body: String(body || "").slice(0, 160),
      ts: Date.now(),
    });
  }

  _titleOf(sessionId) {
    const now = Date.now();
    if (now - this._titlesAt > 15_000) {
      this._titlesAt = now;
      try {
        for (const s of listSessions()) this._titles.set(s.sessionId, s.title);
      } catch {
        /* 列表读取失败时退回缓存/短 id */
      }
    }
    const t = this._titles.get(sessionId);
    if (t && t !== "（未命名会话）") return t;
    return sessionId ? sessionId.slice(0, 16) : "会话";
  }

  // ---------------- 运行时生命周期 ----------------

  async start() {
    this._stopping = false;
    await this._ensureRuntime();
  }

  async _ensureRuntime() {
    if (this.rt && this.rt.isAlive() && this.runtimeState === "ready") return;
    if (this._starting) return this._starting;
    this._starting = this._startRuntime()
      .catch((err) => {
        this.log(`[运行时] 启动失败: ${err?.message || err}`);
        this.runtimeState = "down";
        this._emitEvent("runtime.state", { state: "down", error: String(err?.message || err) });
        this._scheduleRestart();
        throw new BridgeError("RUNTIME_UNAVAILABLE", `DSH 运行时不可用: ${err?.message || err}`);
      })
      .finally(() => {
        this._starting = null;
      });
    return this._starting;
  }

  async _startRuntime() {
    this.runtimeState = "starting";
    this._emitEvent("runtime.state", { state: "starting" });
    const rt = this.opts.runtimeFactory({
      cwd: this.workspace,
      provider: this.opts.provider,
      model: this.opts.model,
      reasoningEffort: this.opts.reasoningEffort,
    });
    this.rt = rt;

    rt.setApprovalHandler((p) => this._onApproval(p));
    rt.setQuestionHandler((p) => this._onQuestion(p));
    rt.on("log", (s) => this.log(`[dsh] ${String(s).trimEnd()}`));
    rt.on("session.event", (p) => this._onSessionEvent(p));
    rt.on("session.status", (p) => this._onSessionStatus(p));
    rt.on("session.query.completed", (p) => this._onQueryCompleted(p));
    rt.on("user-question.cancelled", (p) => this._onQuestionCancelled(p));
    rt.on("exit", (info) => this._onRuntimeExit(info, rt));
    rt.on("fatal", (err) => this.log(`[运行时] fatal: ${err?.message || err}`));
    for (const evName of ["subagent.started", "subagent.finished", "job.started", "job.finished", "job.updated"]) {
      rt.on(evName, (p) => this._onSubagentEvent(evName, p));
    }

    await rt.start();
    const init = await rt.initialize();
    if (rt !== this.rt) throw new Error("运行时在初始化期间被替换");
    this.runtimeState = "ready";
    this._restartAttempt = 0;
    this._emitEvent("runtime.state", {
      state: "ready",
      serverInfo: init?.serverInfo || null,
      workspace: this.workspace,
    });
    this.log(`[运行时] 就绪 ${JSON.stringify(init?.serverInfo || {})}`);
  }

  _scheduleRestart() {
    if (this._stopping || this._restartTimer) return;
    const delay = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.min(this._restartAttempt, 5));
    this._restartAttempt += 1;
    this.log(`[运行时] ${Math.round(delay / 1000)}s 后重启`);
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this._stopping) return;
      this._ensureRuntime().catch(() => {
        /* _ensureRuntime 内部已安排下一次重启 */
      });
    }, delay);
    this._restartTimer.unref?.();
  }

  _onRuntimeExit(info, rt) {
    if (rt !== this.rt) return;
    this.rt = null;
    this.runtimeState = "down";
    this.log(`[运行时] 已退出 code=${info?.code} signal=${info?.signal}`);
    this._settleAllPending("runtime_exit");
    const interrupted = [];
    for (const [sid, st] of this.sessionStatus) {
      if (st === "running") interrupted.push(sid);
      this.sessionStatus.set(sid, "idle");
    }
    for (const sid of interrupted) {
      this._emitEvent("session.status", { sessionId: sid, status: "idle", interrupted: true });
    }
    this._emitEvent("runtime.state", { state: "down", code: info?.code ?? null });
    if (this._stopping) return;
    this._notify("error", null, "电脑端 DSH 运行时已退出", "桥正在自动重启运行时，稍后可在手机上重试");
    this._scheduleRestart();
  }

  _settleAllPending(by) {
    for (const [requestId, entry] of [...this.pendingApprovals.entries()]) {
      clearTimeout(entry.timer);
      this.pendingApprovals.delete(requestId);
      this._audit({
        requestId,
        sessionId: entry.meta.sessionId,
        action: "approval_resolved",
        toolName: entry.meta.toolName,
        details: entry.meta.details,
        outcome: "cancelled",
        by,
        highRisk: entry.meta.highRisk,
        ruleIds: entry.meta.ruleIds,
        commandHash: entry.meta.commandHash,
        capability: entry.meta.capability,
      });
      this._emitEvent("approval.resolved", {
        requestId,
        sessionId: entry.meta.sessionId,
        outcome: "cancelled",
        by,
      });
      entry.resolve({ outcome: "cancelled" });
    }
    for (const [requestId, entry] of [...this.pendingQuestions.entries()]) {
      clearTimeout(entry.timer);
      this.pendingQuestions.delete(requestId);
      this._emitEvent("question.cancelled", { requestId, sessionId: entry.meta.sessionId, by });
      entry.resolve({ cancelled: true });
    }
  }

  async stop() {
    this._stopping = true;
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    this._settleAllPending("shutdown");
    const rt = this.rt;
    this.rt = null;
    this.runtimeState = "stopped";
    if (rt) {
      try {
        await rt.shutdown();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------- 停止 / 工作区切换 / 账号与提醒 ----------------

  _onSubagentEvent(evName, p) {
    const name = String(p?.name || p?.subagentName || p?.jobName || p?.jobId || p?.id || "子任务").slice(0, 80);
    const sessionId = String(p?.sessionId || p?.parentSessionId || "");
    const key = `${sessionId}:${name}`;
    const started = evName.endsWith(".started");
    if (evName === "subagent.started" || evName === "job.started") {
      this._subagents.set(key, { name, sessionId, startedAt: Date.now() });
    } else if (evName === "subagent.finished" || evName === "job.finished") {
      this._subagents.delete(key);
    }
    this._emitEvent("subagent.event", {
      phase: started ? "started" : evName === "job.updated" ? "updated" : "finished",
      name,
      sessionId: sessionId || null,
      activeCount: this._subagents.size,
      ts: Date.now(),
    });
  }

  _hasRunningSessions() {
    for (const st of this.sessionStatus.values()) if (st === "running") return true;
    return false;
  }

  _hasAnyPending() {
    return this.pendingApprovals.size > 0 || this.pendingQuestions.size > 0;
  }

  /**
   * 停止当前轮次：SDK 没有取消方法，改为重启常驻运行时子进程。
   * 挂起的审批/提问按 fail-closed 结算（拒绝/取消），会话状态置空闲并标记 stopped，
   * 已持久化的历史不受影响。
   */
  async _stopTurn(params) {
    const sid = params.sessionId;
    if (sid !== undefined && (typeof sid !== "string" || !sid)) {
      throw new BridgeError("INVALID_PARAM", "sessionId 不合法");
    }
    if (!this._hasRunningSessions() && !this._hasAnyPending() && this.runtimeState === "ready") {
      throw new BridgeError("NOT_RUNNING", "当前没有正在运行的轮次");
    }
    const affected = [...this.sessionStatus.entries()].filter(([, st]) => st === "running").map(([id]) => id);
    this._settleAllPending("stopped_by_user");
    for (const id of affected) this.sessionStatus.set(id, "idle");
    for (const id of affected) {
      this._emitEvent("session.status", { sessionId: id, status: "idle", stopped: true });
    }
    this._subagents.clear();
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    const rt = this.rt;
    this.rt = null;
    this.runtimeState = "stopped";
    this._emitEvent("runtime.state", { state: "starting", reason: "stop_turn" });
    if (rt) {
      const killer = setTimeout(() => {
        try {
          rt.kill();
        } catch {
          /* ignore */
        }
      }, 2500);
      killer.unref?.();
      try {
        await Promise.race([
          rt.shutdown().catch(() => {}),
          new Promise((r) => {
            const t = setTimeout(r, 3000);
            t.unref?.();
          }),
        ]);
      } catch {
        /* ignore */
      }
      try {
        if (rt.isAlive()) rt.kill();
      } catch {
        /* ignore */
      }
    }
    this.log(`[停止] 已重启运行时以中止轮次 affected=${JSON.stringify(affected)}`);
    try {
      await this._ensureRuntime();
    } catch {
      /* _ensureRuntime 内部已记录并安排重启 */
    }
    return { stopped: true, affected };
  }

  /** 新会话指定了另一个已登记工作区时，重启运行时到目标目录（要求无运行中会话/待处理项）。 */
  async _switchWorkspace(target) {
    if (!target || normalizePathForCompare(target) === normalizePathForCompare(this.workspace)) return;
    if (this._hasRunningSessions() || this._hasAnyPending()) {
      throw new BridgeError("BUSY", "有会话正在运行或等待审批，暂时不能切换工作区");
    }
    const rt = this.rt;
    this.rt = null;
    this.runtimeState = "stopped";
    this._emitEvent("runtime.state", { state: "starting", reason: "switch_workspace", workspace: target });
    if (rt) {
      try {
        await Promise.race([
          rt.shutdown().catch(() => {}),
          new Promise((r) => {
            const t = setTimeout(r, 2500);
            t.unref?.();
          }),
        ]);
      } catch {
        /* ignore */
      }
      try {
        if (rt.isAlive()) rt.kill();
      } catch {
        /* ignore */
      }
    }
    this.workspace = target;
    this._subagents.clear();
    await this._ensureRuntime();
  }

  async _fetchAccount(force) {
    const now = this.opts.accountNow();
    const cache = this._accountCache;
    if (!force && cache.data && now - cache.at < this.opts.accountCacheMs) {
      return { ...cache.data, cached: true };
    }
    const overview = await this.opts.fetchAccount();
    cache.data = overview;
    cache.at = now;
    return { ...overview, cached: false };
  }

  async _getAccountOverview(params) {
    let data;
    try {
      data = await this._fetchAccount(Boolean(params.force));
    } catch (err) {
      this._accountCache.data = null;
      this._accountCache.at = 0;
      throw err;
    }
    const threshold = this.opts.lowBalanceCny;
    const bal = cnyBalance(data);
    const out = { ...data, lowBalanceCny: threshold, lowBalanceAlert: bal !== null && bal < threshold };
    // 主动查询时顺带评估一次低余额提醒（force 才触发通知，避免缓存命中反复提醒）
    if (params.force) this._maybeNotifyLowBalance(bal).catch(() => {});
    return out;
  }

  async _maybeNotifyLowBalance(bal) {
    const threshold = this.opts.lowBalanceCny;
    if (bal === null || bal >= threshold) return false;
    const now = this.opts.accountNow();
    if (now - this._lowBalanceNotifiedAt < 6 * 3600 * 1000) return false;
    this._lowBalanceNotifiedAt = now;
    this._notify(
      "low_balance",
      null,
      "DeepSeek 余额不足",
      `当前余额 ¥${bal.toFixed(2)}，低于提醒阈值 ¥${threshold}，请及时充值`,
    );
    return true;
  }

  /** 定时余额巡检（由桥进程定时调用）：低于阈值时推送提醒，同一阈值 6 小时内不重复。 */
  async checkBalanceAlert() {
    try {
      const data = await this._fetchAccount(true);
      return await this._maybeNotifyLowBalance(cnyBalance(data));
    } catch {
      return false;
    }
  }

  // ---------------- 运行时回调 ----------------

  _onSessionEvent(payload) {
    const { sessionId, event } = payload || {};
    if (!sessionId || !event || !event.type) return;
    if (event.type === "session/title" && event.data?.title) {
      this._titles.set(sessionId, String(event.data.title));
      this._titlesAt = Date.now();
    } else if (event.type === "turn/end") {
      const kind = event.data?.reason?.kind || "unknown";
      this.lastTurnEnd.set(sessionId, { kind, ts: Date.now() });
    } else if (event.type === "permission/preset" || event.type === "sandbox/mode" || event.type === "approval/policy") {
      this._emitEvent("permission.state", this._permissionSnapshot(sessionId));
    }
    this._emitEvent("session.event", { sessionId, event });
  }

  _onSessionStatus(payload) {
    const { sessionId, status } = payload || {};
    if (!sessionId || (status !== "running" && status !== "idle")) return;
    const prev = this.sessionStatus.get(sessionId);
    this.sessionStatus.set(sessionId, status);
    this._emitEvent("session.status", { sessionId, status });
    if (status === "idle" && prev === "running") {
      const end = this.lastTurnEnd.get(sessionId);
      const title = this._titleOf(sessionId);
      if (end && end.kind === "completed") {
        this._notify("turn_done", sessionId, `「${title}」已完成`, "电脑端这一轮回复已完成，点开查看。");
      } else if (end && end.kind !== "completed") {
        this._notify("error", sessionId, `「${title}」已中断`, `本轮结束原因：${String(end.kind)}`);
      }
    }
  }

  _onQueryCompleted(payload) {
    const { sessionId, finishReason } = payload || {};
    if (!sessionId) return;
    this._emitEvent("query.completed", {
      sessionId,
      finishReason: finishReason || null,
      commandId: payload.commandId || null,
    });
  }

  _audit(entry) {
    appendAudit(entry, this._auditFile);
  }

  _onApproval(p) {
    return new Promise((resolve) => {
      const requestId = `a-${++this._approvalSeq}`;
      const timeoutMs = this.opts.approvalTimeoutMs;
      const createdAt = Date.now();
      const details = approvalDetails(p);
      const toolName = String(p?.toolName || "未知工具");
      const risk = classifyApprovalRisk(toolName, details);
      const highRisk = risk.highRisk;
      const sessionAllowable = isSessionAllowable(toolName, highRisk);
      const meta = {
        requestId,
        sessionId: p?.sessionId || "",
        toolName,
        callId: p?.callId || null,
        reason: String(p?.reason || ""),
        details,
        highRisk,
        ruleIds: risk.ruleIds,
        commandHash: risk.commandHash,
        riskReason: risk.reason,
        capability: risk.capability,
        sessionAllowable,
        createdAt,
        expiresAt: createdAt + timeoutMs,
        timeoutSec: Math.round(timeoutMs / 1000),
      };
      // P9-1 会话级策略：本会话批准过的同类非高危工具自动放行一次；高危始终强制人工确认
      const allowed = this._sessionApprovals.get(meta.sessionId);
      if (!sessionAllowable) {
        // 非只读/高危：本会话放行策略不生效，始终逐次人工确认
      } else if (allowed && allowed.has(toolName)) {
        this.log(`[审批] ${requestId} 本会话同类自动放行 tool=${toolName}`);
        this._audit({
          requestId,
          sessionId: meta.sessionId,
          action: "approval_auto_allowed",
          toolName,
          details,
          outcome: "allowed-once",
          by: "session-policy",
          highRisk: false,
          ruleIds: risk.ruleIds,
          commandHash: risk.commandHash,
          capability: risk.capability,
        });
        resolve({ outcome: "allowed-once" });
        return;
      }
      this._audit({
        requestId,
        sessionId: meta.sessionId,
        action: "approval_requested",
        toolName,
        details,
        outcome: "pending",
        by: "runtime",
        highRisk,
        ruleIds: risk.ruleIds,
        commandHash: risk.commandHash,
        capability: risk.capability,
      });
      const timer = setTimeout(() => {
        if (!this.pendingApprovals.has(requestId)) return;
        this.pendingApprovals.delete(requestId);
        this.log(`[审批] ${requestId} 超时自动拒绝`);
        this._audit({
          requestId,
          sessionId: meta.sessionId,
          action: "approval_resolved",
          toolName,
          details,
          outcome: "rejected",
          by: "timeout",
          highRisk,
          ruleIds: meta.ruleIds,
          commandHash: meta.commandHash,
          capability: meta.capability,
        });
        this._emitEvent("approval.resolved", {
          requestId,
          sessionId: meta.sessionId,
          outcome: "rejected",
          by: "timeout",
        });
        this._notify(
          "approval_timeout",
          meta.sessionId,
          "审批超时已自动拒绝",
          `会话「${this._titleOf(meta.sessionId)}」的工具请求未及时处理，已按默认拒绝`,
        );
        resolve({ outcome: "rejected" });
      }, timeoutMs);
      timer.unref?.();
      this.pendingApprovals.set(requestId, { resolve, meta, timer });
      this.log(`[审批] ${requestId} 等待处理 tool=${meta.toolName} session=${meta.sessionId}`);
      this._emitEvent("approval.request", meta);
      this._notify(
        "approval_needed",
        meta.sessionId,
        "需要你审批",
        `会话「${this._titleOf(meta.sessionId)}」请求执行工具 ${meta.toolName}，请在手机上处理`,
      );
    });
  }

  _onQuestion(p) {
    return new Promise((resolve) => {
      const requestId = `q-${++this._questionSeq}`;
      const timeoutMs = this.opts.questionTimeoutMs;
      const createdAt = Date.now();
      const meta = {
        requestId,
        dshRequestId: p?.requestId || null,
        sessionId: p?.sessionId || "",
        questions: Array.isArray(p?.questions) ? p.questions : [],
        createdAt,
        expiresAt: createdAt + timeoutMs,
        timeoutSec: Math.round(timeoutMs / 1000),
      };
      const timer = setTimeout(() => {
        if (!this.pendingQuestions.has(requestId)) return;
        this.pendingQuestions.delete(requestId);
        this.log(`[提问] ${requestId} 超时自动取消`);
        this._emitEvent("question.cancelled", {
          requestId,
          sessionId: meta.sessionId,
          by: "timeout",
        });
        this._notify(
          "question_timeout",
          meta.sessionId,
          "提问超时已取消",
          `会话「${this._titleOf(meta.sessionId)}」的问题未及时回答，已自动取消`,
        );
        resolve({ cancelled: true });
      }, timeoutMs);
      timer.unref?.();
      this.pendingQuestions.set(requestId, { resolve, meta, timer });
      this.log(`[提问] ${requestId} 等待回答（${meta.questions.length} 题）session=${meta.sessionId}`);
      this._emitEvent("question.ask", {
        requestId,
        sessionId: meta.sessionId,
        questions: meta.questions,
        createdAt,
        expiresAt: meta.expiresAt,
        timeoutSec: meta.timeoutSec,
      });
      this._notify(
        "question_asked",
        meta.sessionId,
        "需要你回答问题",
        `会话「${this._titleOf(meta.sessionId)}」在等你回答 ${meta.questions.length} 个问题`,
      );
    });
  }

  _onQuestionCancelled(p) {
    const dshRequestId = p?.requestId;
    if (!dshRequestId) return;
    for (const [requestId, entry] of this.pendingQuestions) {
      if (entry.meta.dshRequestId !== dshRequestId) continue;
      clearTimeout(entry.timer);
      this.pendingQuestions.delete(requestId);
      this._emitEvent("question.cancelled", {
        requestId,
        sessionId: entry.meta.sessionId,
        by: "runtime",
      });
      entry.resolve({ cancelled: true });
      break;
    }
  }

  // ---------------- 手机请求入口 ----------------

  async handleRequest(method, params) {
    try {
      return await this._dispatch(method, params || {});
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError("INTERNAL", String(err?.message || err));
    }
  }

  async _dispatch(method, params) {
    switch (method) {
      case "ping":
        return { pong: true, ts: Date.now() };
      case "hello":
        return {
          protocol: PROTOCOL_VERSION,
          bridgeVersion: BRIDGE_VERSION,
          dshVersion: DSH_VERSION_TARGET,
          runtime: this.runtimeState,
          workspace: this.workspace,
          workspaces: listWorkspaces(this.opts.workspaceRegistryFile),
          hostname: os.hostname(),
          platform: `${os.platform()} ${os.arch()}`,
          startedAt: this.startedAt,
          uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
          activeSubagents: this._subagents.size,
          ts: Date.now(),
        };
      case "listSessions":
        return {
          sessions: listSessions(),
          workspaces: listWorkspaces(this.opts.workspaceRegistryFile),
          workspace: this.workspace,
        };
      case "listWorkspaces":
        return {
          workspaces: listWorkspaces(this.opts.workspaceRegistryFile),
          current: this.workspace,
        };
      case "getTranscript": {
        if (typeof params.sessionId !== "string" || !params.sessionId) {
          throw new BridgeError("INVALID_PARAM", "缺少 sessionId");
        }
        const transcript = getTranscript(params.sessionId);
        if (!transcript) throw new BridgeError("NOT_FOUND", "未找到该会话");
        return { transcript };
      }
      case "sendPrompt":
        return this._sendPrompt(params);
      case "answerApproval":
        return this._answerApproval(params);
      case "answerQuestion":
        return this._answerQuestion(params);
      case "cancelQuestion":
        return this._cancelQuestion(params);
      case "getPending":
        return this.getPending();
      case "stopTurn":
        return this._stopTurn(params);
      case "renameSession": {
        if (typeof params.sessionId !== "string" || !params.sessionId) {
          throw new BridgeError("INVALID_PARAM", "缺少 sessionId");
        }
        return renameSession(params.sessionId, params.alias, this.opts.aliasFile);
      }
      case "pinSession": {
        if (typeof params.sessionId !== "string" || !params.sessionId) {
          throw new BridgeError("INVALID_PARAM", "缺少 sessionId");
        }
        try {
          return setPinned(params.sessionId, Boolean(params.pinned), this.opts.workspaceRegistryFile);
        } catch (e) {
          throw new BridgeError("PIN_FAILED", String(e?.message || e));
        }
      }
      case "deleteSession":
        return this._deleteSession(params);
      case "getPermissionState":
        return this._getPermissionState(params);
      case "setPermissionPreset":
        return this._setPermissionPreset(params);
      case "getAccountOverview":
        return this._getAccountOverview(params);
      case "getUsageStats":
        if (params.range !== undefined && !USAGE_RANGES.has(params.range)) {
          throw new BridgeError("INVALID_PARAM", "range 只能是 today/7d/30d/all");
        }
        return getUsageStats({ range: params.range || "today" });
      case "getApprovalAudit":
        return this.getApprovalAudit(params);
      default:
        throw new BridgeError("METHOD_NOT_FOUND", `未知方法: ${String(method).slice(0, 60)}`);
    }
  }

  _deleteSession(params) {
    const sid = params.sessionId;
    if (typeof sid !== "string" || !sid) throw new BridgeError("INVALID_PARAM", "缺少 sessionId");
    if (this.sessionStatus.get(sid) === "running") {
      throw new BridgeError("BUSY", "该会话正在运行，请先停止当前轮次再删除");
    }
    for (const entry of this.pendingApprovals.values()) {
      if (entry.meta.sessionId === sid) throw new BridgeError("BUSY", "该会话有待处理的审批，暂不能删除");
    }
    for (const entry of this.pendingQuestions.values()) {
      if (entry.meta.sessionId === sid) throw new BridgeError("BUSY", "该会话有待回答的问题，暂不能删除");
    }
    try {
      const res = deleteSession(sid, {
        registryFile: this.opts.workspaceRegistryFile,
        aliasFile: this.opts.aliasFile,
      });
      this._titles.delete(sid);
      this.sessionStatus.delete(sid);
      this.lastTurnEnd.delete(sid);
      return res;
    } catch (e) {
      throw new BridgeError("DELETE_FAILED", String(e?.message || e));
    }
  }

  _permissionSnapshot(sessionId) {
    const state = getSessionPermissions(sessionId);
    const rank = state.current ? PERMISSION_RANK[state.current] : undefined;
    const options = [...PERMISSION_TARGETS].map((name) => {
      let canApply = false;
      let hint = "";
      if (rank === undefined) {
        canApply = name === "read-only";
        hint = canApply ? "当前状态未知，仅允许先收紧到只读" : "当前状态未知，不能放宽";
      } else {
        canApply = PERMISSION_RANK[name] < rank;
        hint = canApply ? "可远程收紧" : "远程只收紧，不放宽；如需放宽请在电脑端 DSH 操作";
      }
      return { name, canApply, hint };
    });
    return {
      sessionId,
      current: state.known ? state.current : "unknown",
      known: state.known,
      preset: state.preset,
      sandbox: state.sandbox,
      approval: state.approval,
      updatedAt: state.updatedAt,
      options,
      tightenOnly: true,
    };
  }

  _getPermissionState(params) {
    const sid = params.sessionId;
    if (typeof sid !== "string" || !sid) throw new BridgeError("INVALID_PARAM", "缺少 sessionId");
    return this._permissionSnapshot(sid);
  }

  async _setPermissionPreset(params) {
    const sid = params.sessionId;
    if (typeof sid !== "string" || !sid) throw new BridgeError("INVALID_PARAM", "缺少 sessionId");
    const target = params.preset;
    if (typeof target !== "string" || !PERMISSION_TARGETS.has(target)) {
      throw new BridgeError("INVALID_PARAM", "preset 只允许 read-only 或 workspace-write");
    }
    if (this.sessionStatus.get(sid) === "running") {
      throw new BridgeError("BUSY", "会话正在运行，请先停止或等待本轮结束再调整权限");
    }
    for (const entry of this.pendingApprovals.values()) {
      if (entry.meta.sessionId === sid) throw new BridgeError("BUSY", "该会话有待处理的审批，暂不能调整权限");
    }
    const before = this._permissionSnapshot(sid);
    const beforeRank = before.current === "unknown" ? undefined : PERMISSION_RANK[before.current];
    const targetRank = PERMISSION_RANK[target];
    if (beforeRank === undefined) {
      if (target !== "read-only") {
        throw new BridgeError("PERMISSION_NOT_TIGHTENING", "当前权限状态未知，远程只能收紧到只读；放宽请在电脑端 DSH 操作");
      }
    } else if (targetRank >= beforeRank) {
      throw new BridgeError("PERMISSION_NOT_TIGHTENING", `当前为 ${before.current}，远程只能收紧到更低权限，不能放宽或保持不变`);
    }
    await this._ensureRuntime();
    try {
      await this.rt.resume(sid);
    } catch (err) {
      throw new BridgeError("RESUME_FAILED", `接管会话失败: ${err?.message || err}`);
    }
    let receipt;
    try {
      receipt = await this.rt.query(sid, [{ type: "text", text: `/permission ${target}` }]);
    } catch (err) {
      throw new BridgeError("PERMISSION_SWITCH_FAILED", `切换权限失败: ${err?.message || err}`);
    }
    let after = this._permissionSnapshot(sid);
    for (let i = 0; i < 20; i++) {
      if (after.current === target || after.sandbox === target) break;
      await new Promise((r) => setTimeout(r, 100));
      after = this._permissionSnapshot(sid);
    }
    const confirmed = after.current === target || after.sandbox === target;
    this._audit({
      requestId: `p-${Date.now()}`,
      sessionId: sid,
      action: "permission_switch",
      toolName: "permission-preset",
      details: `${before.current} -> ${target}`,
      outcome: confirmed ? "confirmed" : "unconfirmed",
      by: "phone",
      highRisk: false,
      ruleIds: ["permission.tighten"],
      commandHash: "",
      capability: "control",
    });
    if (!confirmed) {
      throw new BridgeError(
        "PERMISSION_SWITCH_UNCONFIRMED",
        `命令已提交但未能确认生效，当前显示 ${after.current || "未知"}；请以电脑端 DSH 状态为准`,
      );
    }
    this._emitEvent("permission.state", after);
    this.log(`[权限] ${sid} ${before.current} -> ${target} 已确认`);
    return { ...after, requested: target, confirmed: true, receipt: receipt ?? null };
  }

  async _sendPrompt(params) {
    const blocks = normalizeBlocks(params.contentBlocks);
    const isNew = !params.sessionId;
    let sessionId = params.sessionId;
    if (!isNew && (typeof sessionId !== "string" || sessionId.length > 96)) {
      throw new BridgeError("INVALID_PARAM", "sessionId 不合法");
    }
    if (this._promptLock.has(sessionId || "__new__")) {
      throw new BridgeError("BUSY", "上一条消息还在提交中，请稍候");
    }
    if (!isNew && this.sessionStatus.get(sessionId) === "running") {
      throw new BridgeError("BUSY", "该会话正在运行，请等待当前轮次结束");
    }
    // 新会话可选工作区：仅允许 workspace.json 中登记过的工作区；
    // 若目标工作区不同于当前运行时目录，先重启运行时切过去。
    let targetWorkspace = null;
    if (isNew && params.workspaceId) {
      targetWorkspace = resolveWorkspace(String(params.workspaceId), this.opts.workspaceRegistryFile);
      if (!targetWorkspace) throw new BridgeError("INVALID_PARAM", "工作区不存在或未在桌面端登记");
      if (this._promptLock.size > 0) throw new BridgeError("BUSY", "上一条消息还在提交中，请稍候");
      await this._switchWorkspace(targetWorkspace.path);
    }
    await this._ensureRuntime();
    if (isNew) sessionId = `session-${crypto.randomUUID()}`;

    this._promptLock.add(isNew ? "__new__" : sessionId);
    const prevStatus = this.sessionStatus.get(sessionId);
    this.sessionStatus.set(sessionId, "running");
    this._emitEvent("session.status", { sessionId, status: "running" });
    try {
      if (!isNew) {
        try {
          await this.rt.resume(sessionId);
        } catch (err) {
          throw new BridgeError("RESUME_FAILED", `接管会话失败: ${err?.message || err}`);
        }
      }
      const receipt = await this.rt.query(sessionId, blocks);
      if (isNew) {
        this.rt.owned.add(sessionId); // 新会话由本运行时创建，后续无需再 resume
        // 登记进桌面端的 workspace.json，让电脑端会话列表与手机端一致
        try {
          registerSessionInWorkspace(sessionId, this.workspace, this.workspaceRegistryFile);
        } catch (e) {
          this.log(`[bridge] 会话登记 workspace.json 失败: ${e?.message || e}`);
        }
      }
      return { sessionId, kind: receipt?.kind || "prompt", receipt: receipt ?? null };
    } catch (err) {
      this.sessionStatus.set(sessionId, prevStatus || "idle");
      this._emitEvent("session.status", { sessionId, status: prevStatus || "idle", failed: true });
      if (err instanceof BridgeError) throw err;
      throw new BridgeError("QUERY_FAILED", `发送失败: ${err?.message || err}`);
    } finally {
      this._promptLock.delete(isNew ? "__new__" : sessionId);
    }
  }

  _answerApproval(params) {
    const { requestId } = params;
    let outcome = params.outcome;
    if (outcome !== "allowed-once" && outcome !== "rejected" && outcome !== "allowed-session") {
      throw new BridgeError("INVALID_PARAM", "outcome 只能是 allowed-once / allowed-session / rejected");
    }
    const entry = this.pendingApprovals.get(requestId);
    if (!entry) throw new BridgeError("NOT_PENDING", "该审批已处理或已过期");
    if (outcome === "allowed-session" && entry.meta.highRisk) {
      throw new BridgeError("HIGH_RISK_CONFIRM", "高危操作不支持本会话放行，请逐次确认");
    }
    if (outcome === "allowed-session" && !entry.meta.sessionAllowable) {
      throw new BridgeError("POLICY_DENIED", "仅只读类工具支持本会话同类放行，写文件/执行命令请逐次确认");
    }
    clearTimeout(entry.timer);
    this.pendingApprovals.delete(requestId);
    this._audit({
      requestId,
      sessionId: entry.meta.sessionId,
      action: "approval_resolved",
      toolName: entry.meta.toolName,
      details: entry.meta.details,
      outcome: outcome === "allowed-session" ? "allowed-once" : outcome,
      by: "phone",
      highRisk: entry.meta.highRisk,
      ruleIds: entry.meta.ruleIds,
      commandHash: entry.meta.commandHash,
      capability: entry.meta.capability,
    });
    if (outcome === "allowed-session") {
      const sid = entry.meta.sessionId;
      if (!this._sessionApprovals.has(sid)) this._sessionApprovals.set(sid, new Set());
      this._sessionApprovals.get(sid).add(entry.meta.toolName);
      outcome = "allowed-once";
    }
    entry.resolve({ outcome });
    this.log(`[审批] ${requestId} -> ${outcome}`);
    this._emitEvent("approval.resolved", {
      requestId,
      sessionId: entry.meta.sessionId,
      outcome,
      by: "phone",
    });
    return { requestId, outcome };
  }

  getApprovalAudit(params = {}) {
    return { items: readAudit(params.limit || 100, this._auditFile) };
  }

  _answerQuestion(params) {
    const { requestId } = params;
    const answers = normalizeAnswers(params.answers);
    const entry = this.pendingQuestions.get(requestId);
    if (!entry) throw new BridgeError("NOT_PENDING", "该提问已处理或已过期");
    clearTimeout(entry.timer);
    this.pendingQuestions.delete(requestId);
    entry.resolve({ answers });
    this.log(`[提问] ${requestId} 已回答`);
    this._emitEvent("question.resolved", {
      requestId,
      sessionId: entry.meta.sessionId,
      cancelled: false,
      by: "phone",
    });
    return { requestId, ok: true };
  }

  _cancelQuestion(params) {
    const { requestId } = params;
    const entry = this.pendingQuestions.get(requestId);
    if (!entry) throw new BridgeError("NOT_PENDING", "该提问已处理或已过期");
    clearTimeout(entry.timer);
    this.pendingQuestions.delete(requestId);
    entry.resolve({ cancelled: true });
    this.log(`[提问] ${requestId} 已取消`);
    this._emitEvent("question.cancelled", {
      requestId,
      sessionId: entry.meta.sessionId,
      by: "phone",
    });
    return { requestId, cancelled: true };
  }

  getPending() {
    const approvals = [...this.pendingApprovals.values()].map((e) => e.meta);
    const questions = [...this.pendingQuestions.values()].map((e) => {
      const m = e.meta;
      return {
        requestId: m.requestId,
        sessionId: m.sessionId,
        questions: m.questions,
        createdAt: m.createdAt,
        expiresAt: m.expiresAt,
        timeoutSec: m.timeoutSec,
      };
    });
    return {
      runtime: this.runtimeState,
      approvals,
      questions,
      statuses: Object.fromEntries(this.sessionStatus),
      serverTime: Date.now(),
    };
  }
}

export { errorPayload };
