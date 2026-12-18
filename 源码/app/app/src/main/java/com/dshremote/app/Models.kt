package com.dshremote.app

import org.json.JSONArray
import org.json.JSONObject

data class SessionInfo(
    val sessionId: String,
    val title: String,
    val cwd: String,
    val workspaceTitle: String,
    val updatedAt: Long,
    val turns: Int,
    val alias: String = "",
    val pinned: Boolean = false,
    val workspaceId: String? = null,
) {
    fun displayTitle(): String = alias.ifBlank { title }
}

data class WorkspaceInfo(
    val id: String,
    val title: String,
    val path: String,
    val isDefault: Boolean,
)

/** 聊天列表里的统一展示条目（历史与实时事件合并后的投影）。 */
data class ChatItem(
    val kind: String,
    val seq: Int,
    val time: Long = 0L,
    val text: String = "",
    val reasoning: String = "",
    val callId: String = "",
    val toolName: String = "",
    val arguments: String = "",
    val isError: Boolean = false,
    val approvalId: String = "",
    val approvalOutcome: String? = null,
)

data class ApprovalRequest(
    val requestId: String,
    val sessionId: String,
    val toolName: String,
    val callId: String?,
    val reason: String,
    val expiresAt: Long,
    val details: String = "",
    val highRisk: Boolean = false,
    val sessionAllowable: Boolean = false,
)

data class QuestionOption(val label: String, val description: String?)

data class UserQuestion(
    val id: String,
    val question: String,
    val detail: String?,
    val header: String?,
    val options: List<QuestionOption>,
    val multiSelect: Boolean,
)

data class QuestionRequest(
    val requestId: String,
    val sessionId: String,
    val questions: List<UserQuestion>,
    val expiresAt: Long,
)

data class PermissionOption(
    val name: String,
    val canApply: Boolean,
    val hint: String,
)

/** 手机端权限面板快照（远程只收紧、不放宽）。 */
data class PermissionSnapshot(
    val sessionId: String = "",
    val current: String = "unknown",
    val known: Boolean = false,
    val preset: String? = null,
    val sandbox: String? = null,
    val approval: String? = null,
    val options: List<PermissionOption> = emptyList(),
    val tightenOnly: Boolean = true,
    val requested: String? = null,
    val confirmed: Boolean? = null,
)

object Projection {

    private fun optText(o: JSONObject, key: String): String? {
        if (!o.has(key) || o.isNull(key)) return null
        return o.optString(key, "").takeIf { it.isNotBlank() }
    }

    fun permissionFromJson(o: JSONObject): PermissionSnapshot {
        val opts = ArrayList<PermissionOption>()
        val arr = o.optJSONArray("options")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val it = arr.optJSONObject(i) ?: continue
                val name = it.optString("name", "")
                if (name.isEmpty()) continue
                opts.add(
                    PermissionOption(
                        name = name,
                        canApply = it.optBoolean("canApply", false),
                        hint = it.optString("hint", ""),
                    )
                )
            }
        }
        return PermissionSnapshot(
            sessionId = o.optString("sessionId", ""),
            current = o.optString("current", "unknown").ifBlank { "unknown" },
            known = o.optBoolean("known", false),
            preset = optText(o, "preset"),
            sandbox = optText(o, "sandbox"),
            approval = optText(o, "approval"),
            options = opts,
            tightenOnly = o.optBoolean("tightenOnly", true),
            requested = optText(o, "requested"),
            confirmed = if (o.has("confirmed")) o.optBoolean("confirmed") else null,
        )
    }

    fun permissionLabel(name: String?): String = when (name) {
        "read-only" -> "只读"
        "workspace-write" -> "工作区可写"
        "danger-full-access" -> "完全权限"
        "auto" -> "自动（完全权限 + 逐次审批）"
        "custom" -> "自定义"
        "unknown", "", null -> "未知"
        else -> name
    }

    fun permissionShortLabel(name: String?): String = when (name) {
        "read-only" -> "只读"
        "workspace-write" -> "工作区"
        "danger-full-access", "auto" -> "完全"
        "custom" -> "自定义"
        else -> "未知"
    }

    fun contentText(v: Any?): String {
        return when (v) {
            null, JSONObject.NULL -> ""
            is String -> v
            is JSONArray -> {
                val sb = StringBuilder()
                for (i in 0 until v.length()) {
                    val b = v.optJSONObject(i) ?: continue
                    val piece = when (b.optString("type")) {
                        "text" -> b.optString("text")
                        "image" -> "[图片]"
                        "reasoning" -> ""
                        else -> "[" + b.optString("type", "其他") + "]"
                    }
                    if (piece.isNotEmpty()) {
                        if (sb.isNotEmpty()) sb.append("\n")
                        sb.append(piece)
                    }
                }
                sb.toString()
            }
            else -> v.toString()
        }
    }

    fun workspaceList(result: JSONObject): List<WorkspaceInfo> {
        val arr = result.optJSONArray("workspaces") ?: return emptyList()
        val out = ArrayList<WorkspaceInfo>(arr.length())
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val id = o.optString("id", "")
            if (id.isEmpty()) continue
            out.add(
                WorkspaceInfo(
                    id = id,
                    title = o.optString("title", "").ifBlank { o.optString("path", "工作区") },
                    path = o.optString("path", ""),
                    isDefault = o.optBoolean("isDefault", false),
                )
            )
        }
        return out
    }

    fun sessionInfos(result: JSONObject): List<SessionInfo> {
        val arr = result.optJSONArray("sessions") ?: return emptyList()
        val out = ArrayList<SessionInfo>(arr.length())
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val counts = o.optJSONObject("counts")
            out.add(
                SessionInfo(
                    sessionId = o.optString("sessionId"),
                    title = o.optString("title", "未命名会话").ifBlank { "未命名会话" },
                    cwd = o.optString("cwd", ""),
                    workspaceTitle = o.optString("workspaceTitle", o.optString("workspace", "")),
                    updatedAt = o.optLong("updatedAt", 0L),
                    turns = counts?.optInt("turns", 0) ?: 0,
                    alias = o.optString("alias", ""),
                    pinned = o.optBoolean("pinned", false),
                    workspaceId = o.optString("workspaceId", "").takeIf { it.isNotEmpty() && it != "null" },
                )
            )
        }
        return out
    }

    /** 判定 user 消息是否为运行时注入的元上下文（非用户真实输入），UI 不展示。 */
    fun isInjectedMeta(text: String): Boolean {
        val t = text.trimStart()
        return t.startsWith("<system-reminder>") ||
            t.startsWith("Time sampled while preparing turn") ||
            t.startsWith("Elapsed since the preceding model-visible message")
    }

    fun transcriptItems(transcript: JSONObject): List<ChatItem> {
        val arr = transcript.optJSONArray("items") ?: return emptyList()
        val out = ArrayList<ChatItem>(arr.length())
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val kind = o.optString("kind")
            var seq = o.optInt("seq", -1)
            if (seq < 0) seq = 1_000_000 + i
            val time = o.optLong("time", 0L)
            when (kind) {
                "user" -> {
                    val text = o.optString("text", "").trim()
                    if (text.isEmpty() || isInjectedMeta(text)) continue
                    out.add(ChatItem(kind = "user", seq = seq, time = time, text = text))
                }
                "assistant" -> {
                    val text = o.optString("text", "")
                    val reasoning = o.optString("reasoning", "")
                    if (text.isBlank() && reasoning.isBlank()) continue
                    out.add(ChatItem(kind = "assistant", seq = seq, time = time, text = text, reasoning = reasoning))
                }
                "tool_call" -> out.add(
                    ChatItem(
                        kind = "tool_call", seq = seq, time = time,
                        toolName = o.optString("name", ""),
                        callId = o.optString("callId", ""),
                        arguments = o.opt("arguments").let { if (it == null || it == JSONObject.NULL) "" else it.toString() },
                    )
                )
                "tool_result" -> out.add(
                    ChatItem(
                        kind = "tool_result", seq = seq, time = time,
                        callId = o.optString("callId", ""),
                        text = o.optString("text", ""),
                        isError = o.optBoolean("isError", false),
                    )
                )
                "approval" -> out.add(
                    ChatItem(
                        kind = "approval", seq = seq, time = time,
                        approvalId = o.optString("id", ""),
                        toolName = o.optString("toolName", ""),
                        callId = o.optString("callId", ""),
                        arguments = o.optString("reason", ""),
                        approvalOutcome = o.optString("outcome", null).takeIf { !it.isNullOrEmpty() },
                    )
                )
                "turn_end" -> out.add(
                    ChatItem(kind = "turn_end", seq = seq, time = time, text = o.optString("reason", ""))
                )
            }
        }
        return out
    }

    fun approvalFromJson(o: JSONObject): ApprovalRequest {
        val rid = o.optString("requestId", o.optString("id", ""))
        return ApprovalRequest(
            requestId = rid,
            sessionId = o.optString("sessionId", ""),
            toolName = o.optString("toolName", "工具"),
            callId = o.optString("callId", "").takeIf { it.isNotEmpty() },
            reason = o.optString("reason", ""),
            expiresAt = o.optLong("expiresAt", System.currentTimeMillis() + (o.optLong("timeoutSec", 120L) * 1000L)),
            details = o.optString("details", ""),
            highRisk = o.optBoolean("highRisk", false),
            sessionAllowable = o.optBoolean("sessionAllowable", false),
        )
    }

    fun questionFromJson(o: JSONObject): QuestionRequest {
        val qs = ArrayList<UserQuestion>()
        val arr = o.optJSONArray("questions")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val q = arr.optJSONObject(i) ?: continue
                val opts = ArrayList<QuestionOption>()
                val oarr = q.optJSONArray("options")
                if (oarr != null) {
                    for (j in 0 until oarr.length()) {
                        val op = oarr.optJSONObject(j) ?: continue
                        opts.add(QuestionOption(op.optString("label", ""), op.optString("description", null)))
                    }
                }
                qs.add(
                    UserQuestion(
                        id = q.optString("id", "q$i"),
                        question = q.optString("question", ""),
                        detail = q.optString("detail", null),
                        header = q.optString("header", null),
                        options = opts,
                        multiSelect = q.optBoolean("multiSelect", false),
                    )
                )
            }
        }
        return QuestionRequest(
            requestId = o.optString("requestId", o.optString("id", "")),
            sessionId = o.optString("sessionId", ""),
            questions = qs,
            expiresAt = o.optLong("expiresAt", System.currentTimeMillis() + (o.optLong("timeoutSec", 180L) * 1000L)),
        )
    }

    /** 把 bridge 推送的 session.event 中一条事件投影到聊天条目表里（按 seq 合并）。 */
    fun applyLiveEvent(map: MutableMap<Int, ChatItem>, ev: JSONObject) {
        val type = ev.optString("type")
        val seq = ev.optInt("seq", -1)
        if (type.isEmpty() || seq < 0) return
        val time = ev.optLong("time", 0L)
        val d = ev.optJSONObject("data") ?: JSONObject()
        when (type) {
            "user/message" -> {
                val text = contentText(d.opt("content")).trim()
                if (text.isEmpty() || isInjectedMeta(text)) return
                map[seq] = ChatItem(kind = "user", seq = seq, time = time, text = text)
            }
            "assistant/message" -> {
                val msg = d.optJSONObject("message") ?: return
                val arr = msg.optJSONArray("content") ?: return
                val texts = StringBuilder()
                val reasons = StringBuilder()
                for (i in 0 until arr.length()) {
                    val b = arr.optJSONObject(i) ?: continue
                    val t = b.optString("text")
                    if (t.isEmpty()) continue
                    when (b.optString("type")) {
                        "text" -> {
                            if (texts.isNotEmpty()) texts.append("\n")
                            texts.append(t)
                        }
                        "reasoning" -> {
                            if (reasons.isNotEmpty()) reasons.append("\n")
                            reasons.append(t)
                        }
                    }
                }
                map[seq] = ChatItem(kind = "assistant", seq = seq, time = time, text = texts.toString(), reasoning = reasons.toString())
            }
            "tool/call" -> map[seq] = ChatItem(
                kind = "tool_call", seq = seq, time = time,
                toolName = d.optString("name", ""),
                callId = d.optString("callId", ""),
                arguments = d.opt("arguments").let { if (it == null || it == JSONObject.NULL) "" else it.toString() },
            )
            "tool/result" -> {
                val msg = d.optJSONObject("message")
                map[seq] = ChatItem(
                    kind = "tool_result", seq = seq, time = time,
                    callId = d.optString("toolCallId", ""),
                    text = contentText(msg?.opt("content")),
                    isError = d.optBoolean("isError", false) || (msg?.optBoolean("isError", false) ?: false),
                )
            }
            "approval/asked" -> map[seq] = ChatItem(
                kind = "approval", seq = seq, time = time,
                approvalId = d.optString("id", ""),
                toolName = d.optString("toolName", ""),
                callId = d.optString("callId", ""),
                arguments = d.optString("reason", ""),
                approvalOutcome = null,
            )
            "approval/decided" -> {
                val id = d.optString("id", "")
                val outcome = d.optString("outcome", "")
                val hit = map.values.firstOrNull { it.kind == "approval" && it.approvalId == id }
                if (hit != null) map[hit.seq] = hit.copy(approvalOutcome = outcome)
            }
            "turn/end" -> {
                val kind = d.optJSONObject("reason")?.optString("kind", "") ?: ""
                map[seq] = ChatItem(kind = "turn_end", seq = seq, time = time, text = kind)
            }
        }
    }

    fun approvalOutcomeLabel(outcome: String?): String = when (outcome) {
        null, "" -> "等待处理"
        "allowed-once" -> "已允许一次"
        "rejected" -> "已拒绝"
        "timeout" -> "超时自动拒绝"
        "cancelled" -> "已取消"
        else -> outcome
    }

    fun turnEndLabel(kind: String): String = when (kind) {
        "completed" -> "本轮结束 · 完成"
        "cancelled" -> "本轮结束 · 已取消"
        "failed", "error" -> "本轮结束 · 失败"
        "" -> "本轮结束"
        else -> "本轮结束 · $kind"
    }
}
