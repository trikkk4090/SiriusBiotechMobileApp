package ru.sirius.biotech

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

private const val CONNECTION = "forum_connection"
private const val MEETINGS = "forum_meetings"
private const val MESSAGES = "forum_messages"
private const val SERVICE_ID = 1
internal const val PUSH_DESTINATION = "forum.notifications.destination"

internal object ForumPush {
    val revision = MutableStateFlow(0L)
    fun prefs(context: Context) = context.getSharedPreferences("forum_alerts", Context.MODE_PRIVATE)
    fun enabled(context: Context) = prefs(context).getBoolean("enabled", false)
    fun permitted(context: Context) = (Build.VERSION.SDK_INT < 33 ||
        context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
        context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    fun channels(context: Context) {
        context.getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(
            NotificationChannel(CONNECTION, "Подключение к форуму", NotificationManager.IMPORTANCE_LOW).apply {
                setShowBadge(false)
                setSound(null, null)
            },
            NotificationChannel(MEETINGS, "Встречи и приглашения", NotificationManager.IMPORTANCE_HIGH),
            NotificationChannel(MESSAGES, "Сообщения в чатах", NotificationManager.IMPORTANCE_HIGH)
        ))
    }

    fun start(context: Context) {
        if (!enabled(context) || !permitted(context)) return
        try {
            context.startForegroundService(Intent(context, ForumPushService::class.java))
        } catch (_: IllegalStateException) {
            // Android may have backgrounded the activity. Retry at the next resume.
        }
    }

    fun stop(context: Context) {
        context.stopService(Intent(context, ForumPushService::class.java))
        context.getSystemService(NotificationManager::class.java).cancelAll()
    }

    fun select(context: Context, on: Boolean) {
        prefs(context).edit().putBoolean("enabled", on).apply()
        if (on) start(context) else stop(context)
    }
}

@Composable
internal fun PushPermission(token: String) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var ask by rememberSaveablePushPrompt(context)
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        ForumPush.select(context, it)
    }
    LaunchedEffect(lifecycle, token) {
        ForumPush.channels(context)
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            if (ForumPush.permitted(context)) ForumPush.start(context) else ForumPush.stop(context)
        }
    }
    if (ask) {
        fun dismiss() {
            ask = false
            ForumPush.select(context, false)
        }
        AlertDialog(
            onDismissRequest = ::dismiss,
            title = { Text("Уведомлять о встречах и сообщениях?") },
            text = { Text("Когда приложение закрыто, оно поддерживает связь с сервером форума. В шторке будет тихое уведомление о подключении. Отключить его можно в разделе «Уведомления».") },
            confirmButton = { TextButton(onClick = {
                ask = false
                if (Build.VERSION.SDK_INT >= 33 && !ForumPush.permitted(context))
                    permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                else ForumPush.select(context, true)
            }) { Text("Включить") } },
            dismissButton = { TextButton(onClick = ::dismiss) { Text("Позже") } }
        )
    }
}

@Composable
private fun rememberSaveablePushPrompt(context: Context) =
    androidx.compose.runtime.saveable.rememberSaveable {
        mutableStateOf(!ForumPush.prefs(context).contains("enabled"))
    }

@Composable
internal fun PushSettings() {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var active by remember { mutableStateOf(ForumPush.enabled(context) && ForumPush.permitted(context)) }
    fun settings() {
        context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
    }
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            active = ForumPush.enabled(context) && ForumPush.permitted(context)
        }
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("Фоновые уведомления", color = Ink)
            Text("Встречи, программа и сообщения", fontSize = 12.sp, color = Muted)
        }
        Switch(checked = active, onCheckedChange = { on ->
            ForumPush.select(context, on)
            active = on && ForumPush.permitted(context)
            if (on && !active) settings()
        })
    }
    TextButton(onClick = ::settings) { Text("Настроить каналы и звук") }
}

class ForumBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED && ForumPush.enabled(context) &&
            SessionStore.read(context)?.optJSONObject("user")?.optBoolean("profileComplete") == true)
            ForumPush.start(context)
    }
}

internal fun programReminder(action: String): String? = when (action) {
    "program15" -> "Начало через 15 минут"
    "program5" -> "Начало через 5 минут"
    else -> null
}

internal fun pushTitle(action: String, programTitle: String = ""): String? = when (action) {
    "pending" -> "Создана заявка на встречу"
    "confirmed" -> "Встреча подтверждена"
    "counter" -> "Предложено другое время встречи"
    "declined" -> "Заявка на встречу отклонена"
    "withdrawn" -> "Заявка на встречу отозвана"
    "cancelled" -> "Встреча отменена"
    "expired" -> "Срок заявки на встречу истёк"
    "completed" -> "Встреча завершена"
    "reminder" -> "Встреча скоро начнётся"
    "message" -> "Новое сообщение в чате"
    "program15", "program5" -> programTitle.trim().ifBlank { programReminder(action) }
    else -> null
}

class ForumPushService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var listener: Job? = null
    private val manager by lazy { getSystemService(NotificationManager::class.java) }

    override fun onBind(intent: Intent?) = null

    private fun notification(channel: String, title: String, detail: String, action: String = "notices"): Notification {
        val target = noticeTarget(action)
        val intent = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(PUSH_DESTINATION, action)
        val tap = PendingIntent.getActivity(this, action.hashCode(), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_forum_notification)
            .setContentTitle(title).setContentText(detail).setContentIntent(tap)
            .apply {
                if (target != null) {
                    addAction(Notification.Action.Builder(null, target.button, tap).build())
                }
                if (target == NoticeTarget.Program) {
                    setStyle(Notification.BigTextStyle().setBigContentTitle(title).bigText(detail))
                }
            }
            .setCategory(if (channel == MESSAGES) Notification.CATEGORY_MESSAGE else
                if (channel == CONNECTION) Notification.CATEGORY_SERVICE else Notification.CATEGORY_EVENT)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOngoing(channel == CONNECTION).setAutoCancel(channel != CONNECTION)
            .setOnlyAlertOnce(true).setShowWhen(channel != CONNECTION).build()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!ForumPush.enabled(this) || !ForumPush.permitted(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (listener?.isActive == true) return START_STICKY
        ForumPush.channels(this)
        startForeground(SERVICE_ID, notification(CONNECTION, "Уведомления форума включены",
            "Нажмите, чтобы настроить доставку"))
        listener = scope.launch {
            try {
                val session = SessionStore.read(this@ForumPushService) ?: return@launch
                if (session.optJSONObject("user")?.optBoolean("profileComplete") != true) return@launch
                listen(session.getString("token"), AccountApi.pushServer(this@ForumPushService))
            } finally {
                if (isActive) stopSelf()
            }
        }
        return START_STICKY
    }

    private suspend fun listen(token: String, server: String) {
        var cursor = SessionStore.read(this, "push")?.takeIf { it.optString("token") == token }?.optLong("next")
        var backoff = 1000L
        while (currentCoroutineContext().isActive && ForumPush.permitted(this) && ForumPush.enabled(this)) {
            try {
                val batch = AccountApi.pushEvents(token, cursor, server)
                currentCoroutineContext().ensureActive()
                if (SessionStore.read(this)?.optString("token") != token || !ForumPush.enabled(this)) return
                val events = batch.getJSONArray("events")
                val next = batch.getLong("next")
                if (events.length() > 0) ForumPush.revision.update { it + 1 }
                for (i in 0 until events.length()) {
                    val event = events.getJSONObject(i)
                    val action = event.getString("action")
                    val title = pushTitle(action, event.optString("programTitle")) ?: continue
                    val reminder = programReminder(action)?.takeIf { event.optString("programTitle").isNotBlank() }
                    val detail = reminder ?: "Откройте приложение, чтобы посмотреть подробности"
                    val channel = if (action == "message") MESSAGES else MEETINGS
                    currentCoroutineContext().ensureActive()
                    manager.notify("event-" + event.getLong("id"), 2,
                        notification(channel, title, detail, action))
                }
                if (cursor != next) SessionStore.savePushPosition(this, token, next)
                cursor = next
                backoff = 1000L
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                if (error is ApiException && error.status in setOf(401, 403, 404)) {
                    manager.cancelAll()
                    return
                }
                if (error is SecurityException) return
                delay(backoff)
                backoff = minOf(backoff * 2, 30000L)
            }
        }
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
