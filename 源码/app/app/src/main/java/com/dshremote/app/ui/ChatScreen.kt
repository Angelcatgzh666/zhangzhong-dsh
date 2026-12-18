package com.dshremote.app.ui

import android.app.Activity
import android.app.KeyguardManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.dshremote.app.ApprovalRequest
import com.dshremote.app.ChatItem
import com.dshremote.app.ImageUtil
import com.dshremote.app.LinkClient
import com.dshremote.app.LinkIncoming
import com.dshremote.app.PermissionOption
import com.dshremote.app.PermissionSnapshot
import com.dshremote.app.Prefs
import com.dshremote.app.Projection
import com.dshremote.app.QuestionRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(initialSessionId: String?, initialTitle: String, initialWorkspaceId: String? = null, onBack: () -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val km = remember { ctx.getSystemService(KeyguardManager::class.java) }

    var sessionId by remember { mutableStateOf(initialSessionId) }
    var title by remember { mutableStateOf(if (initialSessionId == null) "新会话" else initialTitle.ifBlank { "会话" }) }
    val itemMap = remember { mutableStateMapOf<Int, ChatItem>() }
    val expandedReasoning = remember { mutableStateMapOf<Int, Boolean>() }
    val pendingApprovals = remember { mutableStateMapOf<String, ApprovalRequest>() }
    val pendingQuestions = remember { mutableStateMapOf<String, QuestionRequest>() }
    var running by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(initialSessionId != null) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var input by remember { mutableStateOf(Prefs.getDraft(ctx, initialSessionId)) }
    var sending by remember { mutableStateOf(false) }
    var actionBusy by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val pendingImages = remember { mutableStateListOf<String>() }
    var attachInfo by remember { mutableStateOf<String?>(null) }
    var activeSubagents by remember { mutableIntStateOf(0) }
    var showStopConfirm by remember { mutableStateOf(false) }
    var stopping by remember { mutableStateOf(false) }
    var approvalToConfirm by remember { mutableStateOf<ApprovalRequest?>(null) }
    var approvalConfirmOutcome by remember { mutableStateOf("allowed-once") }
    var showApprovalDialog by remember { mutableStateOf(false) }
    var permissionSnapshot by remember { mutableStateOf<PermissionSnapshot?>(null) }
    var showPermissionDialog by remember { mutableStateOf(false) }
    var permissionBusy by remember { mutableStateOf(false) }
    var permissionError by remember { mutableStateOf<String?>(null) }
    var permissionConfirmTarget by remember { mutableStateOf<PermissionOption?>(null) }
    val photoUri = remember { mutableStateOf<Uri?>(null) }
    val listState = rememberLazyListState()
    val link by LinkClient.state.collectAsState()

    // 草稿自动保存（按当前会话；新会话存 __new__）
    LaunchedEffect(input, sessionId) {
        Prefs.saveDraft(ctx, sessionId, input)
    }

    fun refreshAttachInfo() {
        attachInfo = if (pendingImages.isEmpty()) null else "已选 ${pendingImages.size}/4 张图片，随下一条消息发送（单张最长边≤2048）"
    }

    val handlePicked: (Uri) -> Unit = { uri ->
        scope.launch {
            error = null
            try {
                if (pendingImages.size >= 4) {
                    error = "一次最多发送 4 张图片"
                    return@launch
                }
                val b64 = withContext(Dispatchers.IO) { ImageUtil.uriToJpegBase64(ctx, uri) }
                if (pendingImages.size >= 4) {
                    error = "一次最多发送 4 张图片"
                } else {
                    pendingImages.add(b64)
                    refreshAttachInfo()
                }
            } catch (e: Exception) {
                android.util.Log.d("DshRemote", "pick failed: uri=$uri err=${e.javaClass.simpleName}:${e.message}")
                error = e.message ?: "图片处理失败"
            }
        }
    }
    val takePictureLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        if (ok) photoUri.value?.let { handlePicked(it) }
    }
    val pickMediaLauncher = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(4)) { uris ->
        val room = (4 - pendingImages.size).coerceAtLeast(0)
        if (uris.size > room) error = "一次最多发送 4 张图片，已保留前 $room 张"
        for (uri in uris.take(room)) handlePicked(uri)
    }
    val launchCamera: () -> Unit = {
        try {
            val file = File(ctx.cacheDir, "camera/capture_${System.currentTimeMillis()}.jpg")
            file.parentFile?.mkdirs()
            val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".files", file)
            photoUri.value = uri
            takePictureLauncher.launch(uri)
        } catch (e: Exception) {
            error = e.message ?: "无法打开相机"
        }
    }
    val launchGallery: () -> Unit = {
        pickMediaLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
    }

    fun answerApproval(requestId: String, outcome: String) {
        if (actionBusy != null) return
        actionBusy = requestId
        error = null
        scope.launch {
            try {
                LinkClient.request(
                    "answerApproval",
                    JSONObject().put("requestId", requestId).put("outcome", outcome),
                    20_000L,
                )
                pendingApprovals.remove(requestId)
            } catch (e: Exception) {
                error = e.message ?: "提交失败"
                if ((e as? com.dshremote.app.LinkException)?.code == "NOT_PENDING") pendingApprovals.remove(requestId)
            } finally {
                actionBusy = null
            }
        }
    }

    // 审批“允许一次”前的本机锁屏确认：有锁屏则弹系统确认凭据，无锁屏回退应用内确认框
    val confirmLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        val req = approvalToConfirm
        val outcome = approvalConfirmOutcome
        approvalToConfirm = null
        if (res.resultCode == Activity.RESULT_OK && req != null) {
            answerApproval(req.requestId, outcome)
        } else {
            error = "未通过锁屏确认，审批未提交"
        }
    }
    fun requestApprovalApprove(req: ApprovalRequest, outcome: String = "allowed-once") {
        if (actionBusy != null) return
        if (km != null && km.isDeviceSecure) {
            try {
                val intent = km.createConfirmDeviceCredentialIntent("确认审批", "允许电脑端执行「${req.toolName}」")
                if (intent != null) {
                    approvalToConfirm = req
                    approvalConfirmOutcome = outcome
                    confirmLauncher.launch(intent)
                    return
                }
            } catch (_: Exception) {
            }
        }
        approvalToConfirm = req
        approvalConfirmOutcome = outcome
        showApprovalDialog = true
    }

    // 1) 首次进入：拉取历史转录 + 待处理项
    LaunchedEffect(initialSessionId) {
        val sid = initialSessionId ?: return@LaunchedEffect
        loading = true
        loadError = null
        try {
            val res = LinkClient.request("getTranscript", JSONObject().put("sessionId", sid), 60_000L)
            val t = res.optJSONObject("transcript") ?: res
            val tTitle = t.optString("title", "")
            if (tTitle.isNotBlank() && tTitle != "（未命名会话）") title = tTitle
            for (it in Projection.transcriptItems(t)) itemMap[it.seq] = it
            try {
                val pend = LinkClient.request("getPending", JSONObject(), 20_000L)
                val arrA = pend.optJSONArray("approvals")
                if (arrA != null) {
                    for (i in 0 until arrA.length()) {
                        val o = arrA.optJSONObject(i) ?: continue
                        val a = Projection.approvalFromJson(o)
                        if (a.sessionId.isEmpty() || a.sessionId == sid) pendingApprovals[a.requestId] = a
                    }
                }
                val arrQ = pend.optJSONArray("questions")
                if (arrQ != null) {
                    for (i in 0 until arrQ.length()) {
                        val o = arrQ.optJSONObject(i) ?: continue
                        val q = Projection.questionFromJson(o)
                        if (q.sessionId.isEmpty() || q.sessionId == sid) pendingQuestions[q.requestId] = q
                    }
                }
                val statuses = pend.optJSONObject("statuses")
                if (statuses != null && statuses.optString(sid) == "running") running = true
            } catch (_: Exception) {
            }
        } catch (e: Exception) {
            loadError = e.message ?: "加载失败"
        } finally {
            loading = false
        }
    }

    // 1.5) 进入或新建会话后读取权限快照（只读折叠日志；失败不阻塞聊天）
    LaunchedEffect(sessionId) {
        val sid = sessionId ?: run {
            permissionSnapshot = null
            return@LaunchedEffect
        }
        try {
            permissionSnapshot = Projection.permissionFromJson(LinkClient.getPermissionState(sid))
        } catch (_: Exception) {
        }
    }

    fun refreshPermission() {
        val sid = sessionId ?: return
        if (permissionBusy) return
        permissionBusy = true
        permissionError = null
        scope.launch {
            try {
                permissionSnapshot = Projection.permissionFromJson(LinkClient.getPermissionState(sid))
            } catch (e: Exception) {
                permissionError = e.message ?: "读取权限状态失败"
            } finally {
                permissionBusy = false
            }
        }
    }

    fun applyPermission(target: String) {
        val sid = sessionId ?: return
        if (permissionBusy) return
        permissionBusy = true
        permissionError = null
        scope.launch {
            try {
                val res = LinkClient.setPermissionPreset(sid, target)
                permissionSnapshot = Projection.permissionFromJson(res)
                showPermissionDialog = false
                android.widget.Toast.makeText(
                    ctx,
                    "已收紧为「${Projection.permissionLabel(target)}」",
                    android.widget.Toast.LENGTH_SHORT,
                ).show()
            } catch (e: Exception) {
                permissionError = e.message ?: "切换权限失败"
                // 失败后回读真实状态，避免面板停留在旧值；不覆盖错误提示
                try {
                    permissionSnapshot = Projection.permissionFromJson(LinkClient.getPermissionState(sid))
                } catch (_: Exception) {
                }
            } finally {
                permissionBusy = false
            }
        }
    }

    // 2) 实时事件订阅：只接受当前会话的事件。
    //    新建会话时 sendPrompt 的响应（带回 sessionId）会晚于首批事件到达，
    //    因此 sessionId 尚为空时先把事件按序缓存，拿到 sessionId 后按 sid 回放。
    val earlyEvents = remember { mutableListOf<Pair<String, JSONObject>>() }
    fun handleEvent(name: String, d: JSONObject) {
        when (name) {
            "session.event" -> {
                val sid = d.optString("sessionId")
                if (sessionId == null) {
                    earlyEvents.add(name to d)
                    if (earlyEvents.size > 500) earlyEvents.removeAt(0)
                    return
                }
                if (sid.isEmpty() || sid != sessionId) return
                val ev = d.optJSONObject("event") ?: return
                if (ev.optString("type") == "session/title") {
                    val t = ev.optJSONObject("data")?.optString("title", "") ?: ""
                    if (t.isNotBlank()) title = t
                    return
                }
                Projection.applyLiveEvent(itemMap, ev)
            }
            "session.status" -> {
                val sid = d.optString("sessionId")
                if (sessionId == null) {
                    earlyEvents.add(name to d)
                    if (earlyEvents.size > 500) earlyEvents.removeAt(0)
                    return
                }
                if (sid == sessionId) running = d.optString("status") == "running"
            }
            "permission.state" -> {
                val sid = d.optString("sessionId")
                if (sessionId == null || sid.isEmpty() || sid == sessionId) {
                    permissionSnapshot = Projection.permissionFromJson(d)
                }
            }
            "approval.request" -> {
                val a = Projection.approvalFromJson(d)
                if (sessionId == null || a.sessionId.isEmpty() || a.sessionId == sessionId) pendingApprovals[a.requestId] = a
            }
            "approval.resolved" -> {
                pendingApprovals.remove(d.optString("requestId"))
            }
            "question.ask" -> {
                val q = Projection.questionFromJson(d)
                if (sessionId == null || q.sessionId.isEmpty() || q.sessionId == sessionId) pendingQuestions[q.requestId] = q
            }
            "question.resolved", "question.cancelled" -> {
                pendingQuestions.remove(d.optString("requestId"))
            }
            "subagent.event" -> {
                val sid = d.optString("sessionId")
                if (sid.isEmpty() || sessionId == null || sid == sessionId) {
                    activeSubagents = d.optInt("activeCount", 0)
                }
            }
            "runtime.state" -> {
                // runtime 重启（停止当前轮次/切换工作区）后，本页运行中状态以事件为准
                val st = d.optString("state")
                if (st == "starting" || st == "down") {
                    if (running) running = false
                    activeSubagents = 0
                }
            }
        }
    }
    LaunchedEffect(Unit) {
        LinkClient.incoming.collect { inc ->
            if (inc !is LinkIncoming.Event) return@collect
            handleEvent(inc.name, inc.data)
        }
    }

    val ordered = itemMap.values.sortedBy { it.seq }
    val totalRows = ordered.size + pendingApprovals.size + pendingQuestions.size
    LaunchedEffect(totalRows) {
        if (totalRows > 0) {
            runCatching { listState.animateScrollToItem((totalRows - 1).coerceAtLeast(0)) }
        }
    }

    fun send() {
        val text = input.trim()
        val imgs = pendingImages.toList()
        if (sending) return
        if (text.isEmpty() && imgs.isEmpty()) return
        if (imgs.size > 4) {
            error = "一次最多发送 4 张图片"
            return
        }
        sending = true
        error = null
        scope.launch {
            try {
                val blocks = JSONArray()
                for ((idx, img) in imgs.withIndex()) {
                    blocks.put(JSONObject().put("type", "image").put("data", img).put("mimeType", "image/jpeg").put("name", "photo_${idx + 1}.jpg"))
                }
                if (text.isNotEmpty()) {
                    blocks.put(JSONObject().put("type", "text").put("text", text))
                }
                val params = JSONObject().put("contentBlocks", blocks)
                sessionId?.let { params.put("sessionId", it) }
                if (sessionId == null && !initialWorkspaceId.isNullOrEmpty()) {
                    params.put("workspaceId", initialWorkspaceId)
                }
                val res = LinkClient.request("sendPrompt", params, 90_000L)
                val sid = res.optString("sessionId")
                android.util.Log.d("DshRemote", "sendPrompt ok sid=$sid cur=$sessionId title=$title")
                val isNew = sessionId == null && sid.isNotEmpty()
                if (isNew) {
                    sessionId = sid
                    if (title.isBlank() || title == "新会话") title = text.take(18).ifBlank { "新会话" }
                    // 回放拿到 sessionId 之前到达的本会话事件
                    val replay = earlyEvents.filter { (_, d) -> d.optString("sessionId") == sid }
                    earlyEvents.clear()
                    for ((n, d) in replay) handleEvent(n, d)
                    // 再用历史转录补齐漏掉的事件（只填空缺，不覆盖实时数据）
                    try {
                        val t = LinkClient.request("getTranscript", JSONObject().put("sessionId", sid), 30_000L)
                        val tr = t.optJSONObject("transcript") ?: t
                        for (it in Projection.transcriptItems(tr)) {
                            if (!itemMap.containsKey(it.seq)) itemMap[it.seq] = it
                        }
                    } catch (_: Exception) {
                    }
                }
                input = ""
                Prefs.clearDraft(ctx, sessionId)
                Prefs.clearDraft(ctx, null)
                pendingImages.clear()
                attachInfo = null
                running = true
            } catch (e: Exception) {
                error = e.message ?: "发送失败"
            } finally {
                sending = false
            }
        }
    }

    fun submitQuestion(requestId: String, answers: JSONArray) {
        if (actionBusy != null) return
        actionBusy = requestId
        error = null
        scope.launch {
            try {
                LinkClient.request(
                    "answerQuestion",
                    JSONObject().put("requestId", requestId).put("answers", answers),
                    20_000L,
                )
                pendingQuestions.remove(requestId)
            } catch (e: Exception) {
                error = e.message ?: "提交失败"
                if ((e as? com.dshremote.app.LinkException)?.code == "NOT_PENDING") pendingQuestions.remove(requestId)
            } finally {
                actionBusy = null
            }
        }
    }

    fun cancelQuestion(requestId: String) {
        if (actionBusy != null) return
        actionBusy = requestId
        error = null
        scope.launch {
            try {
                LinkClient.request("cancelQuestion", JSONObject().put("requestId", requestId), 20_000L)
                pendingQuestions.remove(requestId)
            } catch (e: Exception) {
                error = e.message ?: "取消失败"
                if ((e as? com.dshremote.app.LinkException)?.code == "NOT_PENDING") pendingQuestions.remove(requestId)
            } finally {
                actionBusy = null
            }
        }
    }

    fun stopTurn() {
        if (stopping) return
        stopping = true
        error = null
        scope.launch {
            try {
                val params = JSONObject()
                sessionId?.let { params.put("sessionId", it) }
                LinkClient.request("stopTurn", params, 30_000L)
                running = false
                activeSubagents = 0
                pendingApprovals.clear()
                pendingQuestions.clear()
            } catch (e: Exception) {
                val code = (e as? com.dshremote.app.LinkException)?.code
                if (code == "NOT_RUNNING") running = false
                error = e.message ?: "停止失败"
            } finally {
                stopping = false
            }
        }
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val isWide = maxWidth >= 600.dp
        val contentMaxWidth = 760.dp
        val bubbleMaxWidth = if (isWide) {
            (maxWidth * 0.60f).coerceAtMost(560.dp)
        } else {
            (maxWidth - 56.dp).coerceAtLeast(200.dp).coerceAtMost(340.dp)
        }
        Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(
                            title,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            style = MaterialTheme.typography.titleMedium,
                        )
                        val sub = listOf(
                            if (running) "运行中…" else "空闲",
                            if (activeSubagents > 0) "子任务 $activeSubagents" else "",
                            if (link.connected && link.e2e) "端到端加密" else "",
                            when {
                                !link.connected -> "未连接"
                                !link.bridgeOnline -> "电脑桥离线"
                                link.runtime == "starting" -> "运行时就绪中"
                                link.runtime == "down" -> "运行时离线"
                                else -> ""
                            },
                        ).filter { it.isNotEmpty() }.joinToString(" · ")
                        Text(
                            sub,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                navigationIcon = {
                    TextButton(onClick = onBack) { Text("返回") }
                },
                actions = {
                    TextButton(
                        onClick = {
                            showPermissionDialog = true
                            refreshPermission()
                        },
                        enabled = sessionId != null && link.connected && link.bridgeOnline,
                        contentPadding = PaddingValues(horizontal = 4.dp),
                    ) {
                        Text(
                            "权限·${Projection.permissionShortLabel(permissionSnapshot?.current)}",
                            maxLines = 1,
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                    if (running) {
                        TextButton(
                            onClick = { showStopConfirm = true },
                            enabled = !stopping && link.connected && link.bridgeOnline,
                            contentPadding = PaddingValues(horizontal = 4.dp),
                        ) { Text(if (stopping) "停止中…" else "停止", color = MaterialTheme.colorScheme.error) }
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.surface),
            )
        },
        bottomBar = {
            val inputField: @Composable (Modifier) -> Unit = { mod ->
                OutlinedTextField(
                    value = input,
                    onValueChange = { input = it },
                    modifier = mod,
                    placeholder = { Text("输入消息…") },
                    maxLines = 4,
                )
            }
            val sendControl: @Composable () -> Unit = {
                Button(
                    onClick = { send() },
                    enabled = !sending && !running && link.connected && link.bridgeOnline && (input.isNotBlank() || pendingImages.isNotEmpty()),
                ) { Text(if (sending) "发送中" else "发送") }
            }
            Surface(color = MaterialTheme.colorScheme.surface, tonalElevation = 3.dp) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .navigationBarsPadding()
                        .imePadding(),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        Modifier
                            .widthIn(max = contentMaxWidth)
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        error?.let {
                            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                                Text(
                                    it,
                                    color = MaterialTheme.colorScheme.error,
                                    style = MaterialTheme.typography.labelSmall,
                                    modifier = Modifier.weight(1f).padding(bottom = 4.dp),
                                )
                                if (!sending && !running && (input.isNotBlank() || pendingImages.isNotEmpty()) && link.connected && link.bridgeOnline) {
                                    TextButton(onClick = { send() }, contentPadding = PaddingValues(horizontal = 6.dp)) {
                                        Text("重试发送", style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                            }
                        }
                        attachInfo?.let {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    it,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(onClick = {
                                    pendingImages.clear()
                                    attachInfo = null
                                }) { Text("移除") }
                            }
                        }
                        if (isWide) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                TextButton(
                                    onClick = launchCamera,
                                    enabled = !sending,
                                    contentPadding = PaddingValues(horizontal = 6.dp),
                                ) { Text("拍照") }
                                TextButton(
                                    onClick = launchGallery,
                                    enabled = !sending,
                                    contentPadding = PaddingValues(horizontal = 6.dp),
                                ) { Text("相册") }
                                inputField(Modifier.weight(1f))
                                sendControl()
                            }
                        } else {
                            // 窄屏：输入框独占一行，操作按钮放第二行，避免小屏把输入框挤到不可用
                            inputField(Modifier.fillMaxWidth())
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                TextButton(
                                    onClick = launchCamera,
                                    enabled = !sending,
                                    contentPadding = PaddingValues(horizontal = 6.dp),
                                ) { Text("拍照") }
                                TextButton(
                                    onClick = launchGallery,
                                    enabled = !sending,
                                    contentPadding = PaddingValues(horizontal = 6.dp),
                                ) { Text("相册") }
                                if (running) {
                                    Text(
                                        "本轮运行中，发送已锁定",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.weight(1f),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                } else {
                                    Box(Modifier.weight(1f))
                                }
                                sendControl()
                            }
                        }
                        if (running) {
                            Text(
                                "电脑端正在运行本轮，结束后才能继续发送；需要中止可点右上角「停止」。",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        },
    ) { pad ->
        Box(Modifier.fillMaxSize().padding(pad), contentAlignment = Alignment.TopCenter) {
            LazyColumn(
                state = listState,
                modifier = Modifier.widthIn(max = contentMaxWidth).fillMaxWidth(),
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (loadError != null) {
                    item(key = "load-error") {
                        Text(
                            "加载历史失败：$loadError",
                            color = MaterialTheme.colorScheme.error,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
                items(ordered, key = { it.seq }) { item ->
                    ChatItemRow(item, expandedReasoning, bubbleMaxWidth)
                }
            items(pendingApprovals.values.toList(), key = { "ap-" + it.requestId }) { req ->
                ApprovalCard(req, actionBusy == req.requestId, deviceLocked = km?.isDeviceSecure == true) { outcome ->
                    if (outcome == "allowed-once" || outcome == "allowed-session") requestApprovalApprove(req, outcome) else answerApproval(req.requestId, outcome)
                }
            }
            items(pendingQuestions.values.toList(), key = { "q-" + it.requestId }) { req ->
                QuestionCard(
                    req,
                    actionBusy == req.requestId,
                    onSubmit = { answers -> submitQuestion(req.requestId, answers) },
                    onCancel = { cancelQuestion(req.requestId) },
                )
            }
            if (running) {
                item(key = "running") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                        Text(
                            "电脑端处理中，完成后会自动出现新消息…",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            if (loading) {
                item(key = "loading") {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                        CircularProgressIndicator(Modifier.size(24.dp))
                    }
                }
            }
        }
        }
    }

    if (showStopConfirm) {
        AlertDialog(
            onDismissRequest = { showStopConfirm = false },
            title = { Text("停止当前轮次？") },
            text = {
                Text(
                    "将重启电脑端的 DSH 运行时来中止本轮：挂起的审批/提问按拒绝/取消结算，已产生的历史会保留，停止后可以重新发送。",
                    style = MaterialTheme.typography.bodySmall,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showStopConfirm = false
                    stopTurn()
                }) { Text("停止", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { showStopConfirm = false }) { Text("继续运行") } },
        )
    }

    if (showApprovalDialog) {
        val req = approvalToConfirm
        AlertDialog(
            onDismissRequest = {
                showApprovalDialog = false
                approvalToConfirm = null
            },
            title = { Text(if (approvalConfirmOutcome == "allowed-session") "确认本会话同类放行？" else "确认允许本次执行？") },
            text = {
                Text(
                    "工具：${req?.toolName ?: ""}\n" + (req?.details?.ifBlank { req.reason } ?: req?.reason ?: ""),
                    style = MaterialTheme.typography.bodySmall,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showApprovalDialog = false
                    val r = approvalToConfirm
                    val outcome = approvalConfirmOutcome
                    approvalToConfirm = null
                    if (r != null) answerApproval(r.requestId, outcome)
                }) { Text(if (approvalConfirmOutcome == "allowed-session") "本会话同类允许" else "允许一次") }
            },
            dismissButton = {
                TextButton(onClick = {
                    showApprovalDialog = false
                    approvalToConfirm = null
                }) { Text("取消") }
            },
        )
    }

    val permBlockedReason = when {
        running -> "会话正在运行；请先停止或等待本轮结束再调整权限。"
        pendingApprovals.isNotEmpty() -> "该会话有待处理的审批；请先处理或等待超时后再调整权限。"
        !link.connected -> "尚未连接到中转服务。"
        !link.bridgeOnline -> "电脑桥离线，暂时不能调整权限。"
        else -> null
    }
    if (showPermissionDialog) {
        PermissionDialog(
            snapshot = permissionSnapshot,
            busy = permissionBusy,
            error = permissionError,
            blockedReason = permBlockedReason,
            onRefresh = { refreshPermission() },
            onRequest = { opt -> permissionConfirmTarget = opt },
            onDismiss = {
                if (!permissionBusy) {
                    showPermissionDialog = false
                    permissionError = null
                }
            },
        )
    }
    permissionConfirmTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { if (!permissionBusy) permissionConfirmTarget = null },
            title = { Text("确认收紧权限？") },
            text = {
                Text(
                    "将把该会话从「${Projection.permissionLabel(permissionSnapshot?.current)}」收紧到「${Projection.permissionLabel(target.name)}」。\n\n" +
                        "手机端只收紧、不放宽：收紧后无法在手机上改回，只能到电脑端 DSH 操作。",
                    style = MaterialTheme.typography.bodySmall,
                )
            },
            confirmButton = {
                TextButton(
                    enabled = !permissionBusy && permBlockedReason == null,
                    onClick = {
                        val name = target.name
                        permissionConfirmTarget = null
                        applyPermission(name)
                    },
                ) { Text(if (permissionBusy) "切换中…" else "确认收紧") }
            },
            dismissButton = {
                TextButton(enabled = !permissionBusy, onClick = { permissionConfirmTarget = null }) { Text("取消") }
            },
        )
    }
    }
}

@Composable
private fun PermissionDialog(
    snapshot: PermissionSnapshot?,
    busy: Boolean,
    error: String?,
    blockedReason: String?,
    onRefresh: () -> Unit,
    onRequest: (PermissionOption) -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("权限与审批") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "当前权限：${Projection.permissionLabel(snapshot?.current)}",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                val detail = listOfNotNull(
                    snapshot?.sandbox?.takeIf { it.isNotBlank() }?.let { "沙箱：$it" },
                    snapshot?.approval?.takeIf { it.isNotBlank() }?.let { "审批策略：$it" },
                ).joinToString(" · ")
                if (detail.isNotBlank()) {
                    Text(
                        detail,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Text(
                    "远程只收紧、不放宽：手机端只能把权限调低；如需放宽或改回，请到电脑端 DSH 操作。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (blockedReason != null) {
                    Text(
                        blockedReason,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                val options = snapshot?.options ?: emptyList()
                if (options.isEmpty()) {
                    Text("尚未读取到可调整的权限选项，请点「刷新状态」。", style = MaterialTheme.typography.bodySmall)
                }
                for (opt in options) {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            Modifier.fillMaxWidth().padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    "收紧到：${Projection.permissionLabel(opt.name)}",
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.weight(1f),
                                )
                                if (snapshot?.current == opt.name) {
                                    Text(
                                        "当前",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.primary,
                                    )
                                }
                            }
                            if (opt.hint.isNotBlank()) {
                                Text(
                                    opt.hint,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            OutlinedButton(
                                onClick = { onRequest(opt) },
                                enabled = opt.canApply && !busy && blockedReason == null,
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text(if (opt.canApply) "收紧到此权限" else "不可用") }
                        }
                    }
                }
                if (!error.isNullOrBlank()) {
                    Text(
                        "⚠ $error",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onRefresh, enabled = !busy) { Text(if (busy) "读取中…" else "刷新状态") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !busy) { Text("关闭") }
        },
    )
}

@Composable
private fun ChatItemRow(item: ChatItem, expandedReasoning: MutableMap<Int, Boolean>, bubbleMaxWidth: androidx.compose.ui.unit.Dp) {
    when (item.kind) {
        "user" -> Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            Surface(
                color = MaterialTheme.colorScheme.primaryContainer,
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.widthIn(max = bubbleMaxWidth),
            ) {
                Text(item.text, Modifier.padding(10.dp), style = MaterialTheme.typography.bodyMedium)
            }
        }

        "assistant" -> Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (item.reasoning.isNotBlank()) {
                val open = expandedReasoning[item.seq] == true
                TextButton(
                    onClick = { expandedReasoning[item.seq] = !open },
                    contentPadding = PaddingValues(horizontal = 4.dp, vertical = 0.dp),
                ) {
                    Text(if (open) "收起思考过程" else "查看思考过程", style = MaterialTheme.typography.labelMedium)
                }
                if (open) {
                    Text(
                        item.reasoning,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (item.text.isNotBlank()) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.widthIn(max = bubbleMaxWidth),
                ) {
                    Text(item.text, Modifier.padding(10.dp), style = MaterialTheme.typography.bodyMedium)
                }
            }
        }

        "tool_call" -> Card(
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                Modifier.padding(10.dp).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    "调用工具 · ${item.toolName.ifBlank { "未知" }}",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                if (item.arguments.isNotBlank()) {
                    Text(
                        item.arguments.take(600),
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        "tool_result" -> Card(
            colors = CardDefaults.cardColors(
                containerColor = if (item.isError) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.surfaceVariant,
            ),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(10.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    if (item.isError) "工具结果 · 出错" else "工具结果",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                if (item.text.isNotBlank()) {
                    Text(
                        item.text.take(1200),
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        "approval" -> Card(
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(10.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    "审批请求 · ${item.toolName.ifBlank { "工具" }}",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                if (item.arguments.isNotBlank()) {
                    Text(item.arguments.take(600), style = MaterialTheme.typography.bodySmall)
                }
                Text(
                    "结果：${Projection.approvalOutcomeLabel(item.approvalOutcome)}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        "turn_end" -> Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
            Text(
                Projection.turnEndLabel(item.text),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(vertical = 4.dp),
            )
        }
    }
}

@Composable
private fun ApprovalCard(req: ApprovalRequest, busy: Boolean, deviceLocked: Boolean = false, onAnswer: (String) -> Unit) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(req.requestId) {
        while (true) {
            now = System.currentTimeMillis()
            delay(500)
        }
    }
    val remaining = ((req.expiresAt - now).coerceAtLeast(0L) + 999) / 1000
    var showDetail by remember(req.requestId) { mutableStateOf(false) }
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text("需要你审批", fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall)
            if (req.highRisk) {
                Text(
                    "⚠ 高危操作：已识别为可能破坏系统/数据的命令，必须逐次人工确认，不支持会话放行",
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.labelMedium,
                )
            }
            Text("工具：${req.toolName}", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
            if (req.reason.isNotBlank()) {
                Text(req.reason.take(1000), style = MaterialTheme.typography.bodySmall)
            }
            if (req.details.isNotBlank() && req.details != req.reason) {
                TextButton(
                    onClick = { showDetail = !showDetail },
                    contentPadding = PaddingValues(horizontal = 4.dp, vertical = 0.dp),
                ) { Text(if (showDetail) "收起完整操作内容" else "查看完整操作内容（命令/路径）", style = MaterialTheme.typography.labelMedium) }
                Text(
                    if (showDetail) req.details.take(4000) else req.details.take(220) + if (req.details.length > 220) "…" else "",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                )
            }
            Text(
                "剩余 ${remaining}s，超时自动拒绝；默认不放行，请逐次确认",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (deviceLocked) {
                Text(
                    "点「允许一次」需通过本机锁屏确认",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { onAnswer("allowed-once") }, enabled = !busy && remaining > 0, modifier = Modifier.fillMaxWidth()) { Text("允许一次") }
                if (req.sessionAllowable) {
                    OutlinedButton(onClick = { onAnswer("allowed-session") }, enabled = !busy && remaining > 0, modifier = Modifier.fillMaxWidth()) { Text("本会话同类只读允许") }
                }
                OutlinedButton(onClick = { onAnswer("rejected") }, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("拒绝") }
            }
        }
    }
}

@Composable
private fun QuestionCard(
    req: QuestionRequest,
    busy: Boolean,
    onSubmit: (JSONArray) -> Unit,
    onCancel: () -> Unit,
) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(req.requestId) {
        while (true) {
            now = System.currentTimeMillis()
            delay(500)
        }
    }
    val remaining = ((req.expiresAt - now).coerceAtLeast(0L) + 999) / 1000
    val selections = remember(req.requestId) { mutableStateMapOf<String, Set<String>>() }
    val customs = remember(req.requestId) { mutableStateMapOf<String, String>() }
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("需要你回答问题", fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall)
            for (q in req.questions) {
                val selected = selections[q.id] ?: emptySet()
                if (!q.header.isNullOrBlank()) {
                    Text(q.header, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Text(q.question, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                if (!q.detail.isNullOrBlank()) {
                    Text(q.detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                for (op in q.options) {
                    Row(
                        Modifier.fillMaxWidth().clickable {
                            selections[q.id] = if (q.multiSelect) {
                                if (op.label in selected) selected - op.label else selected + op.label
                            } else {
                                setOf(op.label)
                            }
                        },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (q.multiSelect) {
                            Checkbox(
                                checked = op.label in selected,
                                onCheckedChange = { checked ->
                                    selections[q.id] = if (checked) selected + op.label else selected - op.label
                                },
                            )
                        } else {
                            RadioButton(
                                selected = op.label in selected,
                                onClick = { selections[q.id] = setOf(op.label) },
                            )
                        }
                        Column(Modifier.weight(1f)) {
                            Text(op.label, style = MaterialTheme.typography.bodyMedium)
                            if (!op.description.isNullOrBlank()) {
                                Text(
                                    op.description,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
                OutlinedTextField(
                    value = customs[q.id] ?: "",
                    onValueChange = { customs[q.id] = it },
                    label = { Text("其他回答（可选）") },
                    modifier = Modifier.fillMaxWidth(),
                    maxLines = 4,
                )
            }
            Text(
                "剩余 ${remaining}s，超时自动取消",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Button(
                    onClick = {
                        val arr = JSONArray()
                        for (q in req.questions) {
                            val o = JSONObject().put("id", q.id)
                            val sel = selections[q.id] ?: emptySet()
                            val selArr = JSONArray()
                            sel.forEach { selArr.put(it) }
                            o.put("selected", selArr)
                            val c = (customs[q.id] ?: "").trim()
                            if (c.isNotEmpty()) o.put("custom", c)
                            arr.put(o)
                        }
                        onSubmit(arr)
                    },
                    enabled = !busy && remaining > 0,
                ) { Text("提交") }
                OutlinedButton(onClick = onCancel, enabled = !busy) { Text("取消") }
            }
        }
    }
}
