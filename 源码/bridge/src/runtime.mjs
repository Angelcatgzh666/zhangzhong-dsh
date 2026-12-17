// 托管一个常驻的 `dsh --profile sdk` 运行时，通过 stdio JSON-RPC 驱动会话。
// 协议：@deepseek-ai/dsh-sdk-protocol（0.2.2-rc.2）：每行一个 JSON-RPC 2.0 消息。
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { DSH_CLI, DSH_EXE } from "./paths.mjs";

export class DshRuntimeError extends Error {
  constructor(message, code, data) {
    super(message);
    this.name = "DshRuntimeError";
    this.code = code;
    this.data = data;
  }
}

export class DshRuntime extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.cwd            默认工作目录（会话在此目录下创建/恢复）
   * @param {string} [opts.provider]     provider 路由，默认 deepseek-account（使用桌面端已保存的 DeepSeek 登录）
   * @param {string} [opts.model]        模型名，默认 deepseek-flash
   * @param {string} [opts.reasoningEffort] 推理力度，默认 high
   * @param {string} [opts.profile]      dsh profile，默认 sdk
   */
  constructor(opts = {}) {
    super();
    this.opts = {
      cwd: opts.cwd || process.cwd(),
      provider: opts.provider || "deepseek-account",
      model: opts.model || "deepseek-flash",
      reasoningEffort: opts.reasoningEffort ?? "high",
      profile: opts.profile || "sdk",
    };
    this.nextId = 1;
    this.pending = new Map();
    this.buf = "";
    this.proc = null;
    this.started = false;
    this.owned = new Set(); // 本运行时进程已 resume / 创建过的 sessionId
    this.approvalHandler = null;
    this.questionHandler = null;
    this.initialized = false;
  }

  /** 设置中途审批回调：(params) => Promise<{outcome:"allowed-once"|"rejected"|"cancelled"}> */
  setApprovalHandler(fn) {
    this.approvalHandler = fn;
  }

  /** 设置原生提问回调：(params) => Promise<{answers:[{id,selected,custom?}]} | {cancelled:true}> */
  setQuestionHandler(fn) {
    this.questionHandler = fn;
  }

  isAlive() {
    return Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed);
  }

  checkPrereqs() {
    if (!fs.existsSync(DSH_EXE)) throw new Error(`找不到 DSH 可执行文件: ${DSH_EXE}`);
    // DSH_CLI 位于 app.asar 归档内，普通 fs 无法 stat；由 Electron 运行时（ELECTRON_RUN_AS_NODE）直接加载。
  }

  async start() {
    if (this.isAlive()) return;
    this.checkPrereqs();
    this.buf = "";
    this.initialized = false;
    const proc = spawn(DSH_EXE, ["--expose-internals", DSH_CLI, "--profile", this.opts.profile], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    this.proc = proc;
    this.started = true;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      if (proc !== this.proc) return;
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line) this._onLine(line);
      }
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      if (proc !== this.proc) return;
      if (/crashpad|TransactNamedPipe|ERROR:third_party/.test(chunk)) return; // Electron 作为 Node 运行时的噪声
      this.emit("log", chunk);
    });
    proc.on("error", (err) => {
      if (proc === this.proc) this.emit("fatal", err);
    });
    proc.on("exit", (code, signal) => {
      if (proc !== this.proc) return;
      this.proc = null;
      this.started = false;
      this.initialized = false;
      this.owned.clear();
      this._rejectAll(new DshRuntimeError(`DSH 运行时已退出（code=${code}, signal=${signal}）`, "RUNTIME_EXIT"));
      this.emit("exit", { code, signal });
    });
  }

  _write(obj) {
    if (!this.proc || !this.proc.stdin.writable) throw new DshRuntimeError("DSH 运行时未启动", "NOT_RUNNING");
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _rejectAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      if (timer) clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.emit("log", `[非 JSON 输出] ${line.slice(0, 300)}\n`);
      return;
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && typeof msg.method === "string") {
      this._onServerRequest(msg);
      return;
    }
    if (hasId) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (msg.error) {
        const err = new DshRuntimeError(msg.error.message || "DSH 请求失败", msg.error.code, msg.error.data);
        waiter.reject(err);
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string") {
      this.emit(msg.method, msg.params);
      this.emit("notification", msg.method, msg.params);
    }
  }

  async _onServerRequest(msg) {
    const reply = (payload) => {
      try {
        this._write({ jsonrpc: "2.0", id: msg.id, ...payload });
      } catch (e) {
        this.emit("log", `回写响应失败: ${e.message}\n`);
      }
    };
    try {
      let result;
      if (msg.method === "approval/request") {
        if (!this.approvalHandler) throw new Error("没有审批应答方，按 fail-closed 拒绝");
        result = await this.approvalHandler(msg.params);
      } else if (msg.method === "user-question/ask") {
        if (!this.questionHandler) throw new Error("没有提问应答方");
        result = await this.questionHandler(msg.params);
      } else {
        throw new Error(`不支持的运行时请求: ${msg.method}`);
      }
      reply({ result });
    } catch (e) {
      reply({ error: { code: -32603, message: String(e?.message || e) } });
    }
  }

  request(method, params, timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      let id;
      try {
        id = this.nextId++;
        const entry = { resolve, reject, timer: null };
        if (timeoutMs > 0) {
          entry.timer = setTimeout(() => {
            this.pending.delete(id);
            reject(new DshRuntimeError(`请求超时: ${method}`, "TIMEOUT"));
          }, timeoutMs);
        }
        this.pending.set(id, entry);
        this._write({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        if (id !== undefined) this.pending.delete(id);
        reject(e);
      }
    });
  }

  async initialize() {
    if (this.initialized) return null;
    const params = {
      cwd: this.opts.cwd,
      approvalRequests: true,
      capabilities: { userQuestions: true },
      provider: this.opts.provider,
      model: this.opts.model,
    };
    if (this.opts.reasoningEffort) params.reasoningEffort = this.opts.reasoningEffort;
    const res = await this.request("initialize", params, 60_000);
    this.initialized = true;
    return res;
  }

  /** 接管一个已持久化的会话（如桌面端创建的会话）。 */
  async resume(sessionId) {
    if (this.owned.has(sessionId)) return;
    await this.request("session/resume", { sessionId }, 120_000);
    this.owned.add(sessionId);
  }

  /** 发送提示词或原生命令（/compact /permission /plan /goal），返回入队回执。 */
  async query(sessionId, contentBlocks) {
    return this.request("session/query", { sessionId, contentBlocks }, 120_000);
  }

  /** 仅入队提示词，不走斜杠命令路由。 */
  async prompt(sessionId, contentBlocks) {
    return this.request("session/prompt", { sessionId, contentBlocks }, 120_000);
  }

  /** 等待会话空闲（含在途子任务）。 */
  async wait(sessionId) {
    return this.request("session/wait", { sessionId }, 0);
  }

  async setWorkingDirectory(sessionId, dirPath) {
    return this.request("session/working-directory/set", { sessionId, path: dirPath }, 60_000);
  }

  async shutdown() {
    const proc = this.proc;
    if (!proc) return;
    try {
      await this.request("shutdown", undefined, 5_000);
    } catch {
      /* 超时或已断开则直接结束进程 */
    }
    const timer = setTimeout(() => {
      if (this.proc === proc) {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      }
    }, 3_000);
    timer.unref?.();
  }

  kill() {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        /* ignore */
      }
    }
  }
}