package ru.sirius.biotech

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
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
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.AddAPhoto
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.MailOutline
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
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
private const val SESSION_PREFS = "sirius_secure_session"
private val accountCategories = listOf(
    "Сотрудник научно-образовательной организации", "Студент",
    "Сотрудник коммерческой организации или НКО", "Спикер", "Партнёр", "Организатор"
)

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
    val profileComplete: Boolean = false,
    val avatarBytes: ByteArray? = null
)
internal data class CodeResponse(val message: String, val debugCode: String?)
internal class ApiException(val status: Int, message: String) : Exception(message)
internal data class ProgramSession(
    val id: String,
    val date: LocalDate,
    val title: String,
    val startTime: String,
    val endTime: String,
    val room: String,
    val description: String,
    val speakers: String,
) {
    val timeRange: String get() = listOf(startTime, endTime).filter(String::isNotBlank).joinToString("–")
}

private object SessionStore {
    private val lock = Any()
    private fun key(): SecretKey = synchronized(lock) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey) ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            generateKey()
        }
    }
    fun save(context: Context, token: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val encrypted = cipher.iv + cipher.doFinal(token.toByteArray(Charsets.UTF_8))
        context.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE).edit()
            .putString("token", Base64.encodeToString(encrypted, Base64.NO_WRAP)).apply()
    }
    fun read(context: Context): String? = runCatching {
        val packed = context.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE).getString("token", null) ?: return null
        val bytes = Base64.decode(packed, Base64.NO_WRAP)
        val iv = bytes.copyOfRange(0, 12)
        val cipherText = bytes.copyOfRange(12, bytes.size)
        Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            String(doFinal(cipherText), Charsets.UTF_8)
        }
    }.getOrNull()
    fun clear(context: Context) { context.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE).edit().clear().apply() }
}

internal object AccountApi {
    private val baseUrl get() = BuildConfig.API_BASE_URL.trimEnd('/') + "/"

    private suspend fun request(
        path: String, method: String = "GET", body: JSONObject? = null, token: String? = null,
        responseTimeout: Int = 8_000,
    ): JSONObject = withContext(Dispatchers.IO) {
        val connection = (URL(baseUrl + path.trimStart('/')).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 8_000
            readTimeout = responseTimeout
            setRequestProperty("Accept", "application/json")
            if (token != null) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) { doOutput = true; setRequestProperty("Content-Type", "application/json; charset=utf-8") }
        }
        try {
            if (body != null) connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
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

    private fun sessionFrom(response: JSONObject): AccountSession {
        val user = response.optJSONObject("user") ?: JSONObject()
        val profile = user.optJSONObject("profile")
        val token = response.optString("token")
        return AccountSession(
            id = user.optString("id"), email = user.optString("email"), token = token,
            fullName = profile?.optString("fullName").orEmpty(), organization = profile?.optString("organization").orEmpty(),
            positionStatus = profile?.optString("positionStatus").orEmpty(), category = profile?.optString("category").orEmpty(),
            interests = profile?.optJSONArray("interests")?.let { array -> (0 until array.length()).map { array.optString(it) } }.orEmpty(),
            about = profile?.optString("about").orEmpty(), profileComplete = user.optBoolean("profileComplete"),
            phone = profile?.optString("phone").orEmpty(),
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
        val token = SessionStore.read(context) ?: return null
        return try { sessionFrom(request("api/v1/users/me", token = token).put("token", token)) }
        catch (error: ApiException) { if (error.status == 401) { SessionStore.clear(context); null } else throw error }
    }
    suspend fun register(email: String, password: String): CodeResponse {
        val result = request("api/v1/auth/register", "POST", JSONObject().put("email", email).put("password", password))
        return CodeResponse(result.optString("message"), result.optString("debugCode").takeIf(String::isNotBlank))
    }
    suspend fun verify(email: String, code: String): AccountSession = sessionFrom(request("api/v1/auth/verify-email", "POST", JSONObject().put("email", email).put("code", code)))
    suspend fun login(email: String, password: String): AccountSession = sessionFrom(request("api/v1/auth/login", "POST", JSONObject().put("email", email).put("password", password)))
    suspend fun resend(email: String): CodeResponse {
        val result = request("api/v1/auth/resend-code", "POST", JSONObject().put("email", email))
        return CodeResponse(result.optString("message"), result.optString("debugCode").takeIf(String::isNotBlank))
    }
    suspend fun requestReset(email: String): CodeResponse {
        val result = request("api/v1/auth/reset/request", "POST", JSONObject().put("email", email))
        return CodeResponse(result.optString("message"), result.optString("debugCode").takeIf(String::isNotBlank))
    }
    suspend fun confirmReset(email: String, code: String, newPassword: String) {
        request("api/v1/auth/reset/confirm", "POST", JSONObject().put("email", email).put("code", code).put("newPassword", newPassword))
    }
    suspend fun participants(token: String): List<Person> {
        val rows = request("api/v1/participants", token = token).optJSONArray("participants") ?: return emptyList()
        val colors = listOf(Color(0xFFDDEEE8), Color(0xFFE8E4F5), Color(0xFFF7E8D5), Color(0xFFDCE9F5))
        return (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            val name = row.optString("fullName").trim()
            if (name.isBlank()) return@mapNotNull null
            val interests = row.optJSONArray("interests")?.let { array -> (0 until array.length()).map { array.optString(it) }.filter(String::isNotBlank) }.orEmpty()
            val avatar = row.optString("avatarBase64").takeIf(String::isNotBlank)?.let { runCatching { Base64.decode(it, Base64.DEFAULT) }.getOrNull() }
            val initials = name.split(Regex("\\s+")).mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString("")
            Person(name, row.optString("positionStatus"), row.optString("organization"), row.optString("category"), initials,
                colors[index % colors.size], interests, row.optString("about"), avatar)
        }
    }
    suspend fun news(token: String, forceRefresh: Boolean = false): List<Post> {
        val suffix = if (forceRefresh) "?refresh=1" else ""
        val rows = request("api/v1/news$suffix", token = token, responseTimeout = 22_000).getJSONArray("posts")
        return (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            val title = row.optString("title").trim()
            if (title.isBlank()) return@mapNotNull null
            val time = listOf(row.optString("startTime"), row.optString("endTime")).filter(String::isNotBlank).joinToString("–")
            val dateTime = listOf(row.optString("date"), time).filter(String::isNotBlank).joinToString(" · ")
            Post(
                author = "Команда саммита", initials = "С", org = "Sirius.Biotech",
                time = dateTime.ifBlank { "Новость" }, title = title, body = row.optString("description"),
                tags = row.optString("room").trim().takeIf(String::isNotBlank)?.let { listOf("Зал $it") }.orEmpty(),
                color = if (index % 2 == 0) Mint else Color(0xFFE7EEF7), url = row.optString("url")
            )
        }
    }

    suspend fun program(token: String, forceRefresh: Boolean = false): List<ProgramSession> {
        val suffix = if (forceRefresh) "?refresh=1" else ""
        val rows = request("api/v1/program$suffix", token = token, responseTimeout = 22_000).getJSONArray("sessions")
        return (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            val date = runCatching { LocalDate.parse(row.optString("date")) }.getOrNull() ?: return@mapNotNull null
            val title = row.optString("title").trim()
            val id = row.optString("id").trim()
            if (title.isBlank() || id.isBlank()) return@mapNotNull null
            val speakers = row.optJSONArray("speakers")?.let { array ->
                (0 until array.length()).mapNotNull { i -> (array.opt(i) as? String)?.takeIf(String::isNotBlank) }
            }.orEmpty()
            ProgramSession(
                id = id, date = date, title = title,
                startTime = row.optString("startTime", row.optString("start_time")),
                endTime = row.optString("endTime", row.optString("end_time")),
                room = row.optString("room"), description = row.optString("description"),
                speakers = speakers.joinToString(", ").ifBlank { row.optString("speaker") },
            )
        }.distinctBy(ProgramSession::id).sortedWith(
            compareBy<ProgramSession> { it.date }.thenBy { it.startTime.ifBlank { "99:99" } }.thenBy { it.title }
        )
    }
    suspend fun saveProfile(account: AccountSession, fullName: String, organization: String, position: String, category: String, interests: List<String>, about: String, phone: String, avatarBytes: ByteArray?): AccountSession {
        val body = JSONObject().put("fullName", fullName).put("organization", organization).put("positionStatus", position)
            .put("category", category).put("interests", JSONArray(interests)).put("about", about).put("phone", phone)
            .put("avatarBase64", avatarBytes?.let { Base64.encodeToString(it, Base64.NO_WRAP) } ?: JSONObject.NULL)
            .put("avatarMimeType", "image/jpeg")
        return sessionFrom(request("api/v1/users/me/profile", "PUT", body, account.token).put("token", account.token))
    }
    suspend fun logout(token: String) { request("api/v1/auth/logout", "POST", JSONObject(), token) }
    suspend fun deleteAccount(token: String) { request("api/v1/users/me/delete", "POST", JSONObject(), token) }
}

private fun compressAvatar(context: Context, uri: Uri): ByteArray {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        ?: throw IllegalArgumentException("Не удалось открыть выбранное фото.")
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
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)
        quality -= 8
    } while (output.size() > 512 * 1024 && quality >= 48)
    bitmap.recycle()
    if (output.size() > 512 * 1024) throw IllegalArgumentException("Фото не удалось сжать до 512 КБ.")
    return output.toByteArray()
}

@Composable
internal fun UserAvatar(bytes: ByteArray?, initials: String, size: Int, modifier: Modifier = Modifier) {
    val bitmap = remember(bytes) { bytes?.let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    if (bitmap != null) {
        Image(bitmap, contentDescription = "Фото профиля", contentScale = ContentScale.Crop,
            modifier = modifier.size(size.dp).clip(CircleShape))
    } else {
        Box(modifier.size(size.dp).clip(CircleShape).background(Mint), contentAlignment = Alignment.Center) {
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
        try { account = AccountApi.restore(context) }
        catch (_: Exception) { connectionError = "Не удалось связаться с сервером. Проверьте, что локальный backend запущен." }
        finally { loading = false }
    }
    val logout: () -> Unit = {
        val current = account
        scope.launch {
            if (current != null) runCatching { AccountApi.logout(current.token) }
            SessionStore.clear(context); account = null; editingProfile = false
        }
    }
    MaterialTheme(colorScheme = lightColorScheme(primary = Teal, onPrimary = Color.White, background = Canvas, surface = Color.White, onSurface = Ink)) {
        when {
            loading -> Box(Modifier.fillMaxSize().background(Canvas), Alignment.Center) { CircularProgressIndicator(color = Teal) }
            account == null -> AuthenticationScreen(initialError = connectionError, onAuthenticated = { session -> SessionStore.save(context, session.token); account = session; connectionError = null })
            account?.profileComplete != true || editingProfile -> QuestionnaireScreen(
                account = account!!, onSaved = { updated -> account = updated; editingProfile = false }, onLogout = logout, onCancel = { editingProfile = false }
            )
            else -> MainExperience(account = account!!, onLogout = logout, onEditProfile = { editingProfile = true }, onDeleteAccount = {
                val current = account
                scope.launch {
                    try {
                        if (current != null) AccountApi.deleteAccount(current.token)
                        SessionStore.clear(context); account = null; editingProfile = false; connectionError = null
                    } catch (e: Exception) { connectionError = e.message ?: "Не удалось удалить аккаунт." }
                }
            })
        }
    }
}

@Composable private fun AuthenticationScreen(initialError: String?, onAuthenticated: (AccountSession) -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    var mode by remember { mutableStateOf("login") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var passwordVisible by remember { mutableStateOf(false) }
    var code by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var newPasswordVisible by remember { mutableStateOf(false) }
    var debugCode by remember { mutableStateOf<String?>(null) }
    var info by remember { mutableStateOf(initialError) }
    var busy by remember { mutableStateOf(false) }
    val registerMode = mode == "register"
    val codeMode = mode == "verify" || mode == "reset-confirm"
    fun perform(action: suspend () -> Unit) {
        if (busy) return
        busy = true; info = null
        scope.launch { try { action() } catch (e: Exception) { info = e.message ?: "Не удалось выполнить запрос." } finally { busy = false } }
    }
    Column(Modifier.fillMaxSize().background(Canvas).verticalScroll(rememberScrollState()).padding(horizontal = 22.dp, vertical = 28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.size(62.dp).clip(RoundedCornerShape(20.dp)).background(Mint), Alignment.Center) { Text("S", color = Teal, fontSize = 28.sp, fontWeight = FontWeight.ExtraBold) }
        Text("SIRIUS BIOTECH", Modifier.padding(top = 14.dp), color = Teal, fontSize = 11.sp, fontWeight = FontWeight.Bold, letterSpacing = 2.sp)
        Text(when (mode) { "verify" -> "Подтвердите почту"; "reset-email", "reset-confirm" -> "Восстановление пароля"; "register" -> "Создать аккаунт"; else -> "С возвращением" }, Modifier.padding(top = 8.dp), color = Ink, fontSize = 25.sp, fontWeight = FontWeight.Bold)
        Text(when (mode) { "verify" -> "Введите код, отправленный на $email"; "reset-email", "reset-confirm" -> "Восстановим доступ к вашему аккаунту"; "register" -> "Зарегистрируйтесь для участия в саммите"; else -> "Войдите, чтобы продолжить знакомство" }, Modifier.padding(top = 6.dp, bottom = 22.dp), color = Muted, textAlign = TextAlign.Center, fontSize = 13.sp)
        if (mode == "login" || mode == "register" || mode == "reset-email") {
            OutlinedTextField(email, { email = it }, Modifier.fillMaxWidth(), label = { Text("Электронная почта") }, leadingIcon = { Icon(Icons.Default.MailOutline, null) }, singleLine = true, shape = RoundedCornerShape(14.dp), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email))
            if (mode == "login" || mode == "register") {
                Spacer(Modifier.height(10.dp))
                OutlinedTextField(password, { password = it }, Modifier.fillMaxWidth(), label = { Text("Пароль") }, leadingIcon = { Icon(Icons.Default.Lock, null) }, trailingIcon = { IconButton(onClick = { passwordVisible = !passwordVisible }) { Icon(if (passwordVisible) Icons.Default.VisibilityOff else Icons.Default.Visibility, if (passwordVisible) "Скрыть пароль" else "Показать пароль") } }, singleLine = true, shape = RoundedCornerShape(14.dp), visualTransformation = if (passwordVisible) VisualTransformation.None else PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
                if (registerMode) Text("Не менее 12 символов. Пароль хранится только в виде стойкого хеша.", Modifier.fillMaxWidth().padding(top = 7.dp), color = Muted, fontSize = 11.sp)
            }
        }
        if (codeMode) {
            OutlinedTextField(code, { code = it.take(6) }, Modifier.fillMaxWidth(), label = { Text("Код из письма") }, leadingIcon = { Icon(Icons.Default.MailOutline, null) }, singleLine = true, shape = RoundedCornerShape(14.dp), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
            if (mode == "reset-confirm") { Spacer(Modifier.height(10.dp)); OutlinedTextField(newPassword, { newPassword = it }, Modifier.fillMaxWidth(), label = { Text("Новый пароль · от 12 символов") }, leadingIcon = { Icon(Icons.Default.Lock, null) }, trailingIcon = { IconButton(onClick = { newPasswordVisible = !newPasswordVisible }) { Icon(if (newPasswordVisible) Icons.Default.VisibilityOff else Icons.Default.Visibility, if (newPasswordVisible) "Скрыть пароль" else "Показать пароль") } }, singleLine = true, shape = RoundedCornerShape(14.dp), visualTransformation = if (newPasswordVisible) VisualTransformation.None else PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password)) }
            if (debugCode != null) Surface(Modifier.fillMaxWidth().padding(top = 10.dp), shape = RoundedCornerShape(12.dp), color = Mint) { Text("Локальный код для тестирования: $debugCode", Modifier.padding(12.dp), color = Teal, fontSize = 12.sp, fontWeight = FontWeight.SemiBold) }
        }
        if (info != null) Text(info!!, Modifier.fillMaxWidth().padding(top = 10.dp), color = Color(0xFFB2473E), fontSize = 12.sp)
        Spacer(Modifier.height(18.dp))
        Button(onClick = {
            when (mode) {
                "register" -> {
                    if (password.length < 12) { info = "Пароль должен содержать не менее 12 символов." }
                    else perform { val result = AccountApi.register(email.trim(), password); debugCode = result.debugCode; code = ""; info = result.message; mode = "verify" }
                }
                "verify" -> perform { val result = AccountApi.verify(email.trim(), code); SessionStore.save(context, result.token); onAuthenticated(result) }
                "reset-email" -> perform { val result = AccountApi.requestReset(email.trim()); debugCode = result.debugCode; info = result.message; code = ""; mode = "reset-confirm" }
                "reset-confirm" -> if (newPassword.length < 12) info = "Новый пароль должен содержать не менее 12 символов." else perform { AccountApi.confirmReset(email.trim(), code, newPassword); info = "Пароль изменён. Теперь войдите с новым паролем."; password = ""; mode = "login" }
                else -> perform { val result = AccountApi.login(email.trim(), password); SessionStore.save(context, result.token); onAuthenticated(result) }
            }
        }, Modifier.fillMaxWidth().height(52.dp), enabled = !busy, shape = RoundedCornerShape(14.dp)) {
            if (busy) CircularProgressIndicator(Modifier.size(20.dp), color = Color.White, strokeWidth = 2.dp)
            else Text(when (mode) { "register" -> "Отправить код подтверждения"; "verify" -> "Подтвердить почту"; "reset-email" -> "Отправить код"; "reset-confirm" -> "Сохранить новый пароль"; else -> "Войти" }, fontWeight = FontWeight.SemiBold)
        }
        if (mode == "verify") TextButton(onClick = { perform { val result = AccountApi.resend(email.trim()); debugCode = result.debugCode; info = result.message } }, enabled = !busy) { Text("Отправить код повторно") }
        if (mode == "login") TextButton(onClick = { mode = "reset-email"; info = null }) { Text("Забыли пароль?") }
        if (mode == "login" || mode == "register") {
            HorizontalDivider(Modifier.padding(vertical = 12.dp), color = Line)
            TextButton(onClick = { mode = if (mode == "login") "register" else "login"; info = null }) { Text(if (mode == "login") "Создать аккаунт" else "Уже есть аккаунт? Войти") }
        }
        if (mode == "verify" || mode == "reset-email" || mode == "reset-confirm") TextButton(onClick = { mode = "login"; debugCode = null; info = null }) { Text("Назад ко входу") }
        Text("Продолжая, вы используете тестовый аккаунт саммита. Регистрация в локальном режиме может быть открыта для любого адреса.", Modifier.fillMaxWidth().padding(top = 14.dp), color = Muted, textAlign = TextAlign.Center, fontSize = 10.sp, lineHeight = 15.sp)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable private fun QuestionnaireScreen(account: AccountSession, onSaved: (AccountSession) -> Unit, onLogout: () -> Unit, onCancel: () -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    var fullName by remember(account.id) { mutableStateOf(account.fullName) }
    var organization by remember(account.id) { mutableStateOf(account.organization) }
    var position by remember(account.id) { mutableStateOf(account.positionStatus) }
    var category by remember(account.id) { mutableStateOf(account.category.ifBlank { accountCategories.first() }) }
    var interests by remember(account.id) { mutableStateOf(account.interests.joinToString(", ")) }
    var about by remember(account.id) { mutableStateOf(account.about) }
    var phone by remember(account.id) { mutableStateOf(account.phone) }
    var avatarBytes by remember(account.id) { mutableStateOf(account.avatarBytes) }
    var expanded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val avatarPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) scope.launch {
            try { avatarBytes = withContext(Dispatchers.IO) { compressAvatar(context, uri) }; error = null }
            catch (e: Exception) { error = e.message ?: "Не удалось загрузить фото." }
        }
    }
    Column(Modifier.fillMaxSize().background(Canvas).imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 20.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) { if (account.profileComplete) IconButton(onClick = onCancel) { Icon(Icons.Default.ArrowBack, "Назад", tint = Ink) }; Column { Text(if (account.profileComplete) "Моя анкета" else "Расскажите о себе", color = Ink, fontSize = 24.sp, fontWeight = FontWeight.Bold); Text(if (account.profileComplete) "Обновите данные профиля" else "Профиль нужен для каталога участников", color = Muted, fontSize = 12.sp) }; Spacer(Modifier.weight(1f)); TextButton(onClick = onLogout) { Text("Выйти") } }
        Surface(Modifier.fillMaxWidth().padding(top = 14.dp, bottom = 14.dp), shape = RoundedCornerShape(12.dp), color = Mint) { Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) { Icon(Icons.Default.CheckCircle, null, tint = Teal, modifier = Modifier.size(18.dp)); Text("  Почта подтверждена: ${account.email}", color = Teal, fontSize = 11.sp) } }
        Row(Modifier.fillMaxWidth().padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            UserAvatar(avatarBytes, fullName.split(" ").mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString(""), 76)
            Column(Modifier.padding(start = 14.dp).weight(1f)) {
                Text("Фото профиля", color = Ink, fontWeight = FontWeight.SemiBold)
                Text("JPEG, до 512 КБ", color = Muted, fontSize = 11.sp)
                TextButton(onClick = { avatarPicker.launch("image/*") }) { Icon(Icons.Default.AddAPhoto, null); Spacer(Modifier.width(6.dp)); Text(if (avatarBytes == null) "Выбрать фото" else "Изменить фото") }
                if (avatarBytes != null) TextButton(onClick = { avatarBytes = null }) { Icon(Icons.Default.DeleteOutline, null); Spacer(Modifier.width(6.dp)); Text("Удалить фото") }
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
        Spacer(Modifier.height(9.dp)); OutlinedTextField(interests, { interests = it }, Modifier.fillMaxWidth(), label = { Text("Интересы") }, placeholder = { Text("Через запятую: генотерапия, инвестиции…") }, shape = RoundedCornerShape(13.dp), minLines = 2)
        Spacer(Modifier.height(9.dp)); OutlinedTextField(about, { about = it }, Modifier.fillMaxWidth(), label = { Text("О себе") }, placeholder = { Text("Опишите опыт и цель участия") }, shape = RoundedCornerShape(13.dp), minLines = 3, maxLines = 5)
        Text("* Обязательные поля. Электронная почта не показывается другим участникам до согласованного сценария встречи.", Modifier.padding(top = 8.dp), color = Muted, fontSize = 10.sp, lineHeight = 15.sp)
        if (error != null) Text(error!!, Modifier.padding(top = 8.dp), color = Color(0xFFB2473E), fontSize = 12.sp)
        Button(onClick = {
            if (fullName.trim().length < 2 || organization.isBlank() || position.isBlank()) { error = "Заполните ФИО, организацию и должность или статус." }
            else { busy = true; error = null; scope.launch { try { val updated = AccountApi.saveProfile(account, fullName.trim(), organization.trim(), position.trim(), category, interests.split(',').map(String::trim).filter(String::isNotBlank), about.trim(), phone.trim(), avatarBytes); SessionStore.save(context, updated.token); onSaved(updated) } catch (e: Exception) { error = e.message ?: "Не удалось сохранить анкету." } finally { busy = false } } }
        }, Modifier.fillMaxWidth().padding(top = 15.dp).height(52.dp), enabled = !busy, shape = RoundedCornerShape(14.dp)) {
            if (busy) CircularProgressIndicator(Modifier.size(20.dp), color = Color.White, strokeWidth = 2.dp) else Text(if (account.profileComplete) "Сохранить изменения" else "Сохранить анкету", fontWeight = FontWeight.SemiBold)
        }
    }
}
