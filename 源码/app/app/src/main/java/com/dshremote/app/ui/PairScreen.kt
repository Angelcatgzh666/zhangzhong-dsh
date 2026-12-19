package com.dshremote.app.ui

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.dshremote.app.LinkClient
import com.dshremote.app.LinkException
import com.dshremote.app.Prefs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun PairScreen(onPaired: () -> Unit, onCancel: (() -> Unit)? = null) {
    val ctx = LocalContext.current
    var base by remember { mutableStateOf(Prefs.load(ctx)?.httpBase ?: Prefs.DEFAULT_HTTP_BASE) }
    var code by remember { mutableStateOf("") }
    var deviceName by remember { mutableStateOf("Android-" + Build.MODEL) }
    var busy by remember { mutableStateOf(false) }
    var qrBusy by remember { mutableStateOf(false) }
    var scanning by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val decodeQr: (Uri, Boolean) -> Unit = { uri, fromGallery ->
        qrBusy = true
        error = null
        notice = null
        scope.launch {
            try {
                val decoded = withContext(Dispatchers.IO) {
                    val text = PairQr.decodeImage(ctx, uri)
                    text?.let { PairQr.parse(it) }
                }
                if (decoded == null) {
                    error = if (fromGallery) {
                        "这张图片里没有识别到掌中DSH配对二维码，请换一张包含完整二维码的清晰照片或截图"
                    } else {
                        "未识别到掌中DSH配对二维码，请对准电脑配对页面上的二维码重试"
                    }
                } else {
                    base = Prefs.normalizeHttpBase(decoded.relay)
                    code = decoded.code
                    error = null
                    notice = "已识别配对信息，请点击“连接并配对”"
                }
            } catch (e: Exception) {
                error = "二维码识别失败：${e.message ?: e.javaClass.simpleName}"
            } finally {
                qrBusy = false
            }
        }
    }
    val cameraPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            error = null
            notice = null
            scanning = true
        } else {
            error = "未授予相机权限，无法实时扫码；可在下方手动填写，或使用“从相册选择二维码”"
        }
    }
    val galleryLauncher = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) decodeQr(uri, true)
    }
    val launchQrScan: () -> Unit = {
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            error = null
            notice = null
            scanning = true
        } else {
            cameraPermLauncher.launch(Manifest.permission.CAMERA)
        }
    }
    val launchQrGallery: () -> Unit = {
        try {
            galleryLauncher.launch("image/*")
        } catch (e: Exception) {
            error = e.message ?: "无法打开相册"
        }
    }

    if (scanning) {
        QrScannerScreen(
            onDetected = { decoded ->
                base = Prefs.normalizeHttpBase(decoded.relay)
                code = decoded.code
                error = null
                notice = "已识别配对信息，请点击“连接并配对”"
                scanning = false
            },
            onCancel = { scanning = false },
        )
        return
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .systemBarsPadding()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Spacer(Modifier.height(24.dp))
        Text("掌中DSH", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
        Text(
            "把手机和常开的电脑端配对：先在电脑上双击 “ZhongDsh Pair Helper” 生成配对码（5 分钟内有效），再点下方“扫描电脑上的二维码”，将摄像头对准电脑页面上的二维码，识别后会自动填入中转地址和配对码；也可从相册选择二维码照片或截图，或手动填写下方信息。",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        OutlinedButton(
            onClick = { launchQrScan() },
            enabled = !busy && !qrBusy,
            modifier = Modifier.fillMaxWidth().height(50.dp),
        ) {
            if (qrBusy) {
                CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
            } else {
                Text("扫描电脑上的二维码")
            }
        }
        OutlinedButton(
            onClick = { launchQrGallery() },
            enabled = !busy && !qrBusy,
            modifier = Modifier.fillMaxWidth().height(50.dp),
        ) {
            Text("从相册选择二维码")
        }
        OutlinedTextField(
            value = base,
            onValueChange = { base = it },
            label = { Text("中转地址") },
            placeholder = { Text("https://你的域名/api/dsh-relay/v1") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = code,
            onValueChange = { code = it.filter { c -> c.isDigit() }.take(8) },
            label = { Text("8 位配对码") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = deviceName,
            onValueChange = { deviceName = it.take(32) },
            label = { Text("设备名") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        notice?.let {
            Text(it, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall)
        }
        error?.let {
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
        Button(
            onClick = {
                val httpBase = Prefs.normalizeHttpBase(base)
                base = httpBase
                if (httpBase.isBlank()) {
                    error = "请输入中转地址（自建 Relay 的 https:// 地址）"
                    return@Button
                }
                if (code.length != 8) {
                    error = "请输入 8 位配对码"
                    return@Button
                }
                busy = true
                error = null
                scope.launch {
                    try {
                        val identity = Prefs.ensureE2eIdentity(ctx)
                            ?: throw LinkException("E2E_KEY_FAILED", "系统密钥库不可用，无法生成端到端加密身份")
                        val res = LinkClient.pairWithCode(httpBase, code, deviceName, identity.second)
                        val token = res.optString("deviceToken")
                        if (token.isEmpty()) throw LinkException("BAD_RESPONSE", "配对响应缺少令牌")
                        val bridgePub = res.optString("bridgePublicKey", "").takeIf { com.dshremote.app.E2e.isValidPublicKey(it) }
                        val pcName = res.optString("bridgeName", "").ifBlank { "电脑" }
                        val channelId = res.optString("channelId", "")
                        if (Prefs.saveNewProfile(ctx, pcName, token, httpBase, deviceName, bridgePub, channelId) == null) {
                            throw LinkException("VAULT_FAILED", "系统密钥库不可用，无法安全保存令牌，请重试")
                        }
                        onPaired()
                    } catch (e: Exception) {
                        error = e.message ?: "配对失败"
                    } finally {
                        busy = false
                    }
                }
            },
            enabled = !busy,
            modifier = Modifier.fillMaxWidth().height(50.dp),
        ) {
            if (busy) {
                CircularProgressIndicator(
                    modifier = Modifier.size(20.dp),
                    strokeWidth = 2.dp,
                    color = MaterialTheme.colorScheme.onPrimary,
                )
            } else {
                Text("连接并配对")
            }
        }
        if (onCancel != null) {
            TextButton(onClick = onCancel, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("取消，返回电脑列表") }
        }
        Text(
            "连接方式：① 自建 Relay（推荐，见项目 relay/DEPLOY-DOCKER.md）；② Tailscale / ZeroTier 虚拟局域网直连 PC 上的 Relay；③ frp / cloudflared 内网穿透。详见项目文档《连接方式备选指南》。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            "安全说明：配对走 HTTPS；聊天正文、请求参数与通知标题由手机与电脑端到端加密（ECDH P-256 + AES-256-GCM），中转只转发密文；设备令牌保存在系统密钥库加密的私有存储里；审批默认不放行，需在手机上逐次点选；系统通知不回显消息正文。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}