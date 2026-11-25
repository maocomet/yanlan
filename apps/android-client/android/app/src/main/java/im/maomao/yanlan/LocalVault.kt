package im.maomao.yanlan

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.app.KeyguardManager
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** SQLite contains only opaque record identifiers and AES-GCM authenticated ciphertext. */
class LocalVault(private val context: Context) : SQLiteOpenHelper(context, "yanlan-private.db", null, 2) {
    private val alias = "yanlan.local.v1"
    @Volatile var unlocked = false
    private var until = 0L
    override fun onCreate(db: SQLiteDatabase) {
        migration(db,1);migration(db,2)
    }
    override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) {
        // Fail closed rather than wiping unsynchronised drafts on unknown schema.
        require(old >= 1 && new <= 2) { "Unsupported local migration" }; for(v in old+1..new)migration(db,v)
    }
    override fun onDowngrade(db: SQLiteDatabase, old: Int, new: Int) { error("Local data downgrade is not supported") }
    private fun migration(db: SQLiteDatabase, version: Int) {
        val sql=context.assets.open("local-migrations/%03d.sql".format(version)).bufferedReader().use{it.readText()}
        sql.split(';').filter{it.isNotBlank()}.forEach{db.execSQL(it)}
    }
    @Synchronized fun operation(key: String, json: String) {
        writableDatabase.execSQL("INSERT OR REPLACE INTO operations(id,payload) VALUES(?,?)",arrayOf(id(key),encrypt(id(key),json.toByteArray())))
    }
    @Synchronized fun rememberVersion(path: String, value: String) {
        val hash=id(value);val k="memory:$path:$hash"
        writableDatabase.execSQL("INSERT OR IGNORE INTO memory_versions(id,payload) VALUES(?,?)",arrayOf(id(k),encrypt(id(k),value.toByteArray())))
    }
    @Synchronized fun journal(table: String): org.json.JSONArray {
        require(table in setOf("operations","memory_versions"));requireUnlocked()
        val out=org.json.JSONArray()
        readableDatabase.rawQuery("SELECT id,payload FROM $table",null).use{cursor ->
            while(cursor.moveToNext())out.put(org.json.JSONObject().put("id",cursor.getString(0)).put("data",String(decrypt(cursor.getString(0),cursor.getBlob(1)))))
        }
        return out
    }
    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!store.containsAlias(alias)) {
            require(context.getSystemService(KeyguardManager::class.java).isDeviceSecure) { "SYSTEM_LOCK_REQUIRED" }
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setUserAuthenticationRequired(true).setUserAuthenticationValidityDurationSeconds(300).build())
                generateKey()
            }
        }
        return store.getKey(alias, null) as SecretKey
    }
    fun unlock() { key(); unlocked=true; until=System.currentTimeMillis()+300_000 }
    fun requireUnlocked() { check(unlocked && System.currentTimeMillis()<until) { "LOCAL_LOCKED" } }
    fun lock() { unlocked=false;until=0 }
    private fun id(k: String)=MessageDigest.getInstance("SHA-256").digest(k.toByteArray()).joinToString(""){"%02x".format(it)}
    fun encrypt(k: String, bytes: ByteArray): ByteArray {
        requireUnlocked();return CipherEnvelope.encrypt(key(),k,bytes)
    }
    fun decrypt(k: String, bytes: ByteArray): ByteArray {
        requireUnlocked();return CipherEnvelope.decrypt(key(),k,bytes)
    }
    @Synchronized fun put(k: String, value: String) {
        require(k.length<=500 && value.toByteArray().size<=24*1024*1024)
        writableDatabase.execSQL("INSERT OR REPLACE INTO records(id,value) VALUES(?,?)", arrayOf(id(k),encrypt(k,value.toByteArray())))
    }
    @Synchronized fun get(k: String): String? {
        requireUnlocked()
        return readableDatabase.rawQuery("SELECT value FROM records WHERE id=?", arrayOf(id(k))).use { if(it.moveToFirst())String(decrypt(k,it.getBlob(0)))else null }
    }
    // Overlay per-chat edits on the legacy compact snapshot, including an explicitly cleared draft.
    @Synchronized fun snapshotWithDrafts(): String? {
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
    @Synchronized fun commitSnapshot(json: String, cursor: String) {
        val db=writableDatabase;db.beginTransaction()
        try{snapshot(json);put("sync.cursor",cursor);db.setTransactionSuccessful()}finally{db.endTransaction()}
    }
    @Synchronized fun snapshot(json: String) {
        val data=org.json.JSONObject(json)
        val conversations=data.optJSONArray("conversations")?:org.json.JSONArray()
        val db=writableDatabase;val ownTransaction=!db.inTransaction()
        if(ownTransaction)db.beginTransaction()
        try{
            for(i in 0 until conversations.length()){
                val c=conversations.getJSONObject(i);val id=c.getString("id")
                val messages=c.optJSONArray("messages")
                if (messages != null) {
                    val existing = get("chat:$id")
                    if (messages.length() > 0 || existing == null) {
                        val content = messages.toString()
                        if (existing != content) put("chat:$id",content)
                    }
                }
                c.put("messages",org.json.JSONArray())
            }
            put("ui.snapshot",data.toString())
            if(ownTransaction)db.setTransactionSuccessful()
        }finally{if(ownTransaction)db.endTransaction()}
    }
    fun privateBytes()=context.getDatabasePath("yanlan-private.db").length()
}
