// 本机 DSH（DeepSeek Harness）路径约定。全部可用环境变量覆盖，便于测试或多实例部署。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
// 手机遥控桥的本地数据目录（配置/别名/回收站），与 ~/.dsh 分离，便于测试隔离。
export const MOBILE_HOME = process.env.DSH_MOBILE_HOME || path.join(os.homedir(), ".dsh-mobile");

// 兼容自定义安装位置的 DSH：允许安装器把 dshInstallDir 写进 config.json，环境变量优先。
function readConfiguredDshInstallDir() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(MOBILE_HOME, "config.json"), "utf8"));
    return typeof raw?.dshInstallDir === "string" ? raw.dshInstallDir.trim() : "";
  } catch {
    return "";
  }
}

export const DSH_INSTALL_DIR =
  process.env.DSH_INSTALL_DIR ||
  readConfiguredDshInstallDir() ||
  path.join(LOCAL_APPDATA, "Programs", "DeepSeek Harness");
export const DSH_EXE = path.join(DSH_INSTALL_DIR, "DeepSeek Harness.exe");
export const DSH_CLI = path.join(
  DSH_INSTALL_DIR,
  "resources",
  "app.asar",
  "dsh",
  "node_modules",
  "@deepseek-ai",
  "dsh-desktop-host",
  "lib",
  "cli.js",
);
export const SESSIONS_DIR = path.join(DSH_HOME, "sessions");
export const WORKSPACE_FILE = path.join(DSH_HOME, "storages", "workspace.json");
export const DEFAULT_WORKSPACE_DIR =
  process.env.DSH_WORKSPACE_DIR ||
  path.join(os.homedir(), "Documents", "deepseek-harness", "default-workspace");
// 手机遥控桥的本地数据目录（配置/别名/回收站），与 ~/.dsh 分离，便于测试隔离。
export const ALIAS_FILE = path.join(MOBILE_HOME, "aliases.json");
export const TRASH_DIR = path.join(MOBILE_HOME, "trash");
export const CREDENTIALS_FILE = path.join(DSH_HOME, ".credentials.yaml");
