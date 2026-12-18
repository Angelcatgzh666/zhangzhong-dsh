package com.dshremote.app.ui

import android.text.format.DateUtils
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.dshremote.app.LinkClient
import com.dshremote.app.Prefs
import com.dshremote.app.ProfileSummary
import com.dshremote.app.Projection
import com.dshremote.app.SessionInfo
import com.dshremote.app.WorkspaceInfo
import kotlinx.coroutines.launch
import org.json.JSONObject

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionsScreen(
    onOpenChat: (String?, String, String?) -> Unit,
    onOpenAccount: () -> Unit,
    onAddPc: () -> Unit,
    onUnpair: () -> Unit,
) {
    val ctx = LocalContext.current
    val link by LinkClient.state.collectAsState()
    var sessions by remember { mutableStateOf<List<SessionInfo>>(emptyList()) }
    var workspaces by remember { mutableStateOf<List<WorkspaceInfo>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var showSettings by remember { mutableStateOf(false) }
    var profiles by remember { mutableStateOf<List<ProfileSummary>>(emptyList()) }
    var loadedOnce by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var selectedWorkspaceId by remember { mutableStateOf<String?>(null) }
    var actionSession by remember { mutableStateOf<SessionInfo?>(null) }
    var renameTarget by remember { mutableStateOf<SessionInfo?>(null) }
    var renameText by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<SessionInfo?>(null) }
    var actionBusy by remember { mutableStateOf(false) }
    var actionError by remember { mutableStateOf<String?>(null) }
    var mutedIds by remember { mutableStateOf(Prefs.mutedSessions(ctx)) }
    var dnd by remember { mutableStateOf(Prefs.dndEnabled(ctx)) }
    val scope = rememberCoroutineScope()

    suspend fun refresh() {
        if (!LinkClient.state.value.connected) {
            error = "尚未连接到中转服务"
            return
        }
        loading = true
        error = null
        try {
            val res = LinkClient.request("listSessions", JSONObject(), 30_000L)
            sessions = Projection.sessionInfos(res)
            workspaces = Projection.workspaceList(res)
            loadedOnce = true
            try {
                val hello = LinkClient.request("hello", JSONObject(), 10_000L)
                LinkClient.setRuntime(hello.optString("runtime", ""))
            } catch (_: Exception) {
            }
        } catch (e: Exception) {
            error = e.message ?: "加载失败"
        } finally {
            loading = false
        }
    }

    LaunchedEffect(link.connected) {
        if (link.connected) refresh()
    }
    LaunchedEffect(showSettings, link.connected) {
        if (showSettings) profiles = Prefs.profiles(ctx)
    }

    val runtimeLabel = when (link.runtime) {
        "ready" -> "运行时就绪"
        "starting" -> "运行时启动中"
        "down" -> "运行时离线"
        "stopped" -> "运行时未启动"
        else -> ""
    }
    val statusText = when {
        !link.paired -> "未配对"
        link.connected && link.bridgeOnline -> listOf("已连接", "电脑桥在线", if (link.e2e) "端到端加密" else "未加密（旧版桥）", runtimeLabel).filter { it.isNotEmpty() }.joinToString(" · ")
        link.connected -> "已连接 · 电脑桥离线" + if (link.runtime.isNotEmpty()) "（运行时 ${link.runtime}）" else ""
        else -> link.lastError ?: "连接中…"
    }
    val statusColor = when {
        link.connected && link.bridgeOnline -> MaterialTheme.colorScheme.primaryContainer
        link.connected -> MaterialTheme.colorScheme.errorContainer
        else -> MaterialTheme.colorScheme.surfaceVariant
    }

    val filtered = sessions.filter { s ->
        val wsOk = selectedWorkspaceId == null || s.workspaceId == selectedWorkspaceId
        val q = query.trim()
        val qOk = q.isEmpty() || s.displayTitle().contains(q, ignoreCase = true) ||
            s.title.contains(q, ignoreCase = true) ||
            s.cwd.contains(q, ignoreCase = true) ||
            s.workspaceTitle.contains(q, ignoreCase = true) ||
            s.sessionId.contains(q, ignoreCase = true)
        wsOk && qOk
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("掌中DSH") },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
                actions = {
                    TextButton(onClick = onOpenAccount) { Text("额度") }
                    TextButton(onClick = { showSettings = true }) { Text("设置") }
                },
            )
        },
        floatingActionButton = {
            ExtendedFloatingActionButton(onClick = {
                val wsForNew = selectedWorkspaceId ?: workspaces.firstOrNull { it.isDefault }?.id
                onOpenChat(null, "新会话", wsForNew)
            }) {
                Text("+ 新会话")
            }
        },
    ) { pad ->
        Column(Modifier.fillMaxSize().padding(pad)) {
            Surface(color = statusColor, modifier = Modifier.fillMaxWidth()) {
                Row(
                    Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (loading) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                    Text(statusText, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                    TextButton(onClick = { scope.launch { refresh() } }, enabled = link.connected && !loading) {
                        Text("刷新")
                    }
                }
            }
            error?.let {
                Text(
                    it,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                )
            }
            if (link.connected && !link.bridgeOnline) {
                Text(
                    "电脑端桥接未上线：请在电脑上确认 `node cli.mjs serve` 正在运行。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                )
            }
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                placeholder = { Text("搜索会话标题 / 路径") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
            )
            if (workspaces.size > 1) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = selectedWorkspaceId == null,
                        onClick = { selectedWorkspaceId = null },
                        label = { Text("全部工作区") },
                    )
                    for (w in workspaces) {
                        FilterChip(
                            selected = selectedWorkspaceId == w.id,
                            onClick = { selectedWorkspaceId = if (selectedWorkspaceId == w.id) null else w.id },
                            label = { Text(w.title) },
                        )
                    }
                }
            }
            if (filtered.isEmpty() && !loading && error == null && loadedOnce) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(if (query.isNotBlank()) "没有匹配的会话" else "暂无会话", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            } else {
                LazyColumn(
                    contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 96.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    items(filtered, key = { it.sessionId }) { s ->
                        SessionCard(
                            s = s,
                            muted = mutedIds.contains(s.sessionId),
                            onClick = { onOpenChat(s.sessionId, s.displayTitle(), null) },
                            onMore = { actionSession = s },
                        )
                    }
                }
            }
        }
    }

    // 会话操作菜单
    actionSession?.let { s ->
        AlertDialog(
            onDismissRequest = { actionSession = null },
            title = { Text(s.displayTitle(), maxLines = 2, overflow = TextOverflow.Ellipsis) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    TextButton(onClick = {
                        actionSession = null
                        renameText = s.alias
                        renameTarget = s
                    }, modifier = Modifier.fillMaxWidth()) { Text("重命名（手机端别名）") }
                    TextButton(onClick = {
                        actionSession = null
                        actionBusy = true
                        actionError = null
                        scope.launch {
                            try {
                                LinkClient.request("pinSession", JSONObject().put("sessionId", s.sessionId).put("pinned", !s.pinned), 15_000L)
                                refresh()
                            } catch (e: Exception) {
                                actionError = e.message ?: "置顶失败"
                            } finally {
                                actionBusy = false
                            }
                        }
                    }, modifier = Modifier.fillMaxWidth()) { Text(if (s.pinned) "取消置顶" else "置顶") }
                    TextButton(onClick = {
                        val nowMuted = !mutedIds.contains(s.sessionId)
                        Prefs.setSessionMuted(ctx, s.sessionId, nowMuted)
                        mutedIds = Prefs.mutedSessions(ctx)
                        actionSession = null
                    }, modifier = Modifier.fillMaxWidth()) {
                        Text(if (mutedIds.contains(s.sessionId)) "取消静音该会话通知" else "静音该会话通知")
                    }
                    TextButton(onClick = {
                        actionSession = null
                        deleteTarget = s
                    }, modifier = Modifier.fillMaxWidth()) {
                        Text("删除会话（可恢复）", color = MaterialTheme.colorScheme.error)
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { actionSession = null }) { Text("关闭") }
            },
        )
    }

    // 重命名对话框
    renameTarget?.let { s ->
        AlertDialog(
            onDismissRequest = { renameTarget = null },
            title = { Text("重命名会话") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("仅作为手机端显示别名，不修改电脑端的会话文件；留空则恢复原名称。", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    OutlinedTextField(
                        value = renameText,
                        onValueChange = { renameText = it.take(80) },
                        label = { Text("新名称") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        val target = s
                        renameTarget = null
                        actionBusy = true
                        actionError = null
                        scope.launch {
                            try {
                                LinkClient.request("renameSession", JSONObject().put("sessionId", target.sessionId).put("alias", renameText.trim()), 15_000L)
                                refresh()
                            } catch (e: Exception) {
                                actionError = e.message ?: "重命名失败"
                            } finally {
                                actionBusy = false
                            }
                        }
                    },
                    enabled = !actionBusy,
                ) { Text("保存") }
            },
            dismissButton = { TextButton(onClick = { renameTarget = null }) { Text("取消") } },
        )
    }

    // 删除确认
    deleteTarget?.let { s ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("删除会话？") },
            text = {
                Text(
                    "「${s.displayTitle()}」将从桌面端列表移除，会话目录会移到电脑端回收站（~/.dsh-mobile/trash），需要时可手动恢复。",
                    style = MaterialTheme.typography.bodySmall,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        val target = s
                        deleteTarget = null
                        actionBusy = true
                        actionError = null
                        scope.launch {
                            try {
                                LinkClient.request("deleteSession", JSONObject().put("sessionId", target.sessionId), 30_000L)
                                refresh()
                            } catch (e: Exception) {
                                actionError = e.message ?: "删除失败"
                            } finally {
                                actionBusy = false
                            }
                        }
                    },
                ) { Text("删除", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { deleteTarget = null }) { Text("取消") } },
        )
    }

    if (showSettings) {
        AlertDialog(
            onDismissRequest = { showSettings = false },
            title = { Text("连接设置") },
            text = {
                Column(
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                ) {
                    val currentProfile = Prefs.load(ctx)
                    Text(
                        "已绑定电脑（${profiles.size}）",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    profiles.forEach { p ->
                        Card(
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        p.name + if (p.active) "（当前）" else "",
                                        style = MaterialTheme.typography.bodySmall,
                                        fontWeight = if (p.active) FontWeight.SemiBold else FontWeight.Normal,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        p.httpBase,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (!p.active) {
                                    TextButton(onClick = {
                                        if (Prefs.switchProfile(ctx, p.id)) {
                                            showSettings = false
                                            LinkClient.stop()
                                            LinkClient.start(ctx)
                                        }
                                    }) { Text("切换") }
                                }
                                TextButton(onClick = {
                                    val wasActive = p.active
                                    Prefs.removeProfile(ctx, p.id)
                                    if (Prefs.load(ctx) == null) {
                                        showSettings = false
                                        onUnpair()
                                    } else if (wasActive) {
                                        showSettings = false
                                        LinkClient.stop()
                                        LinkClient.start(ctx)
                                    } else {
                                        profiles = Prefs.profiles(ctx)
                                    }
                                }) { Text("移除", color = MaterialTheme.colorScheme.error) }
                            }
                        }
                    }
                    TextButton(
                        onClick = {
                            showSettings = false
                            onAddPc()
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("+ 添加另一台电脑") }
                    Text("设备名：${link.deviceName.ifEmpty { "未配对" }}", style = MaterialTheme.typography.bodySmall)
                    Text("状态：$statusText", style = MaterialTheme.typography.bodySmall)
                    Text("中转：${currentProfile?.wsUrl ?: Prefs.DEFAULT_HTTP_BASE}", style = MaterialTheme.typography.bodySmall)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.weight(1f)) {
                            Text("免打扰时段（22:00–08:00）", style = MaterialTheme.typography.bodySmall)
                            Text("只静默任务类通知；审批、提问、余额不足提醒照常推送。", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Switch(checked = dnd, onCheckedChange = {
                            dnd = it
                            Prefs.setDndEnabled(ctx, it)
                        })
                    }
                    Text("低余额提醒：桥每 30 分钟查一次余额，低于阈值（默认 ¥5）推一条通知，6 小时内不重复。会话通知可在会话卡「⋯」里单独静音。", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text("解除全部配对会清除本机保存的所有电脑令牌并断开连接，需要电脑端重新执行 `node cli.mjs pair`。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    showSettings = false
                    onUnpair()
                }) { Text("解除全部配对", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = {
                TextButton(onClick = { showSettings = false }) { Text("关闭") }
            },
        )
    }

    actionError?.let {
        AlertDialog(
            onDismissRequest = { actionError = null },
            title = { Text("操作失败") },
            text = { Text(it) },
            confirmButton = { TextButton(onClick = { actionError = null }) { Text("知道了") } },
        )
    }
}

@Composable
private fun SessionCard(
    s: SessionInfo,
    muted: Boolean,
    onClick: () -> Unit,
    onMore: () -> Unit,
) {
    Card(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
    ) {
        Row(Modifier.padding(start = 14.dp, end = 4.dp, top = 12.dp, bottom = 12.dp), verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (s.pinned) {
                        Text("置顶", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.SemiBold)
                    }
                    if (muted) {
                        Text("已静音", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                Text(
                    s.displayTitle(),
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 15.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (s.alias.isNotBlank() && s.title.isNotBlank() && s.title != "（未命名会话）") {
                    Text("原名：${s.title}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    val rel = if (s.updatedAt > 0) {
                        DateUtils.getRelativeTimeSpanString(s.updatedAt, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS).toString()
                    } else ""
                    Text(
                        listOf(rel, "${s.turns} 轮").filter { it.isNotEmpty() }.joinToString(" · "),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                val place = listOf(s.workspaceTitle, s.cwd).filter { it.isNotBlank() }.joinToString(" · ")
                if (place.isNotBlank()) {
                    Text(
                        place,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            TextButton(onClick = onMore, contentPadding = PaddingValues(horizontal = 8.dp)) { Text("⋯") }
        }
    }
}

