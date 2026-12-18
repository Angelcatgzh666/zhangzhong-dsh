#!/usr/bin/env node
// 命令行入口：本地验证（sessions/transcript/resume-test/smoke）、常驻桥（serve）、配对（pair）。
import crypto from "node:crypto";
import { listSessions, getTranscript } from "./src/store.mjs";
import { DshRuntime } from "./src/runtime.mjs";
import { DEFAULT_WORKSPACE_DIR, DSH_HOME } from "./src/paths.mjs";
import { loadConfig, CONFIG_FILE } from "./src/config.mjs";
import { startBridge, createPairingSession } from "./src/bridge.mjs";
import { runDoctor } from "./src/doctor.mjs";
import { startPairUiServer } from "./src/pair-ui.mjs";

const [cmd, ...rest] = process.argv.slice(2);

function fmtTime(ms) {
  try {
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ms);
  }
}

function logLine(...a) {
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  console.log(`[${ts}]`, ...a);
}

async function cmdSessions() {
  const list = listSessions();
  console.log(`DSH_HOME: ${DSH_HOME}`);
  console.log(`共 ${list.length} 个会话：`);
  for (const s of list) {
    console.log(
      `- ${s.sessionId} | ${fmtTime(s.updatedAt)} | 轮次 ${s.counts.turns} | ${s.bytes}B | ${s.title} | ${s.cwd}`,
    );
  }
}

async function cmdTranscript(sessionId, asJson) {
  const t = getTranscript(sessionId);
  if (!t) {
    console.error(`未找到会话: ${sessionId}`);
    process.exit(2);
  }
  if (asJson) {
    console.log(JSON.stringify(t, null, 2));
    return;
  }
  console.log(`# ${t.title} (${t.sessionId})`);
  console.log(`cwd: ${t.cwd}  preset: ${t.agentPreset}  updated: ${fmtTime(t.updatedAt)}`);
  const counts = {};
  for (const it of t.items) counts[it.kind] = (counts[it.kind] || 0) + 1;
  console.log("条目统计:", JSON.stringify(counts));
  for (const it of t.items) {
    if (it.kind === "user") console.log(`\n[用户 ${fmtTime(it.time)}]\n${it.text}`);
    else if (it.kind === "assistant" && it.text) console.log(`\n[助手 ${fmtTime(it.time)}]\n${it.text}`);
    else if (it.kind === "tool_call") console.log(`\n[工具调用] ${it.name} ${it.arguments.slice(0, 160)}`);
    else if (it.kind === "tool_result") console.log(`[工具结果] ${it.text.slice(0, 120).replace(/\n/g, " ")}`);
    else if (it.kind === "approval") console.log(`[审批] ${it.toolName} -> ${it.outcome ?? "待决"} (${it.reason.slice(0, 120)})`);
    else if (it.kind === "turn_end") console.log(`[轮次结束] ${it.reason}`);
  }
}

async function withRuntime(fn) {
  const rt = new DshRuntime({ cwd: DEFAULT_WORKSPACE_DIR });
  rt.setApprovalHandler(async (p) => {
    console.log(`[审批请求] session=${p.sessionId} tool=${p.toolName} reason=${(p.reason || "").slice(0, 200)}`);
    return { outcome: "rejected" };
  });
  rt.setQuestionHandler(async (p) => {
    console.log(`[用户提问] session=${p.sessionId} questions=${JSON.stringify(p.questions).slice(0, 400)}`);
    return { cancelled: true };
  });
  rt.on("log", (s) => process.stderr.write(String(s)));
  await rt.start();
  try {
    const init = await rt.initialize();
    console.log("initialize:", JSON.stringify(init));
    await fn(rt);
  } finally {
    await rt.shutdown();
  }
}

async function cmdResumeTest(sessionId) {
  await withRuntime(async (rt) => {
    await rt.resume(sessionId);
    console.log(`session/resume 成功: ${sessionId}（已可由 SDK 运行时接管）`);
  });
}

async function cmdSmoke(text) {
  const prompt = text || "这是一次桥接连通性自检，请只回复四个字：桥接正常";
  const sessionId = `session-${crypto.randomUUID()}`;
  console.log(`新建测试会话: ${sessionId}`);
  await withRuntime(async (rt) => {
    let sawRunning = false;
    let settled = false;
    const finalText = [];
    rt.on("session.status", ({ sessionId: sid, status }) => {
      console.log(`[状态] ${sid} -> ${status}`);
      if (sid === sessionId && status === "running") sawRunning = true;
      if (sid === sessionId && status === "idle" && sawRunning) settled = true;
    });
    rt.on("session.event", ({ sessionId: sid, event }) => {
      if (sid !== sessionId) return;
      const t = event.type;
      if (t === "assistant/message") {
        for (const b of event.data?.message?.content || []) {
          if (b.type === "text" && b.text) finalText.push(b.text);
        }
        console.log(`[事件] assistant/message seq=${event.seq}`);
      } else if (t === "tool/call") {
        console.log(`[事件] tool/call ${event.data?.name}`);
      } else if (t === "turn/end") {
        console.log(`[事件] turn/end ${JSON.stringify(event.data?.reason)}`);
      }
    });
    const receipt = await rt.query(sessionId, [{ type: "text", text: prompt }]);
    console.log("session/query 回执:", JSON.stringify(receipt));
    const started = Date.now();
    while (!settled && Date.now() - started < 120_000) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!settled) console.log("等待超时（120s）");
    console.log("回复内容:", finalText.join("\n").slice(0, 500));
    await rt.wait(sessionId).catch(() => {});
  });
}

async function cmdServe() {
  const cfg = loadConfig();
  logLine(`配置文件: ${CONFIG_FILE}`);
  logLine(`中转地址: ${cfg.relayUrl}`);
  logLine(`本机通道: ${cfg.channelId || "旧版默认"}`);
  logLine(`工作区: ${cfg.workspace}`);
  const bridge = await startBridge(cfg, { logger: (s) => logLine(s) });
  bridge.orchestrator.on("event", (name, data) => {
    if (name === "notify") logLine(`[通知] ${data.kind} ${data.title} — ${data.body}`);
    else if (name === "approval.request") logLine(`[审批请求] ${data.requestId} ${data.toolName} session=${data.sessionId}`);
    else if (name === "question.ask") logLine(`[提问请求] ${data.requestId}（${data.questions.length} 题）session=${data.sessionId}`);
    else if (name === "runtime.state") logLine(`[运行时] ${data.state}`);
  });
  const shutdown = async () => {
    logLine("正在退出桥…");
    await bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // 常驻
  await new Promise(() => {});
}

async function cmdPair() {
  const cfg = loadConfig();
  const ttlIdx = rest.indexOf("--ttl");
  const rawTtl = ttlIdx >= 0 ? Number(rest[ttlIdx + 1]) || 300 : 300;
  const ttlSec = Math.max(30, Math.min(300, rawTtl));
  const session = await createPairingSession(cfg, { ttlSec, logger: (s) => logLine(s) });
  console.log("");
  console.log(`  配对码：${session.code}   （${Math.max(1, Math.round(ttlSec / 60))} 分钟内有效，仅可使用一次）`);
  console.log(`  中转地址：${cfg.relayUrl}`);
  console.log("  请在手机 App 的配对页输入上面的 8 位配对码…");
  console.log("");
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), ttlSec * 1000));
  const result = await Promise.race([session.paired, timeout]);
  session.close();
  if (!result) {
    console.error("配对码已过期，未完成配对。");
    process.exit(3);
  }
  console.log(`配对成功，已绑定设备：${result.deviceName || "（未命名安卓设备）"}`);
}

/** 吊销已配对设备：调用 relay 的 /unpair，清空设备令牌并断开手机连接。手机需重新配对才能再用。 */
async function cmdDoctor(asJson) {
  const cfg = loadConfig();
  const report = runDoctor(cfg);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`掌中DSH 环境自检（${report.platform}/${report.arch}）`);
    for (const c of report.checks) {
      console.log(`${c.ok ? "[OK]" : "[FAIL]"} ${c.label}: ${c.detail}`);
      if (!c.ok && c.hint) console.log(`       建议: ${c.hint}`);
    }
    console.log(`配置目录: ${report.mobileHome}`);
  }
  if (!report.ok) process.exitCode = 1;
}

async function cmdPairUi() {
  const cfg = loadConfig();
  const noOpen = rest.includes("--no-open");
  const ttlIdx = rest.indexOf("--ttl");
  const ttlSec = ttlIdx >= 0 ? Number(rest[ttlIdx + 1]) || 300 : 300;
  const server = await startPairUiServer({
    cfg,
    ttlSec,
    openBrowser: !noOpen,
    logger: (s) => logLine(s),
  });
  console.log(`配对助手已启动：${server.url}`);
  console.log("本页面仅监听 127.0.0.1；关闭终端或按 Ctrl+C 结束。");
  const shutdown = () => {
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise(() => {});
}

async function cmdUnpair() {
  const cfg = loadConfig();
  const base = cfg.relayUrl.replace(/^ws/i, "http").replace(/\/ws(\?.*)?$/, "");
  const unpairUrl = cfg.channelId ? `${base}/unpair?channel=${encodeURIComponent(cfg.channelId)}` : `${base}/unpair`;
  const res = await fetch(unpairUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.bridgeToken}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    console.error(`吊销失败：HTTP ${res.status} ${body.error || ""}`);
    process.exit(1);
  }
  console.log("已吊销手机设备令牌并断开其连接；手机需要重新配对。");
}

if (!cmd || cmd === "-h" || cmd === "--help") {
  console.log(
    "用法: node cli.mjs <sessions | transcript <id> [--json] | resume-test <id> | smoke [text] | serve | pair [--ttl 秒] | unpair | doctor [--json] | pair-ui [--no-open] [--ttl 秒]>",
  );
  process.exit(0);
} else if (cmd === "doctor") {
  await cmdDoctor(rest.includes("--json"));
} else if (cmd === "pair-ui") {
  await cmdPairUi();
} else if (cmd === "unpair") {
  await cmdUnpair();
} else if (cmd === "sessions") {
  await cmdSessions();
} else if (cmd === "transcript") {
  if (!rest[0]) throw new Error("缺少 sessionId");
  await cmdTranscript(rest[0], rest.includes("--json"));
} else if (cmd === "resume-test") {
  if (!rest[0]) throw new Error("缺少 sessionId");
  await cmdResumeTest(rest[0]);
} else if (cmd === "smoke") {
  await cmdSmoke(rest.join(" "));
} else if (cmd === "serve") {
  await cmdServe();
} else if (cmd === "pair") {
  await cmdPair();
} else {
  console.error(`未知命令: ${cmd}`);
  process.exit(2);
}