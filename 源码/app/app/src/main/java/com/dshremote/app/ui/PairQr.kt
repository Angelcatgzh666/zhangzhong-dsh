package com.dshremote.app.ui

import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer

/** 解析 PC 配对助手生成的 dshremote://pair?relay=...&code=... 二维码，并本地解码拍照图片。 */
object PairQr {
    data class PairConfig(val relay: String, val code: String)

    fun parse(raw: String?): PairConfig? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        val uri = try {
            Uri.parse(text)
        } catch (e: Exception) {
            return null
        }
        if (!uri.scheme.equals("dshremote", ignoreCase = true) || !uri.host.equals("pair", ignoreCase = true)) return null
        val relay = uri.getQueryParameter("relay")?.trim().orEmpty()
        val code = uri.getQueryParameter("code")?.trim().orEmpty()
        if (!(relay.startsWith("https://") || relay.startsWith("wss://"))) {
            return null
        }
        if (code.length != 8 || !code.all { it.isDigit() }) return null
        return PairConfig(relay, code)
    }

    /** 从相机拍下的二维码照片中本地识别文本；不解码图片中的其他内容，不上传。 */
    fun decodeImage(ctx: Context, uri: Uri): String? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        ctx.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
        while (maxDim / sample > 1600) sample *= 2
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        val bmp = ctx.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) } ?: return null
        val w = bmp.width
        val h = bmp.height
        val pixels = IntArray(w * h)
        bmp.getPixels(pixels, 0, w, 0, 0, w, h)
        bmp.recycle()
        val source = RGBLuminanceSource(w, h, pixels)
        val hints = mapOf(
            DecodeHintType.TRY_HARDER to true,
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        )
        val readers = listOf<() -> BinaryBitmap>(
            { BinaryBitmap(HybridBinarizer(source)) },
            { BinaryBitmap(GlobalHistogramBinarizer(source)) },
        )
        for (makeBitmap in readers) {
            try {
                val reader = MultiFormatReader()
                reader.setHints(hints)
                val result = reader.decode(makeBitmap())
                if (!result.text.isNullOrBlank()) return result.text
            } catch (e: Exception) {
                // 换一种二值化方式重试
            }
        }
        return null
    }
}