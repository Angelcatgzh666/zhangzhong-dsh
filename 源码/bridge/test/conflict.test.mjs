// 通道冲突防护：桥收到 close 4002（被另一台桥替换）后应停止自动重连，避免两台电脑互踢。
import test from "node:test";
import assert from "node:assert/strict";
import { RelayClient } from "../src/transport.mjs";

class FakeWebSocket extends EventTarget {
  constructor(_url) {
    super();
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  send(data) {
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
  close() {}
}

test("RelayClient：close 4002 触发 replaced 并停止自动重连", async () => {
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  try {
    const c = new RelayClient({
      url: "ws://127.0.0.1:1/ws",
      role: "bridge",
      token: "t",
      autoReconnect: true,
    });
    let replaced = 0;
    c.on("replaced", () => replaced++);
    await c.connect();
    assert.equal(c.authed, true);
    let reconnectCalls = 0;
    c._scheduleReconnect = () => {
      reconnectCalls++;
    };

    const ev = new Event("close");
    Object.defineProperty(ev, "code", { value: 4002 });
    c.ws.dispatchEvent(ev);

    assert.equal(replaced, 1);
    assert.equal(c._fatal, true);
    assert.equal(reconnectCalls, 0);
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});