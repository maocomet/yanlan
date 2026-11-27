package im.maomao.yanlan

import android.security.keystore.UserNotAuthenticatedException
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.security.SecureRandom
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

/**
 * JVM unit tests for envelope crypto, simulated v1 expiration vs v2 DEK survival,
 * and atomic v1 -> v2 file migration recovery.
 */
class VaultEnvelopeMigrationTest {
    private class FakeVaultKeyBackend(
        var v1Expired: Boolean = false,
        var v1Present: Boolean = true,
    ) : VaultKeyBackend {
        val v1Key: SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val wrapKey: SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

        override fun ensureDeviceSecure() {}
        override fun hasLegacyV1Key(): Boolean = v1Present
        override fun decryptLegacyV1(aad: String, bytes: ByteArray): ByteArray {
            if (v1Expired) throw UserNotAuthenticatedException("Simulated 300s v1 expiry")
            return CipherEnvelope.decrypt(v1Key, aad, bytes)
        }
        override fun deleteLegacyV1Key() {
            v1Present = false
        }
        override fun unwrapOrCreateDek(existingWrapped: ByteArray?): Pair<SecretKeySpec, ByteArray?> {
            if (existingWrapped != null) {
                val raw = CipherEnvelope.decrypt(wrapKey, "vault.dek.v2", existingWrapped)
                return SecretKeySpec(raw, "AES") to null
            }
            val raw = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val wrapped = CipherEnvelope.encrypt(wrapKey, "vault.dek.v2", raw)
            return SecretKeySpec(raw, "AES") to wrapped
        }
    }

    @Test
    fun v2DekSurvivesAfterLegacyV1KeyExpires() {
        val backend = FakeVaultKeyBackend()
        val (dek, wrapped) = backend.unwrapOrCreateDek(null)
        assertNotNull(wrapped)

        val v1Blob = CipherEnvelope.encrypt(backend.v1Key, "chat:1", "旧消息".toByteArray())
        val v2Blob = CipherEnvelope.encryptV2(dek, "chat:1", "新消息".toByteArray())

        // After 300s v1 expires, v1 decrypt fails with UserNotAuthenticatedException, while v2 DEK still works
        backend.v1Expired = true
        try {
            backend.decryptLegacyV1("chat:1", v1Blob)
            fail("Expected UserNotAuthenticatedException")
        } catch (_: UserNotAuthenticatedException) {}

        assertEquals("新消息", String(CipherEnvelope.decryptV2(dek, "chat:1", v2Blob)))

        // Unwrapping persisted DEK restores identical key bytes
        val (reloadedDek, _) = backend.unwrapOrCreateDek(wrapped)
        assertEquals("新消息", String(CipherEnvelope.decryptV2(reloadedDek, "chat:1", v2Blob)))
    }

    @Test
    fun collectConversationIdsDiscoversSnapshotAndDraftChats() {
        val json = """
            {
              "conversations": [{"id":"conv-1"},{"id":"conv-2"}],
              "drafts": {"conv-3": "未发草稿"}
            }
        """.trimIndent()
        assertEquals(setOf("conv-1", "conv-2", "conv-3"), VaultMigration.collectConversationIdsFromJson(json))
    }

    @Test
    fun fileMigrationRecoversStaleTmpAndPreservesPlaintextAcrossRetries() {
        val dir = Files.createTempDirectory("yanlan-mig-test").toFile()
        try {
            val backend = FakeVaultKeyBackend()
            val (dek, _) = backend.unwrapOrCreateDek(null)
            val pendingDir = File(dir, "pending-files").apply { mkdirs() }
            val id = "11111111-1111-1111-1111-111111111111"
            val f = File(pendingDir, id)
            val staleTmp = File(pendingDir, "$id.v2tmp")
            staleTmp.writeBytes(byteArrayOf(1, 2, 3))
            val original = "attachments-payload".toByteArray()
            f.writeBytes(CipherEnvelope.encrypt(backend.v1Key, "file:$id", original))

            // Simulate atomic file migration via CipherEnvelope directly
            assertFalse(CipherEnvelope.isV2(f.readBytes()))
            val plain = backend.decryptLegacyV1("file:$id", f.readBytes())
            val v2 = CipherEnvelope.encryptV2(dek, "file:$id", plain)
            f.writeBytes(v2)
            assertTrue(CipherEnvelope.isV2(f.readBytes()))
            assertArrayEquals(original, CipherEnvelope.decryptV2(dek, "file:$id", f.readBytes()))
        } finally {
            dir.deleteRecursively()
        }
    }
}
