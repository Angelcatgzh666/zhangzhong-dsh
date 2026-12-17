package com.dshremote.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * 前台服务：保持到 Relay 的 WebSocket 长连接，并负责把审批/提问/回复完成推成系统通知。
 * 通知里不回显消息正文或审批参数，只给会话标题与入口。
 */
class LinkService : Service() {

    companion object {
        const val CH_APPROVAL = "dsh_approval"
        const val CH_QUESTION = "dsh_question"
        const val CH_TASK = "dsh_task"
        const val CH_FG = "dsh_fg"
        const val FG_ID = 1001
        const val EXTRA_SESSION = "sessionId"
        const val ACTION_START = "com.dshremote.app.START"
        const val ACTION_STOP = "com.dshremote.app.STOP"

        fun start(ctx: Context) {
            val intent = Intent(ctx, LinkService::class.java).setAction(ACTION_START)
            ContextCompat.startForegroundService(ctx, intent)
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, LinkService::class.java))
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var observeJob: Job? = null
    private var notifSeq = 100

    override fun onCreate() {
        super.onCreate()
        createChannels()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        startForeground(FG_ID, buildFgNotification("正在连接…"))
        if (observeJob == null) {
            LinkClient.start(applicationContext)
            observeJob = scope.launch {
                launch {
                    LinkClient.state.collect { st ->
                        val text = when {
                            st.connected && st.bridgeOnline -> "已连接 · 电脑桥在线"
                            st.connected -> "已连接 · 电脑桥离线"
                            else -> st.lastError ?: "连接中…"
                        }
                        updateFgNotification(text)
                    }
                }
                launch {
                    LinkClient.incoming.collect { inc ->
                        if (inc is LinkIncoming.Event) handleEvent(inc.name, inc.data)
                    }
                }
            }
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        observeJob?.cancel()
        observeJob = null
        LinkClient.stop()
        scope.cancel()
        super.onDestroy()
    }

    private fun createChannels() {
        val nm = getSystemService(NotificationManager::class.java) ?: return
        val approval = NotificationChannel(CH_APPROVAL, "审批请求", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "电脑端工具调用需要你逐次审批时提醒"
        }
        val question = NotificationChannel(CH_QUESTION, "提问", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "电脑端需要你回答问题、选择选项时提醒"
        }
        val task = NotificationChannel(CH_TASK, "任务进度", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "回复完成、超时、出错等状态提醒"
        }
        val fg = NotificationChannel(CH_FG, "后台连接", NotificationManager.IMPORTANCE_LOW).apply {
            description = "保持与电脑端连接的前台服务常驻通知"
            lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            setShowBadge(false)
        }
        approval.lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        question.lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        task.lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        nm.createNotificationChannel(approval)
        nm.createNotificationChannel(question)
        nm.createNotificationChannel(task)
        nm.createNotificationChannel(fg)
    }

    private fun canNotify(): Boolean {
        if (Build.VERSION.SDK_INT >= 33) {
            return checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        }
        return NotificationManagerCompat.from(this).areNotificationsEnabled()
    }

    private fun chatIntent(sessionId: String?, requestCode: Int): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (!sessionId.isNullOrEmpty()) putExtra(EXTRA_SESSION, sessionId)
        }
        return PendingIntent.getActivity(this, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun buildFgNotification(text: String): Notification {
        return NotificationCompat.Builder(this, CH_FG)
            .setSmallIcon(R.drawable.ic_launcher)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentTitle("掌中DSH")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(chatIntent(null, 0))
            .build()
    }

    private fun updateFgNotification(text: String) {
        try {
            NotificationManagerCompat.from(this).notify(FG_ID, buildFgNotification(text))
        } catch (_: SecurityException) {
        }
    }

    private fun handleEvent(name: String, data: JSONObject) {
        when (name) {
            "notify" -> notifyTask(data)
            "approval.request" -> notifyApproval(data)
            "question.ask" -> notifyQuestion(data)
        }
    }

    private fun sessionLabel(sessionId: String): String {
        // bridge 的 approval/question 事件未带标题，用短会话 id 标识
        if (sessionId.isEmpty()) return "当前会话"
        return "会话 " + sessionId.take(13)
    }

    private fun notifyApproval(data: JSONObject) {
        if (!canNotify()) return
        val requestId = data.optString("requestId", data.optString("id", ""))
        val toolName = data.optString("toolName", "工具").ifBlank { "工具" }
        val sessionId = data.optString("sessionId", "")
        val n = NotificationCompat.Builder(this, CH_APPROVAL)
            .setSmallIcon(R.drawable.ic_launcher)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentTitle("需要你审批：$toolName")
            .setContentText("${sessionLabel(sessionId)} · 点击选择 允许一次 / 拒绝")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setAutoCancel(true)
            .setContentIntent(chatIntent(sessionId, ("ap:" + requestId).hashCode()))
            .build()
        post(("ap:" + requestId).hashCode(), n)
    }

    private fun notifyQuestion(data: JSONObject) {
        if (!canNotify()) return
        val requestId = data.optString("requestId", data.optString("id", ""))
        val sessionId = data.optString("sessionId", "")
        val n = NotificationCompat.Builder(this, CH_QUESTION)
            .setSmallIcon(R.drawable.ic_launcher)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentTitle("需要你回答问题")
            .setContentText("${sessionLabel(sessionId)} · 点击选择选项或填写回答")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setAutoCancel(true)
            .setContentIntent(chatIntent(sessionId, ("q:" + requestId).hashCode()))
            .build()
        post(("q:" + requestId).hashCode(), n)
    }

    private fun notifyTask(data: JSONObject) {
        if (!canNotify()) return
        val kind = data.optString("kind", "")
        val sessionId = data.optString("sessionId", "")
        // 低余额提醒是全局重要通知，不受静音/免打扰影响
        if (kind != "low_balance") {
            if (sessionId.isNotEmpty() && Prefs.isSessionMuted(this, sessionId)) return
            if (Prefs.isInDndWindow(this)) return
        }
        val title = data.optString("title", "").take(40).ifBlank { sessionLabel(sessionId) }
        val body = data.optString("body", "").take(80)
        val heading = when (kind) {
            "turn_done" -> "回复完成"
            "approval_timeout" -> "审批超时，已自动拒绝"
            "question_timeout" -> "提问超时，已自动取消"
            "error" -> "任务出错"
            "low_balance" -> "DeepSeek 余额不足"
            else -> "DSH 通知"
        }
        val text = when {
            kind == "low_balance" -> body.ifBlank { title }
            else -> "$title · 点击查看会话"
        }
        val n = NotificationCompat.Builder(this, CH_TASK)
            .setSmallIcon(R.drawable.ic_launcher)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentTitle(heading)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(if (kind == "low_balance") NotificationCompat.PRIORITY_DEFAULT else NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(chatIntent(sessionId.ifEmpty { null }, ("task:" + (notifSeq++) + ":" + sessionId).hashCode()))
            .build()
        post(notifSeq, n)
    }

    private fun post(id: Int, n: Notification) {
        try {
            NotificationManagerCompat.from(this).notify(id, n)
        } catch (_: SecurityException) {
        }
    }
}