package com.dshremote.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.util.Base64
import androidx.exifinterface.media.ExifInterface
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlin.math.max

/** 拍照/相册图片 → 旋转纠正 → 最长边 ≤2048 → JPEG 压缩 ≤1.5MB → base64。 */
object ImageUtil {
    private const val MAX_SIDE = 2048
    private const val MAX_BYTES = 1_500_000

    /** 读取 uri 全部字节：优先 openInputStream；部分 ColorOS/厂商相册只在 AssetFileDescriptor 上给流，做回退。 */
    internal fun readBytes(ctx: Context, uri: Uri): ByteArray {
        val resolver = ctx.contentResolver
        var lastErr: Exception? = null
        try {
            resolver.openInputStream(uri)?.use { return it.readBytes() }
        } catch (e: Exception) {
            lastErr = e
        }
        try {
            resolver.openAssetFileDescriptor(uri, "r")?.use { return it.createInputStream().readBytes() }
        } catch (e: Exception) {
            if (lastErr == null) lastErr = e
        }
        throw IOException("无法打开图片（${uri.scheme}，${lastErr?.javaClass?.simpleName ?: "stream=null"}）", lastErr)
    }

    fun uriToJpegBase64(ctx: Context, uri: Uri): String {
        val bytes = readBytes(ctx, uri)

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw IOException("无法识别图片内容")

        var sample = 1
        while (max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= MAX_SIDE) sample *= 2

        val decoded = BitmapFactory.decodeByteArray(
            bytes, 0, bytes.size,
            BitmapFactory.Options().apply { inSampleSize = sample },
        ) ?: throw IOException("无法解码图片")

        val rotation = try {
            ExifInterface(ByteArrayInputStream(bytes))
                .getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
        } catch (_: Exception) {
            ExifInterface.ORIENTATION_NORMAL
        }
        val degrees = when (rotation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> 90
            ExifInterface.ORIENTATION_ROTATE_180 -> 180
            ExifInterface.ORIENTATION_ROTATE_270 -> 270
            else -> 0
        }
        val rotated = if (degrees != 0) {
            val m = Matrix().apply { postRotate(degrees.toFloat()) }
            Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, m, true)
        } else {
            decoded
        }

        val longSide = max(rotated.width, rotated.height)
        val scaled = if (longSide > MAX_SIDE) {
            val s = MAX_SIDE.toFloat() / longSide
            Bitmap.createScaledBitmap(
                rotated,
                max(1, (rotated.width * s).toInt()),
                max(1, (rotated.height * s).toInt()),
                true,
            )
        } else {
            rotated
        }

        for (quality in intArrayOf(85, 75, 65, 55, 45)) {
            val out = ByteArrayOutputStream()
            scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)
            if (out.size() <= MAX_BYTES) {
                return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
            }
        }
        throw IOException("图片压缩后仍超过 1.5MB，请换一张或裁剪后再传")
    }
}