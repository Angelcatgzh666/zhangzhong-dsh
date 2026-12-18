#!/usr/bin/env python3
"""掌中DSH Relay 本地安全压测 + 性能压测（不接触真实服务器/真实会话）。

用法：
  python audit_relay.py [--relay 路径到 relay.py]
输出 JSON 报告到 stdout；每个用例打印 PASS/FAIL 与可复现数据。
"""
import argparse
import base64
import hashlib
import http.client
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time

TOKEN = "audit-bridge-token-" + base64.urlsafe_b64encode(os.urandom(12)).decode().rstrip("=")
API = "/api/dsh-relay/v1"


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class WS:
    def __init__(self, port, headers=None, path=API + "/ws"):
        self.s = socket.create_connection(("127.0.0.1", port), timeout=5)
        key = base64.b64encode(os.urandom(16)).decode()
        lines = [
            f"GET {path} HTTP/1.1",
            f"Host: 127.0.0.1:{port}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {key}",
            "Sec-WebSocket-Version: 13",
        ]
        for k, v in (headers or {}).items():
            lines.append(f"{k}: {v}")
        self.s.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.s.recv(4096)
            if not chunk:
                break
            buf += chunk
        self.status = int(buf.split(b" ")[1]) if buf.startswith(b"HTTP/") else 0
        self.buf = buf.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in buf else b""

    def send(self, text):
        data = text.encode()
        mask = os.urandom(4)
        hdr = bytearray([0x81])
        n = len(data)
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr += struct.pack(">H", n)
        else:
            hdr.append(0x80 | 127)
            hdr += struct.pack(">Q", n)
        hdr += mask
        self.s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _read_exact(self, n):
        out = self.buf[:n]
        self.buf = self.buf[n:]
        while len(out) < n:
            chunk = self.s.recv(n - len(out))
            if not chunk:
                raise EOFError("closed")
            out += chunk
        return out

    def recv(self, timeout=3):
        self.s.settimeout(timeout)
        while True:
            b1, b2 = self._read_exact(2)
            op = b1 & 0x0F
            ln = b2 & 0x7F
            if ln == 126:
                ln = struct.unpack(">H", self._read_exact(2))[0]
            elif ln == 127:
                ln = struct.unpack(">Q", self._read_exact(8))[0]
            masked = b2 & 0x80
            mask = self._read_exact(4) if masked else None
            payload = self._read_exact(ln)
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if op == 9:  # ping -> pong
                self.s.sendall(bytes([0x8A, 0x80]) + os.urandom(4))
                continue
            if op == 1:
                return json.loads(payload.decode())

    def close(self):
        try:
            self.s.close()
        except Exception:
            pass


def http_req(port, method, path, body=None, headers=None, timeout=5):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    h = {"Content-Type": "application/json"}
    h.update(headers or {})
    c.request(method, path, body=body, headers=h)
    r = c.getresponse()
    data = r.read()
    c.close()
    try:
        return r.status, json.loads(data.decode())
    except Exception:
        return r.status, data.decode(errors="replace")


def ws_auth(port, role, token=TOKEN):
    w = WS(port)
    assert w.status == 101, f"handshake {w.status}"
    w.send(json.dumps({"type": "auth", "role": role, "token": token}))
    a = w.recv()
    assert a.get("type") == "auth.ok", a
    return w


def ws_auth_key(port, role, token, public_key, name="audit-pc", channel=""):
    w = WS(port)
    msg = {"type": "auth", "role": role, "token": token, "name": name, "publicKey": public_key}
    if channel:
        msg["channel"] = channel
    w.send(json.dumps(msg))
    a = w.recv()
    assert a.get("type") == "auth.ok", a
    return w, a


def ws_auth_bridge_channel(port, role, token, channel, name="audit-pc"):
    w = WS(port)
    w.send(json.dumps({"type": "auth", "role": role, "token": token, "name": name, "channel": channel}))
    a = w.recv()
    assert a.get("type") == "auth.ok", a
    return w, a


def drain_ws(w, timeout=0.25):
    out = []
    while True:
        try:
            out.append(w.recv(timeout=timeout))
        except Exception:
            return out


def rss_mb(pid):
    try:
        import ctypes
        from ctypes import wintypes
        class PMC(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
                        ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                        ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t)]
        c = PMC()
        c.cb = ctypes.sizeof(PMC)
        h = ctypes.windll.kernel32.OpenProcess(0x1000 | 0x0400, False, pid)
        ctypes.windll.psapi.GetProcessMemoryInfo(h, ctypes.byref(c), c.cb)
        ctypes.windll.kernel32.CloseHandle(h)
        return round(c.WorkingSetSize / 1048576.0, 1), round(c.PeakWorkingSetSize / 1048576.0, 1)
    except Exception:
        return None, None


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--relay", default=os.path.join(here, "relay.py"))
    args = ap.parse_args()
    port = free_port()
    data_dir = tempfile.mkdtemp(prefix="dsh-relay-audit-")
    env = os.environ.copy()
    env["DSH_RELAY_BRIDGE_TOKEN"] = TOKEN
    proc = subprocess.Popen([sys.executable, args.relay, "--host", "127.0.0.1", "--port", str(port), "--data-dir", data_dir],
                            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    results = []

    def record(name, ok, detail):
        results.append({"case": name, "pass": bool(ok), "detail": detail})
        print(("PASS " if ok else "FAIL ") + name + " :: " + str(detail))

    try:
        for _ in range(100):
            try:
                st, _ = http_req(port, "GET", API + "/health")
                if st == 200:
                    break
            except Exception:
                time.sleep(0.05)
        else:
            raise RuntimeError("relay did not start")

        # 1. health minimal
        st, body = http_req(port, "GET", API + "/health")
        record("P7-5 health minimal", st == 200 and body == {"ok": True}, f"status={st} body={body}")

        # 2. status auth
        st1, b1 = http_req(port, "GET", API + "/status")
        st2, b2 = http_req(port, "GET", API + "/status", headers={"Authorization": "Bearer " + TOKEN})
        record("status requires bridge token", st1 == 401 and st2 == 200 and b2.get("version") == "0.6.0",
               f"noauth={st1} auth={st2} version={b2.get('version')}")

        # 3. WS Origin rejection
        w = WS(port, {"Origin": "https://evil.example"})
        record("P7-6 evil Origin rejected", w.status == 403, f"status={w.status}")
        w.close()
        w = WS(port, {"Origin": "https://app.example"})
        w.close()
        record("P7-6 whitelist disabled rejects all browser origins", w.status == 403, f"status={w.status}")

        # 4. per-IP conn cap = 8
        conns = []
        for i in range(8):
            w = ws_auth(port, "bridge-ctl")
            conns.append(w)
        w9 = WS(port)
        record("P7-6 per-IP WS conn cap=8", w9.status == 429, f"9th handshake status={w9.status}")
        w9.close()
        for c in conns:
            c.close()
        time.sleep(0.2)

        # 5. pair register TTL clamp + 8-digit success + one-time（先测成功路径，避免后面限速桶耗尽）
        ctl = ws_auth(port, "bridge-ctl")
        ttl = 1800  # 企图注册超长 TTL，relay 应收敛到 300
        ctl.send(json.dumps({"type": "ctrl", "op": "pair.register", "codeHash": "a" * 64, "expiresInSec": ttl}))
        ack = ctl.recv()
        exp_ms = int(ack.get("expiresAt", 0)) - int(time.time() * 1000)
        record("P7-7 TTL clamp <=300s", ack.get("op") == "pair.registered" and exp_ms <= 305000,
               f"requested={ttl}s granted≈{round(exp_ms / 1000)}s")
        ctl.close()

        code = "12345678"
        ch = hashlib.sha256(code.encode()).hexdigest()
        ctl = ws_auth(port, "bridge-ctl")
        ctl.send(json.dumps({"type": "ctrl", "op": "pair.register", "codeHash": ch, "expiresInSec": 30}))
        ctl.recv()
        st, b = http_req(port, "POST", API + "/pair", json.dumps({"code": code, "deviceName": "audit-phone"}).encode(),
                         headers={"X-Real-IP": "203.0.113.9"})
        ok_pair = st == 200 and b.get("deviceToken")
        st2, b2 = http_req(port, "POST", API + "/pair", json.dumps({"code": code, "deviceName": "audit-phone"}).encode(),
                           headers={"X-Real-IP": "203.0.113.9"})
        record("P7-7 8-digit pair works once", bool(ok_pair) and st2 == 410, f"first={st} second={st2}")
        ctl.close()

        # 5a. P9-3 E2E: 公钥登记、pair 下发桥公钥、密文转发与离线密文队列
        pub_bridge = base64.b64encode(b"\x30\x01" + b"\x00" * 88).decode()
        pub_phone = base64.b64encode(b"\x30\x02" + b"\x01" * 88).decode()
        code_e2e = "23456789"
        ctl_e2e, aok_ctl = ws_auth_key(port, "bridge-ctl", TOKEN, pub_bridge, "e2e-pc")
        ctl_e2e.send(json.dumps({"type": "ctrl", "op": "pair.register",
                                 "codeHash": hashlib.sha256(code_e2e.encode()).hexdigest(), "expiresInSec": 30}))
        ctl_e2e.recv()
        st_e, b_e = http_req(port, "POST", API + "/pair",
                             json.dumps({"code": code_e2e, "deviceName": "e2e-phone", "devicePublicKey": pub_phone}).encode(),
                             headers={"X-Real-IP": "203.0.113.10"})
        record("P9-3 pair returns E2E public keys",
               st_e == 200 and b_e.get("bridgePublicKey") == pub_bridge and b_e.get("devicePublicKey") is None
               and b_e.get("bridgeName") == "e2e-pc",
               f"status={st_e} e2e={b_e.get('e2e')} bridgeName={b_e.get('bridgeName')}")
        ctl_e2e.close()
        dev_e, aok_dev = ws_auth_key(port, "device", b_e.get("deviceToken", ""), pub_phone, "e2e-phone")
        record("P9-3 device auth gets bridge peer key",
               aok_dev.get("e2e") is True and aok_dev.get("peerPublicKey") == pub_bridge,
               f"e2e={aok_dev.get('e2e')} peer={bool(aok_dev.get('peerPublicKey'))}")
        dev_e.close()
        time.sleep(0.2)

        # 无公钥的旧客户端不能降级接入已登记公钥的设备
        w_legacy = WS(port)
        w_legacy.send(json.dumps({"type": "auth", "role": "device", "token": b_e.get("deviceToken", ""), "name": "legacy"}))
        legacy_err = w_legacy.recv()
        w_legacy.close()
        record("P9-3 device downgrade without key rejected",
               legacy_err.get("type") == "auth.error" and legacy_err.get("code") == "KEY_REQUIRED",
               f"reply={legacy_err.get('code') or legacy_err.get('type')}")

        br_e, aok_br = ws_auth_key(port, "bridge", TOKEN, pub_bridge, "e2e-pc")
        box_secret = "BOX-" + "A" * 92
        br_e.send(json.dumps({"type": "enc", "queueable": True, "box": box_secret}))
        time.sleep(0.3)
        st_e2, _ = http_req(port, "GET", API + "/status", headers={"Authorization": "Bearer " + TOKEN})
        _, b_e2 = http_req(port, "GET", API + "/status", headers={"Authorization": "Bearer " + TOKEN})
        record("P9-3 relay queues only ciphertext when device offline",
               b_e2.get("e2eBridgeKey") is True and b_e2.get("e2eDeviceKey") is True and b_e2.get("queued", 0) >= 1,
               f"status={st_e2} queued={b_e2.get('queued')}")
        dev_e2, aok_dev2 = ws_auth_key(port, "device", b_e.get("deviceToken", ""), pub_phone, "e2e-phone")
        queued = dev_e2.recv()
        if queued.get("type") == "presence":
            queued = dev_e2.recv()
        record("P9-3 offline ciphertext delivered on reconnect",
               queued.get("type") == "enc" and queued.get("box") == box_secret,
               f"type={queued.get('type')} same_box={queued.get('box') == box_secret}")
        dev_e2.close()
        br_e.close()
        time.sleep(0.3)

        # 5a2. 多通道：两台电脑不同 channelId 同时在线，互不驱逐；请求/队列/解绑按通道隔离
        ch_a, ch_b = "pc-alpha", "pc-beta"
        code_a, code_b = "34567890", "45678901"
        w_bad = WS(port)
        w_bad.send(json.dumps({"type": "auth", "role": "bridge", "token": TOKEN, "channel": "bad channel!"}))
        bad_ack = w_bad.recv()
        w_bad.close()
        record("multi-channel rejects bad channel id",
               bad_ack.get("type") == "auth.error" and bad_ack.get("code") == "BAD_CHANNEL",
               f"reply={bad_ack.get('code') or bad_ack.get('type')}")
        br_a, aok_br_a = ws_auth_bridge_channel(port, "bridge", TOKEN, ch_a, "PC-ALPHA")
        br_b, aok_br_b = ws_auth_bridge_channel(port, "bridge", TOKEN, ch_b, "PC-BETA")
        ctl_a, _ = ws_auth_key(port, "bridge-ctl", TOKEN, pub_bridge, "PC-ALPHA", channel=ch_a)
        ctl_b, _ = ws_auth_key(port, "bridge-ctl", TOKEN, pub_bridge, "PC-BETA", channel=ch_b)
        ctl_a.send(json.dumps({"type": "ctrl", "op": "pair.register",
                               "codeHash": hashlib.sha256(code_a.encode()).hexdigest(), "expiresInSec": 30}))
        ctl_a.recv()
        ctl_b.send(json.dumps({"type": "ctrl", "op": "pair.register",
                               "codeHash": hashlib.sha256(code_b.encode()).hexdigest(), "expiresInSec": 30}))
        ctl_b.recv()
        st_a, b_a = http_req(port, "POST", API + "/pair",
                             json.dumps({"code": code_a, "deviceName": "phone-alpha", "devicePublicKey": pub_phone}).encode(),
                             headers={"X-Real-IP": "203.0.113.11"})
        st_b, b_b = http_req(port, "POST", API + "/pair",
                             json.dumps({"code": code_b, "deviceName": "phone-beta", "devicePublicKey": pub_phone}).encode(),
                             headers={"X-Real-IP": "203.0.113.12"})
        ctl_a.close()
        ctl_b.close()
        record("multi-channel pair routes by code to isolated channels",
               st_a == 200 and st_b == 200 and b_a.get("channelId") == ch_a and b_b.get("channelId") == ch_b
               and bool(b_a.get("deviceToken")) and bool(b_b.get("deviceToken"))
               and b_a.get("deviceToken") != b_b.get("deviceToken")
               and b_a.get("bridgeName") == "PC-ALPHA" and b_b.get("bridgeName") == "PC-BETA",
               f"a={st_a}/{b_a.get('channelId')}/{b_a.get('bridgeName')} b={st_b}/{b_b.get('channelId')}/{b_b.get('bridgeName')}")
        dev_a, aok_dev_a = ws_auth_key(port, "device", b_a.get("deviceToken", ""), pub_phone, "phone-alpha")
        dev_b, aok_dev_b = ws_auth_key(port, "device", b_b.get("deviceToken", ""), pub_phone, "phone-beta")
        record("multi-channel device auth keeps channel identity",
               aok_dev_a.get("channel") == ch_a and aok_dev_b.get("channel") == ch_b
               and aok_dev_a.get("peerPublicKey") == pub_bridge and aok_dev_b.get("peerPublicKey") == pub_bridge,
               f"a={aok_dev_a.get('channel')} b={aok_dev_b.get('channel')}")
        drain_ws(br_a)
        drain_ws(br_b)
        dev_a.send(json.dumps({"type": "req", "id": "req-a", "action": "ping"}))
        dev_b.send(json.dumps({"type": "req", "id": "req-b", "action": "ping"}))
        got_a = br_a.recv().get("id")
        got_b = br_b.recv().get("id")
        leaked_other = drain_ws(br_a, 0.15)
        record("multi-channel requests do not cross",
               got_a == "req-a" and got_b == "req-b" and not any(m.get("id") == "req-b" for m in leaked_other),
               f"bridgeA_got={got_a} bridgeB_got={got_b} bridgeA_extra={leaked_other}")
        st_sa, s_a = http_req(port, "GET", API + "/status?channel=" + ch_a, headers={"Authorization": "Bearer " + TOKEN})
        st_sb, s_b = http_req(port, "GET", API + "/status?channel=" + ch_b, headers={"Authorization": "Bearer " + TOKEN})
        record("multi-channel status is isolated",
               st_sa == 200 and st_sb == 200 and s_a.get("channelId") == ch_a and s_b.get("channelId") == ch_b
               and s_a.get("bridgeOnline") is True and s_b.get("bridgeOnline") is True
               and s_a.get("deviceOnline") is True and s_b.get("deviceOnline") is True
               and s_a.get("queued") == 0 and s_b.get("queued") == 0,
               f"a={s_a.get('bridgeOnline')}/{s_a.get('deviceOnline')}/{s_a.get('queued')} b={s_b.get('bridgeOnline')}/{s_b.get('deviceOnline')}/{s_b.get('queued')}")
        dev_a.close()
        time.sleep(0.2)
        br_a.send(json.dumps({"type": "enc", "queueable": True, "box": "BOX-ALPHA-" + "A" * 86}))
        time.sleep(0.2)
        _, s_a2 = http_req(port, "GET", API + "/status?channel=" + ch_a, headers={"Authorization": "Bearer " + TOKEN})
        _, s_b2 = http_req(port, "GET", API + "/status?channel=" + ch_b, headers={"Authorization": "Bearer " + TOKEN})
        record("multi-channel offline queue stays in its own channel",
               s_a2.get("queued") == 1 and s_b2.get("queued") == 0,
               f"alpha_queued={s_a2.get('queued')} beta_queued={s_b2.get('queued')}")
        st_u, b_u = http_req(port, "POST", API + "/unpair",
                             headers={"Authorization": "Bearer " + TOKEN, "X-DSH-Channel": ch_b})
        _, s_a3 = http_req(port, "GET", API + "/status?channel=" + ch_a, headers={"Authorization": "Bearer " + TOKEN})
        _, s_b3 = http_req(port, "GET", API + "/status?channel=" + ch_b, headers={"Authorization": "Bearer " + TOKEN})
        record("multi-channel unpair only revokes target channel",
               st_u == 200 and s_a3.get("devicePaired") is True and s_b3.get("devicePaired") is False,
               f"unpair={st_u} alpha_paired={s_a3.get('devicePaired')} beta_paired={s_b3.get('devicePaired')}")
        dev_b.close()
        br_a.close()
        br_b.close()
        time.sleep(0.2)

        # 5b. P10-3 trusted proxy CIDR: only trust forwarding headers from configured proxies
        import importlib.util
        spec = importlib.util.spec_from_file_location("relay_mod", args.relay)
        relay_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(relay_mod)
        nets = relay_mod.parse_trusted_proxies("127.0.0.0/8,::1/128,172.16.0.0/12")
        hdr = {"x-real-ip": "203.0.113.77", "x-forwarded-for": "198.51.100.1, 203.0.113.77"}
        ip_trusted = relay_mod.resolve_client_ip("172.18.0.5", hdr, nets)
        ip_untrusted = relay_mod.resolve_client_ip("198.51.100.9", hdr, nets)
        ip_loop = relay_mod.resolve_client_ip("127.0.0.1", {"x-forwarded-for": "198.51.100.1, 203.0.113.88"}, nets)
        ip_bad = relay_mod.resolve_client_ip("198.51.100.9", {"x-real-ip": "not an ip"}, nets)
        record("P10-3 trusted proxy CIDR parsing",
               ip_trusted == "203.0.113.77" and ip_untrusted == "198.51.100.9" and ip_loop == "203.0.113.88" and ip_bad == "198.51.100.9",
               f"trusted={ip_trusted} untrusted={ip_untrusted} loopback_xff={ip_loop} spoof_rejected={ip_bad}")

        # 5c. 旧单通道 state.json 自动迁移到默认通道，旧设备令牌与密文队列保留
        legacy_dir = tempfile.mkdtemp(prefix="dsh-relay-legacy-")
        try:
            legacy_payload = {
                "device": {"tokenHash": "a" * 64, "name": "old-phone", "pairedAt": 1, "publicKey": pub_phone},
                "pair": None,
                "queue": [{"ts": int(time.time() * 1000), "env": {"type": "enc", "queueable": True, "box": "LEGACY-" + "C" * 80}}],
            }
            with open(os.path.join(legacy_dir, "state.json"), "w", encoding="utf-8") as fh:
                json.dump(legacy_payload, fh)
            st_mig = relay_mod.RelayState(legacy_dir, TOKEN)
            with open(os.path.join(legacy_dir, "state.json"), encoding="utf-8") as fh:
                saved_mig = json.load(fh)
            record("multi-channel legacy state.json migrates to default channel",
                   "" in st_mig.channels and st_mig.channels[""]["device"]["name"] == "old-phone"
                   and len(st_mig.channels[""]["queue"]) == 1 and saved_mig.get("version") == 2
                   and "" in (saved_mig.get("channels") or {}),
                   f"saved_version={saved_mig.get('version')} channels={list((saved_mig.get('channels') or {}).keys())}")
        finally:
            shutil.rmtree(legacy_dir, ignore_errors=True)

        # 6. pair rate limit: per real IP via X-Real-IP
        bad = json.dumps({"code": "00000000", "deviceName": "audit"}).encode()
        codes_a = []
        for _ in range(11):
            st, _ = http_req(port, "POST", API + "/pair", body=bad, headers={"X-Real-IP": "203.0.113.7"})
            codes_a.append(st)
        st_b, _ = http_req(port, "POST", API + "/pair", body=bad, headers={"X-Real-IP": "203.0.113.8"})
        record("P7-1 per-IP pair rate limit 10/min + isolation",
               codes_a[:10] == [410] * 10 and codes_a[10] == 429 and st_b == 410,
               f"ipA={codes_a} ipB={st_b}")

        # 7. global bucket: 60/min across distinct IPs
        global_codes = []
        for i in range(60):
            st, _ = http_req(port, "POST", API + "/pair", body=bad, headers={"X-Real-IP": f"198.51.100.{i + 1}"})
            global_codes.append(st)
        record("P7-1 global pair bucket 60/min", 429 in global_codes,
               f"429_at={global_codes.index(429) + 1 if 429 in global_codes else None} of 60 new IPs")

        # 8. queue sanitize: bridge notify while device offline
        br = ws_auth(port, "bridge")
        secret = "TOP-SECRET-TITLE-9F3A"
        br.send(json.dumps({"type": "evt", "event": "notify",
                            "data": {"kind": "turn_done", "sessionId": "session-audit", "title": secret,
                                     "body": "secret-body-" + secret, "ts": int(time.time() * 1000)}}))
        time.sleep(0.4)
        state_raw = ""
        for _ in range(20):
            try:
                state_raw = open(os.path.join(data_dir, "state.json"), encoding="utf-8").read()
                if "queue" in state_raw:
                    break
            except Exception:
                pass
            time.sleep(0.1)
        leaked = secret in state_raw or ("secret-body" in state_raw)
        record("P7-2 offline queue has no plaintext title/body", not leaked,
               f"state_bytes={len(state_raw)} leaked={leaked} queue_snippet={state_raw[state_raw.find('queue'):state_raw.find('queue') + 220] if 'queue' in state_raw else ''}")
        br.close()

        # 9. performance: HTTP /health latency & concurrency
        lat = []
        for _ in range(300):
            t0 = time.perf_counter()
            http_req(port, "GET", API + "/health")
            lat.append((time.perf_counter() - t0) * 1000)
        lat.sort()
        p50, p95, p99 = lat[150], lat[int(len(lat) * 0.95)], lat[int(len(lat) * 0.99)]

        conc_lat = []
        lock = threading.Lock()
        errs = []

        def worker():
            local = []
            for _ in range(100):
                t0 = time.perf_counter()
                try:
                    st, _ = http_req(port, "GET", API + "/health")
                    if st != 200:
                        raise RuntimeError(str(st))
                except Exception as e:
                    errs.append(str(e))
                local.append((time.perf_counter() - t0) * 1000)
            with lock:
                conc_lat.extend(local)

        t0 = time.perf_counter()
        threads = [threading.Thread(target=worker) for _ in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        elapsed = time.perf_counter() - t0
        conc_lat.sort()
        rss, peak = rss_mb(proc.pid)
        perf = {
            "seq_300_health_ms": {"p50": round(p50, 2), "p95": round(p95, 2), "p99": round(p99, 2)},
            "concurrent_10x100": {"total": len(conc_lat), "errors": len(errs), "seconds": round(elapsed, 2),
                                  "rps": round(len(conc_lat) / elapsed, 1),
                                  "p50_ms": round(conc_lat[len(conc_lat) // 2], 2),
                                  "p95_ms": round(conc_lat[int(len(conc_lat) * 0.95)], 2),
                                  "p99_ms": round(conc_lat[int(len(conc_lat) * 0.99)], 2)},
            "relay_rss_mb": rss, "relay_peak_rss_mb": peak,
        }
        record("perf HTTP 1000 req 10 concurrent no errors", len(errs) == 0 and len(conc_lat) == 1000,
               json.dumps(perf, ensure_ascii=False))

        # 10. WS ping latency (50 sequential)
        w = ws_auth(port, "bridge-ctl")
        pl = []
        for _ in range(50):
            t0 = time.perf_counter()
            w.send(json.dumps({"type": "ping"}))
            pong = w.recv()
            assert pong.get("type") == "pong"
            pl.append((time.perf_counter() - t0) * 1000)
        w.close()
        pl.sort()
        record("perf WS ping 50", True,
               f"p50={round(pl[25], 2)}ms p95={round(pl[47], 2)}ms p99={round(pl[49], 2)}ms")

        # 11. oversized HTTP body rejected
        st, b = http_req(port, "POST", API + "/pair", body=b"x" * (65 * 1024), headers={"X-Real-IP": "203.0.113.10"})
        record("HTTP body cap 64KB", st == 413, f"status={st}")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except Exception:
            proc.kill()
        shutil.rmtree(data_dir, ignore_errors=True)

    failed = [r for r in results if not r["pass"]]
    print(json.dumps({"total": len(results), "failed": len(failed), "results": results}, ensure_ascii=False, indent=2))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()