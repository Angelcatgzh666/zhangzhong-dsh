#!/usr/bin/env node
// 模拟手机客户端（P2/P3 联调用）：走与 Android App 相同的信封协议 v1。
//   node dev-client.mjs pair <httpBase> <code> [deviceName]
//   node dev-client.mjs e2e --token <t> [--url ws://127.0.0.1:8100/api/dsh-relay/v1/ws]
//                           [--mode echo|image|approval|question] [--session <id>] [--timeout 120]
//   node dev-client.mjs watch --token <t> [--url ...]
import { RelayClient } from "./src/transport.mjs";
import crypto from "node:crypto";

const DEFAULT_URL = "ws://127.0.0.1:8100/api/dsh-relay/v1/ws";

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[k] = true;
      else {
        out[k] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

const RED_DOT_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function cmdPair(args) {
  const [httpBase, code] = args._;
  const deviceName = args.deviceName || args.name || "DevClient模拟手机";
  if (!httpBase || !code) throw new Error("用法: dev-client.mjs pair <httpBase> <6位配对码> [deviceName]");
  const url = `${String(httpBase).replace(/\/+$/, "")}/pair`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, deviceName }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    console.error(`配对失败 HTTP ${res.status}: ${JSON.stringify(body)}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ deviceToken: body.deviceToken, deviceName: body.deviceName, bridgeOnline: body.bridgeOnline }));
}

function extractAssistantText(event) {
  const parts = [];
  for (const b of event?.data?.message?.content || []) {
    if (b?.type === "text" && b.text) parts.push(b.text);
  }
  return parts.join("\n");
}

async function cmdE2e(args) {
  const token = args.token;
  if (!token) throw new Error("缺少 --token");
  const url = args.url || DEFAULT_URL;
  const mode = args.mode || "echo";
  const timeoutMs = Number(args.timeout || 120) * 1000;
  const client = new RelayClient({ url, role: "device", token, name: "dev-client", autoReconnect: false });
  const events = [];
  const notifies = [];
  let replyText = "";
  let approvalSeen = null;
  let questionSeen = null;
  let targetSession = args.session || null;
  let idleResolve;
  let idleReached = new Promise((r) => (idleResolve = r));

  client.on("event", (name, data) => {
    events.push({ name, data, at: Date.now() });
    if (name === "approval.request") {
      approvalSeen = data;
      const outcome = mode === "approval" ? "allowed-once" : "rejected";
      console.log(`[evt] approval.request ${data.requestId} tool=${data.toolName} reason=${String(data.reason || "").slice(0, 80)}`);
      client
        .request("answerApproval", { requestId: data.requestId, outcome }, 15_000)
        .then((r) => console.log(`[resp] answerApproval -> ${JSON.stringify(r)}`))
        .catch((e) => console.error(`[err] answerApproval: ${e.message}`));
    } else if (name === "question.ask") {
      questionSeen = data;
      const q = data.questions?.[0] || {};
      const label = q.options?.[0]?.label || "";
      console.log(`[evt] question.ask ${data.requestId} q=${q.question} options=${(q.options || []).map((o) => o.label).join("/")}`);
      const answers = mode === "question" && label ? [{ id: q.id, selected: [label] }] : [];
      const call =
        mode === "question" && answers.length
          ? client.request("answerQuestion", { requestId: data.requestId, answers }, 15_000)
          : client.request("cancelQuestion", { requestId: data.requestId }, 15_000);
      call
        .then((r) => console.log(`[resp] 提问处理 -> ${JSON.stringify(r)}`))
        .catch((e) => console.error(`[err] 提问处理: ${e.message}`));
    } else if (name === "notify") {
      notifies.push(data);
      console.log(`[notify] ${data.kind} | ${data.title} | ${data.body}`);
    } else if (name === "session.event") {
      if (targetSession && data.sessionId !== targetSession) return;
      const ev = data.event || {};
      if (ev.type === "assistant/message") {
        const text = extractAssistantText(ev);
        if (text) replyText += (replyText ? "\n" : "") + text;
        console.log(`[evt] assistant/message (${text.length}字)`);
      } else if (ev.type === "tool/call") {
        console.log(`[evt] tool/call ${ev.data?.name}`);
      } else if (ev.type === "tool/result") {
        console.log(`[evt] tool/result ${String(ev.data?.message?.content || "").slice(0, 100).replace(/\s+/g, " ")}`);
      } else if (ev.type === "turn/end") {
        console.log(`[evt] turn/end ${JSON.stringify(ev.data?.reason)}`);
      }
    } else if (name === "session.status") {
      if (targetSession && data.sessionId !== targetSession) return;
      console.log(`[evt] session.status ${data.sessionId} -> ${data.status}`);
      if (data.status === "idle") idleResolve(true);
    } else if (name === "approval.resolved" || name === "question.resolved" || name === "question.cancelled") {
      console.log(`[evt] ${name} ${JSON.stringify(data)}`);
    }
  });

  await client.connect();
  const hello = await client.request("hello", {});
  console.log(`[hello] bridge=${hello.bridgeVersion} runtime=${hello.runtime} workspace=${hello.workspace} host=${hello.hostname}`);
  const list = await client.request("listSessions", {});
  console.log(`[listSessions] 共 ${list.sessions.length} 个会话，最近：${list.sessions[0]?.title} (${list.sessions[0]?.sessionId})`);
  // 验证“看电脑端同一条历史会话”
  const histId = list.sessions[0]?.sessionId;
  if (histId) {
    const tr = await client.request("getTranscript", { sessionId: histId });
    const counts = {};
    for (const it of tr.transcript.items) counts[it.kind] = (counts[it.kind] || 0) + 1;
    console.log(`[getTranscript] ${histId} 「${tr.transcript.title}」 条目 ${tr.transcript.items.length} ${JSON.stringify(counts)}`);
  }

  let blocks;
  if (mode === "echo") {
    blocks = [{ type: "text", text: args.prompt || "这是一次手机遥控链路自检，请只回复四个字：链路就绪" }];
  } else if (mode === "image") {
    blocks = [
      { type: "image", data: RED_DOT_PNG, mimeType: "image/png", name: "red.png" },
      { type: "text", text: args.prompt || "这张图片是什么颜色？只回答一个颜色词。" },
    ];
  } else if (mode === "approval") {
    blocks = [
      {
        type: "text",
        text:
          args.prompt ||
          "请用终端工具运行命令 Write-Output approval-ok-9527（如果只有 bash 就用 echo approval-ok-9527），拿到输出后原样告诉我。",
      },
    ];
  } else if (mode === "question") {
    blocks = [
      {
        type: "text",
        text:
          args.prompt ||
          "请调用 ask_user_question 工具问我一个单选题：你更喜欢苹果还是香蕉？选项给“苹果”和“香蕉”两个。等我回答后，只复述我选的选项。",
      },
    ];
  } else {
    throw new Error(`未知 mode: ${mode}`);
  }

  const pending = await client.request("getPending", {});
  console.log(`[getPending] runtime=${pending.runtime} approvals=${pending.approvals.length} questions=${pending.questions.length}`);
  const r = await client.request("sendPrompt", { sessionId: args.session || undefined, contentBlocks: blocks }, 30_000);
  targetSession = r.sessionId;
  console.log(`[sendPrompt] session=${targetSession} kind=${r.kind}`);
  const started = Date.now();
  const ok = await Promise.race([idleReached, new Promise((res) => setTimeout(() => res(false), timeoutMs))]);
  const elapsed = Date.now() - started;
  console.log(`[done] idle=${ok} 用时=${elapsed}ms`);
  console.log(`[reply] ${replyText.slice(0, 600)}`);
  const turnDone = notifies.find((n) => n.kind === "turn_done" && n.sessionId === targetSession);
  console.log(`[summary] ${JSON.stringify({ mode, sessionId: targetSession, idle: ok, notifyKinds: notifies.map((n) => n.kind), approval: approvalSeen ? approvalSeen.toolName : null, question: questionSeen ? questionSeen.questions?.[0]?.question : null, replyLen: replyText.length, turnDoneNotify: Boolean(turnDone) })}`);
  client.close();
  if (!ok) process.exit(4);
}

async function cmdWatch(args) {
  const token = args.token;
  if (!token) throw new Error("缺少 --token");
  const client = new RelayClient({ url: args.url || DEFAULT_URL, role: "device", token, name: "dev-watch" });
  client.on("event", (name, data) => console.log(`[evt] ${name} ${JSON.stringify(data).slice(0, 500)}`));
  client.on("connected", () => console.log("[watch] 已连接"));
  client.on("disconnected", () => console.log("[watch] 已断开，等待重连"));
  await client.connect();
  console.log("[watch] 监听中，Ctrl+C 退出");
  await new Promise(() => {});
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._.shift();
if (cmd === "pair") await cmdPair({ ...args, _: args._ });
else if (cmd === "e2e") await cmdE2e(args);
else if (cmd === "watch") await cmdWatch(args);
else {
  console.log("用法: node dev-client.mjs <pair|e2e|watch> ...");
  process.exit(2);
}