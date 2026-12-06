package im.maomao.yanlan

import android.app.KeyguardManager
import android.content.Context
import android.database.sqlite.SQLiteBlobTooBigException
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.Build
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.UserNotAuthenticatedException
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.util.UUID
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * Android instrumentation test exercising REAL AndroidKeyStore (`yanlan.local.v1` -> `yanlan.local.wrap.v2`
 * envelope DEK migration), interrupted migration recovery, background 5-minute monotonic lock policy,
 * and (when `realFiveMinuteKeystore=true` is passed) an actual 310-second foreground Keystore endurance check.
 */
@RunWith(AndroidJUnit4::class)
class VaultKeystoreLifecycleTest {
    private class LegacyV2Helper(context: Context, name: String) : SQLiteOpenHelper(context, name, null, 2) {
        override fun onCreate(db: SQLiteDatabase) {
            for (v in 1..2) {
                val sql = context.assets.open("local-migrations/%03d.sql".format(v)).bufferedReader().use { it.readText() }
                sql.split(';').filter { it.isNotBlank() }.forEach { db.execSQL(it) }
            }
        }
        override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) {}
        private val context: Context = context
    }

    private fun sha256Hex(k: String): String =
        MessageDigest.getInstance("SHA-256").digest(k.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun ensureV1Key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (ks.containsAlias(AndroidVaultKeyBackend.ALIAS_V1)) {
            ks.deleteEntry(AndroidVaultKeyBackend.ALIAS_V1)
        }
        val builder = KeyGenParameterSpec.Builder(
            AndroidVaultKeyBackend.ALIAS_V1,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setUserAuthenticationRequired(true)
        if (Build.VERSION.SDK_INT >= 30) {
            builder.setUserAuthenticationParameters(
                300,
                KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
            )
        } else {
            @Suppress("DEPRECATION")
            builder.setUserAuthenticationValidityDurationSeconds(300)
        }
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(builder.build())
            generateKey()
        }
        return ks.getKey(AndroidVaultKeyBackend.ALIAS_V1, null) as SecretKey
    }

    @Test
    fun migratesLegacyV1SqliteAndFilesWithRealKeystoreAndSurvivesForegroundOverFiveMinutes() {
        val instrument = InstrumentationRegistry.getInstrumentation()
        val app = instrument.targetContext
        val km = app.getSystemService(KeyguardManager::class.java)
        Assume.assumeTrue("Device lock PIN must be set on emulator for Keystore auth test", km.isDeviceSecure)

        // Clean any prior test DB/keys
        val testDbName = "yanlan-test-vault-mig.db"
        app.deleteDatabase(testDbName)
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (ks.containsAlias(AndroidVaultKeyBackend.ALIAS_WRAP_V2)) ks.deleteEntry(AndroidVaultKeyBackend.ALIAS_WRAP_V2)

        val pendingDir = File(app.filesDir, "pending-files").apply { mkdirs() }
        val fileUuid = UUID.randomUUID().toString()
        val pendingFile = File(pendingDir, fileUuid)
        val staleTmp = File(pendingDir, "$fileUuid.v2tmp")

        try {
            val v1Key = ensureV1Key()
            val snapshotJson = JSONObject()
                .put("conversations", JSONArray().put(JSONObject().put("id", "c1")))
                .put("drafts", JSONObject())
                .toString()
            val chatJson = """[{"id":"m1","content":"旧版本地加密消息"}]"""
            val draftText = "尚未发送的草稿"
            val filePayload = "old-encrypted-attachment-bytes".toByteArray()

            // Seed legacy SQLite v2 DB encrypted strictly with yanlan.local.v1 (no YLV2 magic)
            LegacyV2Helper(app, testDbName).use { helper ->
                val db = helper.writableDatabase
                fun putLegacyRecord(k: String, v: String) {
                    db.execSQL(
                        "INSERT OR REPLACE INTO records(id,value) VALUES(?,?)",
                        arrayOf(sha256Hex(k), CipherEnvelope.encrypt(v1Key, k, v.toByteArray())),
                    )
                }
                putLegacyRecord("ui.snapshot", snapshotJson)
                putLegacyRecord("chat:c1", chatJson)
                putLegacyRecord("draft:c1", draftText)
                putLegacyRecord("auth.cookies", """["yanlan_session=fixture"]""")
                putLegacyRecord("send.pending", """[{"cid":"c1","text":"待发送"}]""")
                putLegacyRecord("file:$fileUuid", """{"id":"$fileUuid","name":"photo.jpg","mime":"image/jpeg","size":${filePayload.size},"kind":"pending-files","uploadKey":"$fileUuid"}""")

                val opId = sha256Hex("op-legacy-1")
                db.execSQL("INSERT INTO operations(id,payload) VALUES(?,?)", arrayOf(opId, CipherEnvelope.encrypt(v1Key, opId, """{"path":"/api/v1/test","status":"outcome_unknown"}""".toByteArray())))
                val memId = sha256Hex("memory:/x:1")
                db.execSQL("INSERT INTO memory_versions(id,payload) VALUES(?,?)", arrayOf(memId, CipherEnvelope.encrypt(v1Key, memId, "mem-v1".toByteArray())))
            }
            pendingFile.writeBytes(CipherEnvelope.encrypt(v1Key, "file:$fileUuid", filePayload))
            staleTmp.writeBytes(byteArrayOf(9, 9, 9)) // Simulate crashed prior tmp file

            // Upgrade DB to v3 and unlock -> runs real v1 -> v2 migration
            var fakeElapsed = 10_000L
            val vault = LocalVault(app, AndroidVaultKeyBackend(app), { fakeElapsed }, testDbName)
            vault.unlock()

            assertFalse("stale .v2tmp should be cleaned", staleTmp.exists())
            assertTrue("pending file migrated to YLV2", CipherEnvelope.isV2(pendingFile.readBytes()))
            assertArrayEquals(filePayload, vault.decrypt("file:$fileUuid", pendingFile.readBytes()))
            assertEquals(chatJson, vault.get("chat:c1"))
            assertEquals(draftText, vault.get("draft:c1"))
            assertEquals("""["yanlan_session=fixture"]""", vault.get("auth.cookies"))
            assertEquals("""[{"cid":"c1","text":"待发送"}]""", vault.get("send.pending"))
            assertEquals(1, vault.journal("operations").length())
            assertEquals(1, vault.journal("memory_versions").length())

            // An inactive chat can exceed the SQLite CursorWindow even though
            // its encrypted record is within the vault's write limit.
            val inactiveChat = "chat:large-fixture"
            vault.put(inactiveChat, JSONArray().put("x".repeat(12 * 1024 * 1024)).toString())
            fun inactiveRecordFingerprint(): Pair<Int, String> = vault.readableDatabase.rawQuery(
                "SELECT length(value), hex(substr(value, 1, 32)) FROM records WHERE id=?",
                arrayOf(sha256Hex(inactiveChat)),
            ).use {
                assertTrue(it.moveToFirst())
                it.getInt(0) to it.getString(1)
            }
            val originalInactiveRecord = inactiveRecordFingerprint()
            assertThrows(SQLiteBlobTooBigException::class.java) { vault.get(inactiveChat) }
            val newestPage = JSONArray().put(JSONObject().put("id", "fiction-cloud-message"))
            val compactSnapshot = JSONObject(snapshotJson).put(
                "conversations",
                JSONArray().put(JSONObject().put("id", "c1").put("messages", JSONArray()))
                    .put(JSONObject().put("id", "large-fixture").put("messages", newestPage)),
            )
            vault.commitSnapshot(compactSnapshot.toString(), JSONObject.quote("fixture-cursor"))
            assertEquals("\"fixture-cursor\"", vault.get("sync.cursor"))
            assertEquals(originalInactiveRecord, inactiveRecordFingerprint())
            val committedSnapshot = JSONObject(vault.get("ui.snapshot")!!)
            val longChat = committedSnapshot.getJSONArray("conversations").getJSONObject(1)
            assertEquals(0, longChat.getJSONArray("messages").length())
            assertEquals(chatJson, vault.get("chat:c1"))
            assertEquals(draftText, vault.get("draft:c1"))

            // Verify foreground > 5 min on injected monotonic clock stays unlocked
            fakeElapsed += 600_000L
            assertTrue(vault.unlocked)
            vault.put("draft:c1", "前台十分钟后继续写草稿")
            assertEquals("前台十分钟后继续写草稿", vault.get("draft:c1"))

            // Background < 5 min -> returns unlocked
            vault.onBackgrounded()
            fakeElapsed += 290_000L
            assertFalse(vault.onForegrounded())
            assertTrue(vault.unlocked)

            // Background >= 5 min -> locks immediately on foreground
            vault.onBackgrounded()
            fakeElapsed += 300_000L
            assertTrue(vault.onForegrounded())
            assertFalse(vault.unlocked)
            vault.close()

            // Optional real 310s wall-clock Keystore test when requested by CI
            val runRealFiveMin = InstrumentationRegistry.getArguments().getString("realFiveMinuteKeystore") == "true"
            if (runRealFiveMin) {
                val realV1 = ensureV1Key()
                val realVault = LocalVault(app, AndroidVaultKeyBackend(app), { SystemClock.elapsedRealtime() }, testDbName)
                realVault.unlock()
                realVault.put("endurance.check", "start")
                // Wait 310 real seconds in foreground (past the 300s Keystore validity window!)
                for (step in 1..31) {
                    SystemClock.sleep(10_000L)
                    realVault.put("endurance.tick", step.toString())
                    assertEquals(step.toString(), realVault.get("endurance.tick"))
                }
                assertEquals("start", realVault.get("endurance.check"))
                // Verify direct v1 Keystore key actually expired after 300s while v2 DEK stayed working!
                var v1Expired = false
                try {
                    CipherEnvelope.encrypt(realV1, "probe", byteArrayOf(1))
                } catch (_: UserNotAuthenticatedException) {
                    v1Expired = true
                }
                assertTrue("Direct v1 Keystore key must expire after 300s while v2 DEK stays functional", v1Expired)
                realVault.close()
            }
        } finally {
            pendingFile.delete()
            staleTmp.delete()
            app.deleteDatabase(testDbName)
        }
    }
}
