// 桥的本机配置（relay 地址、bridgeToken 等），保存在 ~/.dsh-mobile/config.json，权限收紧。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_WORKSPACE_DIR } from "./paths.mjs";

export const CONFIG_DIR = process.env.DSH_MOBILE_HOME || path.join(os.homedir(), ".dsh-mobile");
export const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
/** 开源版不内置任何中转域名；请通过 config.json 的 relayUrl 或环境变量 DSH_MOBILE_RELAY_URL 配置。 */
export const DEFAULT_RELAY_URL = "";

export function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    file = {};
  }
  return {
    relayUrl: process.env.DSH_MOBILE_RELAY_URL || file.relayUrl || DEFAULT_RELAY_URL,
    bridgeToken: process.env.DSH_MOBILE_BRIDGE_TOKEN || file.bridgeToken || "",
    // 每台电脑独立的 Relay 通道标识；留空表示兼容 v0.5.x 的默认通道
    channelId: String(process.env.DSH_MOBILE_CHANNEL_ID || file.channelId || "").trim(),
    workspace: process.env.DSH_MOBILE_WORKSPACE || file.workspace || DEFAULT_WORKSPACE_DIR,
    approvalTimeoutSec: Number(file.approvalTimeoutSec || 120),
    questionTimeoutSec: Number(file.questionTimeoutSec || 180),
    lowBalanceCny: Number.isFinite(Number(file.lowBalanceCny)) ? Number(file.lowBalanceCny) : 5,
    balanceCheckMin: Number(file.balanceCheckMin || 30),
  };
}

export function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch {
    /* Windows 上按用户目录 ACL 保护 */
  }
}
