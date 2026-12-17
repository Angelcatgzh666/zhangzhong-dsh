package com.dshremote.app.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.dshremote.app.LinkClient
import com.dshremote.app.LinkException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private fun fmtMoney(s: String?): String {
    val n = s?.toDoubleOrNull() ?: return "—"
    return "¥" + String.format(Locale.US, "%.2f", n)
}

private fun fmtTokens(v: Long): String = when {
    v >= 1_000_000_000L -> String.format(Locale.US, "%.2fB", v / 1_000_000_000.0)
    v >= 1_000_000L -> String.format(Locale.US, "%.2fM", v / 1_000_000.0)
    v >= 1_000L -> String.format(Locale.US, "%.1fK", v / 1_000.0)
    else -> v.toString()
}

private fun walletOf(arr: JSONArray?, currency: String): String? {
    if (arr == null) return null
    for (i in 0 until arr.length()) {
        val o = arr.optJSONObject(i) ?: continue
        if (o.optString("currency") == currency) return o.optString("balance", null)
    }
    return null
}

private fun costOf(arr: JSONArray?, currency: String): String? {
    if (arr == null) return null
    for (i in 0 until arr.length()) {
        val o = arr.optJSONObject(i) ?: continue
        if (o.optString("currency") == currency) return o.optString("amount", null)
    }
    return null
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AccountScreen(
    onBack: () -> Unit,
    onOpenSession: (String, String) -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var overview by remember { mutableStateOf<JSONObject?>(null) }
    var usage by remember { mutableStateOf<JSONObject?>(null) }
    var range by remember { mutableStateOf("today") }
    var loadingAccount by remember { mutableStateOf(false) }
    var loadingUsage by remember { mutableStateOf(false) }
    var accountError by remember { mutableStateOf<String?>(null) }
    var accountErrorCode by remember { mutableStateOf<String?>(null) }
    var usageError by remember { mutableStateOf<String?>(null) }
    var refreshAt by remember { mutableStateOf(0L) }
    var auditItems by remember { mutableStateOf<JSONArray?>(null) }
    var loadingAudit by remember { mutableStateOf(false) }
    var auditError by remember { mutableStateOf<String?>(null) }

    fun loadAudit() {
        loadingAudit = true
        auditError = null
        scope.launch {
            try {
                auditItems = LinkClient.request("getApprovalAudit", JSONObject().put("limit", 50), 20_000L).optJSONArray("items")
            } catch (e: Exception) {
                auditError = e.message ?: "加载审计日志失败"
            } finally {
                loadingAudit = false
            }
        }
    }

    fun loadAccount(force: Boolean) {
        loadingAccount = true
        accountError = null
        accountErrorCode = null
        scope.launch {
            try {
                val params = JSONObject()
                if (force) params.put("force", true)
                overview = LinkClient.request("getAccountOverview", params, 25_000L)
                refreshAt = System.currentTimeMillis()
            } catch (e: LinkException) {
                accountError = e.message ?: "查询失败"
                accountErrorCode = e.code
            } catch (e: Exception) {
                accountError = e.message ?: "查询失败"
            } finally {
                loadingAccount = false
            }
        }
    }

    fun loadUsage(r: String) {
        loadingUsage = true
        usageError = null
        scope.launch {
            try {
                usage = LinkClient.request("getUsageStats", JSONObject().put("range", r), 30_000L)
            } catch (e: Exception) {
                usageError = e.message ?: "加载用量失败"
            } finally {
                loadingUsage = false
            }
        }
    }

    LaunchedEffect(Unit) {
        loadAccount(true)
        loadUsage(range)
    }

    fun openUrl(url: String) {
        try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("额度与用量") },
                navigationIcon = { TextButton(onClick = onBack) { Text("返回") } },
                actions = {
                    TextButton(onClick = {
                        loadAccount(true)
                        loadUsage(range)
                    }, enabled = !loadingAccount && !loadingUsage) { Text("刷新") }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.surface),
            )
        },
    ) { pad ->
        Column(
            Modifier.fillMaxSize().padding(pad).verticalScroll(rememberScrollState()).padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // ---------- 账户余额 ----------
            Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("DeepSeek 账户", fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleMedium)
                    when {
                        loadingAccount && overview == null -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            CircularProgressIndicator(Modifier.padding(2.dp), strokeWidth = 2.dp)
                            Text("正在查询余额…", style = MaterialTheme.typography.bodySmall)
                        }
                        accountError != null -> {
                            val hint = when (accountErrorCode) {
                                "ACCOUNT_AUTH_EXPIRED" -> "电脑端 DSH 登录已失效，请在电脑上重新登录 DeepSeek 账号后再刷新。"
                                "NO_LOGIN" -> "电脑端 DSH 未找到账号凭证，请先在电脑端登录。"
                                else -> "查询失败：$accountError"
                            }
                            Text(hint, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                            OutlinedButton(onClick = { loadAccount(true) }, enabled = !loadingAccount) { Text("重试") }
                        }
                        overview != null -> {
                            val ov = overview!!
                            val nw = ov.optJSONArray("normalWallets")
                            val bw = ov.optJSONArray("bonusWallets")
                            val tc = ov.optJSONArray("totalCosts")
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Column {
                                    Text("充值余额", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    Text(fmtMoney(walletOf(nw, "CNY")), style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
                                }
                                Column(horizontalAlignment = Alignment.End) {
                                    Text("赠金余额", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    Text(fmtMoney(walletOf(bw, "CNY")), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                                }
                            }
                            Text(
                                "累计消费 ${fmtMoney(costOf(tc, "CNY"))} · 低余额提醒阈值 ${fmtMoney(ov.optString("lowBalanceCny", "5"))}",
                                style = MaterialTheme.typography.bodySmall,
                            )
                            if (ov.optBoolean("lowBalanceAlert", false)) {
                                Text(
                                    "余额已低于提醒阈值，电脑端会主动推送提醒；点击下方按钮前往充值。",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.error,
                                )
                            }
                            val links = ov.optJSONObject("links")
                            val topUpUrl = links?.optString("topUpUrl", "") ?: ""
                            val usageUrl = links?.optString("usageUrl", "") ?: ""
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(onClick = { if (topUpUrl.isNotEmpty()) openUrl(topUpUrl) }) { Text("去充值") }
                                OutlinedButton(onClick = { if (usageUrl.isNotEmpty()) openUrl(usageUrl) }) { Text("网页用量明细") }
                            }
                            val ts = ov.optLong("fetchedAt", refreshAt)
                            if (ts > 0) {
                                Text(
                                    "刷新于 " + SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(ts)) + (if (ov.optBoolean("cached", false)) "（缓存）" else ""),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            Text(
                                "充值需在外部浏览器打开开放平台登录后完成；本应用不保存、不代填你的平台账号。",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        else -> Text("暂无数据", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }

            // ---------- 本地用量统计 ----------
            Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Token 用量（电脑端本机会话日志）", fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall)
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        val ranges = listOf("today" to "今日", "7d" to "7天", "30d" to "30天", "all" to "全部")
                        for ((key, label) in ranges) {
                            FilterChip(
                                selected = range == key,
                                onClick = {
                                    if (range != key) {
                                        range = key
                                        loadUsage(key)
                                    }
                                },
                                label = { Text(label) },
                            )
                        }
                    }
                    when {
                        loadingUsage && usage == null -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            CircularProgressIndicator(strokeWidth = 2.dp)
                            Text("统计中…", style = MaterialTheme.typography.bodySmall)
                        }
                        usageError != null -> Text("加载用量失败：$usageError", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                        usage != null -> {
                            val u = usage!!
                            val t = u.optJSONObject("totals") ?: JSONObject()
                            val requests = t.optLong("requests", 0)
                            val total = t.optLong("totalTokens", 0)
                            val input = t.optLong("inputTokens", 0)
                            val output = t.optLong("outputTokens", 0)
                            val cacheRead = t.optLong("cacheReadTokens", 0)
                            val rate = t.optDouble("cacheHitRate", 0.0)
                            rowKV("请求数", requests.toString())
                            rowKV("总 Token", fmtTokens(total))
                            rowKV("输入 / 输出", "${fmtTokens(input)} / ${fmtTokens(output)}")
                            rowKV("缓存读取", fmtTokens(cacheRead))
                            rowKV("缓存读取占比", String.format(Locale.US, "%.1f%%", rate * 100))
                            rowKV("统计会话数", u.optInt("coveredSessions", 0).toString())
                            if (requests == 0L) {
                                Text("该时间范围内没有带用量记录的本机轮次。", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            val bySession = u.optJSONArray("bySession")
                            if (bySession != null && bySession.length() > 0) {
                                Text("按会话 Top", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                                for (i in 0 until minOf(bySession.length(), 10)) {
                                    val o = bySession.optJSONObject(i) ?: continue
                                    val sid = o.optString("sessionId", "")
                                    val title = o.optString("title", sid)
                                    Row(
                                        Modifier.fillMaxWidth().clickable { if (sid.isNotEmpty()) onOpenSession(sid, title) }.padding(vertical = 4.dp),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text("${i + 1}. $title", style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                                        Text(
                                            "${o.optLong("requests", 0)} 次 · ${fmtTokens(o.optLong("totalTokens", 0))}",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                            val byModel = u.optJSONArray("byModel")
                            if (byModel != null && byModel.length() > 0) {
                                Text("按模型", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                                for (i in 0 until byModel.length()) {
                                    val o = byModel.optJSONObject(i) ?: continue
                                    rowKV(o.optString("model", "未知模型"), "${o.optLong("requests", 0)} 次 · ${fmtTokens(o.optLong("totalTokens", 0))}")
                                }
                            }
                            Text(
                                u.optString("note", "统计自电脑端本机会话日志，平台侧计费以开放平台为准。"),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            // ---------- 审批审计日志 ----------
            Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Text("审批审计日志（电脑端本机最近 50 条）", fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall)
                        OutlinedButton(onClick = { loadAudit() }, enabled = !loadingAudit) { Text(if (loadingAudit) "加载中…" else "加载") }
                    }
                    auditError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
                    val items = auditItems
                    if (items == null) {
                        Text("点击“加载”查看审批请求、处理结果与是否高危；日志只保存在电脑端本机。", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    } else if (items.length() == 0) {
                        Text("暂无审批记录。", style = MaterialTheme.typography.bodySmall)
                    } else {
                        val fmt = SimpleDateFormat("MM-dd HH:mm:ss", Locale.getDefault())
                        for (i in 0 until items.length()) {
                            val o = items.optJSONObject(i) ?: continue
                            val ts = o.optLong("ts", 0L)
                            val action = when (o.optString("action")) {
                                "approval_requested" -> "发起"
                                "approval_resolved" -> "处理"
                                "approval_auto_allowed" -> "自动放行"
                                else -> o.optString("action")
                            }
                            val outcome = when (o.optString("outcome")) {
                                "allowed-once" -> "允许一次"
                                "rejected" -> "拒绝"
                                "cancelled" -> "已取消"
                                "pending" -> "待处理"
                                else -> o.optString("outcome")
                            }
                            val hr = if (o.optBoolean("highRisk", false)) " · 高危" else ""
                            Text(
                                "${if (ts > 0) fmt.format(Date(ts)) else "--"} · $action · ${o.optString("toolName")} · $outcome（${o.optString("by")}）$hr",
                                style = MaterialTheme.typography.bodySmall,
                            )
                            val d = o.optString("details", "")
                            if (d.isNotBlank()) {
                                Text(d.take(160), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun rowKV(k: String, v: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(k, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(v, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
    }
}