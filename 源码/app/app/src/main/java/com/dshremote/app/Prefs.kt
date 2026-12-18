package com.dshremote.app

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class LinkConfig(
    val token: String,
    val httpBase: String,
    val wsUrl: String,
    val deviceName: String,
    val e2ePrivateKey: String? = null,
    val e2ePublicKey: String? = null,
    val e2ePeerPublicKey: String? = null,
    val profileId: String = "default",
    val profileName: String = "",
)

data class ProfileSummary(
    val id: String,
    val name: String,
    val httpBase: String,
    val active: Boolean,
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

    /** 把用户/二维码传入的 Relay 地址归一成 HTTP 基础地址：wss→https、ws→http，并去掉末尾 /ws。 */
    fun normalizeHttpBase(raw: String): String {
        var t = raw.trim().trimEnd('/')
        t = when {
            t.startsWith("wss://", ignoreCase = true) -> "https://" + t.substring(6)
            t.startsWith("ws://", ignoreCase = true) -> "http://" + t.substring(5)
            else -> t
        }
        if (t.endsWith("/ws")) t = t.dropLast(3).trimEnd('/')
        return t
    }

    fun deriveWsUrl(httpBase: String): String {
        val t = normalizeHttpBase(httpBase)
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
        val httpBase = normalizeHttpBase(p.getString("http_base", DEFAULT_HTTP_BASE) ?: DEFAULT_HTTP_BASE)
        val wsUrl = p.getString("ws_url", null) ?: deriveWsUrl(httpBase)
        val deviceName = p.getString("device_name", "安卓手机") ?: "安卓手机"
        val e2ePriv = p.getString("e2e_priv_enc", null)?.let { TokenVault.decrypt(it) }
        val e2ePub = p.getString("e2e_pub", null)?.takeIf { E2e.isValidPublicKey(it) }
        val peerPub = p.getString("e2e_peer_pub", null)?.takeIf { E2e.isValidPublicKey(it) }
        val profileId = p.getString("active_profile_id", null)?.takeIf { it.isNotBlank() } ?: "default"
        val profileName = p.getString("active_profile_name", null)?.takeIf { it.isNotBlank() } ?: deviceName
        return LinkConfig(token, httpBase, wsUrl, deviceName, e2ePriv, e2ePub, peerPub, profileId, profileName)
    }

    private fun readProfiles(p: SharedPreferences): JSONArray {
        val raw = p.getString("profiles_json", null)
        if (raw != null) {
            try {
                return JSONArray(raw)
            } catch (_: Exception) {
            }
        }
        val arr = JSONArray()
        val enc = p.getString("token_enc", null)
        if (!enc.isNullOrBlank()) {
            val id = p.getString("active_profile_id", null)?.takeIf { it.isNotBlank() } ?: "default"
            val name = p.getString("active_profile_name", null)?.takeIf { it.isNotBlank() }
                ?: p.getString("device_name", "我的电脑") ?: "我的电脑"
            arr.put(
                JSONObject()
                    .put("id", id)
                    .put("name", name)
                    .put("httpBase", normalizeHttpBase(p.getString("http_base", DEFAULT_HTTP_BASE) ?: DEFAULT_HTTP_BASE))
                    .put("wsUrl", p.getString("ws_url", null) ?: "")
                    .put("deviceName", p.getString("device_name", "安卓手机") ?: "安卓手机")
                    .put("tokenEnc", enc)
                    .put("peerPub", p.getString("e2e_peer_pub", null) ?: "")
            )
        }
        return arr
    }

    private fun applyActive(p: SharedPreferences, o: JSONObject) {
        val base = normalizeHttpBase(o.optString("httpBase", ""))
        val ws = o.optString("wsUrl", "").ifBlank { deriveWsUrl(base) }
        val e = p.edit()
            .putString("token_enc", o.optString("tokenEnc", ""))
            .putString("http_base", base)
            .putString("ws_url", ws)
            .putString("device_name", o.optString("deviceName", "安卓手机"))
            .putString("active_profile_id", o.optString("id", "default"))
            .putString("active_profile_name", o.optString("name", "我的电脑"))
        val peer = o.optString("peerPub", "")
        if (E2e.isValidPublicKey(peer)) e.putString("e2e_peer_pub", peer) else e.remove("e2e_peer_pub")
        e.apply()
    }

    /** 当前手机绑定过的电脑列表（支持多台 PC 切换）。 */
    fun profiles(ctx: Context): List<ProfileSummary> {
        val p = sp(ctx)
        val arr = readProfiles(p)
        val activeId = p.getString("active_profile_id", null)?.takeIf { it.isNotBlank() } ?: "default"
        val out = ArrayList<ProfileSummary>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val id = o.optString("id", "")
            if (id.isBlank()) continue
            out.add(
                ProfileSummary(
                    id = id,
                    name = o.optString("name", "").ifBlank { "电脑 ${i + 1}" },
                    httpBase = normalizeHttpBase(o.optString("httpBase", "")),
                    active = id == activeId,
                )
            )
        }
        out.sortByDescending { it.active }
        return out
    }

    /** 保存并激活一台电脑的配对资料（同一手机可保留多台电脑；同通道重新配对时覆盖旧档案）。 */
    fun saveNewProfile(
        ctx: Context,
        pcName: String,
        token: String,
        httpBase: String,
        deviceName: String,
        peerPublicKey: String? = null,
        channelId: String = "",
    ): String? {
        val p = sp(ctx)
        val enc = TokenVault.encrypt(token) ?: return null
        val base = normalizeHttpBase(httpBase)
        val cid = channelId.trim()
        val arr = readProfiles(p)
        var replaced = -1
        for (i in 0 until arr.length()) {
            val existing = arr.optJSONObject(i) ?: continue
            val existingBase = normalizeHttpBase(existing.optString("httpBase", ""))
            val existingCid = existing.optString("channelId", "").trim()
            val same = if (cid.isNotEmpty()) {
                existingCid == cid && existingBase == base
            } else {
                existingCid.isEmpty() && existingBase == base
            }
            if (same) {
                replaced = i
                break
            }
        }
        val existingId = if (replaced >= 0) {
            arr.optJSONObject(replaced)?.optString("id", "").orEmpty()
        } else {
            ""
        }
        val id = existingId.ifBlank { "pc-" + UUID.randomUUID().toString().take(8) }
        val fallbackName = if (replaced >= 0) {
            arr.optJSONObject(replaced)?.optString("name", "")?.takeIf { it.isNotBlank() } ?: "电脑 ${replaced + 1}"
        } else {
            "电脑 ${arr.length() + 1}"
        }
        val name = pcName.trim().ifBlank { fallbackName }.take(40)
        val obj = JSONObject()
            .put("id", id)
            .put("name", name)
            .put("channelId", cid)
            .put("httpBase", base)
            .put("wsUrl", deriveWsUrl(base))
            .put("deviceName", deviceName)
            .put("tokenEnc", enc)
            .put("peerPub", if (E2e.isValidPublicKey(peerPublicKey)) peerPublicKey else "")
        if (replaced >= 0) arr.put(replaced, obj) else arr.put(obj)
        while (arr.length() > 8) arr.remove(0)
        p.edit().putString("profiles_json", arr.toString()).apply()
        applyActive(p, obj)
        return id
    }

    fun switchProfile(ctx: Context, id: String): Boolean {
        val p = sp(ctx)
        val arr = readProfiles(p)
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (o.optString("id", "") == id) {
                applyActive(p, o)
                return true
            }
        }
        return false
    }

    fun removeProfile(ctx: Context, id: String): Boolean {
        val p = sp(ctx)
        val arr = readProfiles(p)
        val out = JSONArray()
        var removed = false
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (o.optString("id", "") == id) {
                removed = true
            } else {
                out.put(o)
            }
        }
        if (!removed) return false
        p.edit().putString("profiles_json", out.toString()).apply()
        val activeId = p.getString("active_profile_id", null)?.takeIf { it.isNotBlank() } ?: "default"
        if (id == activeId) {
            if (out.length() > 0) {
                out.optJSONObject(0)?.let { applyActive(p, it) }
            } else {
                p.edit()
                    .remove("token_enc").remove("http_base").remove("ws_url").remove("device_name")
                    .remove("e2e_peer_pub").remove("active_profile_id").remove("active_profile_name")
                    .apply()
            }
        }
        return true
    }

    /** 确保本机存在长期 E2E 身份（私钥由 AndroidKeyStore 加密保存）；返回 (私钥 PKCS8 b64, 公钥 SPKI b64)。 */
    fun ensureE2eIdentity(ctx: Context): Pair<String, String>? {
        val p = sp(ctx)
        val enc = p.getString("e2e_priv_enc", null)
        val pub = p.getString("e2e_pub", null)
        if (enc != null && E2e.isValidPublicKey(pub)) {
            val priv = TokenVault.decrypt(enc)
            if (!priv.isNullOrBlank()) return priv to pub!!
        }
        val id = E2e.generateIdentity() ?: return null
        val privEnc = TokenVault.encrypt(id.first) ?: return null
        p.edit().putString("e2e_priv_enc", privEnc).putString("e2e_pub", id.second).apply()
        return id
    }

    fun savePeerPublicKey(ctx: Context, key: String?) {
        val p = sp(ctx)
        val e = p.edit()
        if (E2e.isValidPublicKey(key)) e.putString("e2e_peer_pub", key) else e.remove("e2e_peer_pub")
        // 同步更新当前电脑档案里的对端公钥，防止切回旧电脑时丢失
        val activeId = p.getString("active_profile_id", null)?.takeIf { it.isNotBlank() }
        if (activeId != null) {
            val arr = readProfiles(p)
            var changed = false
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                if (o.optString("id", "") == activeId) {
                    o.put("peerPub", if (E2e.isValidPublicKey(key)) key else "")
                    changed = true
                }
            }
            if (changed) e.putString("profiles_json", arr.toString())
        }
        e.apply()
    }

    /** 兼容旧调用：等同于保存并激活一台电脑档案。 */
    fun save(ctx: Context, token: String, httpBase: String, deviceName: String, peerPublicKey: String? = null): Boolean {
        return saveNewProfile(ctx, deviceName, token, httpBase, deviceName, peerPublicKey) != null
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