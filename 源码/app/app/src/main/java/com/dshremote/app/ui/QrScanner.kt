package com.dshremote.app.ui

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Size
import androidx.activity.compose.BackHandler
import androidx.camera.core.CameraControl
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 应用内实时扫码页：CameraX 后置摄像头预览 + ML Kit 连续识别二维码。
 * 只有解析出合法的掌中DSH配对二维码才会回调 onDetected；非配对码会继续扫描。
 */
@androidx.annotation.OptIn(ExperimentalGetImage::class)
@Composable
fun QrScannerScreen(
    onDetected: (PairQr.PairConfig) -> Unit,
    onCancel: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val currentOnDetected by rememberUpdatedState(onDetected)
    val currentOnCancel by rememberUpdatedState(onCancel)
    var status by remember { mutableStateOf("把电脑上的二维码放进框内，自动识别") }
    var torchOn by remember { mutableStateOf(false) }
    var hasFlash by remember { mutableStateOf(false) }
    var cameraControl by remember { mutableStateOf<CameraControl?>(null) }
    val previewView = remember {
        PreviewView(context).apply {
            scaleType = PreviewView.ScaleType.FILL_CENTER
        }
    }

    BackHandler { currentOnCancel() }

    DisposableEffect(lifecycleOwner) {
        val providerFuture = ProcessCameraProvider.getInstance(context)
        val mainExecutor = ContextCompat.getMainExecutor(context)
        val scanner = BarcodeScanning.getClient(
            BarcodeScannerOptions.Builder()
                .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
                .build()
        )
        val analysisExecutor = Executors.newSingleThreadExecutor()
        val stopped = AtomicBoolean(false)
        val handled = AtomicBoolean(false)
        var boundProvider: ProcessCameraProvider? = null
        var lastInvalidText: String? = null
        var lastInvalidAt = 0L

        fun postStatus(text: String) {
            Handler(Looper.getMainLooper()).post {
                if (!stopped.get()) status = text
            }
        }

        val bindListener = Runnable {
            if (stopped.get()) return@Runnable
            try {
                val provider = providerFuture.get()
                boundProvider = provider
                val preview = Preview.Builder().build().also {
                    it.setSurfaceProvider(previewView.surfaceProvider)
                }
                val analysis = ImageAnalysis.Builder()
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .setTargetResolution(Size(1280, 720))
                    .build()
                analysis.setAnalyzer(analysisExecutor) { imageProxy ->
                    if (stopped.get() || handled.get()) {
                        imageProxy.close()
                        return@setAnalyzer
                    }
                    val mediaImage = imageProxy.image
                    if (mediaImage == null) {
                        imageProxy.close()
                        return@setAnalyzer
                    }
                    val input = InputImage.fromMediaImage(mediaImage, imageProxy.imageInfo.rotationDegrees)
                    scanner.process(input)
                        .addOnSuccessListener { barcodes ->
                            if (stopped.get() || handled.get()) return@addOnSuccessListener
                            val raw = barcodes.firstNotNullOfOrNull { it.rawValue }
                            if (raw == null) return@addOnSuccessListener
                            val parsed = PairQr.parse(raw)
                            if (parsed != null) {
                                if (handled.compareAndSet(false, true)) {
                                    Handler(Looper.getMainLooper()).post {
                                        if (!stopped.get()) currentOnDetected(parsed)
                                    }
                                }
                            } else {
                                val now = SystemClock.elapsedRealtime()
                                if (raw != lastInvalidText || now - lastInvalidAt > 2000L) {
                                    lastInvalidText = raw
                                    lastInvalidAt = now
                                    postStatus("这不是掌中DSH配对二维码，请对准电脑上的配对页面")
                                }
                            }
                        }
                        .addOnFailureListener { e ->
                            postStatus("识别出错，请重试（${e.message ?: e.javaClass.simpleName}）")
                        }
                        .addOnCompleteListener { imageProxy.close() }
                }
                provider.unbindAll()
                val selector = when {
                    provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) -> CameraSelector.DEFAULT_BACK_CAMERA
                    provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) -> CameraSelector.DEFAULT_FRONT_CAMERA
                    else -> throw IllegalStateException("没有可用摄像头")
                }
                val camera = provider.bindToLifecycle(
                    lifecycleOwner,
                    selector,
                    preview,
                    analysis,
                )
                cameraControl = camera.cameraControl
                hasFlash = camera.cameraInfo.hasFlashUnit()
            } catch (e: Exception) {
                postStatus("无法打开相机：${e.message ?: e.javaClass.simpleName}")
            }
        }
        providerFuture.addListener(bindListener, mainExecutor)
        onDispose {
            stopped.set(true)
            try {
                boundProvider?.unbindAll()
            } catch (_: Exception) {
            }
            try {
                scanner.close()
            } catch (_: Exception) {
            }
            analysisExecutor.shutdown()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black),
    ) {
        AndroidView(
            factory = { previewView },
            modifier = Modifier.fillMaxSize(),
        )
        // 中心取景框：二维码完整放入框内即可自动识别
        Box(
            modifier = Modifier
                .align(Alignment.Center)
                .size(260.dp)
                .border(3.dp, Color(0xFF35D0BA), RoundedCornerShape(18.dp)),
        )
        Column(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                "扫描电脑上的二维码",
                color = Color.White,
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.Bold,
            )
            Text(
                status,
                color = Color.White,
                style = MaterialTheme.typography.bodyMedium,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .background(Color.Black.copy(alpha = 0.55f), RoundedCornerShape(10.dp))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 24.dp, vertical = 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                "识别成功后会自动填入中转地址和 8 位配对码，无需拍照",
                color = Color.White,
                style = MaterialTheme.typography.bodySmall,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .background(Color.Black.copy(alpha = 0.55f), RoundedCornerShape(10.dp))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (hasFlash) {
                    OutlinedButton(
                        onClick = {
                            val next = !torchOn
                            try {
                                cameraControl?.enableTorch(next)
                                torchOn = next
                            } catch (_: Exception) {
                                status = "切换手电筒失败"
                            }
                        },
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(if (torchOn) "关闭手电筒" else "打开手电筒", color = Color.White)
                    }
                }
                TextButton(
                    onClick = { currentOnCancel() },
                    modifier = Modifier.weight(1f),
                ) {
                    Text("取消扫描", color = Color.White)
                }
            }
        }
    }
}