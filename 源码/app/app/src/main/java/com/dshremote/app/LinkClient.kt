package com.dshremote.app

import android.content.Context
import android.os.Build
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

class LinkException(val code: String, message: String) : IOException(message)

data class LinkState(
    val paired: Boolean = false,
    val connected: Boolean = false,
    val bridgeOnline: Boolean = false,
    val runtime: String = "",
    val deviceName: String = "",
    val lastError: String? = null,
    val e2e: Boolean = false,
)

sealed class LinkIncoming {
    data class Event(val name: String, val data: JSONObject) : LinkIncoming()
    data class Presence(val online: Boolean) : LinkIncoming()
}

/**
 * 设备侧 WebSocket 客户端（进程内单例）。
 * 连接 wss://<域名>/api/dsh-relay/v1/ws，首帧 auth(device)，之后收发 req/res/evt/presence。
 */
object LinkClient {
    private const val MAX_QUEUE = 512

    val state = MutableStateFlow(LinkState())
    val incoming = MutableSharedFlow<LinkIncoming>(extraBufferCapacity = MAX_QUEUE)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pending = ConcurrentHashMap<String, CompletableDeferred<JSONObject>>()
    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile
    private var ws: WebSocket? = null

    @Volatile
    private var running = false

    @Volatile
    private var reqSeq = 0

    private var loopJob: Job? = null

    // 端到端加密状态（配置在 start / 重连时从 Prefs 刷新）
    private var appCtx: Context? = null
    @Volatile private var e2ePrivate: String? = null
    @Volatile private var e2ePublic: String? = null
    @Volatile private var e2ePeer: String? = null
    @Volatile private var e2eSession: E2e.Session? = null

    private fun applyE2eConfig(cfg: LinkConfig) {
        e2ePrivate = cfg.e2ePrivateKey
        e2ePublic = cfg.e2ePublicKey
        e2ePeer = cfg.e2ePeerPublicKey
        e2eSession = E2e.createSession(e2ePrivate, e2ePeer)
    }

    fun start(ctx: Context) {
        val app = ctx.applicationContext
        appCtx = app
        val cfg = Prefs.load(app)
        if (cfg == null) {
            state.value = LinkState(paired = false)
            return
        }
        if (running && loopJob?.isActive == true) {
            state.value = state.value.copy(paired = true, deviceName = cfg.deviceName)
            return
        }
        applyE2eConfig(cfg)
        running = true
        state.value = LinkState(paired = true, deviceName = cfg.deviceName, lastError = null, e2e = e2eSession != null)
        loopJob = scope.launch { runLoop(app) }
    }

    fun setRuntime(v: String) {
        if (v.isNotEmpty()) state.value = state.value.copy(runtime = v)
    }

    fun stop() {
        running = false
        loopJob?.cancel()
        loopJob = null
        val old = ws
        ws = null
        try {
            old?.close(1000, "bye")
        } catch (_: Exception) {
        }
        failAll("连接已断开")
        e2eSession = null
        state.value = state.value.copy(connected = false, bridgeOnline = false, e2e = false)
    }

    private fun backoffMs(attempt: Int): Long {
        val table = longArrayOf(1000, 2000, 4000, 8000, 15000)
        return table[(attempt - 1).coerceIn(0, table.size - 1)]
    }

    private fun sendRaw(socket: WebSocket, payload: JSONObject): Boolean = try {
        socket.send(payload.toString())
    } catch (_: Exception) {
        false
    }

    private fun failAll(reason: String) {
        val ids = pending.keys.toList()
        for (id in ids) {
            val d = pending.remove(id) ?: continue
            d.complete(JSONObject().put("id", id).put("ok", false).put("error", JSONObject().put("code", "OFFLINE").put("message", reason)))
        }
    }

    private suspend fun runLoop(app: Context) {
        var attempt = 0
        while (currentCoroutineContext().isActive && running) {
            val cfg = Prefs.load(app)
            if (cfg == null) {
                state.value = state.value.copy(paired = false, connected = false, bridgeOnline = false, e2e = false)
                break
            }
            applyE2eConfig(cfg)
            val opened = CompletableDeferred<Boolean>()
            val closed = CompletableDeferred<Unit>()
            val listener = object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    ws = webSocket
                    val auth = JSONObject()
                        .put("type", "auth")
                        .put("role", "device")
                        .put("token", cfg.token)
                        .put("name", "Android-" + Build.MODEL)
                    e2ePublic?.let { auth.put("publicKey", it) }
                    sendRaw(webSocket, auth)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    handleMessage(webSocket, text, opened)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    try {
                        webSocket.close(1000, null)
                    } catch (_: Exception) {
                    }
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (ws === webSocket) ws = null
                    if (!opened.isCompleted) opened.complete(false)
                    closed.complete(Unit)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (ws === webSocket) ws = null
                    if (!opened.isCompleted) opened.complete(false)
                    if (running) {
                        state.value = state.value.copy(connected = false, bridgeOnline = false, lastError = t.message ?: "连接失败")
                    }
                    failAll("连接已断开：${t.message ?: "网络错误"}")
                    closed.complete(Unit)
                }
            }
            val sock = http.newWebSocket(Request.Builder().url(cfg.wsUrl).build(), listener)
            val ok = withTimeoutOrNull(15_000L) { opened.await() } ?: false
            if (!ok) {
                try {
                    sock.cancel()
                } catch (_: Exception) {
                }
                if (!running) break
                attempt += 1
                delay(backoffMs(attempt))
                continue
            }
            attempt = 0
            closed.await()
            failAll("连接已断开")
            state.value = state.value.copy(connected = false, bridgeOnline = false)
            if (!running) break
            delay(800)
        }
    }

    private fun handleMessage(webSocket: WebSocket, text: String, opened: CompletableDeferred<Boolean>) {
        val msg = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        when (msg.optString("type")) {
            "auth.ok" -> {
                val peerKey = msg.optString("peerPublicKey", "")
                if (E2e.isValidPublicKey(peerKey)) {
                    e2ePeer = peerKey
                    appCtx?.let { Prefs.savePeerPublicKey(it, peerKey) }
                    e2eSession = E2e.createSession(e2ePrivate, peerKey)
                }
                val active = e2eSession != null
                android.util.Log.d("DshRemote", "auth.ok bridgeOnline=${msg.optBoolean("bridgeOnline", false)} e2e=$active")
                state.value = state.value.copy(
                    connected = true,
                    bridgeOnline = msg.optBoolean("bridgeOnline", false),
                    lastError = null,
                    e2e = active,
                )
                opened.complete(true)
            }
            "auth.error" -> {
                running = false
                state.value = state.value.copy(
                    connected = false,
                    bridgeOnline = false,
                    lastError = msg.optString("message", "设备令牌失效，请重新配对"),
                )
                if (!opened.isCompleted) opened.complete(false)
                try {
                    webSocket.close(4001, "auth error")
                } catch (_: Exception) {
                }
            }
            "enc" -> {
                val box = msg.optString("box", "")
                val inner = e2eSession?.decrypt(box)
                if (inner != null) {
                    handleMessage(webSocket, inner.toString(), opened)
                } else {
                    android.util.Log.w("DshRemote", "e2e decrypt failed or no session")
                }
            }
            "res" -> {
                val id = msg.optString("id")
                val d = pending.remove(id) ?: return
                d.complete(msg)
            }
            "evt" -> {
                val name = msg.optString("event")
                val data = msg.optJSONObject("data") ?: JSONObject()
                android.util.Log.d("DshRemote", "evt=$name keys=${data.keys().asSequence().toList()}")
                if (name == "runtime.state") {
                    state.value = state.value.copy(runtime = data.optString("state"))
                }
                incoming.tryEmit(LinkIncoming.Event(name, data))
            }
            "presence" -> {
                val online = msg.optBoolean("online", false)
                state.value = state.value.copy(bridgeOnline = online)
                incoming.tryEmit(LinkIncoming.Presence(online))
            }
            "pong" -> {
            }
        }
    }

    /** 发一条 req 并等待对应 res；失败抛 LinkException。 */
    suspend fun request(method: String, params: JSONObject = JSONObject(), timeoutMs: Long = 20_000L): JSONObject {
        val socket = ws
        if (socket == null || !state.value.connected) throw LinkException("OFFLINE", "尚未连接到中转服务")
        val id = "c-" + (++reqSeq)
        val deferred = CompletableDeferred<JSONObject>()
        pending[id] = deferred
        val inner = JSONObject()
            .put("v", 1)
            .put("type", "req")
            .put("id", id)
            .put("method", method)
            .put("params", params)
        val session = e2eSession
        val payload = if (session != null) {
            val box = session.encrypt(inner)
            if (box == null) {
                pending.remove(id)
                throw LinkException("E2E_FAILED", "端到端加密失败，消息未发送")
            }
            JSONObject().put("v", 1).put("type", "enc").put("id", id).put("box", box)
        } else {
            inner
        }
        if (!sendRaw(socket, payload)) {
            pending.remove(id)
            throw LinkException("SEND_FAILED", "发送失败：连接不可用")
        }
        val res: JSONObject? = try {
            withTimeoutOrNull(timeoutMs) { deferred.await() }
        } catch (e: CancellationException) {
            pending.remove(id)
            throw e
        }
        if (res == null) {
            pending.remove(id)
            throw LinkException("TIMEOUT", "请求超时：$method")
        }
        if (res.optBoolean("ok", false)) {
            return res.optJSONObject("result") ?: JSONObject()
        }
        val err = res.optJSONObject("error") ?: JSONObject()
        throw LinkException(err.optString("code", "ERROR"), err.optString("message", "请求失败"))
    }

    /** 读取会话当前权限快照（只读日志折叠，不改动会话）。 */
    suspend fun getPermissionState(sessionId: String): JSONObject =
        request("getPermissionState", JSONObject().put("sessionId", sessionId), 20_000L)

    /** 请求把会话收紧到更低权限预设；成功与否以桥回读结果为准。 */
    suspend fun setPermissionPreset(sessionId: String, preset: String): JSONObject =
        request(
            "setPermissionPreset",
            JSONObject().put("sessionId", sessionId).put("preset", preset),
            30_000L,
        )

    /** 用 6 位配对码换取 deviceToken（HTTPS POST /pair）。 */
    suspend fun pairWithCode(httpBase: String, code: String, deviceName: String, devicePublicKey: String? = null): JSONObject = withContext(Dispatchers.IO) {
        val base = Prefs.normalizeHttpBase(httpBase)
        val url = "$base/pair"
        val client = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build()
        val body = JSONObject()
            .put("code", code.trim())
            .put("deviceName", deviceName.trim())
            .apply { if (!devicePublicKey.isNullOrBlank()) put("devicePublicKey", devicePublicKey) }
            .toString()
            .toRequestBody("application/json; charset=utf-8".toMediaType())
        val req = Request.Builder().url(url).post(body).build()
        try {
            client.newCall(req).execute().use { resp ->
                val text = resp.body?.string() ?: ""
                val json = try {
                    JSONObject(text)
                } catch (_: Exception) {
                    JSONObject()
                }
                if (!resp.isSuccessful || !json.optBoolean("ok", false)) {
                    val codeStr = json.optString("error", "HTTP_${resp.code}")
                    val msg = json.optString("message", "配对失败（HTTP ${resp.code}）")
                    throw LinkException(codeStr, msg)
                }
                json
            }
        } catch (e: LinkException) {
            throw e
        } catch (e: Exception) {
            throw LinkException("NETWORK", "无法连接中转服务：${e.message}")
        }
    }
}
