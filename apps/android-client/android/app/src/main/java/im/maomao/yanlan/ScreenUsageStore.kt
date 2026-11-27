package im.maomao.yanlan

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * Isolated background Keystore store for screen usage sync state & scoped revocable secret.
 * Uses alias `yanlan.usage.v1` without userAuthenticationRequired so background WorkManager
 * sync works while LocalVault is locked. Cannot access chat cookies, drafts, or LocalVault.
 */
class ScreenUsageStore(context: Context) {
    private val prefs = context.getSharedPreferences("yanlan.usage.encrypted", Context.MODE_PRIVATE)
    private val alias = "yanlan.usage.v1"

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!ks.containsAlias(alias)) {
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(
                    KeyGenParameterSpec.Builder(
                        alias,
                        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                    )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .build(),
                )
                generateKey()
            }
        }
        return ks.getKey(alias, null) as SecretKey
    }

    companion object {
        private val LOCK = Any()
    }

    fun get(): JSONObject = synchronized(LOCK) {
        val raw = prefs.getString("state", null) ?: return@synchronized JSONObject()
        runCatching {
            val bytes = android.util.Base64.decode(raw, android.util.Base64.NO_WRAP)
            JSONObject(String(CipherEnvelope.decrypt(key(), "usage.state", bytes)))
        }.getOrDefault(JSONObject())
    }

    fun set(value: JSONObject) = synchronized(LOCK) {
        val cipher = CipherEnvelope.encrypt(key(), "usage.state", value.toString().toByteArray())
        val encoded = android.util.Base64.encodeToString(cipher, android.util.Base64.NO_WRAP)
        check(prefs.edit().putString("state", encoded).commit())
    }

    fun update(change: (JSONObject) -> Unit) = synchronized(LOCK) {
        val current = get()
        change(current)
        set(current)
    }

    fun clear() = synchronized(LOCK) {
        set(JSONObject())
    }
}
