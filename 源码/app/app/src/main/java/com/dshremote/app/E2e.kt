package com.dshremote.app

import android.util.Base64
import org.json.JSONObject
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * 端到端加密（P9-3）：ECDH P-256 + HKDF-SHA256 + AES-256-GCM。
 * 与 PC 桥 `src/e2e.mjs` 互通；密文盒布局 nonce(12) || ciphertext || tag(16)。
 */
object E2e {
    private const val SALT = "zhangzhong-dsh-e2e-v1"
    private const val INFO = "zhangzhong-dsh-e2e-v1/ws"
    private const val NONCE_LEN = 12
    private const val TAG_LEN = 16

    fun isValidPublicKey(text: String?): Boolean {
        if (text.isNullOrBlank() || text.length < 40 || text.length > 512) return false
        return try {
            val raw = Base64.decode(text, Base64.NO_WRAP)
            if (raw.size < 40 || raw.size > 512 || raw[0] != 0x30.toByte()) return false
            Base64.encodeToString(raw, Base64.NO_WRAP).trimEnd('=') == text.trimEnd('=')
        } catch (_: Exception) {
            false
        }
    }

    /** 生成长期 EC P-256 身份：返回 (私钥 PKCS8 base64, 公钥 X.509 SPKI base64)。 */
    fun generateIdentity(): Pair<String, String>? {
        return try {
            val kpg = KeyPairGenerator.getInstance("EC")
            kpg.initialize(ECGenParameterSpec("secp256r1"), SecureRandom())
            val kp = kpg.generateKeyPair()
            val priv = Base64.encodeToString(kp.private.encoded, Base64.NO_WRAP)
            val pub = Base64.encodeToString(kp.public.encoded, Base64.NO_WRAP)
            priv to pub
        } catch (_: Exception) {
            null
        }
    }

    fun deriveKey(privateB64: String, peerPublicB64: String): ByteArray? {
        if (!isValidPublicKey(peerPublicB64)) return null
        return try {
            val kf = KeyFactory.getInstance("EC")
            val priv = kf.generatePrivate(PKCS8EncodedKeySpec(Base64.decode(privateB64, Base64.NO_WRAP)))
            val pub = kf.generatePublic(X509EncodedKeySpec(Base64.decode(peerPublicB64, Base64.NO_WRAP)))
            val ka = KeyAgreement.getInstance("ECDH")
            ka.init(priv)
            ka.doPhase(pub, true)
            val shared = ka.generateSecret()
            hkdf(shared)
        } catch (_: Exception) {
            null
        }
    }

    private fun hkdf(shared: ByteArray): ByteArray {
        val extract = Mac.getInstance("HmacSHA256")
        extract.init(SecretKeySpec(SALT.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        val prk = extract.doFinal(shared)
        val expand = Mac.getInstance("HmacSHA256")
        expand.init(SecretKeySpec(prk, "HmacSHA256"))
        expand.update(INFO.toByteArray(Charsets.UTF_8))
        expand.update(0x01.toByte())
        return expand.doFinal()
    }

    class Session(private val key: ByteArray) {
        fun encrypt(obj: JSONObject): String? {
            return try {
                val nonce = ByteArray(NONCE_LEN).also { SecureRandom().nextBytes(it) }
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
                val ct = cipher.doFinal(obj.toString().toByteArray(Charsets.UTF_8))
                val out = ByteArray(NONCE_LEN + ct.size)
                System.arraycopy(nonce, 0, out, 0, NONCE_LEN)
                System.arraycopy(ct, 0, out, NONCE_LEN, ct.size)
                Base64.encodeToString(out, Base64.NO_WRAP)
            } catch (_: Exception) {
                null
            }
        }

        fun decrypt(box: String): JSONObject? {
            return try {
                val buf = Base64.decode(box, Base64.NO_WRAP)
                if (buf.size < NONCE_LEN + TAG_LEN + 2) return null
                val nonce = buf.copyOfRange(0, NONCE_LEN)
                val ct = buf.copyOfRange(NONCE_LEN, buf.size)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
                val plain = cipher.doFinal(ct)
                JSONObject(String(plain, Charsets.UTF_8))
            } catch (_: Exception) {
                null
            }
        }
    }

    fun createSession(privateB64: String?, peerPublicB64: String?): Session? {
        if (privateB64.isNullOrBlank() || peerPublicB64.isNullOrBlank()) return null
        val key = deriveKey(privateB64, peerPublicB64) ?: return null
        return Session(key)
    }
}