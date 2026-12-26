package ru.sirius.biotech

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.LruCache
import androidx.compose.foundation.background
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.AddAPhoto
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.MailOutline
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.pullToRefresh
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.*
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import java.io.File
import java.io.IOException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.io.ByteArrayOutputStream
import java.security.KeyStore
import java.time.LocalDate
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val KEY_ALIAS = "sirius.account.session.v1"
// The original package used the emulator. Keep its old token out of VPS requests,
// including the background service that can start before the first activity.
private val SESSION_PREFS = if (BuildConfig.BUILD_TYPE == "debug")
    "sirius_secure_session_" + BuildConfig.API_BASE_URL.replace('/', '_')
else "sirius_secure_session"
private const val CONNECTION_ERROR = "Не удалось связаться с сервером. Потяните экран вниз, чтобы повторить."
private val accountCategories = listOf(
    "Сотрудник научно-образовательной организации", "Студент",
    "Сотрудник коммерческой организации или НКО", "Спикер", "Партнёр", "Организатор"
)

enum class ContactVisibility(val value: String, val label: String) {
    Everyone("everyone", "Все участники"),
    Meeting("meeting", "После принятия встречи"),
    Nobody("nobody", "Никто");

    companion object {
        fun parse(value: String?) = entries.firstOrNull { it.value == value } ?: Nobody
    }
}

data class AccountSession(
    val id: String,
    val email: String,
    val token: String,
    val fullName: String = "",
    val organization: String = "",
    val positionStatus: String = "",
    val category: String = "",
    val interests: List<String> = emptyList(),
    val about: String = "",
    val phone: String = "",
    val emailVisibility: ContactVisibility = ContactVisibility.Nobody,
    val phoneVisibility: ContactVisibility = ContactVisibility.Nobody,
    val hasPassword: Boolean = false,
    val policy: String = "",
    val retention: String = "",
    val policyVersion: Int = 0,
    val profileSaved: Boolean = false,
    val consentRequired: Boolean = false,
    val profileComplete: Boolean = false,
    val avatarBytes: ByteArray? = null
)
internal class ApiException(val status: Int, message: String) : Exception(message)
internal data class Program(val byDate: Map<LocalDate, List<ProgramSession>>, val favoriteIds: Set<String>)
internal data class ProgramSpeaker(
    val name: String, val role: String, val position: String, val affiliation: String, val peer: ChatPeer?
) {
    val subtitle: String get() = listOf(role, position, affiliation).filter { it.isNotBlank() }.distinct().joinToString(" · ")
}
internal data class ProgramSession(
    val id: String,
    val date: LocalDate,
    val title: String,
    val startTime: String,
    val endTime: String,
    val room: String,
    val description: String,
    val speakers: List<ProgramSpeaker>,
) {
    val timeAndRoom: String = run {
        val time = listOf(startTime, endTime).filter(String::isNotBlank).joinToString("–")
        listOf(time, room).filter(String::isNotBlank).joinToString(" · ")
    }
}

internal object SessionStore {
    private val lock = Any()
    private fun key(): SecretKey = synchronized(lock) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey) ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            generateKey()
        }
    }
    suspend fun save(context: Context, account: AccountSession) = withContext(Dispatchers.IO) {
        val profile = JSONObject()
            .put("fullName", account.fullName).put("organization", account.organization)
            .put("positionStatus", account.positionStatus).put("category", account.category)
            .put("interests", JSONArray(account.interests)).put("about", account.about).put("phone", account.phone)
            .put("emailVisibility", account.emailVisibility.value).put("phoneVisibility", account.phoneVisibility.value)
        val user = JSONObject().put("id", account.id).put("email", account.email)
            .put("hasPassword", account.hasPassword).put("policy", account.policy)
            .put("retention", account.retention).put("policyVersion", account.policyVersion)
            .put("consentRequired", account.consentRequired)
            .put("profileComplete", account.profileComplete).put("profile", profile)
        val payload = JSONObject().put("token", account.token).put("user", user)
        write(context, "token", payload)
    }
    private fun write(context: Context, field: String, payload: JSONObject) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val encrypted = cipher.iv + cipher.doFinal(payload.toString().toByteArray(Charsets.UTF_8))
        context.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE).edit()
            .putString(field, Base64.encodeToString(encrypted, Base64.NO_WRAP)).apply()
    }
    fun read(context: Context, field: String = "token"): JSONObject? = runCatching {
        val packed = context.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE).getString(field, null) ?: return null
        val bytes = Base64.decode(packed, Base64.NO_WRAP)
        val iv = bytes.copyOfRange(0, 12)
        val cipherText = bytes.copyOfRange(12, bytes.size)
        val payload = Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            String(doFinal(cipherText), Charsets.UTF_8)
        }
        if (payload.startsWith("{")) JSONObject(payload) else JSONObject().put("token", payload)
    }.getOrNull()
    suspend fun cachedMeetings(context: Context, token: String) = withContext(Dispatchers.IO) {
        read(context, "schedule")?.takeIf { it.optString("token") == token }
    }
    suspend fun saveMeetings(context: Context, token: String, rows: JSONArray) = withContext(Dispatchers.IO) {
        if (read(context)?.optString("token") == token) {
            write(context, "schedule", JSONObject().put("token", token)
                .put("at", System.currentTimeMillis()).put("meetings", rows))
        }
    }
    fun savePushPosition(context: Context, token: String, next: Long) {
        write(context, "push", JSONObject().put("token", token).put("next", next))
    }
    fun clear(context: Context) {
        context.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE).edit().clear().apply()
        ForumPush.stop(context)
    }
}

internal object AccountApi {
    val canSelectServer = BuildConfig.BUILD_TYPE == "local"
    const val defaultPort = 8080
    @Volatile private var serverUrl = BuildConfig.API_BASE_URL
    private val baseUrl get() = serverUrl.trimEnd('/') + "/"

    fun loadServer(context: Context) {
        val prefs = context.getSharedPreferences("stand", Context.MODE_PRIVATE)
        val saved = prefs.getString("url", null)
        if (saved != null && !allowed(saved)) {
            SessionStore.clear(context)
            prefs.edit().remove("url").apply()
        }
        serverUrl = saved?.takeIf { allowed(it) } ?: BuildConfig.API_BASE_URL
    }

    fun standAddress() = URL(baseUrl).authority

    suspend fun pushEvents(token: String, after: Long?, server: String): JSONObject =
        request("api/v1/push" + (after?.let { "?after=$it" } ?: ""), token = token,
            responseTimeout = 60_000, endpoint = server)

    fun pushServer(context: Context): String {
        val url = if (canSelectServer) context.getSharedPreferences("stand", Context.MODE_PRIVATE)
            .getString("url", null) else null
        return (url ?: BuildConfig.API_BASE_URL).also { check(allowed(it)) }.trimEnd('/') + "/"
    }

    private fun allowed(url: String) = url.trimEnd('/') == BuildConfig.API_BASE_URL.trimEnd('/') ||
        (canSelectServer && runCatching { LocalEndpoint.parse(url, defaultPort) == url }.getOrDefault(false))

    suspend fun selectStand(context: Context, input: String) {
        check(canSelectServer)
        val url = LocalEndpoint.parse(input, defaultPort)
        val health = request("health", endpoint = url)
        require(health.optBoolean("ok") && health.optString("service") == "sirius-api") {
            "По этому адресу нет сервера Sirius."
        }
        require(!health.optBoolean("demo") && health.optString("database") == "postgresql") {
            "Выберите локальный сервер Sirius с PostgreSQL. Стандартный порт — 8080."
        }
        if (url != serverUrl) {
            SessionStore.clear(context)
            context.getSharedPreferences("stand", Context.MODE_PRIVATE).edit().putString("url", url).apply()
            serverUrl = url
        }
    }

    private suspend fun request(
        path: String, method: String = "GET", body: JSONObject? = null, token: String? = null,
        responseTimeout: Int = 8_000,
        upload: ChatUpload? = null,
        endpoint: String = baseUrl,
    ): JSONObject = withContext(Dispatchers.IO) {
        check(allowed(endpoint)) { "Недопустимый адрес сервера." }
        val connection = (URL(endpoint + path.trimStart('/')).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 8_000
            readTimeout = responseTimeout
            instanceFollowRedirects = false
            setRequestProperty("Accept", "application/json")
            if (token != null) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) { doOutput = true; setRequestProperty("Content-Type", "application/json; charset=utf-8") }
            if (upload != null) {
                doOutput = true
                setRequestProperty("Content-Type", upload.mimeType)
                setFixedLengthStreamingMode(upload.file.length())
            }
        }
        try {
            if (body != null) connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            if (upload != null) connection.outputStream.use { output ->
                upload.file.inputStream().use { it.copyChatMediaTo(output) }
            }
            val status = connection.responseCode
            if (status in 300..399) throw ApiException(status, "Ошибка сервера ($status).")
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val result = if (text.isBlank()) JSONObject() else JSONObject(text)
            if (status !in 200..299) {
                val error = result.optJSONObject("error")
                throw ApiException(status, error?.optString("message")?.takeIf(String::isNotBlank) ?: "Ошибка сервера ($status).")
            }
            result
        } finally { connection.disconnect() }
    }

    private suspend fun sessionFrom(response: JSONObject): AccountSession = withContext(Dispatchers.Default) {
        val user = response.optJSONObject("user") ?: JSONObject()
        val profile = user.optJSONObject("profile")
        val token = response.optString("token")
        AccountSession(
            id = user.optString("id"), email = user.optString("email"), token = token,
            fullName = profile?.optString("fullName").orEmpty(), organization = profile?.optString("organization").orEmpty(),
            positionStatus = profile?.optString("positionStatus").orEmpty(), category = profile?.optString("category").orEmpty(),
            interests = profile?.optJSONArray("interests")?.let { array -> (0 until array.length()).map { array.optString(it) } }.orEmpty(),
            about = profile?.optString("about").orEmpty(), profileComplete = user.optBoolean("profileComplete"),
            hasPassword = user.optBoolean("hasPassword", true), policy = user.optString("policy"),
            retention = user.optString("retention"), policyVersion = user.optInt("policyVersion"),
            consentRequired = user.optBoolean("consentRequired"), profileSaved = user.optBoolean("profileSaved"),
            phone = profile?.optString("phone").orEmpty(),
            emailVisibility = ContactVisibility.parse(profile?.optString("emailVisibility")),
            phoneVisibility = ContactVisibility.parse(profile?.optString("phoneVisibility")),
            avatarBytes = profile?.takeUnless { it.isNull("avatarBase64") }?.optString("avatarBase64")
                ?.takeIf(String::isNotBlank)?.let { Base64.decode(it, Base64.DEFAULT) }
        )
    }

    suspend fun venueRoute(token: String, route: VenueRouteRequest): VenueRoute = VenueRoute.fromJson(
        request(
            "api/v1/venue/route", "POST",
            JSONObject().put("from", route.from.toJson()).put("to", route.to.toJson()),
            token,
        )
    )
    suspend fun restore(context: Context): AccountSession? {
        val saved = withContext(Dispatchers.IO) { SessionStore.read(context) } ?: return null
        val token = saved.getString("token")
        val cached = sessionFrom(saved).takeIf { it.profileComplete && it.id.isNotBlank() }
        return try {
            sessionFrom(request("api/v1/users/me", token = token).put("token", token))
                .also { if (it.id.isNotBlank()) SessionStore.save(context, it) }
        } catch (error: ApiException) {
            when {
                error.status == 401 -> { SessionStore.clear(context); null }
                error.status >= 500 && cached != null -> cached
                else -> throw error
            }
        } catch (error: IOException) {
            cached ?: throw error
        }
    }

    suspend fun chatChanges(token: String, after: Long): ChatChanges = withContext(Dispatchers.Default) {
        val result = request("api/v1/chats/changes?after=$after", token = token)
        val rows = result.getJSONArray("messages")
        ChatChanges(
            List(rows.length()) { ChatMessage.fromJson(rows.getJSONObject(it)) },
            result.getBoolean("hasMore"), result.getLong("nextAfter"),
        )
    }

    suspend fun editChatMessage(token: String, id: Long, text: String, revision: Long): ChatMessage =
        ChatMessage.fromJson(request(
            "api/v1/chats/messages/$id", "PUT", JSONObject().put("text", text).put("revision", revision), token,
        ).getJSONObject("message"))

    suspend fun deleteChatMessage(token: String, id: Long): ChatMessage =
        ChatMessage.fromJson(request("api/v1/chats/messages/$id", "DELETE", token = token).getJSONObject("message"))

    suspend fun sendChatMessage(token: String, peerId: String, text: String, clientId: String): ChatMessage {
        val body = JSONObject().put("text", text).put("clientId", clientId)
        return ChatMessage.fromJson(request("api/v1/chats/$peerId/messages", "POST", body, token).getJSONObject("message"))
    }

    suspend fun sendChatMedia(token: String, peerId: String, upload: ChatUpload, clientId: String): ChatMessage {
        val path = "api/v1/chats/$peerId/messages/media?clientId=${Uri.encode(clientId)}"
        return ChatMessage.fromJson(
            request(path, "POST", token = token, responseTimeout = 30_000, upload = upload).getJSONObject("message"),
        )
    }

    suspend fun downloadChatMedia(token: String, messageId: Long, mimeType: String, destination: File) =
        withContext(Dispatchers.IO) {
            val connection = (URL(baseUrl + "api/v1/chats/media/$messageId").openConnection() as HttpURLConnection).apply {
                connectTimeout = 8_000
                readTimeout = 30_000
                instanceFollowRedirects = false
                setRequestProperty("Authorization", "Bearer $token")
            }
            try {
                val status = connection.responseCode
                if (status != 200) throw ApiException(status, "Не удалось загрузить вложение.")
                if (connection.contentType != mimeType) throw ChatMediaException("Формат вложения изменился.")
                connection.inputStream.use { input -> destination.outputStream().use { input.copyChatMediaTo(it) } }
            } finally {
                connection.disconnect()
            }
        }

    suspend fun meetings(token: String, context: Context, previous: List<Meeting>?): List<Meeting> = withContext(Dispatchers.Default) {
        val rows = request("api/v1/meetings", token = token).getJSONArray("meetings")
        val items = List(rows.length()) { Meeting.fromJson(rows.getJSONObject(it)) }
        try { if (items != previous) SessionStore.saveMeetings(context, token, rows) }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* A local cache failure cannot invalidate a server response. */ }
        items
    }

    suspend fun meetingAvailability(token: String, peerId: String, editing: Long? = null): MeetingAvailability = withContext(Dispatchers.Default) {
        val result = request("api/v1/meetings/availability?peerId=$peerId&editing=${editing ?: 0}", token = token)
        val rows = result.getJSONArray("slots")
        val slots = List(rows.length()) { index ->
            val row = rows.getJSONObject(index)
            val tables = row.getJSONArray("tables")
            MeetingSlot(row.getString("startsAt"), List(tables.length()) { tables.getString(it) })
        }
        MeetingAvailability(slots, result.getInt("durationMinutes"), result.optJSONObject("pendingMeeting")?.let { Meeting.fromJson(it) })
    }

    suspend fun createMeeting(
        token: String,
        peerId: String,
        slot: MeetingSlot,
        tableId: String,
        topic: String,
        clientId: String,
        message: String,
        counter: Meeting?,
    ): Meeting {
        val body = JSONObject().put("peerId", peerId).put("startsAt", slot.startsAt).put("tableId", tableId)
            .put("topic", topic).put("clientId", clientId)
            .put("message", message).put("version", counter?.version)
        val path = if (counter == null) "api/v1/meetings" else "api/v1/meetings/${counter.id}/counter"
        return Meeting.fromJson(request(path, "POST", body, token).getJSONObject("meeting"))
    }

    suspend fun changeMeeting(token: String, m: Meeting, action: MeetingAction, reason: String): Meeting {
        val endpoint = action.endpoint
        val body = JSONObject().put("version", m.version).put("reason", reason)
            .put("clientId", java.util.UUID.randomUUID().toString())
        return Meeting.fromJson(request("api/v1/meetings/${m.id}/$endpoint", "POST", body, token).getJSONObject("meeting"))
    }

    suspend fun personal(token: String, starts: String? = null, close: Boolean = false): JSONObject {
        val body = starts?.let { JSONObject().put("starts", JSONArray().put(it)).put("close", close) }
        return request("api/v1/meetings/personal", if (body == null) "GET" else "PUT", body, token)
    }

    suspend fun unreadNotices(token: String) = request("api/v1/notices?count=1", token = token).getInt("unread")

    suspend fun notices(token: String) = request("api/v1/notices", token = token).getJSONArray("notices")

    suspend fun markNoticesSeen(token: String, through: Long) {
        request("api/v1/notices", "PUT", JSONObject().put("through", through), token)
    }

    suspend fun password(token: String, current: String, next: String, repeat: String) {
        request("api/v1/users/me/password", "POST", JSONObject().put("currentPassword", current)
            .put("newPassword", next).put("repeat", repeat), token)
    }

    suspend fun deleteCode(token: String) {
        request("api/v1/users/me/delete-code", "POST", JSONObject(), token, responseTimeout = 30_000)
    }

    suspend fun checkConnection(): Boolean {
        val health = request("health")
        if (!health.optBoolean("ok") || health.optString("service") != "sirius-api") {
            throw IOException("Server health check failed")
        }
        return health.optString("mail") != "disabled"
    }

    suspend fun register(email: String): String {
        val result = request("api/v1/auth/register", "POST", JSONObject().put("email", email), responseTimeout = 30_000)
        return result.optString("message")
    }
    suspend fun verify(email: String, code: String): AccountSession = sessionFrom(request("api/v1/auth/verify-email", "POST", JSONObject().put("email", email).put("code", code)))
    suspend fun login(email: String, password: String): AccountSession = sessionFrom(request("api/v1/auth/login", "POST", JSONObject().put("email", email).put("password", password)))
    suspend fun resend(email: String): String {
        val result = request("api/v1/auth/resend-code", "POST", JSONObject().put("email", email), responseTimeout = 30_000)
        return result.optString("message")
    }
    suspend fun requestReset(email: String): String {
        val result = request("api/v1/auth/reset/request", "POST", JSONObject().put("email", email), responseTimeout = 30_000)
        return result.optString("message")
    }
    suspend fun confirmReset(email: String, code: String, newPassword: String, repeat: String) {
        request("api/v1/auth/reset/confirm", "POST", JSONObject().put("email", email).put("code", code).put("newPassword", newPassword).put("repeat", repeat))
    }
    suspend fun participantAvatar(token: String, id: String): ByteArray = withContext(Dispatchers.IO) {
        val connection = URL("${baseUrl}api/v1/participants/${id.substringBefore('?')}/avatar").openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 8_000
            connection.readTimeout = 8_000
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Authorization", "Bearer $token")
            val status = connection.responseCode
            if (status !in 200..299) throw IOException("Server returned HTTP $status")
            connection.inputStream.use { it.readBytes() }
        } finally {
            connection.disconnect()
        }
    }

    suspend fun participants(token: String, since: String?): ParticipantCatalog? = withContext(Dispatchers.Default) {
        val cursor = since?.let { "&since=" + Uri.encode(it) }.orEmpty()
        val response = request("api/v1/participants?avatars=lazy&live=1$cursor", token = token,
            responseTimeout = if (since == null) 8_000 else 22_000)
        if (response.optBoolean("unchanged")) return@withContext null
        val rows = response.getJSONArray("participants")
        val items = response.optJSONArray("recommendations") ?: JSONArray()
        val reasons = buildMap {
            for (index in 0 until items.length()) {
                val item = items.getJSONObject(index)
                put(item.getString("candidateId"), item.getString("reason"))
            }
        }
        val colors = listOf(Color(0xFFDDEEE8), Color(0xFFE8E4F5), Color(0xFFF7E8D5), Color(0xFFDCE9F5))
        val whitespace = Regex("\\s+")
        val participantId = Regex("[a-f0-9]{32}")
        val people = (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            val name = row.optString("fullName").trim()
            if (name.isBlank()) return@mapNotNull null
            val interests = row.optJSONArray("interests")?.let { array -> (0 until array.length()).map { array.optString(it) }.filter(String::isNotBlank) }.orEmpty()
            val avatar = row.takeUnless { it.isNull("avatarBase64") }?.optString("avatarBase64")
                ?.takeIf(String::isNotBlank)?.let { runCatching { Base64.decode(it, Base64.DEFAULT) }.getOrNull() }
            val initials = name.split(whitespace).mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString("")
            val id = row.optString("id").ifBlank { "row-$index" }
            Person(name, row.optString("positionStatus"), row.optString("organization"), row.optString("category"), initials,
                colors[index % colors.size], interests, row.optString("about"), avatar, id,
                hasRemoteAvatar = row.optBoolean("hasAvatar") && participantId.matches(id),
                avatarVersion = row.optString("updatedAt"))
        }
        ParticipantCatalog(people, response.optString("revision"), response.optInt("total", people.size + 1),
            reasons, response.optString("model"))
    }
    suspend fun news(token: String, forceRefresh: Boolean = false): List<Post> = withContext(Dispatchers.Default) {
        val suffix = if (forceRefresh) "?refresh=1" else ""
        val rows = request("api/v1/news$suffix", token = token, responseTimeout = 22_000).getJSONArray("posts")
        (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            val title = row.optString("title").trim()
            if (title.isBlank()) return@mapNotNull null
            val time = listOf(row.optString("startTime"), row.optString("endTime")).filter(String::isNotBlank).joinToString("–")
            val dateTime = listOf(row.optString("date"), time).filter(String::isNotBlank).joinToString(" · ")
            Post(
                author = "Команда саммита", initials = "С", org = "Sirius.Biotech",
                time = dateTime.ifBlank { "Новость" }, title = title, body = row.optString("description"),
                tags = row.optString("room").trim().takeIf(String::isNotBlank)?.let { listOf("Зал $it") }.orEmpty(),
                color = if (index % 2 == 0) Mint else Color(0xFFE7EEF7)
            )
        }
    }

    private fun favoriteIds(response: JSONObject): Set<String> {
        val ids = response.optJSONArray("favoriteSessionIds") ?: return emptySet()
        return buildSet { for (index in 0 until ids.length()) add(ids.getString(index)) }
    }

    suspend fun setFavorite(token: String, id: String, saved: Boolean): Set<String> {
        val path = "api/v1/users/me/favorites?sessionId=${Uri.encode(id)}"
        return favoriteIds(request(path, if (saved) "PUT" else "DELETE", token = token, responseTimeout = 22_000))
    }

    suspend fun program(token: String, forceRefresh: Boolean = false): Program = withContext(Dispatchers.Default) {
        val suffix = if (forceRefresh) "?refresh=1" else ""
        val response = request("api/v1/program$suffix", token = token, responseTimeout = 22_000)
        val rows = response.getJSONArray("sessions")
        val sessions = (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            val date = runCatching { LocalDate.parse(row.optString("date")) }.getOrNull() ?: return@mapNotNull null
            val title = row.optString("title").trim()
            val id = row.optString("id").trim()
            if (title.isBlank() || id.isBlank()) return@mapNotNull null
            val people = row.optJSONArray("speakerDetails") ?: row.optJSONArray("speakers") ?: JSONArray()
            val speakers = (0 until people.length()).mapNotNull speaker@{ i ->
                val info = people.optJSONObject(i)
                val name = (info?.optString("name") ?: people.optString(i)).trim()
                if (name.isBlank()) return@speaker null
                val role = when (val value = info?.optString("role").orEmpty()) {
                    "host" -> "Ведущий"
                    "moderator" -> "Модератор"
                    "speaker", "" -> "Спикер"
                    else -> value
                }
                val org = info?.optString("affiliation").orEmpty()
                val peer = info?.optString("userId")?.takeIf(meetingParticipantId::matches)?.let {
                    ChatPeer(it, name, info.optString("organization", org), info.optBoolean("hasAvatar"))
                }
                ProgramSpeaker(name, role, info?.optString("position").orEmpty(), org, peer)
            }.ifEmpty {
                row.optString("speaker").takeIf { it.isNotBlank() }?.let {
                    listOf(ProgramSpeaker(it, "Спикер", "", "", null))
                }.orEmpty()
            }
            ProgramSession(
                id = id, date = date, title = title,
                startTime = row.optString("startTime", row.optString("start_time")),
                endTime = row.optString("endTime", row.optString("end_time")),
                room = row.optString("room"), description = row.optString("description"),
                speakers = speakers,
            )
        }.distinctBy(ProgramSession::id).sortedWith(
            compareBy<ProgramSession> { it.date }.thenBy { it.startTime.ifBlank { "99:99" } }.thenBy { it.title }
        )
        // groupBy preserves the chronological order of the sorted sessions.
        Program(sessions.groupBy(ProgramSession::date), favoriteIds(response))
    }
    suspend fun saveProfile(account: AccountSession, fullName: String, organization: String, position: String, category: String, interests: List<String>, about: String, phone: String, avatarBytes: ByteArray?, draft: Boolean = false): AccountSession = withContext(Dispatchers.Default) {
        val body = JSONObject().put("fullName", fullName).put("organization", organization).put("positionStatus", position)
            .put("category", category).put("interests", JSONArray(interests)).put("about", about).put("phone", phone)
            .put("acceptedVersion", account.policyVersion)
        // Omitting the field keeps the stored photo. Only an explicit removal sends null.
        if (!draft && !avatarBytes.contentEquals(account.avatarBytes)) {
            body.put("avatarBase64", avatarBytes?.let { Base64.encodeToString(it, Base64.NO_WRAP) } ?: JSONObject.NULL)
            if (avatarBytes != null) body.put("avatarMimeType", "image/jpeg")
        }
        sessionFrom(request(if (draft) "api/v1/users/me/draft" else "api/v1/users/me/profile", "PUT", body, account.token).put("token", account.token))
    }
    suspend fun saveVisibility(token: String, email: ContactVisibility, phone: ContactVisibility) {
        val body = JSONObject().put("emailVisibility", email.value).put("phoneVisibility", phone.value)
        request("api/v1/users/me/contact-visibility", "PUT", body, token)
    }

    suspend fun contacts(token: String, peerId: String): List<String> {
        val result = request("api/v1/participants/$peerId/contacts", token = token)
        return listOf(result.optString("email"), result.optString("phone")).filter(String::isNotBlank)
    }

    suspend fun logout(token: String, all: Boolean) { request(if (all) "api/v1/auth/logout-all" else "api/v1/auth/logout", "POST", JSONObject(), token) }
    suspend fun deleteAccount(token: String, password: String, byCode: Boolean) { request("api/v1/users/me/delete", "POST", JSONObject().put(if (byCode) "code" else "password", password), token) }
}

private fun compressAvatar(context: Context, uri: Uri): ByteArray {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    val input = context.contentResolver.openInputStream(uri)
        ?: throw IllegalArgumentException("Не удалось открыть выбранное фото.")
    input.use { BitmapFactory.decodeStream(it, null, bounds) }
    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 1024) sample *= 2
    val options = BitmapFactory.Options().apply { inSampleSize = sample }
    val decoded = context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) }
        ?: throw IllegalArgumentException("Не удалось прочитать выбранное фото.")
    val ratio = minOf(1f, 512f / maxOf(decoded.width, decoded.height))
    val bitmap = if (ratio < 1f) Bitmap.createScaledBitmap(decoded, (decoded.width * ratio).toInt(), (decoded.height * ratio).toInt(), true) else decoded
    if (bitmap !== decoded) decoded.recycle()
    val output = ByteArrayOutputStream()
    var quality = 88
    do {
        output.reset()
        if (!bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)) {
            bitmap.recycle()
            throw IllegalArgumentException("Не удалось сжать фото. Выберите другое изображение.")
        }
        quality -= 8
    } while (output.size() > 512 * 1024 && quality >= 48)
    bitmap.recycle()
    if (output.size() > 512 * 1024) throw IllegalArgumentException("Фото не удалось сжать до 512 КБ.")
    return output.toByteArray()
}

private class AvatarLoader(private val token: String) {
    private val slots = Semaphore(4)
    private val cache = object : LruCache<Pair<Any, Int>, Bitmap>(8 * 1024 * 1024) {
        override fun sizeOf(key: Pair<Any, Int>, value: Bitmap) = value.allocationByteCount
    }

    fun cached(source: Any, pixels: Int) = cache.get(source to pixels)

    suspend fun load(source: Any, pixels: Int): Bitmap? = slots.withPermit {
        cached(source, pixels)?.let { return@withPermit it }
        val bytes = when (source) {
            is ByteArray -> source
            is String -> try { AccountApi.participantAvatar(token, source) } catch (_: IOException) { return@withPermit null }
            else -> return@withPermit null
        }
        withContext(Dispatchers.Default) {
            val options = BitmapFactory.Options().apply { inJustDecodeBounds = true; inSampleSize = 1 }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
            options.inJustDecodeBounds = false
            while (minOf(options.outWidth, options.outHeight) / 2 / options.inSampleSize >= pixels ||
                maxOf(options.outWidth, options.outHeight) / options.inSampleSize > 1024) {
                options.inSampleSize *= 2
            }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)?.also {
                it.prepareToDraw()
                cache.put(source to pixels, it)
            }
        }
    }
}

private val LocalAvatarLoader = staticCompositionLocalOf<AvatarLoader> { error("Missing session") }

@Composable
internal fun UserAvatar(bytes: ByteArray?, initials: String, size: Int, modifier: Modifier = Modifier, remoteId: String? = null) {
    val loader = LocalAvatarLoader.current
    val pixels = with(LocalDensity.current) { size.dp.roundToPx().coerceAtLeast(1) }
    val source = bytes ?: remoteId
    val bitmap = if (source == null) null else key(loader, source, pixels) {
        var image by remember { mutableStateOf(loader.cached(source, pixels)?.asImageBitmap()) }
        if (image == null) LaunchedEffect(Unit) { image = loader.load(source, pixels)?.asImageBitmap() }
        image
    }
    if (bitmap != null) {
        Image(bitmap, contentDescription = "Фото профиля", contentScale = ContentScale.Crop,
            modifier = modifier.size(size.dp).clip(CircleShape))
    } else {
        Box(modifier.size(size.dp).background(Mint, CircleShape), contentAlignment = Alignment.Center) {
            Text(initials.ifBlank { "У" }, fontSize = (size / 3.3).sp, color = Teal, fontWeight = FontWeight.Bold)
        }
    }
}

@Composable
fun AccountRoot() {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    var account by remember { mutableStateOf<AccountSession?>(null) }
    var loading by remember { mutableStateOf(true) }
    var editingProfile by remember { mutableStateOf(false) }
    var connectionError by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        try {
            AccountApi.loadServer(context)
            account = AccountApi.restore(context)
        }
        catch (error: CancellationException) { throw error }
        catch (_: Exception) { connectionError = CONNECTION_ERROR }
        finally { loading = false }
    }
    var accountError by remember { mutableStateOf<String?>(null) }
    var endingSession by remember { mutableStateOf(false) }
    fun clearSession() {
        SessionStore.clear(context)
        account = null
        editingProfile = false
        accountError = null
        connectionError = null
    }
    fun logout(all: Boolean) {
        val current = account ?: return
        if (endingSession) return
        endingSession = true
        scope.launch {
            try {
                AccountApi.logout(current.token, all)
                if (account?.token == current.token) clearSession()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (account?.token != current.token) return@launch
                if ((error as? ApiException)?.status == 401) {
                    clearSession()
                    if (all) connectionError = "Сеанс истёк. Для выхода на остальных устройствах войдите снова."
                } else {
                    accountError = "Сервер не подтвердил выход. Проверьте соединение и повторите выход."
                }
            } finally {
                endingSession = false
            }
        }
    }
    val loader = remember(account?.token) { AvatarLoader(account?.token.orEmpty()) }
    CompositionLocalProvider(LocalAvatarLoader provides loader) {
        MaterialTheme(colorScheme = lightColorScheme(primary = Teal, onPrimary = Color.White, background = Canvas, surface = Color.White, onSurface = Ink)) {
            when {
                loading -> Box(Modifier.fillMaxSize().background(Canvas), Alignment.Center) { CircularProgressIndicator(color = Teal) }
                account == null -> AuthenticationScreen(initialError = connectionError, onAuthenticated = { session -> account = session; connectionError = null })
                account?.profileComplete != true || editingProfile -> QuestionnaireScreen(
                    account = account!!, onSaved = { updated ->
                        SessionStore.save(context, updated)
                        account = updated
                        editingProfile = false
                    }, onLogout = { logout(false) }, onCancel = { editingProfile = false }
                )
                else -> MainExperience(account = account!!, onLogout = { logout(false) }, onLogoutAll = { logout(true) }, onSessionExpired = { clearSession() }, onEditProfile = { editingProfile = true },
                    onVisibilitySaved = { updated ->
                        if (account?.token == updated.token) {
                            account = updated
                            SessionStore.save(context, updated)
                        }
                    },
                    onDeleteAccount = { password, byCode ->
                        val current = account
                        if (current != null && !endingSession) {
                            endingSession = true
                            scope.launch {
                                try {
                                    AccountApi.deleteAccount(current.token, password, byCode)
                                    clearSession()
                                    ChatRepository.removeAccount(context, current.id)
                                    MeetingInbox.forget(context, current.id)
                                } catch (error: CancellationException) {
                                    throw error
                                } catch (error: Exception) {
                                    if ((error as? ApiException)?.status == 401) clearSession()
                                    else accountError = (error as? ApiException)?.message
                                        ?: "Не удалось подтвердить удаление. Проверьте соединение."
                                } finally {
                                    endingSession = false
                                }
                            }
                        }
                    })
            }
            if (endingSession) AlertDialog(onDismissRequest = {}, confirmButton = {},
                text = { Text("Ожидаем подтверждение сервера…") })
            accountError?.let { message ->
                AlertDialog(onDismissRequest = { accountError = null }, text = { Text(message) },
                    confirmButton = { TextButton(onClick = { accountError = null }) { Text("Понятно") } })
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable private fun AuthenticationScreen(initialError: String?, onAuthenticated: (AccountSession) -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    val remote = BuildConfig.API_BASE_URL.startsWith("https://")
    var mailAvailable by remember { mutableStateOf(!remote) }
    var mode by remember { mutableStateOf(if (remote) "login" else "register") }
    var repeat by remember { mutableStateOf("") }
    var seconds by remember { mutableStateOf(0) }
    LaunchedEffect(seconds) { if (seconds > 0) { kotlinx.coroutines.delay(1000); seconds-- } }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var passwordVisible by remember { mutableStateOf(false) }
    var code by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var newPasswordVisible by remember { mutableStateOf(false) }
    var info by remember { mutableStateOf<String?>(null) }
    var connectionMessage by remember { mutableStateOf(initialError) }
    var connectionAvailable by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    val requestInProgress = busy || refreshing
    var editingServer by remember { mutableStateOf(false) }
    val pullState = rememberPullToRefreshState()
    val codeMode = mode == "verify" || mode == "reset-confirm"
    LaunchedEffect(remote) {
        if (remote) {
            try {
                mailAvailable = AccountApi.checkConnection()
                connectionAvailable = true
            }
            catch (error: CancellationException) { throw error }
            catch (_: Exception) { connectionMessage = CONNECTION_ERROR }
        }
    }
    fun perform(action: suspend () -> Unit) {
        if (busy || refreshing) return
        busy = true
        info = null
        connectionMessage = null
        scope.launch {
            try { action() }
            catch (error: CancellationException) { throw error }
            catch (_: IOException) {
                connectionAvailable = false
                connectionMessage = CONNECTION_ERROR
            }
            catch (error: Exception) { info = error.message ?: "Не удалось выполнить запрос." }
            finally { busy = false }
        }
    }

    fun refreshConnection() {
        if (busy || refreshing) return
        refreshing = true
        connectionMessage = null
        scope.launch {
            try {
                val restored = AccountApi.restore(context)
                if (restored != null) {
                    onAuthenticated(restored)
                } else {
                    mailAvailable = AccountApi.checkConnection()
                    if (!mailAvailable) mode = "login"
                    connectionAvailable = true
                    connectionMessage = "Сервер доступен."
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                connectionAvailable = false
                connectionMessage = CONNECTION_ERROR
            } finally {
                refreshing = false
            }
        }
    }
    Box(
        Modifier.fillMaxSize().pullToRefresh(
            isRefreshing = refreshing,
            state = pullState,
            enabled = !busy,
            onRefresh = ::refreshConnection,
        )
    ) {
        Column(Modifier.fillMaxSize().background(Canvas).verticalScroll(rememberScrollState()).padding(horizontal = 22.dp, vertical = 28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Box(Modifier.size(62.dp).clip(RoundedCornerShape(20.dp)).background(Mint), Alignment.Center) { Text("S", color = Teal, fontSize = 28.sp, fontWeight = FontWeight.ExtraBold) }
            Text("СИРИУС БИОТЕХ", Modifier.padding(top = 14.dp), color = Teal, fontSize = 11.sp, fontWeight = FontWeight.Bold, letterSpacing = 2.sp)
            Text(when (mode) { "verify" -> "Подтвердите почту"; "reset-email", "reset-confirm" -> "Восстановление пароля"; "register" -> "По коду из письма"; else -> "По паролю" }, Modifier.padding(top = 8.dp), color = Ink, fontSize = 25.sp, fontWeight = FontWeight.Bold)
            Text(when (mode) { "verify" -> "Введите код, отправленный на $email"; "reset-email", "reset-confirm" -> "Восстановим доступ к вашему аккаунту"; "register" -> "Для первого и повторного входа"; else -> "Войдите, чтобы продолжить знакомство" }, Modifier.padding(top = 6.dp, bottom = 22.dp), color = Muted, textAlign = TextAlign.Center, fontSize = 13.sp)
            if (BuildConfig.BUILD_TYPE != "release") {
                Text("Тестовая сборка · используйте вымышленные данные", color = Muted, fontSize = 12.sp)
                if (remote) Text(
                    (if (connectionAvailable) "Сервер доступен · " else "Сервер · ") + AccountApi.standAddress(),
                    Modifier.padding(top = 4.dp, bottom = 8.dp),
                    color = if (connectionAvailable) Teal else Muted, fontSize = 12.sp
                )
            }
            if (AccountApi.canSelectServer && !codeMode) {
                var address by remember { mutableStateOf(AccountApi.standAddress()) }
                if (editingServer) {
                    OutlinedTextField(address, { address = it }, Modifier.fillMaxWidth(), singleLine = true,
                        label = { Text("Эмулятор 10.0.2.2 или USB 127.0.0.1") }, enabled = !requestInProgress)
                    TextButton(enabled = !requestInProgress, onClick = { address = "10.0.2.2:" + AccountApi.defaultPort }) {
                        Text("Подставить адрес для эмулятора")
                    }
                    Row {
                        TextButton(enabled = !requestInProgress, onClick = {
                            address = AccountApi.standAddress()
                            editingServer = false
                        }) { Text("Отмена") }
                        Button(enabled = !requestInProgress, onClick = {
                            perform {
                                AccountApi.selectStand(context, address)
                                editingServer = false
                                connectionAvailable = true
                                connectionMessage = "Сервер доступен."
                            }
                        }) { Text("Подключить") }
                    }
                } else {
                    TextButton(enabled = !requestInProgress, onClick = { editingServer = true }) {
                        Text("Сервер · " + AccountApi.standAddress() + "   Изменить")
                    }
                }
            }
            if (mode == "login" || mode == "register" || mode == "reset-email") {
                OutlinedTextField(email, { email = it }, Modifier.fillMaxWidth(), label = { Text("Электронная почта") }, leadingIcon = { Icon(Icons.Default.MailOutline, null) }, singleLine = true, shape = RoundedCornerShape(14.dp), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email))
                if (mode == "login") {
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(password, { password = it }, Modifier.fillMaxWidth(), label = { Text("Пароль") }, leadingIcon = { Icon(Icons.Default.Lock, null) }, trailingIcon = { IconButton(onClick = { passwordVisible = !passwordVisible }) { Icon(if (passwordVisible) Icons.Default.VisibilityOff else Icons.Default.Visibility, if (passwordVisible) "Скрыть пароль" else "Показать пароль") } }, singleLine = true, shape = RoundedCornerShape(14.dp), visualTransformation = if (passwordVisible) VisualTransformation.None else PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
                }
            }
            if (codeMode) {
                Text("Если письма нет во входящих, проверьте папку «Спам».", Modifier.padding(bottom = 10.dp), color = Muted, fontSize = 12.sp)
                OutlinedTextField(code, { code = it.take(6) }, Modifier.fillMaxWidth(), label = { Text("Код из письма") }, leadingIcon = { Icon(Icons.Default.MailOutline, null) }, singleLine = true, shape = RoundedCornerShape(14.dp), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
                if (mode == "reset-confirm") { Spacer(Modifier.height(10.dp)); OutlinedTextField(newPassword, { newPassword = it }, Modifier.fillMaxWidth(), label = { Text("Новый пароль · от 12 символов") }, leadingIcon = { Icon(Icons.Default.Lock, null) }, trailingIcon = { IconButton(onClick = { newPasswordVisible = !newPasswordVisible }) { Icon(if (newPasswordVisible) Icons.Default.VisibilityOff else Icons.Default.Visibility, if (newPasswordVisible) "Скрыть пароль" else "Показать пароль") } }, singleLine = true, shape = RoundedCornerShape(14.dp), visualTransformation = if (newPasswordVisible) VisualTransformation.None else PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password)) }
                if (mode == "reset-confirm") OutlinedTextField(repeat, { repeat = it }, Modifier.fillMaxWidth(), label = { Text("Повторите пароль") }, visualTransformation = PasswordVisualTransformation(), singleLine = true)
            }
            if (info != null) Text(info!!, Modifier.fillMaxWidth().padding(top = 10.dp), color = Color(0xFFB2473E), fontSize = 12.sp)
            connectionMessage?.let { message ->
                Text(message, Modifier.fillMaxWidth().padding(top = 10.dp),
                    color = if (connectionAvailable) Teal else Color(0xFFB2473E), fontSize = 12.sp)
            }
            Spacer(Modifier.height(18.dp))
            Button(onClick = {
                when (mode) {
                    "register" -> perform {
                        val result = AccountApi.register(email.trim())
                        code = ""; info = result; seconds = 60; mode = "verify"
                    }
                    "verify" -> perform { val result = AccountApi.verify(email.trim(), code); SessionStore.save(context, result); onAuthenticated(result) }
                    "reset-email" -> perform { val result = AccountApi.requestReset(email.trim()); info = result; code = ""; seconds = 60; mode = "reset-confirm" }
                    "reset-confirm" -> if (newPassword != repeat) info = "Пароли не совпадают." else if (newPassword.length !in 12..128) info = "Новый пароль должен содержать не менее 12 символов." else perform { AccountApi.confirmReset(email.trim(), code, newPassword, repeat); newPassword = ""; repeat = ""; info = "Пароль изменён. Теперь войдите с новым паролем."; password = ""; mode = "login" }
                    else -> perform { val result = AccountApi.login(email.trim(), password); SessionStore.save(context, result); onAuthenticated(result) }
                }
            }, Modifier.fillMaxWidth().height(52.dp), enabled = !requestInProgress && !editingServer, shape = RoundedCornerShape(14.dp)) {
                if (busy) CircularProgressIndicator(Modifier.size(20.dp), color = Color.White, strokeWidth = 2.dp)
                else Text(when (mode) { "register" -> "Отправить код подтверждения"; "verify" -> "Подтвердить почту"; "reset-email" -> "Отправить код"; "reset-confirm" -> "Сохранить новый пароль"; else -> "Войти" }, fontWeight = FontWeight.SemiBold)
            }
            if (codeMode) TextButton(onClick = {
                perform {
                    info = if (mode == "verify") AccountApi.resend(email.trim()) else AccountApi.requestReset(email.trim())
                    code = ""; seconds = 60
                }
            }, enabled = !requestInProgress && seconds == 0) { Text(if (seconds > 0) "Повторить через $seconds с" else "Отправить код повторно") }
            if (mailAvailable && mode == "login") TextButton(onClick = { mode = "reset-email"; info = null }) { Text("Забыли пароль?") }
            if (mailAvailable && (mode == "login" || mode == "register")) {
                HorizontalDivider(Modifier.padding(vertical = 12.dp), color = Line)
                TextButton(onClick = { mode = if (mode == "login") "register" else "login"; info = null }) { Text(if (mode == "login") "По коду из письма" else "По паролю") }
            }
            if (mode == "verify" || mode == "reset-email" || mode == "reset-confirm") TextButton(onClick = { mode = if (mode == "verify") "register" else "login"; info = null }) { Text("Назад ко входу") }
            Text(if (mailAvailable) "Вход для участников саммита. Код действует 10 минут."
                else "Используйте пароль существующего аккаунта. Вход по коду и восстановление пароля временно недоступны.",
                Modifier.fillMaxWidth().padding(top = 14.dp), color = Muted, textAlign = TextAlign.Center, fontSize = 12.sp, lineHeight = 16.sp)
        }
        PullToRefreshDefaults.Indicator(
            state = pullState, isRefreshing = refreshing,
            modifier = Modifier.align(Alignment.TopCenter),
            containerColor = Color.White, color = Teal,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PopularTags(selected: List<String>, enabled: Boolean, onToggle: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    val preview = popularTags.take(6)
    val visible = if (expanded) popularTags else preview + (selected - preview.toSet())
    Surface(Modifier.fillMaxWidth(), shape = RoundedCornerShape(20.dp), color = Color.White) {
        Column(Modifier.padding(horizontal = 16.dp).padding(top = 16.dp, bottom = 4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Популярные теги", Modifier.weight(1f), color = Ink, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                if (selected.isNotEmpty()) {
                    Text("Выбрано ${selected.size}", color = Teal, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
            }
            Text(
                "Выберите темы, чтобы найти участников с похожими интересами.",
                Modifier.padding(top = 4.dp, bottom = 8.dp), color = Color(0xFF53636D),
                fontSize = 13.sp, lineHeight = 18.sp,
            )
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                visible.forEach { tag ->
                    val checked = tag in selected
                    FilterChip(
                        selected = checked, onClick = { onToggle(tag) }, enabled = enabled,
                        label = { Text(tag, fontSize = 13.sp) },
                        leadingIcon = {
                            Icon(if (checked) Icons.Default.Check else Icons.Default.Add, null, Modifier.size(16.dp))
                        },
                        shape = CircleShape, border = null,
                        colors = FilterChipDefaults.filterChipColors(
                            containerColor = Mint, labelColor = Ink, iconColor = Teal,
                            selectedContainerColor = Teal, selectedLabelColor = Color.White,
                            selectedLeadingIconColor = Color.White,
                        ),
                    )
                }
            }
            if (expanded || visible.size < popularTags.size) {
                TextButton(onClick = { expanded = !expanded }, modifier = Modifier.align(Alignment.CenterHorizontally)) {
                    Text(if (expanded) "Свернуть" else "Все ${popularTags.size} тега")
                    Icon(if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore, null)
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable private fun QuestionnaireScreen(account: AccountSession, onSaved: suspend (AccountSession) -> Unit, onLogout: () -> Unit, onCancel: () -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    var fullName by remember(account.id) { mutableStateOf(account.fullName) }
    var organization by remember(account.id) { mutableStateOf(account.organization) }
    var position by remember(account.id) { mutableStateOf(account.positionStatus) }
    var category by remember(account.id) { mutableStateOf(account.category.ifBlank { accountCategories.first() }) }
    var interests by remember(account.id) { mutableStateOf(ProfileInterests.fromSaved(account.interests)) }
    val tooManyInterests = interests.values.size > MAX_PROFILE_INTERESTS
    var about by remember(account.id) { mutableStateOf(account.about) }
    var phone by remember(account.id) { mutableStateOf(account.phone) }
    var avatarBytes by remember(account.id) { mutableStateOf(account.avatarBytes) }
    var expanded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var accepted by remember(account.policyVersion) { mutableStateOf(!account.consentRequired) }
    val avatarPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) scope.launch {
            busy = true
            try { avatarBytes = withContext(Dispatchers.IO) { compressAvatar(context, uri) }; error = null }
            catch (e: Exception) { error = e.message ?: "Не удалось загрузить фото." }
            finally { busy = false }
        }
    }
    Column(Modifier.fillMaxSize().background(Canvas).safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 20.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) { if (account.profileComplete) IconButton(onClick = onCancel) { Icon(Icons.Default.ArrowBack, "Назад", tint = Ink) }; Column { Text(if (account.profileComplete) "Моя анкета" else "Расскажите о себе", color = Ink, fontSize = 24.sp, fontWeight = FontWeight.Bold); Text(if (account.profileComplete) "Обновите данные профиля" else "Профиль нужен для каталога участников", color = Muted, fontSize = 12.sp) }; Spacer(Modifier.weight(1f)); TextButton(onClick = onLogout) { Text("Выйти") } }
        Surface(Modifier.fillMaxWidth().padding(top = 14.dp, bottom = 14.dp), shape = RoundedCornerShape(12.dp), color = Mint) { Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) { Icon(Icons.Default.CheckCircle, null, tint = Teal, modifier = Modifier.size(18.dp)); Text("  Почта подтверждена: ${account.email}", color = Teal, fontSize = 11.sp) } }
        PopularTags(interests.selectedTags, enabled = !busy) { tag -> interests = interests.toggle(tag) }
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = interests.text, onValueChange = { interests = interests.copy(text = it) },
            modifier = Modifier.fillMaxWidth(), label = { Text("Интересы") },
            placeholder = { Text("Другие профессиональные и личные интересы через запятую") },
            shape = RoundedCornerShape(13.dp), minLines = 2, isError = tooManyInterests,
        )
        if (tooManyInterests) {
            Text(
                "Указано ${interests.values.size} из $MAX_PROFILE_INTERESTS. Уберите лишние теги или интересы.",
                Modifier.padding(top = 4.dp), color = MaterialTheme.colorScheme.error, fontSize = 12.sp,
            )
        }
        Spacer(Modifier.height(9.dp))
        OutlinedTextField(about, { about = it }, Modifier.fillMaxWidth(), label = { Text("О себе") }, placeholder = { Text("Опишите опыт и цель участия") }, shape = RoundedCornerShape(13.dp), minLines = 3, maxLines = 5)
        Spacer(Modifier.height(20.dp))
        Text("Данные участника", color = Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(12.dp))
        Row(Modifier.fillMaxWidth().padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            UserAvatar(avatarBytes, fullName.split(" ").mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString(""), 76)
            Column(Modifier.padding(start = 14.dp).weight(1f)) {
                Text("Фото профиля", color = Ink, fontWeight = FontWeight.SemiBold)
                Text("JPEG, до 512 КБ", color = Muted, fontSize = 11.sp)
                TextButton(enabled = !busy, onClick = { avatarPicker.launch("image/*") }) { Icon(Icons.Default.AddAPhoto, null); Spacer(Modifier.width(6.dp)); Text(if (avatarBytes == null) "Выбрать фото" else "Изменить фото") }
                if (avatarBytes != null) TextButton(enabled = !busy, onClick = { avatarBytes = null; error = null }) { Icon(Icons.Default.DeleteOutline, null); Spacer(Modifier.width(6.dp)); Text("Удалить фото") }
            }
        }
        OutlinedTextField(value = fullName, onValueChange = { fullName = it }, modifier = Modifier.fillMaxWidth(), label = { Text("ФИО *") }, singleLine = true, shape = RoundedCornerShape(13.dp))
        Spacer(Modifier.height(9.dp)); OutlinedTextField(value = organization, onValueChange = { organization = it }, modifier = Modifier.fillMaxWidth(), label = { Text("Организация *") }, singleLine = true, shape = RoundedCornerShape(13.dp))
        Spacer(Modifier.height(9.dp)); OutlinedTextField(value = position, onValueChange = { position = it }, modifier = Modifier.fillMaxWidth(), label = { Text("Должность или статус *") }, singleLine = true, shape = RoundedCornerShape(13.dp))
        Spacer(Modifier.height(9.dp)); OutlinedTextField(value = phone, onValueChange = { phone = it }, modifier = Modifier.fillMaxWidth(), label = { Text("Номер телефона (необязательно)") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone), singleLine = true, shape = RoundedCornerShape(13.dp))
        Spacer(Modifier.height(9.dp)); ExposedDropdownMenuBox(expanded = expanded, onExpandedChange = { expanded = it }) {
            OutlinedTextField(value = category, onValueChange = {}, modifier = Modifier.fillMaxWidth().menuAnchor(), label = { Text("Категория участника *") }, readOnly = true, singleLine = true, shape = RoundedCornerShape(13.dp), trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = expanded) })
            ExposedDropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) { accountCategories.forEach { item -> DropdownMenuItem(text = { Text(item, fontSize = 12.sp) }, onClick = { category = item; expanded = false }) } }
        }
        Text("* Обязательные поля. Видимость почты и телефона можно настроить в профиле.", Modifier.padding(top = 8.dp), color = Muted, fontSize = 10.sp, lineHeight = 15.sp)
        if (account.policyVersion > 0) {
            PasswordSettings(account)
            Text(account.policy, color = Ink, fontSize = 13.sp)
            Text("Срок хранения · " + account.retention.ifBlank { "не задан организатором" }, color = Muted)
            if (account.consentRequired) Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(accepted, { accepted = it })
                Text("Принимаю условия обработки данных")
            }
            if (!account.profileSaved) TextButton(enabled = !busy && !tooManyInterests, onClick = {
                busy = true
                scope.launch {
                    try {
                        AccountApi.saveProfile(account, fullName, organization, position, category, interests.values, about, phone, null, draft = true)
                        error = "Черновик сохранён без фотографии."
                    } catch (e: Exception) { error = e.message } finally { busy = false }
                }
            }) { Text("Сохранить черновик") }
        }
        if (error != null) Text(error!!, Modifier.padding(top = 8.dp), color = Color(0xFFB2473E), fontSize = 12.sp)
        Button(onClick = {
            if (!accepted) error = "Подтвердите согласие на обработку данных."
            else if (fullName.trim().length < 2 || organization.isBlank() || position.isBlank()) { error = "Заполните ФИО, организацию и должность или статус." }
            else { busy = true; error = null; scope.launch { try { val updated = AccountApi.saveProfile(account, fullName.trim(), organization.trim(), position.trim(), category, interests.values, about.trim(), phone.trim(), avatarBytes); onSaved(updated) } catch (e: Exception) { error = e.message ?: "Не удалось сохранить анкету." } finally { busy = false } } }
        }, Modifier.fillMaxWidth().padding(top = 15.dp).height(52.dp), enabled = !busy && !tooManyInterests, shape = RoundedCornerShape(14.dp)) {
            if (busy) CircularProgressIndicator(Modifier.size(20.dp), color = Color.White, strokeWidth = 2.dp) else Text(if (account.profileComplete) "Сохранить изменения" else "Сохранить анкету", fontWeight = FontWeight.SemiBold)
        }
    }
}

@Composable
internal fun PasswordSettings(account: AccountSession) {
    var expanded by remember { mutableStateOf(false) }
    var hasPassword by remember(account.hasPassword) { mutableStateOf(account.hasPassword) }
    var info by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val label = if (hasPassword) "Изменить пароль" else "Установить пароль"
    TextButton(onClick = { expanded = true; info = "" }) { Text(label) }
    if (!expanded && info.isNotEmpty()) Text(info, color = Teal)
    if (expanded) {
        var current by remember { mutableStateOf("") }
        var next by remember { mutableStateOf("") }
        var repeat by remember { mutableStateOf("") }
        var busy by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { if (!busy) expanded = false },
            title = { Text(label) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    if (hasPassword) OutlinedTextField(current, { current = it }, singleLine = true,
                        label = { Text("Текущий пароль") }, visualTransformation = PasswordVisualTransformation())
                    OutlinedTextField(next, { next = it }, singleLine = true,
                        label = { Text("Новый пароль · 12–128 знаков") }, visualTransformation = PasswordVisualTransformation())
                    OutlinedTextField(repeat, { repeat = it }, singleLine = true,
                        label = { Text("Повторите пароль") }, visualTransformation = PasswordVisualTransformation())
                    Text(info, color = MaterialTheme.colorScheme.error)
                }
            },
            confirmButton = {
                Button(enabled = !busy, onClick = {
                    busy = true
                    scope.launch {
                        try {
                            AccountApi.password(account.token, current, next, repeat)
                            hasPassword = true
                            info = "Пароль сохранён. Другие сеансы завершены."
                            expanded = false
                        } catch (e: Exception) { info = e.message ?: "Ошибка соединения" }
                        finally { busy = false }
                    }
                }) { Text("Сохранить") }
            },
            dismissButton = { TextButton(enabled = !busy, onClick = { expanded = false; info = "" }) { Text("Назад") } }
        )
    }
}
