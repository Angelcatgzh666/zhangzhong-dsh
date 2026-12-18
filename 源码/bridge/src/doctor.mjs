// 本机环境自检：给安装引导页与 `cli.mjs doctor` 共用。只读，不修改任何配置。
import fs from "node:fs";
import path from "node:path";
import { CREDENTIALS_FILE, DSH_EXE, DSH_INSTALL_DIR, MOBILE_HOME } from "./paths.mjs";
import { CONFIG_FILE } from "./config.mjs";

function check(id, label, ok, detail, hint = "") {
  return { id, label, ok: Boolean(ok), detail, hint };
}

export function runDoctor(cfg = {}, opts = {}) {
  const nodeVersion = opts.nodeVersion || process.version;
  const execPath = opts.execPath || process.execPath;
  const major = Number(String(nodeVersion).replace(/^v/, "").split(".")[0]) || 0;
  const bundledRuntime = /[\\/]runtime[\\/]node\.exe$/i.test(execPath);

  const relayUrl = String(cfg.relayUrl || "").trim();
  const relayOk = /^(https|wss):\/\//i.test(relayUrl);
  const token = String(cfg.bridgeToken || "");
  const tokenOk = token.length >= 16;
  const channelId = String(cfg.channelId || "").trim();
  const channelOk = !channelId || /^[A-Za-z0-9._-]{1,64}$/.test(channelId);

  const dshExeOk = fs.existsSync(DSH_EXE);
  const credentialsOk = fs.existsSync(CREDENTIALS_FILE);
  const configFileOk = fs.existsSync(CONFIG_FILE);

  const checks = [
    check(
      "runtime",
      "Node 运行时",
      major >= 20,
      `Node ${nodeVersion}${bundledRuntime ? "（包内便携运行时）" : "（系统/开发环境运行时）"}`,
      "请使用 PC 发布包内的运行时，或安装 Node.js 20+。",
    ),
    check(
      "config",
      "桥配置文件",
      configFileOk && relayOk && tokenOk && channelOk,
      !configFileOk
        ? `未找到 ${CONFIG_FILE}`
        : !relayOk
          ? "relayUrl 未配置或不是 https/wss 地址"
          : !tokenOk
            ? "bridgeToken 未配置或长度不足"
            : !channelOk
              ? "channelId 不合法（仅允许 1-64 位字母数字与 ._-）"
              : `已配置：${relayUrl}（本机通道：${channelId || "旧版默认"}）`,
      `请重新运行安装器，并把真实 Relay 地址与 bridgeToken 写入 ${CONFIG_FILE}。`,
    ),
    check(
      "dsh",
      "DeepSeek Harness 安装",
      dshExeOk,
      dshExeOk ? `已找到：${path.join(DSH_INSTALL_DIR, "DeepSeek Harness.exe")}` : `未找到：${DSH_EXE}`,
      "请先安装 DeepSeek Harness；如安装在自定义目录，重新运行安装器并选择正确目录。",
    ),
    check(
      "login",
      "DeepSeek 账号登录态",
      credentialsOk,
      credentialsOk ? "已找到本机登录凭据文件" : `未找到凭据文件：${CREDENTIALS_FILE}`,
      "请在电脑上打开一次 DeepSeek Harness 并完成账号登录。",
    ),
  ];
  return {
    ok: checks.every((c) => c.ok),
    platform: process.platform,
    arch: process.arch,
    mobileHome: MOBILE_HOME,
    configFile: CONFIG_FILE,
    checks,
  };
}