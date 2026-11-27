package im.maomao.yanlan

import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.security.SecureRandom
import java.util.Arrays
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

interface VaultKeyBackend {
    fun ensureDeviceSecure()
    fun hasLegacyV1Key(): Boolean
    fun decryptLegacyV1(aad: String, bytes: ByteArray): ByteArray
    fun deleteLegacyV1Key()
    fun unwrapOrCreateDek(existingWrapped: ByteArray?): Pair<SecretKeySpec, ByteArray?>
}

/**
 * AndroidKeyStore implementation:
 * - Legacy alias `yanlan.local.v1` stays untouched (still requires user authentication).
 * - Wrapping key `yanlan.local.wrap.v2` requires real system authentication to unwrap the
 *   random 256-bit DEK upon unlock; the unwrapped DEK lives only in RAM while unlocked.
 */
class AndroidVaultKeyBackend(private val context: Context) : VaultKeyBackend {
    companion object {
        const val ALIAS_V1 = "yanlan.local.v1"
        const val ALIAS_WRAP_V2 = "yanlan.local.wrap.v2"
        private const val DEK_AAD = "vault.dek.v2"
    }

    private val random = SecureRandom()

    override fun ensureDeviceSecure() {
        val km = context.getSystemService(KeyguardManager::class.java)
        require(km != null && km.isDeviceSecure) { "SYSTEM_LOCK_REQUIRED" }
    }

    private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    override fun hasLegacyV1Key(): Boolean = keyStore().containsAlias(ALIAS_V1)

    override fun decryptLegacyV1(aad: String, bytes: ByteArray): ByteArray {
        val ks = keyStore()
        val key = ks.getKey(ALIAS_V1, null) as? SecretKey
            ?: throw IllegalStateException("LEGACY_KEY_MISSING")
        return CipherEnvelope.decrypt(key, aad, bytes)
    }

    override fun deleteLegacyV1Key() {
        val ks = keyStore()
        if (ks.containsAlias(ALIAS_V1)) {
            ks.deleteEntry(ALIAS_V1)
        }
    }

    private fun wrappingKey(): SecretKey {
        val ks = keyStore()
        if (!ks.containsAlias(ALIAS_WRAP_V2)) {
            ensureDeviceSecure()
            val builder = KeyGenParameterSpec.Builder(
                ALIAS_WRAP_V2,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setUserAuthenticationRequired(true)
            if (Build.VERSION.SDK_INT >= 30) {
                builder.setUserAuthenticationParameters(
                    30,
                    KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
                )
            } else {
                @Suppress("DEPRECATION")
                builder.setUserAuthenticationValidityDurationSeconds(30)
            }
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(builder.build())
                generateKey()
            }
        }
        return ks.getKey(ALIAS_WRAP_V2, null) as SecretKey
    }

    override fun unwrapOrCreateDek(existingWrapped: ByteArray?): Pair<SecretKeySpec, ByteArray?> {
        val wrapKey = wrappingKey()
        if (existingWrapped != null) {
            val rawDek = CipherEnvelope.decrypt(wrapKey, DEK_AAD, existingWrapped)
            try {
                require(rawDek.size == 32) { "INVALID_DEK_SIZE" }
                return SecretKeySpec(rawDek, "AES") to null
            } finally {
                Arrays.fill(rawDek, 0.toByte())
            }
        }
        val rawDek = ByteArray(32)
        random.nextBytes(rawDek)
        return try {
            val wrapped = CipherEnvelope.encrypt(wrapKey, DEK_AAD, rawDek)
            SecretKeySpec(rawDek, "AES") to wrapped
        } finally {
            Arrays.fill(rawDek, 0.toByte())
        }
    }
}
