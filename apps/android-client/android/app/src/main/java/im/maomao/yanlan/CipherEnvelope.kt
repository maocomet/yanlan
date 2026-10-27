package im.maomao.yanlan

import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Standard AES-GCM envelope: fresh provider nonce + authenticated ciphertext. */
object CipherEnvelope {
    fun encrypt(key: SecretKey, aad: String, bytes: ByteArray): ByteArray {
        val cipher=Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE,key);require(cipher.iv.size==12)
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return cipher.iv+cipher.doFinal(bytes)
    }
    fun decrypt(key: SecretKey, aad: String, bytes: ByteArray): ByteArray {
        require(bytes.size>=28)
        val cipher=Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE,key,GCMParameterSpec(128,bytes.copyOfRange(0,12)))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(bytes.copyOfRange(12,bytes.size))
    }
}
