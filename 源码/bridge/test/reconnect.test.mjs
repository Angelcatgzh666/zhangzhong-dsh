// 连接超时后的自动重连回归：Node 内置 WebSocket 在 CONNECTING 阶段被 close() 后可能不触发 close 事件，
// 传输层必须自己兜底调度重连，同时忽略旧连接迟到的事件，避免把已恢复的新连接打掉。
import test from "node:test";
import assert from "node:assert/strict";
import { RelayClient } from "../src/transport.mjs";

class ManualWebSocket extends EventTarget {
  static instances = [];
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    ManualWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(data);
    let msg = {};
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.type === "auth") {
      const ev = new MessageEvent("message", { data: JSON.stringify({ type: "auth.ok" }) });
      queueMicrotask(() => this.dispatchEvent(ev));
    }
  }
  close() {
    // 刻意不派发 close 事件，复现 Node 内置 WebSocket 在连接阶段 close 后无 close 回调的行为
  }
}

test("RelayClient：连接超时且无 close 事件时仍自动重连，旧连接迟到事件不影响新连接", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const originalWebSocket = globalThis.WebSocket;
  ManualWebSocket.instances = [];
  globalThis.WebSocket = ManualWebSocket;
  try {
    const client = new RelayClient({
      url: "ws://127.0.0.1:1/ws",
      role: "bridge",
      token: "t",
      autoReconnect: true,
    });
    const first = client.connect();
    const rejection = assert.rejects(first, /连接中转超时/);
    t.mock.timers.tick(15_000);
    await rejection;

    assert.equal(ManualWebSocket.instances.length, 1);
    assert.equal(client.isConnected(), false);
    assert.notEqual(client._reconnectTimer, null);

    // 退避 1s 后应创建第二个 WebSocket
    t.mock.timers.tick(1_000);
    assert.equal(ManualWebSocket.instances.length, 2);
    const [ws1, ws2] = ManualWebSocket.instances;

    ws2.dispatchEvent(new Event("open"));
    assert.equal(ws2.sent.length, 1);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(client.authed, true);
    assert.equal(client.isConnected(), true);
    assert.equal(client._reconnectTimer, null);

    // 旧连接此时才派发 close：不得清掉新连接的 authed，也不得再调度重连
    ws1.dispatchEvent(new Event("close"));
    assert.equal(client.authed, true);
    assert.equal(client.ws, ws2);
    assert.equal(client._reconnectTimer, null);

    client.close();
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});