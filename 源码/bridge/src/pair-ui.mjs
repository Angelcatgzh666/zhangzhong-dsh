// 一键配对助手：仅监听 127.0.0.1 的临时本地页面，展示环境检查、配对码、二维码与配对结果。
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runDoctor } from "./doctor.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_DIR = path.resolve(HERE, "..", "install");
const QUICKSTART_FILE = path.join(INSTALL_DIR, "quickstart.html");
const QRCODE_FILE = path.join(INSTALL_DIR, "qrcode.js");

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": body.length,
  });
  res.end(body);
}

function toHttpBase(raw) {
  let t = String(raw || "").trim().replace(/\/+$/, "");
  if (/^wss:\/\//i.test(t)) t = "https://" + t.slice(6);
  else if (/^ws:\/\//i.test(t)) t = "http://" + t.slice(5);
  if (/\/ws$/i.test(t)) t = t.slice(0, -3).replace(/\/+$/, "");
  return t;
}

function tokenMatches(provided, expected) {
  const a = Buffer.from(String(provided || ""));
  const b = Buffer.from(String(expected || ""));
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
}

export function openBrowser(url) {
  try {
    let cmd;
    let args;
    if (process.platform === "win32") {
      cmd = "cmd.exe";
      args = ["/c", "start", "", url];
    } else if (process.platform === "darwin") {
      cmd = "open";
      args = [url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动配对助手本地服务。
 * @param {object} opts
 * @param {object} opts.cfg 桥配置（relayUrl / bridgeToken 等）
 * @param {Function} [opts.createSession] 可注入的配对会话创建函数（测试用）
 * @param {number} [opts.ttlSec] 配对码有效期
 * @param {boolean} [opts.openBrowser] 是否自动打开浏览器
 */
export async function startPairUiServer(opts = {}) {
  const cfg = opts.cfg || {};
  if (!cfg.relayUrl || !cfg.bridgeToken) {
    throw new Error("缺少 relayUrl 或 bridgeToken，请先完成 PC 桥安装配置");
  }
  const createSession =
    opts.createSession ||
    (await import("./bridge.mjs")).createPairingSession;
  const ttlSec = Math.max(30, Math.min(300, Number(opts.ttlSec) || 300));
  const token = crypto.randomBytes(24).toString("base64url");
  const logger = opts.logger || (() => {});
  let pairSession = null;
  let pairInfo = null;
  let pairExpireTimer = null;
  let pairedDevice = "";
  let pairError = "";
  let idleTimer = null;

  const html = () => fs.readFileSync(QUICKSTART_FILE, "utf8");
  const qrScript = () => fs.readFileSync(QRCODE_FILE, "utf8");

  function clearPairTimers() {
    if (pairExpireTimer) clearTimeout(pairExpireTimer);
    pairExpireTimer = null;
  }

  function closePairSession() {
    clearPairTimers();
    if (pairSession) {
      try {
        pairSession.close();
      } catch {
        /* 已断开 */
      }
    }
    pairSession = null;
  }

  function touchIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger("[pair-ui] 页面长时间无操作，自动退出");
      close();
    }, 30 * 60 * 1000);
    idleTimer.unref?.();
  }

  const server = http.createServer(async (req, res) => {
    touchIdle();
    try {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && u.pathname === "/qrcode.js") {
        const body = qrScript();
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" });
        res.end(body);
        return;
      }
      const provided = req.headers["x-pair-token"] || u.searchParams.get("t") || "";
      if (u.pathname === "/") {
        if (!tokenMatches(provided, token)) {
          res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
          res.end("配对助手链接无效，请从桌面快捷方式重新打开。");
          return;
        }
        const body = html();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-length": Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }
      if (!u.pathname.startsWith("/api/")) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      if (!tokenMatches(provided, token)) {
        sendJson(res, 403, { ok: false, error: "FORBIDDEN" });
        return;
      }

      if (req.method === "GET" && u.pathname === "/api/status") {
        sendJson(res, 200, {
          ok: true,
          doctor: runDoctor(cfg),
          pair: {
            active: Boolean(pairInfo && pairInfo.expiresAt > Date.now()),
            code: pairInfo?.code || "",
            expiresAt: pairInfo?.expiresAt || 0,
            paired: Boolean(pairedDevice),
            deviceName: pairedDevice,
            error: pairError,
          },
          relayUrl: cfg.relayUrl,
          channelId: cfg.channelId || "",
        });
        return;
      }

      if (req.method === "POST" && u.pathname === "/api/pair/new") {
        closePairSession();
        pairedDevice = "";
        pairError = "";
        try {
          const session = await createSession(cfg, { ttlSec, logger });
          pairSession = session;
          pairInfo = {
            code: session.code,
            expiresAt: session.expiresAt || Date.now() + ttlSec * 1000,
          };
          const sessionRef = session;
          Promise.resolve(session.paired)
            .then((result) => {
              if (pairSession !== sessionRef) return;
              pairedDevice = result?.deviceName || "安卓设备";
              logger(`[pair-ui] 配对成功: ${pairedDevice}`);
            })
            .catch((err) => {
              if (pairSession !== sessionRef) return;
              pairError = String(err?.message || err);
            });
          const delay = Math.max(0, pairInfo.expiresAt - Date.now());
          pairExpireTimer = setTimeout(() => {
            if (pairSession === sessionRef && !pairedDevice) {
              closePairSession();
              pairInfo = null;
              pairError = "配对码已过期，请重新生成";
            }
          }, delay + 250);
          pairExpireTimer.unref?.();
          sendJson(res, 200, {
            ok: true,
            code: pairInfo.code,
            expiresAt: pairInfo.expiresAt,
            relayUrl: cfg.relayUrl,
            pairBase: toHttpBase(cfg.relayUrl),
            channelId: cfg.channelId || "",
          });
        } catch (err) {
          pairError = String(err?.message || err);
          sendJson(res, 500, { ok: false, error: pairError });
        }
        return;
      }

      if (req.method === "GET" && u.pathname === "/api/pair/status") {
        sendJson(res, 200, {
          ok: true,
          active: Boolean(pairInfo && pairInfo.expiresAt > Date.now() && !pairedDevice),
          code: pairInfo?.code || "",
          expiresAt: pairInfo?.expiresAt || 0,
          paired: Boolean(pairedDevice),
          deviceName: pairedDevice,
          error: pairError,
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: "NOT_FOUND" });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err?.message || err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}/?t=${encodeURIComponent(token)}`;
  touchIdle();
  if (opts.openBrowser !== false) openBrowser(url);

  function close() {
    clearPairTimers();
    if (idleTimer) clearTimeout(idleTimer);
    closePairSession();
    try {
      server.close();
      server.closeAllConnections?.();
    } catch {
      /* 已关闭 */
    }
  }

  return { url, port, token, close };
}