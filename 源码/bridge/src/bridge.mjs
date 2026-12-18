// 桥主进程装配：Orchestrator（业务）+ RelayClient（传输，role=bridge）常驻运行；
// 同时提供一次性配对控制连接（role=bridge-ctl）所需的辅助函数。
import crypto from "node:crypto";
import os from "node:os";
import { Orchestrator } from "./orchestrator.mjs";
import { RelayClient } from "./transport.mjs";
import { loadOrCreateIdentity, loadPeerKey, savePeerKey } from "./e2e.mjs";

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

/**
 * 启动常驻桥：先拉起 DSH SDK 运行时，再连接 Relay（断线自动重连）。
 * @returns {{orchestrator: Orchestrator, transport: RelayClient, stop: () => Promise<void>}}
 */
export async function startBridge(cfg, { logger = () => {} } = {}) {
  if (!cfg.relayUrl) {
    throw new Error("缺少 relayUrl：请在 ~/.dsh-mobile/config.json 设置 relayUrl，或设置环境变量 DSH_MOBILE_RELAY_URL");
  }
  if (!cfg.bridgeToken) {
    throw new Error("缺少 bridgeToken：请先运行部署脚本写入 ~/.dsh-mobile/config.json");
  }
  const orchestrator = new Orchestrator({
    workspace: cfg.workspace,
    approvalTimeoutMs: Math.max(10, cfg.approvalTimeoutSec || 120) * 1000,
    questionTimeoutMs: Math.max(10, cfg.questionTimeoutSec || 180) * 1000,
    lowBalanceCny: cfg.lowBalanceCny,
    logger,
  });
  const e2eIdentity = loadOrCreateIdentity();
  const transport = new RelayClient({
    url: cfg.relayUrl,
    role: "bridge",
    token: cfg.bridgeToken,
    channel: cfg.channelId,
    name: os.hostname(),
    logger,
    e2eIdentity,
    peerPublicKey: loadPeerKey(),
    onPeerKey: (key) => {
      try {
        savePeerKey(key);
        logger("[e2e] 已保存手机端公钥，后续消息启用端到端加密");
      } catch (err) {
        logger(`[e2e] 保存手机端公钥失败: ${err?.message || err}`);
      }
    },
  });
  orchestrator.on("event", (name, data) => {
    transport.send({ type: "evt", event: name, data });
  });
  transport.onRequest((method, params) => orchestrator.handleRequest(method, params));
  transport.on("ctrl", (msg) => {
    if (msg?.op === "pair.ok" && msg.devicePublicKey) transport.setPeerPublicKey(msg.devicePublicKey);
    logger(`[relay] ctrl ${JSON.stringify({ ...msg, devicePublicKey: msg?.devicePublicKey ? "[已省略]" : undefined }).slice(0, 200)}`);
  });
  transport.on("presence", (msg) => logger(`[relay] 手机端${msg.online ? "在线" : "离线"}`));
  let replacedExiting = false;
  transport.on("replaced", () => {
    if (replacedExiting) return;
    replacedExiting = true;
    logger("[relay] 同一通道被另一台电脑占用（4002 replaced by new bridge）：本机停止自动重连并退出，避免两台电脑互踢。请确认两台电脑的 config.json 中 channelId 不同。");
    try {
      transport.close();
    } catch {
      /* ignore */
    }
    Promise.resolve()
      .then(() => orchestrator.stop())
      .catch(() => {})
      .finally(() => process.exit(42));
  });

  try {
    await orchestrator.start();
  } catch (err) {
    logger(`[桥] DSH 运行时暂不可用（会自动重试）: ${err?.message || err}`);
  }
  transport.connect().catch((err) => logger(`[桥] 连接中转失败（会自动重连）: ${err?.message || err}`));

  // 定时余额巡检：低于阈值时主动推送 low_balance 通知（桥侧 6 小时内不重复）
  const checkMs = Math.max(5, Number(cfg.balanceCheckMin || 30)) * 60 * 1000;
  const balanceTimer = setInterval(() => {
    orchestrator.checkBalanceAlert().catch(() => {});
  }, checkMs);
  balanceTimer.unref?.();

  return {
    orchestrator,
    transport,
    async stop() {
      clearInterval(balanceTimer);
      transport.close();
      await orchestrator.stop();
    },
  };
}

/**
 * 通过一次性的 bridge-ctl 连接向 Relay 注册 8 位配对码，等待手机完成配对。
 * TTL 强制收敛到 30..300 秒，降低暴力枚举窗口。
 * @returns {Promise<{code: string, expiresAt: number, paired: Promise<{deviceName: string}>}>}
 */
export async function createPairingSession(cfg, { ttlSec = 300, logger = () => {} } = {}) {
  if (!cfg.bridgeToken) throw new Error("缺少 bridgeToken");
  const ttl = Math.max(30, Math.min(300, Number(ttlSec) || 300));
  const code = String(crypto.randomInt(0, 100_000_000)).padStart(8, "0");
  const ctl = new RelayClient({
    url: cfg.relayUrl,
    role: "bridge-ctl",
    token: cfg.bridgeToken,
    channel: cfg.channelId,
    name: os.hostname(),
    autoReconnect: true,
    logger,
    e2eIdentity: loadOrCreateIdentity(),
  });
  const ctrlWaiters = new Map();
  let pairedResolve;
  const paired = new Promise((resolve) => {
    pairedResolve = resolve;
  });
  ctl.on("ctrl", (msg) => {
    if (msg.op === "pair.registered" && ctrlWaiters.has("pair.registered")) {
      ctrlWaiters.get("pair.registered")(msg);
      ctrlWaiters.delete("pair.registered");
    } else if (msg.op === "pair.ok") {
      pairedResolve({ deviceName: msg.deviceName || "" });
    }
  });
  await ctl.connect();
  const registered = new Promise((resolve, reject) => {
    ctrlWaiters.set("pair.registered", resolve);
    setTimeout(() => reject(new Error("中转未确认配对码注册")), 10_000).unref?.();
  });
  if (!ctl.send({ type: "ctrl", op: "pair.register", codeHash: sha256Hex(code), expiresInSec: ttl })) {
    ctl.close();
    throw new Error("发送配对码注册失败");
  }
  const ack = await registered;
  return {
    code,
    expiresAt: ack.expiresAt || Date.now() + ttl * 1000,
    paired,
    close: () => ctl.close(),
  };
}
