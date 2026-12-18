package com.dshremote.app.ui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import androidx.exifinterface.media.ExifInterface
import com.dshremote.app.ImageUtil
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import java.io.ByteArrayInputStream

/** 解析 PC 配对助手生成的 dshremote://pair?relay=...&code=... 二维码，并本地解码拍照或相册图片。 */
object PairQr {
    data class PairConfig(val relay: String, val code: String)

    private val MAX_SIDE_STEPS = intArrayOf(1600, 2560)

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

    /** 从相机照片或相册图片中本地识别二维码文本；不解码图片中的其他内容，不上传。 */
    fun decodeImage(ctx: Context, uri: Uri): String? {
        val bytes = try {
            ImageUtil.readBytes(ctx, uri)
        } catch (e: Exception) {
            return null
        } catch (e: OutOfMemoryError) {
            return null
        }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
        val degrees = readRotationDegrees { ByteArrayInputStream(bytes) }
        val targets = if (maxDim <= MAX_SIDE_STEPS.first()) listOf(maxDim) else MAX_SIDE_STEPS.toList()
        for (target in targets) {
            var sample = 1
            while (maxDim / sample > target) sample *= 2
            val bmp = try {
                val opts = BitmapFactory.Options().apply { inSampleSize = sample }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
            } catch (e: Exception) {
                null
            } catch (e: OutOfMemoryError) {
                null
            } ?: continue
            val oriented = rotateIfNeeded(bmp, degrees)
            try {
                val text = decodeBitmap(oriented)
                if (!text.isNullOrBlank()) return text
            } finally {
                if (!oriented.isRecycled) oriented.recycle()
            }
        }
        return null
    }

    private fun decodeBitmap(bmp: Bitmap): String? {
        val w = bmp.width
        val h = bmp.height
        if (w <= 0 || h <= 0) return null
        val pixels = IntArray(w * h)
        bmp.getPixels(pixels, 0, w, 0, 0, w, h)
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

    private fun readRotationDegrees(stream: () -> java.io.InputStream): Int {
        val orientation = try {
            stream().use {
                ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
            }
        } catch (e: Exception) {
            ExifInterface.ORIENTATION_NORMAL
        }
        return when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> 90
            ExifInterface.ORIENTATION_ROTATE_180 -> 180
            ExifInterface.ORIENTATION_ROTATE_270 -> 270
            else -> 0
        }
    }

    private fun rotateIfNeeded(bmp: Bitmap, degrees: Int): Bitmap {
        if (degrees == 0) return bmp
        return try {
            val matrix = Matrix().apply { postRotate(degrees.toFloat()) }
            val rotated = Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, matrix, true)
            if (rotated !== bmp) bmp.recycle()
            rotated
        } catch (e: Exception) {
            bmp
        } catch (e: OutOfMemoryError) {
            bmp
        }
    }
}