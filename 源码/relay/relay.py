#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DSH 手机遥控 Relay 中转服务（Python 3.6+，仅标准库，asyncio）。

职责：
  - 鉴权：桥/桥控制连接用 bridgeToken；手机用配对后颁发的 deviceToken（只存 sha256）
  - 配对：POST /api/dsh-relay/v1/pair 校验 6 位一次性配对码（桥经 WS 注册 sha256），颁发 deviceToken
  - 转发：设备 req -> 桥；桥 res/evt -> 设备（信封 v1，原样透传，不解 DSH 语义）
  - 离线通知队列：仅暂存 evt=notify 的信封（TTL 24h，上限 200 条），设备重连后按序补发
  - 不保存任何会话正文；state.json 只存 deviceToken 哈希、配对码哈希、通知信封

启动：
  python3 relay.py --host 127.0.0.1 --port 8100 --data-dir /var/lib/dsh-relay
  bridgeToken 来源优先级：--token > 环境变量 DSH_RELAY_BRIDGE_TOKEN > <data-dir>/relay.env
"""
import argparse
import asyncio
import base64
import errno
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import struct
import sys
import time
import urllib.parse

VERSION = "0.6.0"
API_PREFIX = "/api/dsh-relay/v1"
WS_PATH = API_PREFIX + "/ws"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

MAX_WS_MESSAGE = 16 * 1024 * 1024  # 16MB（图片 base64 + 文本）
MAX_HTTP_BODY = 64 * 1024
AUTH_TIMEOUT_SEC = 15
PING_INTERVAL_SEC = 40
IDLE_TIMEOUT_SEC = 130
QUEUE_MAX = 200
QUEUE_TTL_MS = 24 * 3600 * 1000
PAIR_TTL_MIN_SEC = 30
PAIR_TTL_MAX_SEC = 300
PAIR_MAX_ATTEMPTS_PER_MIN = 10
PAIR_GLOBAL_MAX_PER_MIN = 60
PAIR_FAIL_LOCK_LIMIT = 20
PAIR_FAIL_LOCK_SEC = 600
MAX_WS_CONNS_PER_IP = 8
MAX_WS_CONNS_TOTAL = 64
PAIR_CODE_LEN = 8


def now_ms():
    return int(time.time() * 1000)


def sha256_hex(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


_CHANNEL_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def normalize_channel(raw):
    """通道标识：空串表示兼容旧版的默认通道；非空仅允许 1..64 位字母数字与 ._- 。"""
    text = str(raw or "").strip()
    if not text:
        return ""
    if not _CHANNEL_RE.match(text):
        return None
    return text


def log(msg):
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    sys.stdout.write("[%s] %s\n" % (ts, msg))
    sys.stdout.flush()


def valid_public_key(text):
    """校验 P-256 SPKI 公钥（base64 DER）：仅接受合法 base64 与 DER SEQUENCE 头。"""
    if not isinstance(text, str) or not (40 <= len(text) <= 512):
        return False
    try:
        raw = base64.b64decode(text.encode("ascii"), validate=True)
    except Exception:
        return False
    if not (40 <= len(raw) <= 512) or raw[0] != 0x30:
        return False
    return base64.b64encode(raw).decode("ascii").rstrip("=") == text.rstrip("=")


def sanitize_queue_envelope(env):
    """离线队列只保留通知类别与会话 id，不落盘标题/正文等敏感文本；密文信封仅存密文盒。"""
    if not isinstance(env, dict):
        return None
    if env.get("type") == "enc":
        box = env.get("box")
        if isinstance(box, str) and 40 <= len(box) <= MAX_WS_MESSAGE and env.get("queueable") is True:
            return {"v": 1, "type": "enc", "queueable": True, "box": box}
        return None
    data = env.get("data") if isinstance(env.get("data"), dict) else {}
    kind = str(data.get("kind") or "notify")[:32]
    session_id = data.get("sessionId")
    session_id = str(session_id)[:96] if session_id else None
    return {
        "type": "evt",
        "event": "notify",
        "data": {
            "kind": kind,
            "sessionId": session_id,
            "title": "电脑端有新通知",
            "body": "离线期间收到的通知，请打开应用查看。",
            "ts": now_ms(),
            "offlineGeneric": True,
        },
    }


def valid_ip_text(text):
    """粗略校验 IPv4/IPv6 文本，拒绝带空格/控制字符的伪造头。"""
    if not text or len(text) > 64:
        return False
    for ch in text:
        if not (ch.isdigit() or ch in ".:abcdefABCDEF"):
            return False
    return text.count(".") == 3 or ":" in text


def parse_trusted_proxies(text):
    """解析逗号分隔的受信任代理 CIDR；非法项忽略。默认只信任本机回环。"""
    nets = []
    raw = (text or "127.0.0.0/8,::1/128").split(",")
    for item in raw:
        item = item.strip()
        if not item:
            continue
        try:
            nets.append(ipaddress.ip_network(item, strict=False))
        except Exception:
            continue
    return nets or [ipaddress.ip_network("127.0.0.0/8"), ipaddress.ip_network("::1/128")]


def resolve_client_ip(peer_ip, headers, trusted_proxies=None):
    """仅当连接来自受信任代理（默认本机回环）时信任 X-Real-IP / X-Forwarded-For。"""
    nets = trusted_proxies if trusted_proxies is not None else parse_trusted_proxies(os.environ.get("DSH_RELAY_TRUSTED_PROXIES"))
    try:
        peer = ipaddress.ip_address(str(peer_ip or ""))
    except Exception:
        return peer_ip or "?"
    trusted = any(peer in net for net in nets)
    if trusted:
        real = (headers.get("x-real-ip") or "").strip()
        if valid_ip_text(real):
            return real
        xff = headers.get("x-forwarded-for") or ""
        # 从右向左取第一个合法地址（最靠近可信代理的一跳）
        for cand in reversed(xff.split(",")):
            cand = cand.strip()
            if valid_ip_text(cand):
                return cand
    return peer_ip or "?"


def read_bridge_token_from_env_file(data_dir):
    path = os.path.join(data_dir, "relay.env")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("DSH_RELAY_BRIDGE_TOKEN="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except IOError:
        pass
    return ""


class RelayState(object):
    """持久化的多通道小状态：每个通道独立保存设备绑定、配对码、离线通知队列。全部只存哈希/信封。"""

    def __init__(self, data_dir, bridge_token):
        self.data_dir = data_dir
        self.state_path = os.path.join(data_dir, "state.json")
        self.bridge_token_hash = sha256_hex(bridge_token)
        self.channels = {}
        self._ensure_dir()
        self.load()
        for channel in list(self.channels.keys()):
            self.prune_queue(channel)

    def _ensure_dir(self):
        try:
            os.makedirs(self.data_dir, mode=0o750)
        except OSError as exc:
            if exc.errno != errno.EEXIST:
                raise

    @staticmethod
    def _empty_channel():
        return {"device": None, "pair": None, "queue": []}

    @staticmethod
    def _parse_channel(raw):
        migrated = False
        device = None
        raw_device = raw.get("device")
        if isinstance(raw_device, dict) and raw_device.get("tokenHash"):
            pub = str(raw_device.get("publicKey") or "")
            device = {
                "tokenHash": str(raw_device["tokenHash"]),
                "name": str(raw_device.get("name") or "")[:60],
                "pairedAt": int(raw_device.get("pairedAt") or 0),
            }
            if valid_public_key(pub):
                device["publicKey"] = pub
        pair = None
        raw_pair = raw.get("pair")
        if isinstance(raw_pair, dict) and raw_pair.get("codeHash"):
            pair = {"codeHash": str(raw_pair["codeHash"]), "expiresAt": int(raw_pair.get("expiresAt") or 0)}
            if valid_public_key(str(raw_pair.get("bridgePublicKey") or "")):
                pair["bridgePublicKey"] = str(raw_pair["bridgePublicKey"])
        queue = []
        raw_queue = raw.get("queue")
        if isinstance(raw_queue, list):
            for item in raw_queue:
                if isinstance(item, dict) and isinstance(item.get("env"), dict):
                    env = item["env"]
                    safe = sanitize_queue_envelope(env)
                    if safe is not None:
                        # 旧版本可能把 title/body 明文写进队列；加载时强制清洗
                        old_data = env.get("data") if isinstance(env.get("data"), dict) else {}
                        if old_data.get("offlineGeneric") is not True:
                            migrated = True
                        queue.append({"ts": int(item.get("ts") or 0), "env": safe})
        return {"device": device, "pair": pair, "queue": queue}, migrated

    def load(self):
        try:
            with open(self.state_path, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
            if not isinstance(raw, dict):
                raise ValueError("state root is not object")
        except IOError:
            return
        except Exception as exc:
            log("[state] state.json 损坏，忽略: %s" % exc)
            return
        migrated = False
        if isinstance(raw.get("channels"), dict):
            for channel_key, channel_raw in raw["channels"].items():
                channel = normalize_channel(channel_key)
                if channel is None or not isinstance(channel_raw, dict):
                    continue
                parsed, changed = self._parse_channel(channel_raw)
                self.channels[channel] = parsed
                migrated = migrated or changed
        else:
            # 兼容 v0.5.x 单通道 state.json：整体迁移到默认通道 ""，旧设备令牌与队列保持可用
            parsed, changed = self._parse_channel(raw)
            if parsed["device"] or parsed["pair"] or parsed["queue"]:
                self.channels[""] = parsed
            migrated = True
        if migrated:
            self.save()

    def get_channel(self, channel):
        return self.channels.get(channel)

    def ensure_channel(self, channel):
        state = self.channels.get(channel)
        if state is None:
            state = self._empty_channel()
            self.channels[channel] = state
        return state

    def save(self):
        payload = {"version": 2, "channels": self.channels}
        tmp = "%s.tmp-%d" % (self.state_path, os.getpid())
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False)
            os.chmod(tmp, 0o600)
            os.replace(tmp, self.state_path)
        except Exception as exc:
            log("[state] 保存失败: %s" % exc)
            try:
                os.unlink(tmp)
            except OSError:
                pass

    def prune_queue(self, channel):
        state = self.channels.get(channel)
        if not state:
            return
        queue = state.get("queue") or []
        cutoff = now_ms() - QUEUE_TTL_MS
        before = len(queue)
        queue = [q for q in queue if q.get("ts", 0) >= cutoff]
        if len(queue) > QUEUE_MAX:
            queue = queue[-QUEUE_MAX:]
        if len(queue) != before:
            state["queue"] = queue
            self.save()

    def enqueue_notify(self, channel, envelope):
        self.prune_queue(channel)
        safe = sanitize_queue_envelope(envelope)
        if safe is None:
            return
        state = self.ensure_channel(channel)
        queue = state.get("queue") or []
        queue.append({"ts": now_ms(), "env": safe})
        if len(queue) > QUEUE_MAX:
            queue = queue[-QUEUE_MAX:]
        state["queue"] = queue
        self.save()

    def take_queue(self, channel):
        state = self.channels.get(channel)
        if not state:
            return []
        items = list(state.get("queue") or [])
        if items:
            state["queue"] = []
            self.save()
        return [it["env"] for it in items]


# ------------------------- WebSocket 帧编解码 -------------------------

class ProtocolError(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


def encode_frame(opcode, payload):
    header = bytearray()
    header.append(0x80 | opcode)
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header += struct.pack("!H", n)
    else:
        header.append(127)
        header += struct.pack("!Q", n)
    return bytes(header) + payload


async def read_frame(reader, max_size):
    hdr = await reader.readexactly(2)
    b1, b2 = hdr[0], hdr[1]
    fin = bool(b1 & 0x80)
    opcode = b1 & 0x0F
    masked = bool(b2 & 0x80)
    ln = b2 & 0x7F
    if ln == 126:
        ln = struct.unpack("!H", await reader.readexactly(2))[0]
    elif ln == 127:
        ln = struct.unpack("!Q", await reader.readexactly(8))[0]
    if ln > max_size:
        raise ProtocolError(1009, "message too large")
    mask = None
    if masked:
        mask = await reader.readexactly(4)
    data = await reader.readexactly(ln) if ln else b""
    if mask is not None and data:
        buf = bytearray(data)
        for i in range(len(buf)):
            buf[i] ^= mask[i & 3]
        data = bytes(buf)
    return fin, opcode, data


class WSConn(object):
    def __init__(self, relay, reader, writer, peer):
        self.relay = relay
        self.reader = reader
        self.writer = writer
        self.peer = peer or "?"
        self.role = None  # bridge | bridge-ctl | device
        self.channel = ""
        self.name = ""
        self.closed = False
        self.close_sent = False
        self.last_seen = time.monotonic()
        self.lock = asyncio.Lock()
        self._hb_task = None

    async def _write(self, data):
        if self.close_sent:
            return False
        async with self.lock:
            try:
                self.writer.write(data)
                await self.writer.drain()
                return True
            except Exception:
                self.closed = True
                return False

    async def send_text(self, text):
        return await self._write(encode_frame(0x1, text.encode("utf-8")))

    async def send_json(self, obj):
        return await self.send_text(json.dumps(obj, ensure_ascii=False))

    async def close(self, code=1000, reason=""):
        if self.close_sent:
            return
        self.close_sent = True
        self.closed = True
        payload = struct.pack("!H", code) + reason.encode("utf-8")[:120]
        try:
            async with self.lock:
                self.writer.write(encode_frame(0x8, payload))
                await self.writer.drain()
        except Exception:
            pass

    async def send_ping(self):
        return await self._write(encode_frame(0x9, b""))

    async def handle_auth(self, msg):
        if msg.get("type") != "auth":
            await self.send_json({"type": "auth.error", "code": "AUTH_REQUIRED", "message": "首帧必须鉴权"})
            await self.close(4001, "auth required")
            return
        role = msg.get("role")
        token = str(msg.get("token") or "")
        public_key = str(msg.get("publicKey") or "")
        state = self.relay.state
        if public_key and not valid_public_key(public_key):
            await self.send_json({"type": "auth.error", "code": "BAD_KEY", "message": "公钥格式不合法"})
            await self.close(4001, "bad key")
            return
        if role in ("bridge", "bridge-ctl"):
            channel = normalize_channel(msg.get("channel"))
            if channel is None:
                await self.send_json({"type": "auth.error", "code": "BAD_CHANNEL", "message": "通道标识不合法"})
                await self.close(4001, "bad channel")
                return
            if not token or not hmac.compare_digest(sha256_hex(token), state.bridge_token_hash):
                await self.send_json({"type": "auth.error", "code": "BAD_TOKEN", "message": "bridgeToken 无效"})
                await self.close(4001, "bad token")
                return
            rt = self.relay.runtime(channel)
            if public_key:
                rt.bridgePublicKey = public_key
            self.role = role
            self.channel = channel
            self.name = str(msg.get("name") or "")[:60]
            if role == "bridge" or (role == "bridge-ctl" and not rt.bridgeName):
                rt.bridgeName = self.name
            ch_state = state.get_channel(channel)
            peer_key = ch_state["device"].get("publicKey") if ch_state and ch_state.get("device") else None
            ok_msg = {
                "type": "auth.ok",
                "role": role,
                "channel": channel,
                "bridgeOnline": rt.bridge is not None,
                "deviceOnline": rt.device is not None,
                "e2e": bool(rt.bridgePublicKey and peer_key),
            }
            if role == "bridge" and peer_key:
                ok_msg["peerPublicKey"] = peer_key
            await self.send_json(ok_msg)
            log("[auth] %s 接入 peer=%s channel=%s e2e=%s" % (role, self.peer, channel or "-", bool(rt.bridgePublicKey)))
            if role == "bridge":
                await self.relay.attach_bridge(self)
            else:
                rt.bridge_ctl.add(self)
            return
        if role == "device":
            token_hash = sha256_hex(token) if token else ""
            channel = None
            device = None
            if token_hash:
                for ch_name, ch_state in state.channels.items():
                    cand = ch_state.get("device")
                    if isinstance(cand, dict) and cand.get("tokenHash") and hmac.compare_digest(token_hash, cand["tokenHash"]):
                        channel = ch_name
                        device = cand
                        break
            if device is None or channel is None:
                await self.send_json({"type": "auth.error", "code": "BAD_TOKEN", "message": "设备未配对或令牌无效"})
                await self.close(4001, "bad token")
                return
            rt = self.relay.runtime(channel)
            stored_key = str(device.get("publicKey") or "")
            if public_key:
                if stored_key and not hmac.compare_digest(public_key, stored_key):
                    await self.send_json({"type": "auth.error", "code": "BAD_KEY", "message": "设备公钥不匹配，请重新配对"})
                    await self.close(4001, "bad key")
                    return
                if not stored_key:
                    # 兼容旧配对升级：手机端首次携带公钥接入时补登记，并通知对应通道的桥更新
                    device["publicKey"] = public_key
                    state.save()
                    await self.relay.broadcast_ctrl(channel, {"type": "ctrl", "op": "device.key", "devicePublicKey": public_key})
            elif stored_key:
                await self.send_json({"type": "auth.error", "code": "KEY_REQUIRED", "message": "该设备已启用端到端加密，请升级手机端后重新连接"})
                await self.close(4001, "key required")
                return
            self.role = "device"
            self.channel = channel
            self.name = device.get("name") or ""
            bridge_key = rt.bridgePublicKey
            await self.send_json({
                "type": "auth.ok",
                "role": "device",
                "channel": channel,
                "bridgeOnline": rt.bridge is not None,
                "deviceName": self.name,
                "e2e": bool(public_key and bridge_key),
                "peerPublicKey": bridge_key,
            })
            log("[auth] device 接入 peer=%s channel=%s name=%s e2e=%s" % (self.peer, channel or "-", self.name, bool(public_key and bridge_key)))
            await self.relay.attach_device(self)
            return
        await self.send_json({"type": "auth.error", "code": "BAD_ROLE", "message": "未知角色"})
        await self.close(4001, "bad role")

    async def run(self):
        frag_opcode = None
        frag_buf = b""
        try:
            while not self.closed:
                try:
                    if self.role is None:
                        fin, opcode, data = await asyncio.wait_for(
                            read_frame(self.reader, MAX_WS_MESSAGE), AUTH_TIMEOUT_SEC
                        )
                    else:
                        fin, opcode, data = await read_frame(self.reader, MAX_WS_MESSAGE)
                except asyncio.TimeoutError:
                    await self.close(4008, "auth timeout")
                    break
                except ProtocolError as exc:
                    await self.close(exc.code, exc.message)
                    break
                self.last_seen = time.monotonic()
                if opcode == 0x8:
                    await self.close(1000, "")
                    break
                if opcode == 0x9:
                    await self._write(encode_frame(0xA, data))
                    continue
                if opcode == 0xA:
                    continue
                if opcode in (0x1, 0x2):
                    if not fin:
                        frag_opcode = opcode
                        frag_buf = data
                        continue
                    payload = data
                elif opcode == 0x0:
                    if frag_opcode is None:
                        continue
                    frag_buf += data
                    if len(frag_buf) > MAX_WS_MESSAGE:
                        await self.close(1009, "message too large")
                        break
                    if not fin:
                        continue
                    opcode = frag_opcode
                    payload = frag_buf
                    frag_opcode = None
                    frag_buf = b""
                else:
                    continue
                if opcode != 0x1:
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8"))
                except Exception:
                    continue
                if not isinstance(msg, dict):
                    continue
                if self.role is None:
                    await self.handle_auth(msg)
                else:
                    try:
                        await self.relay.on_message(self, msg)
                    except Exception as exc:
                        log("[relay] 处理消息异常 peer=%s: %s" % (self.peer, exc))
        except asyncio.IncompleteReadError:
            pass
        except (ConnectionError, OSError):
            pass
        except Exception as exc:
            log("[ws] 连接异常 peer=%s: %s" % (self.peer, exc))
        finally:
            await self.cleanup()

    async def heartbeat_loop(self):
        try:
            while not self.closed:
                await asyncio.sleep(PING_INTERVAL_SEC / 2.0)
                if self.closed:
                    break
                if time.monotonic() - self.last_seen > IDLE_TIMEOUT_SEC:
                    log("[ws] 心跳超时断开 peer=%s role=%s" % (self.peer, self.role))
                    await self.close(4000, "idle timeout")
                    break
                await self.send_ping()
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    async def cleanup(self):
        self.closed = True
        if self._hb_task is not None:
            self._hb_task.cancel()
        await self.relay.detach(self)
        try:
            self.writer.close()
        except Exception:
            pass
        try:
            if hasattr(self.writer, "wait_closed"):
                await self.writer.wait_closed()
        except Exception:
            pass


# ------------------------- Relay 核心 -------------------------

class ChannelRuntime(object):
    """单个通道的在线连接与桥公钥（内存态）；不同通道互不驱逐。"""

    def __init__(self, channel):
        self.channel = channel
        self.bridge = None
        self.device = None
        self.bridgePublicKey = None
        self.bridgeName = ""
        self.bridge_ctl = set()


class Relay(object):
    def __init__(self, state):
        self.state = state
        self.channels = {}  # channel -> ChannelRuntime
        self.pair_attempts = {}  # ip -> [timestamps]
        self.pair_global = []  # 全局尝试时间戳
        self.pair_failures = {}  # ip -> [失败时间戳]
        self.conns_by_ip = {}  # ip -> 活跃 WS 数
        self.conn_total = 0
        self.allowed_origins = set(
            x.strip().lower()
            for x in (os.environ.get("DSH_RELAY_ALLOWED_ORIGINS") or "").split(",")
            if x.strip()
        )
        self.trusted_proxies = parse_trusted_proxies(os.environ.get("DSH_RELAY_TRUSTED_PROXIES"))

    def runtime(self, channel, create=True):
        rt = self.channels.get(channel)
        if rt is None and create:
            rt = ChannelRuntime(channel)
            self.channels[channel] = rt
        return rt

    def acquire_conn(self, ip):
        if self.conn_total >= MAX_WS_CONNS_TOTAL:
            return False
        if self.conns_by_ip.get(ip, 0) >= MAX_WS_CONNS_PER_IP:
            return False
        self.conns_by_ip[ip] = self.conns_by_ip.get(ip, 0) + 1
        self.conn_total += 1
        return True

    def release_conn(self, ip):
        cur = self.conns_by_ip.get(ip, 0)
        if cur <= 1:
            self.conns_by_ip.pop(ip, None)
        else:
            self.conns_by_ip[ip] = cur - 1
        self.conn_total = max(0, self.conn_total - 1)

    async def attach_bridge(self, conn):
        rt = self.runtime(conn.channel)
        old = rt.bridge
        rt.bridge = conn
        if old is not None and old is not conn:
            await old.close(4002, "replaced by new bridge")
        ch_state = self.state.get_channel(conn.channel)
        has_device = bool(ch_state and ch_state.get("device"))
        await conn.send_json({"type": "presence", "online": has_device})
        if rt.device is not None and not rt.device.closed:
            await rt.device.send_json({"type": "presence", "online": True})

    async def attach_device(self, conn):
        rt = self.runtime(conn.channel)
        old = rt.device
        rt.device = conn
        if old is not None and old is not conn:
            await old.close(4002, "replaced by new device")
        # 先补发离线通知队列，再通知桥手机上线
        for env in self.state.take_queue(conn.channel):
            await conn.send_json(env)
        if rt.bridge is not None and not rt.bridge.closed:
            await rt.bridge.send_json({"type": "presence", "online": True})

    async def detach(self, conn):
        rt = self.runtime(conn.channel, create=False)
        if rt is None:
            return
        if conn is rt.bridge:
            rt.bridge = None
            log("[relay] 桥离线 role=bridge channel=%s" % (conn.channel or "-"))
            if rt.device is not None and not rt.device.closed:
                await rt.device.send_json({"type": "presence", "online": False})
        elif conn is rt.device:
            rt.device = None
            log("[relay] 设备离线 channel=%s" % (conn.channel or "-"))
            if rt.bridge is not None and not rt.bridge.closed:
                await rt.bridge.send_json({"type": "presence", "online": False})
        else:
            rt.bridge_ctl.discard(conn)

    async def register_pair(self, conn, msg):
        channel = conn.channel
        rt = self.runtime(channel)
        code_hash = str(msg.get("codeHash") or "")
        if len(code_hash) != 64 or any(c not in "0123456789abcdef" for c in code_hash):
            await conn.send_json({"type": "ctrl", "op": "pair.error", "message": "codeHash 不合法"})
            return
        try:
            ttl = int(msg.get("expiresInSec") or 300)
        except Exception:
            ttl = 300
        ttl = max(PAIR_TTL_MIN_SEC, min(PAIR_TTL_MAX_SEC, ttl))
        pair_pub = str(msg.get("publicKey") or "")
        if pair_pub and not valid_public_key(pair_pub):
            await conn.send_json({"type": "ctrl", "op": "pair.error", "message": "桥公钥格式不合法"})
            return
        expires_at = now_ms() + ttl * 1000
        pair = {"codeHash": code_hash, "expiresAt": expires_at}
        if pair_pub:
            rt.bridgePublicKey = pair_pub
            pair["bridgePublicKey"] = pair_pub
        ch_state = self.state.ensure_channel(channel)
        ch_state["pair"] = pair
        self.state.save()
        await conn.send_json({"type": "ctrl", "op": "pair.registered", "expiresAt": expires_at})
        log("[pair] 配对码已注册 channel=%s ttl=%ss" % (channel or "-", ttl))

    async def broadcast_ctrl(self, channel, obj):
        rt = self.runtime(channel, create=False)
        if rt is None:
            return
        targets = []
        if rt.bridge is not None:
            targets.append(rt.bridge)
        targets.extend(list(rt.bridge_ctl))
        for c in targets:
            if c.role in ("bridge", "bridge-ctl") and not c.closed:
                await c.send_json(obj)

    async def on_message(self, conn, msg):
        mtype = msg.get("type")
        if mtype == "ping":
            await conn.send_json({"type": "pong", "ts": now_ms()})
            return
        if conn.role == "device":
            if mtype not in ("req", "enc"):
                return
            rt = self.runtime(conn.channel, create=False)
            if rt is None or rt.bridge is None or rt.bridge.closed:
                await conn.send_json({
                    "type": "res",
                    "id": msg.get("id"),
                    "ok": False,
                    "error": {"code": "BRIDGE_OFFLINE", "message": "电脑端桥未连接"},
                })
                return
            await rt.bridge.send_json(msg)
            return
        if conn.role == "bridge":
            rt = self.runtime(conn.channel)
            if mtype == "ctrl":
                if msg.get("op") == "pair.register":
                    await self.register_pair(conn, msg)
                return
            if mtype == "evt":
                if rt.device is not None and not rt.device.closed:
                    await rt.device.send_json(msg)
                elif msg.get("event") == "notify" and isinstance(msg.get("data"), dict):
                    self.state.enqueue_notify(conn.channel, msg)
                return
            if mtype == "enc":
                if rt.device is not None and not rt.device.closed:
                    await rt.device.send_json(msg)
                elif msg.get("queueable") is True:
                    self.state.enqueue_notify(conn.channel, msg)
                return
            if mtype == "res":
                if rt.device is not None and not rt.device.closed:
                    await rt.device.send_json(msg)
                return
            if mtype == "presence":
                if rt.device is not None and not rt.device.closed:
                    await rt.device.send_json(msg)
                return
            return
        if conn.role == "bridge-ctl":
            if mtype == "ctrl" and msg.get("op") == "pair.register":
                await self.register_pair(conn, msg)
            return

    # ---------- HTTP 接口 ----------

    def _rate_limited(self, ip):
        now = time.time()
        # IP 级近期失败锁定
        fails = [t for t in self.pair_failures.get(ip, []) if now - t < PAIR_FAIL_LOCK_SEC]
        self.pair_failures[ip] = fails
        if len(fails) >= PAIR_FAIL_LOCK_LIMIT:
            return True
        arr = [t for t in self.pair_attempts.get(ip, []) if now - t < 60]
        if len(arr) >= PAIR_MAX_ATTEMPTS_PER_MIN:
            self.pair_attempts[ip] = arr
            return True
        self.pair_global = [t for t in self.pair_global if now - t < 60]
        if len(self.pair_global) >= PAIR_GLOBAL_MAX_PER_MIN:
            return True
        arr.append(now)
        self.pair_attempts[ip] = arr
        self.pair_global.append(now)
        if len(self.pair_attempts) > 2000:
            self.pair_attempts = {k: v for k, v in self.pair_attempts.items() if v and now - v[-1] < 120}
        if len(self.pair_failures) > 2000:
            self.pair_failures = {k: v for k, v in self.pair_failures.items() if v and now - v[-1] < PAIR_FAIL_LOCK_SEC}
        return False

    def _record_pair_failure(self, ip):
        now = time.time()
        arr = self.pair_failures.get(ip, [])
        arr.append(now)
        self.pair_failures[ip] = arr[-PAIR_FAIL_LOCK_LIMIT:]

    async def http_pair(self, ip, body):
        if self._rate_limited(ip):
            return 429, {"ok": False, "error": "rate_limited", "message": "尝试过于频繁，请稍后再试"}
        try:
            data = json.loads(body.decode("utf-8")) if body else {}
        except Exception:
            return 400, {"ok": False, "error": "bad_json"}
        if not isinstance(data, dict):
            return 400, {"ok": False, "error": "bad_json"}
        code = str(data.get("code") or "").strip()
        device_name = "".join(ch for ch in str(data.get("deviceName") or "安卓设备") if ch.isprintable())[:60] or "安卓设备"
        device_pub = str(data.get("devicePublicKey") or "")
        if device_pub and not valid_public_key(device_pub):
            return 400, {"ok": False, "error": "bad_public_key", "message": "设备公钥格式不合法"}

        # 多通道：清理过期配对码，按 codeHash 定位对应电脑通道
        now = now_ms()
        changed = False
        live_pairs = []
        for ch_name, ch_state in list(self.state.channels.items()):
            pair_row = ch_state.get("pair")
            if not isinstance(pair_row, dict):
                continue
            if int(pair_row.get("expiresAt") or 0) < now:
                ch_state["pair"] = None
                changed = True
                continue
            live_pairs.append((ch_name, pair_row))
        if changed:
            self.state.save()
        if not live_pairs:
            return 410, {"ok": False, "error": "pair_expired", "message": "配对码已过期，请在电脑上重新生成"}
        code_hash = sha256_hex(code) if (len(code) == PAIR_CODE_LEN and code.isdigit()) else ""
        matched = None
        for ch_name, pair_row in live_pairs:
            if code_hash and hmac.compare_digest(code_hash, str(pair_row.get("codeHash") or "")):
                matched = (ch_name, pair_row)
                break
        if matched is None:
            self._record_pair_failure(ip)
            return 403, {"ok": False, "error": "invalid_code", "message": "配对码不正确"}
        channel, pair = matched
        self.pair_failures.pop(ip, None)
        token = secrets.token_urlsafe(32)
        device_row = {"tokenHash": sha256_hex(token), "name": device_name, "pairedAt": now_ms()}
        if device_pub:
            device_row["publicKey"] = device_pub
        ch_state = self.state.ensure_channel(channel)
        ch_state["device"] = device_row
        ch_state["pair"] = None
        ch_state["queue"] = []
        self.state.save()
        rt = self.runtime(channel)
        old = rt.device
        rt.device = None
        if old is not None and not old.closed:
            await old.close(4002, "device re-paired")
        bridge_pub = rt.bridgePublicKey or pair.get("bridgePublicKey")
        if bridge_pub:
            rt.bridgePublicKey = bridge_pub
        log("[pair] 配对成功 channel=%s device=%s e2e=%s" % (channel or "-", device_name, bool(device_pub and bridge_pub)))
        await self.broadcast_ctrl(channel, {
            "type": "ctrl",
            "op": "pair.ok",
            "channel": channel,
            "deviceName": device_name,
            "devicePublicKey": device_pub or None,
        })
        return 200, {
            "ok": True,
            "channelId": channel,
            "deviceToken": token,
            "deviceName": device_name,
            "bridgeOnline": rt.bridge is not None,
            "bridgeName": rt.bridgeName,
            "bridgePublicKey": bridge_pub,
            "e2e": bool(device_pub and bridge_pub),
        }

    async def http_unpair(self, headers, raw_channel=""):
        channel = normalize_channel(raw_channel)
        if channel is None:
            return 400, {"ok": False, "error": "bad_channel"}
        auth = headers.get("authorization", "")
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        if not token or not hmac.compare_digest(sha256_hex(token), self.state.bridge_token_hash):
            return 401, {"ok": False, "error": "unauthorized"}
        ch_state = self.state.get_channel(channel)
        if ch_state:
            ch_state["device"] = None
            ch_state["queue"] = []
            self.state.save()
        rt = self.runtime(channel, create=False)
        old = rt.device if rt else None
        if rt is not None:
            rt.device = None
        if old is not None and not old.closed:
            await old.close(4001, "device revoked")
            if rt.bridge is not None and not rt.bridge.closed:
                await rt.bridge.send_json({"type": "presence", "online": False})
        log("[pair] 设备已被吊销（unpair）channel=%s" % (channel or "-"))
        return 200, {"ok": True, "channelId": channel}

    async def http_health(self):
        # 公网健康检查只返回最小信息，避免暴露桥/设备/队列状态
        return 200, {"ok": True}

    async def http_status(self, headers, raw_channel=""):
        channel = normalize_channel(raw_channel)
        if channel is None:
            return 400, {"ok": False, "error": "bad_channel"}
        auth = headers.get("authorization", "")
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        if not token or not hmac.compare_digest(sha256_hex(token), self.state.bridge_token_hash):
            return 401, {"ok": False, "error": "unauthorized"}
        ch_state = self.state.get_channel(channel)
        rt = self.runtime(channel, create=False)
        device_row = ch_state.get("device") if ch_state else None
        pair_row = ch_state.get("pair") if ch_state else None
        bridge_pub = (rt.bridgePublicKey if rt else None) or (pair_row.get("bridgePublicKey") if isinstance(pair_row, dict) else None)
        return 200, {
            "ok": True,
            "version": VERSION,
            "time": now_ms(),
            "channelId": channel,
            "bridgeOnline": bool(rt and rt.bridge is not None),
            "devicePaired": device_row is not None,
            "deviceOnline": bool(rt and rt.device is not None),
            "queued": len((ch_state or {}).get("queue") or []),
            "connections": self.conn_total,
            "e2eBridgeKey": bool(bridge_pub),
            "e2eDeviceKey": bool(device_row and device_row.get("publicKey")),
        }

# ------------------------- HTTP 服务 -------------------------

STATUS_TEXT = {
    200: "OK",
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    405: "Method Not Allowed",
    410: "Gone",
    413: "Payload Too Large",
    429: "Too Many Requests",
    500: "Internal Server Error",
}


async def send_json_response(writer, status, obj):
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    head = (
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: application/json; charset=utf-8\r\n"
        "Content-Length: %d\r\n"
        "Cache-Control: no-store\r\n"
        "Connection: close\r\n\r\n" % (status, STATUS_TEXT.get(status, "OK"), len(body))
    )
    try:
        writer.write(head.encode("latin-1") + body)
        await writer.drain()
    except Exception:
        pass


async def send_plain(writer, status, text, extra_headers=None):
    body = text.encode("utf-8")
    headers = "".join("%s: %s\r\n" % (k, v) for k, v in (extra_headers or []))
    head = (
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: text/plain; charset=utf-8\r\n"
        "Content-Length: %d\r\n"
        "Connection: close\r\n"
        "%s\r\n" % (status, STATUS_TEXT.get(status, "OK"), len(body), headers)
    )
    try:
        writer.write(head.encode("latin-1") + body)
        await writer.drain()
    except Exception:
        pass


async def ws_handshake(relay, reader, writer, headers, ip):
    key = headers.get("sec-websocket-key", "")
    if not key:
        await send_plain(writer, 400, "missing Sec-WebSocket-Key")
        return
    # 浏览器页面默认禁止跨站发起 WS；如确需网页客户端，用白名单开白名单
    origin = (headers.get("origin") or "").strip().lower()
    if origin and origin not in relay.allowed_origins:
        await send_plain(writer, 403, "origin not allowed")
        return
    if not relay.acquire_conn(ip):
        await send_plain(writer, 429, "too many connections")
        return
    try:
        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("latin-1")).digest()).decode("ascii")
        resp = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Accept: %s\r\n\r\n" % accept
        )
        try:
            writer.write(resp.encode("latin-1"))
            await writer.drain()
        except Exception:
            return
        conn = WSConn(relay, reader, writer, ip)
        log("[ws] 握手完成 peer=%s" % ip)
        conn._hb_task = asyncio.ensure_future(conn.heartbeat_loop())
        await conn.run()
    finally:
        relay.release_conn(ip)


async def handle_client(relay, reader, writer):
    peer = writer.get_extra_info("peername")
    peer_ip = peer[0] if peer else "?"
    try:
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 15)
    except Exception:
        try:
            writer.close()
        except Exception:
            pass
        return
    try:
        text = head.decode("latin-1")
        lines = text.split("\r\n")
        parts = lines[0].split(" ")
        if len(parts) < 3:
            raise ValueError("bad request line")
        method = parts[0].upper()
        target = parts[1]
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        path = urllib.parse.urlsplit(target).path
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(target).query)
        raw_channel = headers.get("x-dsh-channel") or (query.get("channel") or [""])[0]
    except Exception:
        await send_json_response(writer, 400, {"ok": False, "error": "bad_request"})
        try:
            writer.close()
        except Exception:
            pass
        return

    ip = resolve_client_ip(peer_ip, headers, relay.trusted_proxies)

    # WebSocket 升级
    if path == WS_PATH and headers.get("upgrade", "").lower() == "websocket" and method == "GET":
        await ws_handshake(relay, reader, writer, headers, ip)
        return

    # 普通 HTTP
    status = 404
    payload = {"ok": False, "error": "not_found"}
    try:
        try:
            length = int(headers.get("content-length") or 0)
        except Exception:
            length = 0
        if length > MAX_HTTP_BODY:
            await send_json_response(writer, 413, {"ok": False, "error": "payload_too_large"})
            return
        body = await reader.readexactly(length) if length > 0 else b""
        if path == API_PREFIX + "/health" and method == "GET":
            status, payload = await relay.http_health()
        elif path == API_PREFIX + "/pair" and method == "POST":
            status, payload = await relay.http_pair(ip, body)
        elif path == API_PREFIX + "/unpair" and method == "POST":
            status, payload = await relay.http_unpair(headers, raw_channel)
        elif path == API_PREFIX + "/status" and method == "GET":
            status, payload = await relay.http_status(headers, raw_channel)
        elif path in (API_PREFIX + "/health", API_PREFIX + "/pair", API_PREFIX + "/unpair", API_PREFIX + "/status"):
            status, payload = 405, {"ok": False, "error": "method_not_allowed"}
        await send_json_response(writer, status, payload)
    except Exception as exc:
        log("[http] 处理异常 path=%s: %s" % (path, exc))
        await send_json_response(writer, 500, {"ok": False, "error": "internal"})
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def amain(args, bridge_token):
    state = RelayState(args.data_dir, bridge_token)
    relay = Relay(state)
    server = await asyncio.start_server(lambda r, w: handle_client(relay, r, w), host=args.host, port=args.port)
    log("[relay] DSH 手机遥控中转 v%s 监听 %s:%d  data=%s" % (VERSION, args.host, args.port, args.data_dir))
    try:
        # Python 3.6 的 asyncio.Server 没有 serve_forever()；start_server 返回时已在监听，
        # 这里用长睡眠保持事件循环运行。
        while True:
            await asyncio.sleep(3600)
    finally:
        server.close()


def main():
    ap = argparse.ArgumentParser(description="DSH 手机遥控 Relay 中转服务")
    ap.add_argument("--host", default=os.environ.get("DSH_RELAY_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("DSH_RELAY_PORT", "8100")))
    ap.add_argument("--data-dir", default=os.environ.get("DSH_RELAY_DATA", "/var/lib/dsh-relay"))
    ap.add_argument("--token", default="")
    args = ap.parse_args()
    token = args.token or os.environ.get("DSH_RELAY_BRIDGE_TOKEN", "") or read_bridge_token_from_env_file(args.data_dir)
    if not token or len(token) < 16:
        log("缺少 bridgeToken：请设置 --token / DSH_RELAY_BRIDGE_TOKEN / <data-dir>/relay.env（至少 16 字符）")
        return 2
    loop = asyncio.get_event_loop()
    try:
        loop.run_until_complete(amain(args, token))
    except KeyboardInterrupt:
        pass
    finally:
        try:
            loop.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())