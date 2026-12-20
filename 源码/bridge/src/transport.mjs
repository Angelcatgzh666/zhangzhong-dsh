// 与 Relay 中转之间的 WebSocket 连接（Node 24 内置 WebSocket，客户端出站），
// 支持首帧鉴权、请求/响应关联、自动重连退避；桥与模拟手机客户端共用。
import { EventEmitter } from "node:events";
import { createE2eSession, isValidPublicKey } from "./e2e.mjs";

const AUTH_TIMEOUT_MS = 15_000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

export class RelayClient extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.url     ws(s)://.../api/dsh-relay/v1/ws
   * @param {"bridge"|"bridge-ctl"|"device"} o.role
   * @param {string} o.token   bridgeToken 或 deviceToken
   * @param {boolean} [o.autoReconnect]
   * @param {string} [o.name]  设备名等可读标识
   * @param {string} [o.channel] 通道标识（多电脑隔离；bridge/bridge-ctl 使用）
   */
  constructor(o) {
    super();
    this.url = o.url;
    this.role = o.role;
    this.token = o.token;
    this.name = o.name || "";
    this.channel = String(o.channel || "").trim();
    this.autoReconnect = o.autoReconnect !== false;
    this.logger = o.logger || (() => {});
    this.ws = null;
    this.authed = false;
    this._closed = false;
    this._fatal = false;
    this._attempts = 0;
    this._seq = 0;
    this._pending = new Map();
    this._connectPromise = null;
    this._reconnectTimer = null;
    this._requestHandler = null;
    // 端到端加密（P9-3）：identity 为本端长期 EC P-256 身份；peerPublicKey 为对端 SPKI 公钥
    this.identity = o.e2eIdentity || null;
    this.peerPublicKey = o.peerPublicKey || null;
    this._e2e = null;
    this._onPeerKey = typeof o.onPeerKey === "function" ? o.onPeerKey : null;
    this._refreshE2e();
  }

  _refreshE2e() {
    this._e2e = null;
    if (!this.identity?.privateKey || !isValidPublicKey(this.peerPublicKey)) return false;
    try {
      this._e2e = createE2eSession(this.identity.privateKey, this.peerPublicKey);
      return true;
    } catch {
      this._e2e = null;
      return false;
    }
  }

  isE2eActive() {
    return Boolean(this._e2e);
  }

  /** 更新对端公钥（配对成功/重连 auth.ok 时）；返回是否已启用 E2E。 */
  setPeerPublicKey(publicKey) {
    if (!isValidPublicKey(publicKey)) return false;
    const changed = this.peerPublicKey !== publicKey;
    this.peerPublicKey = publicKey;
    const ok = this._refreshE2e();
    if (changed) {
      try {
        this._onPeerKey?.(publicKey);
      } catch {
        /* 回调失败不影响连接 */
      }
    }
    this.emit("e2e", { active: ok });
    return ok;
  }

  onRequest(fn) {
    this._requestHandler = fn;
  }

  isConnected() {
    return Boolean(this.ws && this.authed);
  }

  /** 发起一次连接（含鉴权），成功时 resolve 服务端的 auth.ok。 */
  connect() {
    if (this._closed) return Promise.reject(new Error("客户端已关闭"));
    if (this.isConnected()) return Promise.resolve({ type: "auth.ok", already: true });
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        reject(err);
        return;
      }
      this.ws = ws;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("连接中转超时"));
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, AUTH_TIMEOUT_MS);
      timer.unref?.();

      ws.addEventListener("open", () => {
        if (this.ws !== ws) return;
        try {
          const auth = { type: "auth", role: this.role, token: this.token, name: this.name };
          if (this.channel) auth.channel = this.channel;
          if (this.identity?.publicKey) auth.publicKey = this.identity.publicKey;
          ws.send(JSON.stringify(auth));
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        }
      });

      ws.addEventListener("message", (ev) => {
        if (this.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
        } catch {
          return;
        }
        if (!this.authed) {
          if (msg.type === "auth.ok") {
            this.authed = true;
            this._attempts = 0;
            clearTimeout(timer);
            if (msg.peerPublicKey) this.setPeerPublicKey(msg.peerPublicKey);
            msg.e2eActive = this.isE2eActive();
            if (!settled) {
              settled = true;
              resolve(msg);
            }
            this.logger(`[relay] 已连接并鉴权${msg.e2eActive ? "（端到端加密已启用）" : ""}`);
            this.emit("connected", msg);
            return;
          }
          if (msg.type === "auth.error") {
            this._fatal = true;
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              reject(new Error(msg.message || "中转鉴权失败"));
            }
            try {
              ws.close();
            } catch {
              /* ignore */
            }
            return;
          }
        }
        this._onMessage(msg);
      });

      ws.addEventListener("close", (ev) => {
        clearTimeout(timer);
        if (this.ws !== ws) {
          if (!settled) {
            settled = true;
            reject(new Error(`连接被关闭（code=${ev.code}）`));
          }
          return;
        }
        const wasAuthed = this.authed;
        this.authed = false;
        this.ws = null;
        if (!settled) {
          settled = true;
          reject(new Error(`连接被关闭（code=${ev.code}）`));
        }
        for (const [, p] of this._pending) {
          clearTimeout(p.timer);
          p.reject(new Error("与中转的连接已断开"));
        }
        this._pending.clear();
        if (wasAuthed) {
          this.logger(`[relay] 连接断开 code=${ev.code}`);
          this.emit("disconnected", { code: ev.code });
          if (ev.code === 4002) {
            this._fatal = true;
            this.logger("[relay] 本机已被同通道的另一台桥替换（4002），停止自动重连");
            this.emit("replaced", { code: ev.code });
          }
        }
        if (this.autoReconnect && !this._closed && !this._fatal) this._scheduleReconnect();
      });

      ws.addEventListener("error", () => {
        /* close 事件随后触发并负责重连 */
      });
    }).finally(() => {
      this._connectPromise = null;
      // Node 内置 WebSocket 在 CONNECTING 阶段 close() 后可能不触发 close 事件；
      // 因此不能只依赖 close 事件重连，任何非致命连接失败都在这里兜底调度重连。
      if (this.autoReconnect && !this._closed && !this._fatal && !this.isConnected()) {
        this._scheduleReconnect();
      }
    });
    return this._connectPromise;
  }

  _scheduleReconnect() {
    if (this._closed || this._fatal || this._reconnectTimer || this.isConnected()) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(this._attempts, 5));
    this._attempts += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect().catch((err) => {
        this.logger(`[relay] 重连失败: ${err?.message || err}`);
      });
    }, delay);
    this._reconnectTimer.unref?.();
  }

  _wrapOutgoing(obj) {
    if (!this._e2e) return obj;
    if (this.role === "bridge-ctl") return obj;
    const sensitive =
      (this.role === "bridge" && (obj.type === "evt" || obj.type === "res" || obj.type === "req")) ||
      (this.role === "device" && obj.type === "req");
    if (!sensitive) return obj;
    try {
      const out = { v: 1, type: "enc", box: this._e2e.encrypt(obj) };
      if (obj.id !== undefined) out.id = obj.id;
      if (this.role === "bridge" && obj.type === "evt" && obj.event === "notify") out.queueable = true;
      return out;
    } catch (err) {
      this.logger(`[e2e] 加密失败: ${err?.message || err}`);
      return null;
    }
  }

  send(obj) {
    if (!this.ws || !this.authed || this.ws.readyState !== 1) return false;
    const wire = this._wrapOutgoing(obj);
    if (!wire) return false;
    try {
      this.ws.send(JSON.stringify(wire));
      return true;
    } catch (err) {
      this.logger(`[relay] 发送失败: ${err?.message || err}`);
      return false;
    }
  }

  _onMessage(msg) {
    if (msg.type === "enc") {
      if (!this._e2e) {
        this.logger("[e2e] 收到密文但尚未协商密钥，已丢弃");
        this.emit("e2e_error", { reason: "no_session" });
        return;
      }
      let inner;
      try {
        inner = this._e2e.decrypt(msg.box);
      } catch (err) {
        this.logger(`[e2e] 密文校验失败: ${err?.message || err}`);
        this.emit("e2e_error", { reason: "decrypt_failed" });
        return;
      }
      if (!inner || typeof inner !== "object") return;
      this._onMessage(inner);
      return;
    }
    switch (msg.type) {
      case "res": {
        const p = this._pending.get(msg.id);
        if (!p) return;
        this._pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) {
          p.resolve(msg.result);
        } else {
          const err = new Error(msg.error?.message || "请求失败");
          err.code = msg.error?.code || "REMOTE_ERROR";
          p.reject(err);
        }
        return;
      }
      case "req": {
        if (!this._requestHandler) {
          this.send({ type: "res", id: msg.id, ok: false, error: { code: "NO_HANDLER", message: "无请求处理方" } });
          return;
        }
        Promise.resolve()
          .then(() => this._requestHandler(msg.method, msg.params || {}))
          .then(
            (result) => this.send({ type: "res", id: msg.id, ok: true, result: result ?? null }),
            (err) =>
              this.send({
                type: "res",
                id: msg.id,
                ok: false,
                error: { code: err?.code || "INTERNAL", message: String(err?.message || err).slice(0, 300) },
              }),
          );
        return;
      }
      case "evt":
        this.emit("event", msg.event, msg.data);
        return;
      case "ctrl":
        this.emit("ctrl", msg);
        return;
      case "presence":
        this.emit("presence", msg);
        return;
      case "pong":
        this.emit("pong", msg);
        return;
      default:
        return;
    }
  }

  /** 设备/控制角色发起请求（桥侧在同一条 WS 上回 res）。 */
  request(method, params, timeoutMs = 30_000) {
    if (!this.isConnected()) return Promise.reject(new Error("未连接到中转"));
    const id = `c-${++this._seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        const err = new Error(`请求超时: ${method}`);
        err.code = "TIMEOUT";
        reject(err);
      }, timeoutMs);
      timer.unref?.();
      this._pending.set(id, { resolve, reject, timer });
      if (!this.send({ type: "req", id, method, params: params ?? {} })) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(new Error("发送失败：连接未就绪"));
      }
    });
  }

  close() {
    this._closed = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}