package im.maomao.yanlan

import android.database.sqlite.SQLiteDatabase
import android.security.keystore.UserNotAuthenticatedException
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.UUID
import javax.crypto.SecretKey

class MigrationNeedsReauthException : RuntimeException("MIGRATION_NEEDS_REAUTH")

/**
 * Crash-safe, idempotent, verifiable migration from legacy direct Keystore key `yanlan.local.v1`
 * to envelope-encrypted `YLV2` DEK format across SQLite records, journals, and encrypted files.
 */
object VaultMigration {
    const val META_STATE_KEY = "migration.v2.state"
    const val STATE_IN_PROGRESS = "in_progress"
    const val STATE_COMPLETE = "complete"

    private val STATIC_RECORD_KEYS = listOf(
        "auth.cookies",
        "auth.owner",
        "auth.loggedout",
        "ui.snapshot",
        "send.pending",
        "sync.cursor",
        "sync.latest",
        "storage.policy",
        "diagnostics.events",
        "camera.pending",
        "call.pendingEnd",
    )

    fun sha256Hex(k: String): String =
        MessageDigest.getInstance("SHA-256").digest(k.toByteArray()).joinToString("") { "%02x".format(it) }

    fun getMeta(db: SQLiteDatabase, key: String): String? {
        return db.rawQuery("SELECT value FROM vault_meta WHERE key=?", arrayOf(key)).use { c ->
            if (c.moveToFirst()) String(c.getBlob(0), Charsets.UTF_8) else null
        }
    }

    fun getMetaBytes(db: SQLiteDatabase, key: String): ByteArray? {
        return db.rawQuery("SELECT value FROM vault_meta WHERE key=?", arrayOf(key)).use { c ->
            if (c.moveToFirst()) c.getBlob(0) else null
        }
    }

    fun putMeta(db: SQLiteDatabase, key: String, value: ByteArray) {
        db.execSQL("INSERT OR REPLACE INTO vault_meta(key,value) VALUES(?,?)", arrayOf(key, value))
    }

    fun migrateIfNeeded(
        db: SQLiteDatabase,
        filesDir: File,
        dek: SecretKey,
        backend: VaultKeyBackend,
    ) {
        if (getMeta(db, META_STATE_KEY) == STATE_COMPLETE) return
        if (!backend.hasLegacyV1Key()) {
            putMeta(db, META_STATE_KEY, STATE_COMPLETE.toByteArray(Charsets.UTF_8))
            return
        }

        putMeta(db, META_STATE_KEY, STATE_IN_PROGRESS.toByteArray(Charsets.UTF_8))

        // 1. Discover all critical record keys deterministically.
        val keysToMigrate = linkedSetOf<String>()
        keysToMigrate.addAll(STATIC_RECORD_KEYS)

        // Read ui.snapshot / send.pending / sync.latest (supporting v1 or v2) to discover chat:* and draft:*
        for (snapshotKey in listOf("ui.snapshot", "send.pending", "sync.latest")) {
            val plain = readRecordTextDual(db, snapshotKey, dek, backend) ?: continue
            collectConversationIdsFromJson(plain).forEach { cid ->
                keysToMigrate.add("chat:$cid")
                keysToMigrate.add("draft:$cid")
            }
        }

        // Scan pending-files and downloads directories to discover file:*, transfer:*, download.ref:*
        val fileIds = mutableListOf<Pair<String, File>>()
        for (kind in listOf("pending-files", "downloads")) {
            val dir = File(filesDir, kind)
            dir.listFiles().orEmpty().forEach { f ->
                if (f.name.endsWith(".v2tmp")) {
                    f.delete()
                } else if (f.isFile && runCatching { UUID.fromString(f.name) }.isSuccess) {
                    keysToMigrate.add("file:${f.name}")
                    keysToMigrate.add("transfer:${f.name}")
                    fileIds.add(f.name to f)
                }
            }
        }

        // 2. Migrate discovered `records` rows atomically per batch.
        migrateRecordKeys(db, keysToMigrate, dek, backend)

        // 3. Migrate all `operations` & `memory_versions` rows (AAD = opaque row id).
        migrateJournalTable(db, "operations", dek, backend)
        migrateJournalTable(db, "memory_versions", dek, backend)

        // 4. Migrate encrypted files in `pending-files` & `downloads` atomically via .v2tmp.
        for ((uuid, file) in fileIds) {
            migrateFile(file, "file:$uuid", dek, backend)
        }

        // 5. Mark migration complete only after all critical records, journals, and files are verified YLV2.
        putMeta(db, META_STATE_KEY, STATE_COMPLETE.toByteArray(Charsets.UTF_8))

        // 6. Clean up legacy key only if zero non-v2 rows remain in `records` (otherwise keep v1 for lazy cache fallback).
        val remainingV1 = db.rawQuery(
            "SELECT count(*) FROM records WHERE length(value) < 4 OR substr(value, 1, 4) != X'594C5632'",
            null,
        ).use { c -> if (c.moveToFirst()) c.getLong(0) else 0L }
        if (remainingV1 == 0L) {
            runCatching { backend.deleteLegacyV1Key() }
        }
    }

    private fun readRecordTextDual(
        db: SQLiteDatabase,
        key: String,
        dek: SecretKey,
        backend: VaultKeyBackend,
    ): String? {
        val blob = db.rawQuery(
            "SELECT value FROM records WHERE id=?",
            arrayOf(sha256Hex(key)),
        ).use { c -> if (c.moveToFirst()) c.getBlob(0) else null } ?: return null

        val plain = decryptDual(key, blob, dek, backend)
        return String(plain, Charsets.UTF_8)
    }

    private fun decryptDual(
        aad: String,
        blob: ByteArray,
        dek: SecretKey,
        backend: VaultKeyBackend,
    ): ByteArray {
        if (CipherEnvelope.isV2(blob)) {
            val v2Attempt = runCatching { CipherEnvelope.decryptV2(dek, aad, blob) }
            if (v2Attempt.isSuccess) return v2Attempt.getOrThrow()
        }
        return try {
            backend.decryptLegacyV1(aad, blob)
        } catch (e: UserNotAuthenticatedException) {
            throw MigrationNeedsReauthException().apply { initCause(e) }
        }
    }

    private fun migrateRecordKeys(
        db: SQLiteDatabase,
        keys: Iterable<String>,
        dek: SecretKey,
        backend: VaultKeyBackend,
    ) {
        val pendingUpdates = mutableListOf<Pair<String, ByteArray>>()
        for (k in keys) {
            val rowId = sha256Hex(k)
            val blob = db.rawQuery("SELECT value FROM records WHERE id=?", arrayOf(rowId)).use { c ->
                if (c.moveToFirst()) c.getBlob(0) else null
            } ?: continue
            if (CipherEnvelope.isV2(blob) && runCatching { CipherEnvelope.decryptV2(dek, k, blob) }.isSuccess) {
                continue
            }
            val plain = decryptDual(k, blob, dek, backend)
            val reEncrypted = CipherEnvelope.encryptV2(dek, k, plain)
            check(CipherEnvelope.decryptV2(dek, k, reEncrypted).contentEquals(plain)) {
                "V2_VERIFICATION_FAILED"
            }
            pendingUpdates.add(rowId to reEncrypted)
            if (pendingUpdates.size >= 25) {
                commitRecordBatch(db, pendingUpdates)
                pendingUpdates.clear()
            }
        }
        if (pendingUpdates.isNotEmpty()) {
            commitRecordBatch(db, pendingUpdates)
        }
    }

    private fun commitRecordBatch(db: SQLiteDatabase, batch: List<Pair<String, ByteArray>>) {
        db.beginTransaction()
        try {
            for ((id, value) in batch) {
                db.execSQL("UPDATE records SET value=? WHERE id=?", arrayOf(value, id))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    private fun migrateJournalTable(
        db: SQLiteDatabase,
        table: String,
        dek: SecretKey,
        backend: VaultKeyBackend,
    ) {
        require(table == "operations" || table == "memory_versions")
        val rows = mutableListOf<Pair<String, ByteArray>>()
        db.rawQuery("SELECT id, payload FROM $table", null).use { c ->
            while (c.moveToNext()) {
                rows.add(c.getString(0) to c.getBlob(1))
            }
        }
        val batch = mutableListOf<Pair<String, ByteArray>>()
        for ((rowId, blob) in rows) {
            if (CipherEnvelope.isV2(blob) && runCatching { CipherEnvelope.decryptV2(dek, rowId, blob) }.isSuccess) {
                continue
            }
            val plain = decryptDual(rowId, blob, dek, backend)
            val reEncrypted = CipherEnvelope.encryptV2(dek, rowId, plain)
            check(CipherEnvelope.decryptV2(dek, rowId, reEncrypted).contentEquals(plain)) {
                "V2_JOURNAL_VERIFICATION_FAILED"
            }
            batch.add(rowId to reEncrypted)
            if (batch.size >= 25) {
                commitJournalBatch(db, table, batch)
                batch.clear()
            }
        }
        if (batch.isNotEmpty()) {
            commitJournalBatch(db, table, batch)
        }
    }

    private fun commitJournalBatch(
        db: SQLiteDatabase,
        table: String,
        batch: List<Pair<String, ByteArray>>,
    ) {
        db.beginTransaction()
        try {
            for ((id, payload) in batch) {
                db.execSQL("UPDATE $table SET payload=? WHERE id=?", arrayOf(payload, id))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    private fun migrateFile(
        file: File,
        aad: String,
        dek: SecretKey,
        backend: VaultKeyBackend,
    ) {
        val raw = file.readBytes()
        if (CipherEnvelope.isV2(raw) && runCatching { CipherEnvelope.decryptV2(dek, aad, raw) }.isSuccess) {
            return
        }
        val plain = decryptDual(aad, raw, dek, backend)
        val v2 = CipherEnvelope.encryptV2(dek, aad, plain)
        check(CipherEnvelope.decryptV2(dek, aad, v2).contentEquals(plain)) {
            "V2_FILE_VERIFICATION_FAILED"
        }
        val tmp = File(file.parentFile, "${file.name}.v2tmp")
        try {
            FileOutputStream(tmp).use { out ->
                out.write(v2)
                out.fd.sync()
            }
            if (!tmp.renameTo(file)) {
                // Fallback on filesystems where renameTo fails over existing target
                file.writeBytes(v2)
                tmp.delete()
            }
        } catch (t: Throwable) {
            tmp.delete()
            throw t
        }
    }

    fun collectConversationIdsFromJson(raw: String): Set<String> {
        val ids = linkedSetOf<String>()
        runCatching {
            val trimmed = raw.trim()
            if (trimmed.startsWith("{")) {
                val obj = JSONObject(trimmed)
                val conversations = obj.optJSONArray("conversations")
                if (conversations != null) {
                    for (i in 0 until conversations.length()) {
                        val id = conversations.optJSONObject(i)?.optString("id").orEmpty()
                        if (id.isNotEmpty()) ids.add(id)
                    }
                }
                val drafts = obj.optJSONObject("drafts")
                drafts?.keys()?.forEach { k -> if (k.isNotEmpty()) ids.add(k) }
                obj.optString("conversationId").takeIf { it.isNotEmpty() }?.let { ids.add(it) }
                obj.optString("cid").takeIf { it.isNotEmpty() }?.let { ids.add(it) }
            } else if (trimmed.startsWith("[")) {
                val arr = JSONArray(trimmed)
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    o.optString("conversationId").takeIf { it.isNotEmpty() }?.let { ids.add(it) }
                    o.optString("cid").takeIf { it.isNotEmpty() }?.let { ids.add(it) }
                }
            }
        }
        return ids
    }
}
