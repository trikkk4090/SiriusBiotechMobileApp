package ru.sirius.biotech

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

internal const val CHAT_MESSAGE_LIMIT = 4000

internal data class ChatPeer(
    val id: String,
    val name: String,
    val organization: String,
    val hasAvatar: Boolean,
) {
    val initials get() = name.split(' ').mapNotNull { it.firstOrNull() }.take(2).joinToString("")

    companion object {
        private val serverId = Regex("[a-f0-9]{32}")

        fun fromPerson(person: Person): ChatPeer? = person.takeIf { serverId.matches(it.id) }?.let {
            ChatPeer(it.id, it.name, it.org, it.hasRemoteAvatar)
        }
    }
}

internal data class ChatMessage(
    val id: Long,
    val senderId: String,
    val peer: ChatPeer,
    val text: String,
    val sentAt: String,
    val mediaType: String? = null,
    val editedAt: String? = null,
    val revision: Long = 0,
    val deleted: Boolean = false,
) {
    companion object {
        fun fromJson(json: JSONObject): ChatMessage {
            val peer = json.getJSONObject("peer")
            return ChatMessage(
                json.getLong("id"), json.getString("senderId"),
                ChatPeer(peer.getString("id"), peer.getString("fullName"), peer.getString("organization"), peer.getBoolean("hasAvatar")),
                json.getString("text"), json.getString("sentAt"),
                json.optString("mediaType").takeIf(String::isNotBlank),
                json.optString("editedAt").takeIf(String::isNotBlank),
                json.optLong("revision"), json.optBoolean("deleted"),
            )
        }
    }
}

internal data class ChatPage(val messages: List<ChatMessage>, val hasMore: Boolean)
internal data class ChatChanges(val messages: List<ChatMessage>, val hasMore: Boolean, val nextAfter: Long)
internal data class ChatBadges(val newChats: Int = 0, val unreadByPeer: Map<String, Int> = emptyMap())

// Seeing the list acknowledges the tab, not the messages inside each conversation.
private const val NEW = 0
private const val LISTED = 1
private const val READ = 2

internal class ChatRepository(context: Context, private val account: AccountSession) {
    private val appContext = context.applicationContext
    private val cache = ChatCache.get(context)
    private val thumbnailSlots = Semaphore(3)
    private val thumbnails = object : LruCache<Long, ImageBitmap>(12 * 1024 * 1024) {
        override fun sizeOf(key: Long, value: ImageBitmap): Int = value.width * value.height * 4
    }
    private val changes = MutableStateFlow(0)
    val revision = changes.asStateFlow()

    suspend fun badges(listVisible: Boolean, openPeer: String?): ChatBadges = withContext(Dispatchers.IO) {
        val db = cache.writableDatabase
        if (openPeer != null) {
            db.execSQL("""UPDATE messages SET read_state=$READ
                WHERE account_id=? AND peer_id=? AND read_state<$READ AND deleted=0""",
                arrayOf(account.id, openPeer))
        } else if (listVisible) {
            db.execSQL("""UPDATE messages SET read_state=$LISTED
                WHERE account_id=? AND read_state=$NEW AND deleted=0""", arrayOf(account.id))
        }
        val counts = mutableMapOf<String, Int>()
        var newChats = 0
        db.rawQuery("""SELECT peer_id, COUNT(*), MIN(read_state) FROM messages
            WHERE account_id=? AND deleted=0 AND read_state<$READ GROUP BY peer_id""", arrayOf(account.id)
        ).use { rows ->
            while (rows.moveToNext()) {
                counts[rows.getString(0)] = rows.getInt(1)
                if (rows.getInt(2) == NEW) newChats++
            }
        }
        ChatBadges(newChats, counts)
    }

    suspend fun inbox(): List<ChatMessage> = withContext(Dispatchers.IO) {
        cache.readableDatabase.rawQuery(
            """SELECT * FROM messages WHERE account_id=? AND deleted=0 AND id IN
                (SELECT MAX(id) FROM messages WHERE account_id=? AND deleted=0 GROUP BY peer_id) ORDER BY id DESC""",
            arrayOf(account.id, account.id),
        ).use { it.messages() }
    }

    suspend fun history(peerId: String, limit: Int): ChatPage = withContext(Dispatchers.IO) {
        val messages = cache.readableDatabase.rawQuery(
            "SELECT * FROM messages WHERE account_id=? AND peer_id=? AND deleted=0 ORDER BY id DESC LIMIT ?",
            arrayOf(account.id, peerId, (limit + 1).toString()),
        ).use { it.messages() }
        ChatPage(messages.take(limit), messages.size > limit)
    }

    suspend fun sync() {
        var after = withContext(Dispatchers.IO) {
            cache.readableDatabase.rawQuery("SELECT last_id FROM sync_state WHERE account_id=?", arrayOf(account.id))
                .use { if (it.moveToFirst()) it.getLong(0) else 0L }
        }
        do {
            val page = AccountApi.chatChanges(account.token, after)
            if (page.nextAfter <= after) return
            after = page.nextAfter
            save(page.messages, after)
        } while (page.hasMore)
    }

    suspend fun send(peerId: String, text: String, clientId: String, upload: ChatUpload? = null) {
        val message = if (upload == null) AccountApi.sendChatMessage(account.token, peerId, text, clientId)
        else AccountApi.sendChatMedia(account.token, peerId, upload, clientId)
        save(listOf(message))
    }

    suspend fun downloadMedia(messageId: Long, mimeType: String, destination: File) {
        AccountApi.downloadChatMedia(account.token, messageId, mimeType, destination)
    }

    suspend fun thumbnail(message: ChatMessage): ImageBitmap = thumbnailSlots.withPermit {
        thumbnails.get(message.id)?.let { return@withPermit it }
        withContext(Dispatchers.IO) {
            val file = File.createTempFile("chat-thumb-", null, appContext.cacheDir)
            try {
                downloadMedia(message.id, checkNotNull(message.mediaType), file)
                decodeChatImage(file, maxSide = 720).also { thumbnails.put(message.id, it) }
            } finally {
                file.delete()
            }
        }
    }

    suspend fun edit(message: ChatMessage, text: String) {
        save(listOf(AccountApi.editChatMessage(account.token, message.id, text, message.revision)))
    }

    suspend fun delete(messageId: Long) {
        save(listOf(AccountApi.deleteChatMessage(account.token, messageId)))
    }

    private suspend fun save(messages: List<ChatMessage>, cursor: Long? = null) {
        withContext(Dispatchers.IO) {
            val db = cache.writableDatabase
            var changed = false
            db.beginTransaction()
            try {
                for (message in messages) {
                    val readState = db.rawQuery(
                        "SELECT change_revision, read_state FROM messages WHERE account_id=? AND id=?",
                        arrayOf(account.id, message.id.toString()),
                    ).use {
                        when {
                            !it.moveToFirst() -> if (message.senderId == account.id) READ else NEW
                            it.getLong(0) >= message.revision -> null
                            else -> it.getInt(1) // An edit must not resurrect a badge.
                        }
                    } ?: continue
                    if (message.deleted) thumbnails.remove(message.id)
                    db.replaceOrThrow("messages", null, ContentValues().apply {
                        put("account_id", account.id)
                        put("id", message.id)
                        put("sender_id", message.senderId)
                        put("peer_id", message.peer.id)
                        put("peer_name", message.peer.name)
                        put("peer_organization", message.peer.organization)
                        put("peer_has_avatar", message.peer.hasAvatar)
                        put("body", message.text)
                        put("sent_at", message.sentAt)
                        put("media_type", message.mediaType)
                        put("edited_at", message.editedAt)
                        put("change_revision", message.revision)
                        put("deleted", message.deleted)
                        put("read_state", readState)
                    })
                    changed = true
                }
                if (cursor != null) {
                    db.execSQL("INSERT OR IGNORE INTO sync_state(account_id,last_id) VALUES(?,?)", arrayOf(account.id, cursor))
                    db.execSQL("UPDATE sync_state SET last_id=MAX(last_id,?) WHERE account_id=?", arrayOf(cursor, account.id))
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            if (changed) changes.update { it + 1 }
        }
    }

    private fun Cursor.messages(): List<ChatMessage> {
        val id = getColumnIndexOrThrow("id")
        val sender = getColumnIndexOrThrow("sender_id")
        val peerId = getColumnIndexOrThrow("peer_id")
        val peerName = getColumnIndexOrThrow("peer_name")
        val peerOrganization = getColumnIndexOrThrow("peer_organization")
        val peerHasAvatar = getColumnIndexOrThrow("peer_has_avatar")
        val body = getColumnIndexOrThrow("body")
        val sentAt = getColumnIndexOrThrow("sent_at")
        val mediaType = getColumnIndexOrThrow("media_type")
        val editedAt = getColumnIndexOrThrow("edited_at")
        val revision = getColumnIndexOrThrow("change_revision")
        return buildList {
            while (moveToNext()) add(ChatMessage(
                getLong(id), getString(sender),
                ChatPeer(getString(peerId), getString(peerName), getString(peerOrganization), getInt(peerHasAvatar) != 0),
                getString(body), getString(sentAt), getString(mediaType), getString(editedAt), getLong(revision),
            ))
        }
    }

    companion object {
        suspend fun removeAccount(context: Context, accountId: String) = withContext(Dispatchers.IO) {
            val db = ChatCache.get(context).writableDatabase
            db.beginTransaction()
            try {
                db.delete("messages", "account_id=?", arrayOf(accountId))
                db.delete("sync_state", "account_id=?", arrayOf(accountId))
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
        }
    }
}

private class ChatCache(context: Context) : SQLiteOpenHelper(
    context, File(context.noBackupFilesDir, "chats.sqlite").absolutePath, null, 4,
) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("""CREATE TABLE messages(
            account_id TEXT NOT NULL, id INTEGER NOT NULL, sender_id TEXT NOT NULL,
            peer_id TEXT NOT NULL, peer_name TEXT NOT NULL, peer_organization TEXT NOT NULL,
            peer_has_avatar INTEGER NOT NULL, body TEXT NOT NULL, sent_at TEXT NOT NULL, media_type TEXT,
            edited_at TEXT, change_revision INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0,
            read_state INTEGER NOT NULL DEFAULT $READ, PRIMARY KEY(account_id, id))""")
        db.execSQL("CREATE INDEX messages_by_peer ON messages(account_id, peer_id, id)")
        createUnreadIndex(db)
        db.execSQL("CREATE TABLE sync_state(account_id TEXT PRIMARY KEY, last_id INTEGER NOT NULL)")
    }

    private fun createUnreadIndex(db: SQLiteDatabase) {
        db.execSQL("""CREATE INDEX messages_unread ON messages(account_id, peer_id, read_state)
            WHERE deleted=0 AND read_state<$READ""")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) db.execSQL("ALTER TABLE messages ADD COLUMN media_type TEXT")
        if (oldVersion < 3) {
            db.execSQL("ALTER TABLE messages ADD COLUMN edited_at TEXT")
            db.execSQL("ALTER TABLE messages ADD COLUMN change_revision INTEGER NOT NULL DEFAULT 0")
            db.execSQL("ALTER TABLE messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0")
            // Existing devices were tracking message IDs. Replay once using the change sequence.
            db.execSQL("UPDATE sync_state SET last_id=0")
        }
        if (oldVersion < 4) {
            // Previous releases kept no read receipts. Do not badge the entire cached history.
            db.execSQL("ALTER TABLE messages ADD COLUMN read_state INTEGER NOT NULL DEFAULT $READ")
            createUnreadIndex(db)
        }
    }

    companion object {
        private var instance: ChatCache? = null

        @Synchronized
        fun get(context: Context): ChatCache = instance ?: ChatCache(context.applicationContext).also { instance = it }
    }
}
