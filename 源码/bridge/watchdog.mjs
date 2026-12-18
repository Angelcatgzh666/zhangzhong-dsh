#!/usr/bin/env node
// 看门狗：保持 `cli.mjs serve` 常驻，异常退出后指数退避重启；只用包内运行时，不依赖系统 Node。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = process.env.DSH_MOBILE_HOME || path.join(os.homedir(), ".dsh-mobile");
const LOCK_FILE = path.join(LOG_DIR, "watchdog.lock");
const OUT_LOG = path.join(LOG_DIR, "bridge.out.log");
const ERR_LOG = path.join(LOG_DIR, "bridge.err.log");

fs.mkdirSync(LOG_DIR, { recursive: true });

function acquireLock() {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") return false;
      try {
        const oldPid = Number(fs.readFileSync(LOCK_FILE, "utf8").trim());
        if (oldPid > 0 && oldPid !== process.pid) {
          try {
            process.kill(oldPid, 0);
            return false; // 已有看门狗在运行
          } catch {
            /* 旧 PID 已退出，清理陈旧锁 */
          }
        }
        fs.rmSync(LOCK_FILE, { force: true });
      } catch {
        try {
          fs.rmSync(LOCK_FILE, { force: true });
        } catch {
          return false;
        }
      }
    }
  }
  return false;
}

if (!acquireLock()) process.exit(0);

let stopping = false;
let child = null;
let attempt = 0;

function cleanup() {
  try {
    fs.rmSync(LOCK_FILE, { force: true });
  } catch {
    /* ignore */
  }
}

function start() {
  if (stopping) return;
  const outFd = fs.openSync(OUT_LOG, "a");
  const errFd = fs.openSync(ERR_LOG, "a");
  child = spawn(process.execPath, [path.join(DIR, "cli.mjs"), "serve"], {
    cwd: DIR,
    windowsHide: true,
    stdio: ["ignore", outFd, errFd],
    env: process.env,
  });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  let startedAt = Date.now();
  child.on("exit", (code) => {
    child = null;
    if (stopping) return;
    if (code === 42) {
      stopping = true;
      try {
        fs.appendFileSync(OUT_LOG, `[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] [watchdog] 检测到 Relay 通道冲突（4002），已停止自动重启，避免与另一台电脑互踢。\n`);
      } catch {
        /* ignore */
      }
      cleanup();
      process.exit(0);
    }
    attempt = Date.now() - startedAt > 60_000 ? 0 : attempt + 1;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
    setTimeout(start, delay);
  });
}

function stop() {
  stopping = true;
  try {
    if (child) child.kill();
  } catch {
    /* ignore */
  }
  cleanup();
  process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("exit", cleanup);
start();