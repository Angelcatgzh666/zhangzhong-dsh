package com.dshremote.app

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class LinkConfig(
    val token: String,
    val httpBase: String,
    val wsUrl: String,
    val deviceName: String,
)

/** deviceToken 用 Android Keystore 里的 AES-GCM 密钥加密后存入私有 SharedPreferences。 */
object TokenVault {
    private const val ALIAS = "dsh_remote_token_key_v1"
    private const val TRANSFORM = "AES/GCM/NoPadding"

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = ks.getKey(ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    /** 加密失败返回 null，绝不回退明文存储。 */
    fun encrypt(plain: String): String? {
        return try {
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
            "v1:" + Base64.encodeToString(cipher.iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(ct, Base64.NO_WRAP)
        } catch (_: Exception) {
            null
        }
    }

    fun decrypt(stored: String): String? {
        return try {
            when {
                stored.startsWith("v1:") -> {
                    val parts = stored.split(":")
                    if (parts.size != 3) return null
                    val iv = Base64.decode(parts[1], Base64.NO_WRAP)
                    val ct = Base64.decode(parts[2], Base64.NO_WRAP)
                    val cipher = Cipher.getInstance(TRANSFORM)
                    cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
                    String(cipher.doFinal(ct), Charsets.UTF_8)
                }
                stored.startsWith("p:") -> String(Base64.decode(stored.substring(2), Base64.NO_WRAP), Charsets.UTF_8)
                else -> null
            }
        } catch (_: Exception) {
            null
        }
    }
}

object Prefs {
    /** 开源版不内置任何中转域名，首次配对时由用户填写自己的 Relay 地址。 */
    const val DEFAULT_HTTP_BASE = ""
    private const val NAME = "dsh_remote"

    private fun sp(ctx: Context): SharedPreferences =
        ctx.applicationContext.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    fun deriveWsUrl(httpBase: String): String {
        val t = httpBase.trim().trimEnd('/')
        val ws = when {
            t.startsWith("https://") -> "wss://" + t.removePrefix("https://")
            t.startsWith("http://") -> "ws://" + t.removePrefix("http://")
            else -> t
        }
        return if (ws.endsWith("/ws")) ws else "$ws/ws"
    }

    fun load(ctx: Context): LinkConfig? {
        val p = sp(ctx)
        val enc = p.getString("token_enc", null) ?: return null
        var token = TokenVault.decrypt(enc) ?: return null
        if (token.isEmpty()) return null
        // 旧版 Keystore 异常时可能落过明文 p: 前缀，读到后立即迁移为密文，迁移失败则弃用
        if (enc.startsWith("p:")) {
            val upgraded = TokenVault.encrypt(token)
            if (upgraded == null) {
                p.edit().remove("token_enc").apply()
                return null
            }
            p.edit().putString("token_enc", upgraded).apply()
        }
        val httpBase = p.getString("http_base", DEFAULT_HTTP_BASE) ?: DEFAULT_HTTP_BASE
        val wsUrl = p.getString("ws_url", null) ?: deriveWsUrl(httpBase)
        val deviceName = p.getString("device_name", "安卓手机") ?: "安卓手机"
        return LinkConfig(token, httpBase, wsUrl, deviceName)
    }

    fun save(ctx: Context, token: String, httpBase: String, deviceName: String): Boolean {
        val enc = TokenVault.encrypt(token) ?: return false
        sp(ctx).edit()
            .putString("token_enc", enc)
            .putString("http_base", httpBase.trim().trimEnd('/'))
            .putString("ws_url", deriveWsUrl(httpBase))
            .putString("device_name", deviceName)
            .apply()
        return true
    }

    fun clear(ctx: Context) {
        sp(ctx).edit().clear().apply()
    }

    // ---- 离线草稿（按会话保存；新会话用 __new__） ----
    fun draftKey(sessionId: String?): String = "draft_" + (sessionId ?: "__new__")

    fun getDraft(ctx: Context, sessionId: String?): String =
        sp(ctx).getString(draftKey(sessionId), "") ?: ""

    fun saveDraft(ctx: Context, sessionId: String?, text: String) {
        val e = sp(ctx).edit()
        if (text.isBlank()) e.remove(draftKey(sessionId)) else e.putString(draftKey(sessionId), text)
        e.apply()
    }

    fun clearDraft(ctx: Context, sessionId: String?) {
        sp(ctx).edit().remove(draftKey(sessionId)).apply()
    }

    // ---- 按会话静音 ----
    fun mutedSessions(ctx: Context): Set<String> =
        sp(ctx).getStringSet("muted_sessions", emptySet())?.toSet() ?: emptySet()

    fun isSessionMuted(ctx: Context, sessionId: String): Boolean =
        sessionId.isNotEmpty() && mutedSessions(ctx).contains(sessionId)

    fun setSessionMuted(ctx: Context, sessionId: String, muted: Boolean) {
        val cur = mutedSessions(ctx).toMutableSet()
        if (muted) cur.add(sessionId) else cur.remove(sessionId)
        sp(ctx).edit().putStringSet("muted_sessions", cur).apply()
    }

    // ---- 免打扰时段（固定 22:00–08:00，只静默任务类通知，审批/提问仍照常提醒） ----
    fun dndEnabled(ctx: Context): Boolean = sp(ctx).getBoolean("dnd_2208", false)

    fun setDndEnabled(ctx: Context, on: Boolean) {
        sp(ctx).edit().putBoolean("dnd_2208", on).apply()
    }

    fun isInDndWindow(ctx: Context): Boolean {
        if (!dndEnabled(ctx)) return false
        val h = java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY)
        return h >= 22 || h < 8
    }
}