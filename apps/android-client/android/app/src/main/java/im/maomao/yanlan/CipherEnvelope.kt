package im.maomao.yanlan

import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Standard AES-GCM envelope:
 * - v1: IV (12 bytes) || Ciphertext || GCM Tag (16 bytes)
 * - v2: "YLV2" (4 bytes) || IV (12 bytes) || Ciphertext || GCM Tag (16 bytes)
 */
object CipherEnvelope {
    private val V2_MAGIC = byteArrayOf('Y'.code.toByte(), 'L'.code.toByte(), 'V'.code.toByte(), '2'.code.toByte())

    fun isV2(bytes: ByteArray): Boolean {
        return bytes.size >= 32 &&
            bytes[0] == V2_MAGIC[0] &&
            bytes[1] == V2_MAGIC[1] &&
            bytes[2] == V2_MAGIC[2] &&
            bytes[3] == V2_MAGIC[3]
    }

    fun encrypt(key: SecretKey, aad: String, bytes: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        require(cipher.iv.size == 12)
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return cipher.iv + cipher.doFinal(bytes)
    }

    fun decrypt(key: SecretKey, aad: String, bytes: ByteArray): ByteArray {
        require(bytes.size >= 28)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(bytes.copyOfRange(12, bytes.size))
    }

    fun encryptV2(key: SecretKey, aad: String, bytes: ByteArray): ByteArray {
        return V2_MAGIC + encrypt(key, aad, bytes)
    }

    fun decryptV2(key: SecretKey, aad: String, bytes: ByteArray): ByteArray {
        require(isV2(bytes))
        return decrypt(key, aad, bytes.copyOfRange(4, bytes.size))
    }
}
