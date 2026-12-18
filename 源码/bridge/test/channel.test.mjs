// 多通道鉴权：桥/配对控制连接应携带本机 channelId；未配置时保持旧版默认通道协议。
import test from "node:test";
import assert from "node:assert/strict";
import { RelayClient } from "../src/transport.mjs";

class CaptureWebSocket extends EventTarget {
  static lastAuth = null;
  constructor(_url) {
    super();
    CaptureWebSocket.lastAuth = null;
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
      CaptureWebSocket.lastAuth = msg;
      const ev = new MessageEvent("message", { data: JSON.stringify({ type: "auth.ok", role: msg.role }) });
      queueMicrotask(() => this.dispatchEvent(ev));
    }
  }
  close() {}
}

test("RelayClient：配置 channel 时桥鉴权帧携带本机通道", async () => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = CaptureWebSocket;
  try {
    const c = new RelayClient({
      url: "ws://127.0.0.1:1/ws",
      role: "bridge",
      token: "token-1234567890abcdef",
      channel: "pc-alpha",
      name: "PC-A",
      autoReconnect: false,
    });
    await c.connect();
    assert.equal(CaptureWebSocket.lastAuth.type, "auth");
    assert.equal(CaptureWebSocket.lastAuth.role, "bridge");
    assert.equal(CaptureWebSocket.lastAuth.channel, "pc-alpha");
    assert.equal(CaptureWebSocket.lastAuth.name, "PC-A");
    c.close();
  } finally {
    globalThis.WebSocket = original;
  }
});

test("RelayClient：未配置 channel 时兼容旧版默认通道（不发 channel 字段）", async () => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = CaptureWebSocket;
  try {
    const c = new RelayClient({
      url: "ws://127.0.0.1:1/ws",
      role: "bridge-ctl",
      token: "token-1234567890abcdef",
      autoReconnect: false,
    });
    await c.connect();
    assert.equal(CaptureWebSocket.lastAuth.role, "bridge-ctl");
    assert.equal(Object.prototype.hasOwnProperty.call(CaptureWebSocket.lastAuth, "channel"), false);
    c.close();
  } finally {
    globalThis.WebSocket = original;
  }
});