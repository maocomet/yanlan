package im.maomao.yanlan

import android.content.Context
import android.database.sqlite.SQLiteBlobTooBigException
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.SystemClock
import android.security.keystore.UserNotAuthenticatedException
import java.security.MessageDigest
import javax.crypto.AEADBadTagException
import javax.crypto.spec.SecretKeySpec

/**
 * SQLite + encrypted file vault backed by Keystore envelope encryption (`YLV2` DEK)
 * and monotonic background-only 5-minute lock policy.
 */
class LocalVault(
    private val context: Context,
    private val keyBackend: VaultKeyBackend = AndroidVaultKeyBackend(context),
    clock: () -> Long = { SystemClock.elapsedRealtime() },
    dbName: String = "yanlan-private.db",
) : SQLiteOpenHelper(context, dbName, null, 3) {

    private val lockPolicy = VaultLockPolicy(clock)
    @Volatile
    private var dekKey: SecretKeySpec? = null

    val unlocked: Boolean
        get() = lockPolicy.isUnlocked() && dekKey != null

    override fun onCreate(db: SQLiteDatabase) {
        migration(db, 1)
        migration(db, 2)
        migration(db, 3)
    }

    override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) {
        // Fail closed rather than wiping unsynchronised drafts on unknown schema.
        require(old >= 1 && new <= 3) { "Unsupported local migration" }
        for (v in old + 1..new) migration(db, v)
    }

    override fun onDowngrade(db: SQLiteDatabase, old: Int, new: Int) {
        error("Local data downgrade is not supported")
    }

    private fun migration(db: SQLiteDatabase, version: Int) {
        val sql = context.assets.open("local-migrations/%03d.sql".format(version))
            .bufferedReader()
            .use { it.readText() }
        sql.split(';').filter { it.isNotBlank() }.forEach { db.execSQL(it) }
    }

    @Synchronized
    fun operation(key: String, json: String) {
        writableDatabase.execSQL(
            "INSERT OR REPLACE INTO operations(id,payload) VALUES(?,?)",
            arrayOf(id(key), encrypt(id(key), json.toByteArray())),
        )
    }

    @Synchronized
    fun rememberVersion(path: String, value: String) {
        val hash = id(value)
        val k = "memory:$path:$hash"
        writableDatabase.execSQL(
            "INSERT OR IGNORE INTO memory_versions(id,payload) VALUES(?,?)",
            arrayOf(id(k), encrypt(id(k), value.toByteArray())),
        )
    }

    @Synchronized
    fun journal(table: String): org.json.JSONArray {
        require(table in setOf("operations", "memory_versions"))
        requireUnlocked()
        val out = org.json.JSONArray()
        readableDatabase.rawQuery("SELECT id,payload FROM $table", null).use { cursor ->
            while (cursor.moveToNext()) {
                out.put(
                    org.json.JSONObject()
                        .put("id", cursor.getString(0))
                        .put("data", String(decrypt(cursor.getString(0), cursor.getBlob(1)))),
                )
            }
        }
        return out
    }

    @Synchronized
    fun unlock() {
        keyBackend.ensureDeviceSecure()
        val db = writableDatabase
        val existingWrapped = VaultMigration.getMetaBytes(db, "dek.wrapped.v2")
        val (spec, newlyWrapped) = try {
            keyBackend.unwrapOrCreateDek(existingWrapped)
        } catch (e: UserNotAuthenticatedException) {
            lock()
            throw IllegalStateException("LOCAL_LOCKED", e)
        }
        if (newlyWrapped != null) {
            VaultMigration.putMeta(db, "dek.wrapped.v2", newlyWrapped)
        }
        dekKey = spec
        lockPolicy.onUnlocked()

        try {
            VaultMigration.migrateIfNeeded(db, context.filesDir, spec, keyBackend)
        } catch (e: MigrationNeedsReauthException) {
            lock()
            throw IllegalStateException("LOCAL_LOCKED", e)
        }
    }

    fun requireUnlocked() {
        if (!lockPolicy.checkAccess() || dekKey == null) {
            clearSessionKey()
            error("LOCAL_LOCKED")
        }
    }

    fun onBackgrounded(): Long? = lockPolicy.onBackgrounded()

    /** Returns true if the background 5-minute deadline elapsed and vault is now locked. */
    @Synchronized
    fun onForegrounded(): Boolean {
        val expired = lockPolicy.onForegrounded()
        if (expired || !lockPolicy.isUnlocked()) {
            clearSessionKey()
        }
        return expired
    }

    fun shouldLockOnTimer(): Boolean = lockPolicy.shouldLockOnTimer()

    @Synchronized
    fun lock() {
        lockPolicy.lock()
        clearSessionKey()
    }

    private fun clearSessionKey() {
        val current = dekKey
        dekKey = null
        if (current != null) {
            runCatching { current.destroy() }
        }
    }

    private fun id(k: String): String =
        MessageDigest.getInstance("SHA-256").digest(k.toByteArray()).joinToString("") { "%02x".format(it) }

    fun encrypt(k: String, bytes: ByteArray): ByteArray {
        requireUnlocked()
        val key = dekKey ?: error("LOCAL_LOCKED")
        return CipherEnvelope.encryptV2(key, k, bytes)
    }

    fun decrypt(k: String, bytes: ByteArray): ByteArray {
        requireUnlocked()
        val key = dekKey ?: error("LOCAL_LOCKED")
        if (CipherEnvelope.isV2(bytes)) {
            val v2Attempt = runCatching { CipherEnvelope.decryptV2(key, k, bytes) }
            if (v2Attempt.isSuccess) return v2Attempt.getOrThrow()
            val err = v2Attempt.exceptionOrNull()
            if (err is AEADBadTagException && keyBackend.hasLegacyV1Key()) {
                return decryptLegacyWithLockCheck(k, bytes)
            }
            throw err ?: IllegalStateException("DECRYPT_FAILED")
        }
        return decryptLegacyWithLockCheck(k, bytes)
    }

    /**
     * Reads non-critical cache entries (`http:*`, `media.mime:*`, cached media files) safely.
     * If a legacy v1 cache blob fails auth after >5 min in foreground, treats it as a cache miss
     * so normal foreground operation stays uninterrupted.
     */
    fun decryptMediaCache(path: String, bytes: ByteArray): ByteArray? {
        requireUnlocked()
        val key = dekKey ?: error("LOCAL_LOCKED")
        if (CipherEnvelope.isV2(bytes)) {
            return runCatching { CipherEnvelope.decryptV2(key, path, bytes) }.getOrNull()
        }
        return runCatching { keyBackend.decryptLegacyV1(path, bytes) }.getOrNull()
    }

    private fun decryptLegacyWithLockCheck(k: String, bytes: ByteArray): ByteArray {
        return try {
            keyBackend.decryptLegacyV1(k, bytes)
        } catch (e: UserNotAuthenticatedException) {
            lock()
            throw IllegalStateException("LOCAL_LOCKED", e)
        }
    }

    @Synchronized
    fun put(k: String, value: String) {
        require(k.length <= 500 && value.toByteArray().size <= 24 * 1024 * 1024)
        writableDatabase.execSQL(
            "INSERT OR REPLACE INTO records(id,value) VALUES(?,?)",
            arrayOf(id(k), encrypt(k, value.toByteArray())),
        )
    }

    @Synchronized
    fun get(k: String): String? {
        requireUnlocked()
        val blob = readableDatabase.rawQuery(
            "SELECT value FROM records WHERE id=?",
            arrayOf(id(k)),
        ).use { if (it.moveToFirst()) it.getBlob(0) else null } ?: return null
        val plain = decrypt(k, blob)
        // Lazy upgrade: if a legacy v1 record is read while unlocked, upgrade it in place to v2.
        if (!CipherEnvelope.isV2(blob)) {
            runCatching {
                val upgraded = encrypt(k, plain)
                writableDatabase.execSQL(
                    "UPDATE records SET value=? WHERE id=?",
                    arrayOf(upgraded, id(k)),
                )
            }
        }
        return String(plain)
    }

    @Synchronized
    fun getCached(k: String): String? {
        requireUnlocked()
        val blob = readableDatabase.rawQuery(
            "SELECT value FROM records WHERE id=?",
            arrayOf(id(k)),
        ).use { if (it.moveToFirst()) it.getBlob(0) else null } ?: return null
        val key = dekKey ?: error("LOCAL_LOCKED")
        val plain = if (CipherEnvelope.isV2(blob)) {
            runCatching { CipherEnvelope.decryptV2(key, k, blob) }.getOrNull()
        } else {
            runCatching { keyBackend.decryptLegacyV1(k, blob) }.getOrNull()
        } ?: return null
        if (!CipherEnvelope.isV2(blob)) {
            runCatching {
                writableDatabase.execSQL(
                    "UPDATE records SET value=? WHERE id=?",
                    arrayOf(encrypt(k, plain), id(k)),
                )
            }
        }
        return String(plain)
    }

    @Synchronized
    fun removeKey(k: String) {
        writableDatabase.execSQL("DELETE FROM records WHERE id=?", arrayOf(id(k)))
    }

    @Synchronized
    fun putRecallCache(kind: String, scopeOwner: String, cacheKey: String, json: String, maxEntries: Int = 30) {
        requireUnlocked()
        if (getCached("auth.loggedout") == "true" || scopeOwner.isBlank()) return
        val fullKey = "recall:$kind:${id(scopeOwner)}:$cacheKey"
        val indexKey = "recall:idx:$kind"
        val existing = getCached(indexKey)?.let { runCatching { org.json.JSONArray(it) }.getOrNull() } ?: org.json.JSONArray()
        val list = mutableListOf<String>()
        for (i in 0 until existing.length()) {
            val item = existing.optString(i)
            if (item.isNotBlank() && item != fullKey) list.add(item)
        }
        list.add(fullKey)
        while (list.size > maxEntries) {
            removeKey(list.removeAt(0))
        }
        put(fullKey, json)
        put(indexKey, org.json.JSONArray(list).toString())
    }

    @Synchronized
    fun getRecallCache(kind: String, scopeOwner: String, cacheKey: String): String? {
        requireUnlocked()
        if (getCached("auth.loggedout") == "true" || scopeOwner.isBlank()) return null
        return getCached("recall:$kind:${id(scopeOwner)}:$cacheKey")
    }

    @Synchronized
    fun clearRecallCache() {
        for (kind in listOf("cmp", "dtl")) {
            val indexKey = "recall:idx:$kind"
            if (unlocked) {
                val arr = getCached(indexKey)?.let { runCatching { org.json.JSONArray(it) }.getOrNull() }
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val k = arr.optString(i)
                        if (k.isNotBlank()) removeKey(k)
                    }
                }
            }
            removeKey(indexKey)
        }
    }

    // Overlay per-chat edits on the legacy compact snapshot, including an explicitly cleared draft.
    @Synchronized
    fun snapshotWithDrafts(): String? {
        val snapshot = get("ui.snapshot") ?: return null
        val data = org.json.JSONObject(snapshot)
        val drafts = data.optJSONObject("drafts") ?: org.json.JSONObject()
        val chats = data.optJSONArray("conversations") ?: org.json.JSONArray()
        for (i in 0 until chats.length()) {
            val cid = chats.getJSONObject(i).getString("id")
            get("draft:$cid")?.let { drafts.put(cid, it) }
        }
        return data.put("drafts", drafts).toString()
    }

    @Synchronized
    fun commitSnapshot(json: String, cursor: String) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            snapshot(json)
            put("sync.cursor", cursor)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    fun snapshot(json: String) {
        val data = org.json.JSONObject(json)
        val conversations = data.optJSONArray("conversations") ?: org.json.JSONArray()
        val db = writableDatabase
        val ownTransaction = !db.inTransaction()
        if (ownTransaction) db.beginTransaction()
        try {
            for (i in 0 until conversations.length()) {
                val c = conversations.getJSONObject(i)
                val id = c.getString("id")
                val messages = c.optJSONArray("messages")
                c.put("messages", org.json.JSONArray())
                // Empty arrays in compact snapshots leave cached pages alone.
                if (messages == null || messages.length() == 0) continue
                val existing = try {
                    get("chat:$id")
                } catch (_: SQLiteBlobTooBigException) {
                    // Preserve the older encrypted history in place.
                    continue
                }
                val content = messages.toString()
                if (existing != content) put("chat:$id", content)
            }
            put("ui.snapshot", data.toString())
            if (ownTransaction) db.setTransactionSuccessful()
        } finally {
            if (ownTransaction) db.endTransaction()
        }
    }

    fun privateBytes(): Long = context.getDatabasePath("yanlan-private.db").length()

    @Synchronized
    override fun close() {
        clearSessionKey()
        lockPolicy.lock()
        super.close()
    }
}
