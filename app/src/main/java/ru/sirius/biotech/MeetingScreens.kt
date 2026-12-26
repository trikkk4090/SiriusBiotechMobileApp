package ru.sirius.biotech

import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.EventAvailable
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.time.Instant
import java.util.UUID

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MeetingDialog(
    token: String,
    peerId: String,
    peerName: String,
    counter: Meeting? = null,
    onDismiss: () -> Unit,
    onOpenMeetings: (MeetingSection) -> Unit,
    onSessionExpired: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var availability by remember { mutableStateOf<MeetingAvailability?>(null) }
    var loading by remember { mutableStateOf(true) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    var topic by rememberSaveable { mutableStateOf(counter?.topic.orEmpty()) }
    var note by rememberSaveable { mutableStateOf(counter?.message.orEmpty()) }
    var favorites by remember { mutableStateOf<List<ProgramSession>?>(null) }
    LaunchedEffect(token) {
        try {
            val program = AccountApi.program(token)
            favorites = program.byDate.values.flatten().filter { it.id in program.favoriteIds }
        } catch (e: CancellationException) { throw e } catch (_: Exception) { }
    }
    var date by rememberSaveable { mutableStateOf<String?>(null) }
    var start by rememberSaveable { mutableStateOf<String?>(null) }
    var table by rememberSaveable { mutableStateOf<String?>(null) }
    var clientId by rememberSaveable { mutableStateOf(UUID.randomUUID().toString()) }
    var sending by remember { mutableStateOf(false) }
    var sendError by remember { mutableStateOf<String?>(null) }
    var result by remember { mutableStateOf<Meeting?>(null) }

    fun editSelection() {
        clientId = UUID.randomUUID().toString()
        sendError = null
    }

    LaunchedEffect(token, peerId, reload) {
        loading = true
        loadError = null
        try {
            availability = AccountApi.meetingAvailability(token, peerId, counter?.id)
            result = availability?.pendingMeeting
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if ((error as? ApiException)?.status == 401) onSessionExpired()
            else loadError = error.meetingMessage("Не удалось загрузить свободное время.")
        } finally {
            loading = false
        }
    }

    val days = remember(availability) { availability?.slots.orEmpty().filter { it.dateTime.toInstant() != counter?.startsAt }.groupBy(MeetingSlot::date) }
    val day = days.keys.firstOrNull { it.toString() == date } ?: days.keys.firstOrNull()
    val slots = days[day].orEmpty()
    val slot = slots.firstOrNull { it.startsAt == start }
    val selectedTable = table?.takeIf { it in slot?.tables.orEmpty() }
    val saved = result

    AlertDialog(
        onDismissRequest = { if (!sending) onDismiss() },
        shape = RoundedCornerShape(24.dp),
        title = {
            Text(
                when (saved?.status) {
                    null -> if (counter == null) "Запрос на встречу" else "Другое время"
                    MeetingStatus.Pending -> if (saved.outgoing) "Заявка отправлена" else "Входящая заявка"
                    else -> saved.status.label
                },
                color = Ink, fontWeight = FontWeight.Bold,
            )
        },
        text = {
            Column(
                Modifier.heightIn(max = 440.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (saved != null) {
                    Text(saved.peerName, color = Ink)
                    if (saved.topic.isNotBlank()) Text(saved.topic, fontWeight = FontWeight.SemiBold)
                    if (saved.message.isNotBlank()) Text(saved.message, color = Muted)
                    Text("${saved.dateTimeLabel} · Стол ${saved.tableId}", color = Teal)
                    if (saved.status == MeetingStatus.Pending) {
                        Text(if (saved.outgoing) "Заявка ожидает ответа участника."
                            else "Принять или отклонить заявку можно во входящих.", color = Muted)
                    }
                } else {
                    val duration = availability?.durationMinutes?.let { " · $it мин" }.orEmpty()
                    Text("${peerName}$duration", color = Muted)
                    if (loading || sending) LinearProgressIndicator(Modifier.fillMaxWidth())
                    loadError?.let {
                        MeetingError(it)
                        TextButton(onClick = { reload++ }) { Text("Повторить") }
                    }
                    if (!loading && availability != null && days.isEmpty()) {
                        Text("Свободных столов для этой встречи сейчас нет.", color = Ink)
                        if (loadError == null) TextButton(onClick = { reload++ }) { Text("Обновить") }
                    }
                    if (days.isNotEmpty()) {
                        Text("Дата и время (МСК)", color = Ink, fontWeight = FontWeight.SemiBold)
                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            days.forEach { (value, daySlots) ->
                                FilterChip(selected = value == day, enabled = !sending, label = { Text(daySlots.first().dayLabel) },
                                    onClick = {
                                        if (day != value) {
                                            date = value.toString()
                                            start = null
                                            table = null
                                            editSelection()
                                        }
                                    })
                            }
                        }
                        if (slot == null) {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), maxItemsInEachRow = 4) {
                                slots.forEach { choice ->
                                    FilterChip(false, enabled = !sending, label = { Text(choice.timeLabel) }, onClick = {
                                        date = choice.date.toString()
                                        start = choice.startsAt
                                        table = null
                                        editSelection()
                                    })
                                }
                            }
                        } else {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(slot.timeLabel, color = Teal, fontWeight = FontWeight.SemiBold)
                                TextButton(enabled = !sending, onClick = {
                                    start = null
                                    table = null
                                    editSelection()
                                }) { Text("Изменить время") }
                            }
                            Text("Свободные столы", color = Ink, fontWeight = FontWeight.SemiBold)
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                slot.tables.forEach { choice ->
                                    FilterChip(choice == selectedTable, enabled = !sending, label = { Text("Стол $choice") }, onClick = {
                                        if (choice != selectedTable) {
                                            table = choice
                                            editSelection()
                                        }
                                    })
                                }
                            }
                        }
                        if (slot != null) {
                            if (favorites == null) Text("Пересечения с программой пока не проверены", color = Muted)
                            favorites.orEmpty().filter { it.date == slot.date &&
                                it.startTime.take(5) < slot.dateTime.plusMinutes(30).toLocalTime().toString() &&
                                it.endTime.take(5) > slot.timeLabel
                            }.forEach { Text("Совпадает с избранным · " + it.title, color = MaterialTheme.colorScheme.error) }
                        }
                        OutlinedTextField(
                            topic,
                            { if (it.length <= MEETING_TOPIC_LIMIT && it != topic) { topic = it; editSelection() } },
                            enabled = !sending && counter == null,
                            label = { Text("Тема встречи *") },
                            modifier = Modifier.fillMaxWidth(),
                            maxLines = 2,
                        )
                        if (counter == null) OutlinedTextField(
                            note, { if (it.length <= 1000) { note = it; editSelection() } },
                            label = { Text("Сообщение (необязательно)") }, enabled = !sending,
                            modifier = Modifier.fillMaxWidth(), maxLines = 4,
                        )
                    }
                    sendError?.let { MeetingError(it) }
                }
            }
        },
        confirmButton = {
            if (saved != null) {
                Button(onClick = { onOpenMeetings(saved.section) }) { Text("К встречам") }
            } else {
                Button(
                    enabled = (counter != null || topic.isNotBlank()) && slot != null && selectedTable != null && !loading && !sending && loadError == null,
                    onClick = {
                        if (slot != null && selectedTable != null && !sending) {
                            sending = true
                            sendError = null
                            scope.launch {
                                try {
                                    result = AccountApi.createMeeting(token, peerId, slot, selectedTable, topic, clientId, note, counter)
                                } catch (error: CancellationException) {
                                    throw error
                                } catch (error: Exception) {
                                    val status = (error as? ApiException)?.status
                                    if (status == 401) onSessionExpired()
                                    else {
                                        sendError = error.meetingMessage("Не удалось отправить заявку. Повторите попытку.")
                                        if (status == 409 || status == 404) reload++
                                    }
                                } finally {
                                    sending = false
                                }
                            }
                        }
                    },
                ) { Text("Отправить заявку") }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !sending) { Text(if (saved == null) "Отмена" else "Закрыть") }
        },
    )
}

internal class MeetingInbox(
    private val context: Context,
    private val token: String,
    private val accountId: String,
    private val expireSession: () -> Unit,
) {
    private val lock = Mutex()
    private val prefs = context.getSharedPreferences(SEEN, Context.MODE_PRIVATE)
    private var seen by mutableStateOf(prefs.getStringSet(accountId, emptySet()).orEmpty())
    var meetings by mutableStateOf<List<Meeting>?>(null)
        private set
    var refreshing by mutableStateOf(false)
        private set
    var refreshError by mutableStateOf<String?>(null)
        private set

    val newInvitations: Int get() = incomingProposals(meetings.orEmpty(), Instant.now()).count { it !in seen }

    fun acknowledge() {
        val proposals = incomingProposals(meetings ?: return, Instant.now())
        if (proposals == seen) return
        seen = proposals
        prefs.edit().putStringSet(accountId, proposals).apply()
    }

    suspend fun change(meeting: Meeting, action: MeetingAction, reason: String) = lock.withLock {
        val updated = AccountApi.changeMeeting(token, meeting, action, reason)
        meetings = meetings?.map { if (it.id == updated.id) updated else it }
    }

    suspend fun refresh() = lock.withLock {
        refreshing = true
        try {
            meetings = AccountApi.meetings(token, context, meetings)
            refreshError = null
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if ((error as? ApiException)?.status == 401) expireSession()
            else {
                val saved = if (error is java.io.IOException || (error as? ApiException)?.status?.let { it >= 500 } == true)
                    SessionStore.cachedMeetings(context, token) else null
                if (saved != null) {
                    val items = saved.getJSONArray("meetings")
                    if (meetings == null) meetings = List(items.length()) { Meeting.fromJson(items.getJSONObject(it)) }
                    val stamp = java.text.DateFormat.getDateTimeInstance().format(java.util.Date(saved.getLong("at")))
                    refreshError = "Нет связи. Обновлено $stamp"
                } else refreshError = error.meetingMessage("Не удалось обновить встречи.")
            }
        } finally {
            refreshing = false
        }
    }

    companion object {
        private const val SEEN = "seen_meeting_proposals"
        fun forget(context: Context, accountId: String) {
            context.getSharedPreferences(SEEN, Context.MODE_PRIVATE).edit().remove(accountId).apply()
        }
    }
}

@Composable
internal fun MeetingsScreen(
    token: String,
    inbox: MeetingInbox,
    section: MeetingSection,
    onSection: (MeetingSection) -> Unit,
    focusId: Long?,
    onFocused: () -> Unit,
    onPeople: () -> Unit,
    onSessionExpired: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val expireSession by rememberUpdatedState(onSessionExpired)
    val meetings = inbox.meetings
    val refreshing = inbox.refreshing
    val refreshError = inbox.refreshError
    var busyMeeting by remember(token) { mutableStateOf<Long?>(null) }
    var confirmation by remember(token) { mutableStateOf<Pair<Meeting, MeetingAction>?>(null) }
    var actionError by remember(token) { mutableStateOf<String?>(null) }
    var counter by remember { mutableStateOf<Meeting?>(null) }
    var reason by remember { mutableStateOf("") }
    var personal by remember { mutableStateOf(false) }
    fun change(meeting: Meeting, action: MeetingAction) {
        if (busyMeeting != null) return
        busyMeeting = meeting.id
        actionError = null
        scope.launch {
            var reload = false
            try {
                inbox.change(meeting, action, reason)
                confirmation = null
                if (action == MeetingAction.Accept) onSection(MeetingSection.Confirmed)
                reload = true
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                when ((error as? ApiException)?.status) {
                    401 -> expireSession()
                    404, 409 -> { confirmation = null; reload = true }
                }
                actionError = error.meetingMessage("Не удалось изменить встречу. Повторите попытку.")
            } finally {
                busyMeeting = null
            }
            if (reload) inbox.refresh()
        }
    }

    val rows = remember(meetings, section) {
        val filtered = meetings.orEmpty().filter { it.section == section }
        if (section == MeetingSection.History) filtered.asReversed() else filtered
    }
    val listState = rememberLazyListState()
    LaunchedEffect(focusId, meetings, section) {
        if (focusId == null || meetings == null) return@LaunchedEffect
        val target = meetings.firstOrNull { it.id == focusId }
        if (target != null && target.section != section) {
            onSection(target.section)
        } else {
            val index = rows.indexOfFirst { it.id == focusId }
            if (index >= 0) listState.scrollToItem(index)
            onFocused()
        }
    }
    Column(Modifier.fillMaxSize()) {
        ScreenTitle("Встречи", "Ваши деловые знакомства", trailing = {
            IconButton(onClick = { scope.launch { inbox.refresh() } }, enabled = !refreshing) {
                Icon(Icons.Default.Refresh, "Обновить встречи", tint = Teal)
            }
        })
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) { VenueMapButton(token) }
            TextButton(onClick = { personal = true }) { Text("Моё время") }
        }
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            MeetingSection.entries.forEach { option ->
                FilterPill(option.label, section == option) {
                    actionError = null
                    onSection(option)
                }
            }
        }
        if (refreshing && (meetings == null || refreshError != null)) LinearProgressIndicator(Modifier.fillMaxWidth())
        refreshError?.let { MeetingError(it, Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) }
        if (confirmation == null) actionError?.let { MeetingError(it, Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) }
        if (meetings != null) {
            LazyColumn(
                Modifier.weight(1f),
                state = listState,
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (rows.isEmpty()) {
                    item {
                        EmptyState(
                            "Пока пусто", section.emptyMessage, Icons.Default.EventAvailable,
                            onAction = onPeople.takeIf { section == MeetingSection.Outgoing },
                        )
                    }
                }
                items(rows, key = Meeting::id) { meeting ->
                    MeetingCard(meeting, busyMeeting == null && refreshError == null, onAccept = { change(meeting, MeetingAction.Accept) },
                        onCounter = { counter = meeting }, onConfirmAction = { action ->
                            reason = ""
                            actionError = null
                            confirmation = meeting to action
                        })
                }
            }
        }
    }

    if (personal) AvailabilityDialog(token) { personal = false }
    counter?.let { m ->
        MeetingDialog(token, m.peerId, m.peerName, m, onDismiss = { counter = null },
            onOpenMeetings = { counter = null; onSection(it); scope.launch { inbox.refresh() } }, onSessionExpired = onSessionExpired)
    }
    confirmation?.let { (meeting, action) ->
        val cancel = action == MeetingAction.Cancel
        val button = if (action == MeetingAction.Withdraw) "Отозвать заявку"
            else if (cancel) "Отменить встречу" else "Отклонить заявку"
        AlertDialog(
            onDismissRequest = { if (busyMeeting == null) { confirmation = null; actionError = null } },
            title = { Text("$button?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("${meeting.peerName}\n${meeting.dateTimeLabel} · Стол ${meeting.tableId}")
                    Text("После подтверждения стол снова станет доступен.")
                    if (cancel) OutlinedTextField(reason, { if (it.length <= 500) reason = it }, label = { Text("Причина отмены *") })
                    actionError?.let { MeetingError(it) }
                    if (busyMeeting != null) LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            },
            confirmButton = { Button(onClick = { change(meeting, action) }, enabled = busyMeeting == null && (!cancel || reason.isNotBlank())) { Text(button) } },
            dismissButton = {
                TextButton(onClick = { confirmation = null; actionError = null }, enabled = busyMeeting == null) { Text("Назад") }
            },
        )
    }
}

@Composable
private fun MeetingCard(
    meeting: Meeting,
    enabled: Boolean,
    onAccept: () -> Unit,
    onCounter: () -> Unit,
    onConfirmAction: (MeetingAction) -> Unit,
) {
    Card(
        Modifier.fillMaxWidth(), shape = RoundedCornerShape(20.dp),
        colors = CardDefaults.cardColors(containerColor = Color.White),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                UserAvatar(null, meeting.initials, 44, remoteId = meeting.peerId.takeIf { meeting.peerHasAvatar })
                Column(Modifier.weight(1f)) {
                    Text(meeting.peerName, fontWeight = FontWeight.Bold, color = Ink)
                    if (meeting.peerOrganization.isNotBlank()) Text(meeting.peerOrganization, color = Muted, fontSize = 12.sp)
                }
                Tag(meeting.status.label)
            }
            Text("${meeting.dateTimeLabel} · Стол ${meeting.tableId}", color = Teal, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
            if (meeting.topic.isNotBlank()) Text(meeting.topic, color = Ink, fontSize = 13.sp)
            if (meeting.message.isNotBlank()) Text(meeting.message, color = Muted)
            if (meeting.reason.isNotBlank()) {
                Text("Причина отмены · " + meeting.reason, color = Ink)
                if (meeting.changedAt.isNotBlank()) {
                    val at = MeetingSlot(meeting.changedAt, emptyList())
                    Text("Отменена · ${at.dayLabel} ${at.timeLabel} МСК", color = Muted)
                }
            }
            if (meeting.startsAt.isAfter(Instant.now())) {
                when {
                    meeting.status == MeetingStatus.Pending && !meeting.outgoing -> {
                        TextButton(enabled = enabled, onClick = onCounter) { Text("Предложить другое время") }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = onAccept, enabled = enabled, modifier = Modifier.weight(1f)) { Text("Принять") }
                            OutlinedButton(onClick = { onConfirmAction(MeetingAction.Decline) }, enabled = enabled, modifier = Modifier.weight(1f)) {
                                Text("Отклонить")
                            }
                        }
                    }
                    meeting.status == MeetingStatus.Confirmed || meeting.status == MeetingStatus.Pending -> {
                        OutlinedButton(onClick = { onConfirmAction(if (meeting.status == MeetingStatus.Pending) MeetingAction.Withdraw else MeetingAction.Cancel) }, enabled = enabled) {
                            Text(if (meeting.status == MeetingStatus.Pending) "Отозвать заявку" else "Отменить встречу")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MeetingError(message: String, modifier: Modifier = Modifier) {
    Text(message, modifier, color = MaterialTheme.colorScheme.error, fontSize = 13.sp)
}

private fun Exception.meetingMessage(fallback: String) = (this as? ApiException)?.message ?: fallback

@Composable
private fun AvailabilityDialog(token: String, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    var slots by remember { mutableStateOf<List<MeetingSlot>>(emptyList()) }
    var closed by remember { mutableStateOf<Set<String>>(emptySet()) }
    var busy by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf("") }
    suspend fun load(at: String? = null) {
        busy = true
        error = ""
        try {
            val result = AccountApi.personal(token, at, at != null && at !in closed)
            val choices = result.getJSONArray("choices")
            val hidden = result.getJSONArray("closed")
            slots = List(choices.length()) { MeetingSlot(choices.getString(it), emptyList()) }
            closed = List(hidden.length()) { hidden.getString(it) }.toSet()
        } catch (e: Exception) { error = e.message ?: "Не удалось обновить расписание" }
        finally { busy = false }
    }
    LaunchedEffect(token) { load() }
    AlertDialog(onDismissRequest = close, title = { Text("Моё время") }, text = {
        Column {
            Text("Отметьте интервалы, когда вы заняты. Время московское, шаг 30 минут.")
            if (busy) LinearProgressIndicator()
            if (error.isNotBlank()) MeetingError(error)
            LazyColumn(Modifier.heightIn(max = 370.dp)) {
                items(slots, key = { it.startsAt }) { s ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(s.startsAt in closed, enabled = !busy, onCheckedChange = { scope.launch { load(s.startsAt) } })
                        Text("${s.dayLabel} · ${s.timeLabel}")
                    }
                }
            }
        }
    }, confirmButton = { TextButton(onClick = close) { Text("Готово") } })
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NotificationsScreen(
    token: String,
    onBack: () -> Unit,
    onChat: (ChatPeer) -> Unit,
    onChats: () -> Unit,
    onMeeting: (String, Long?) -> Unit,
    onProgram: (String?) -> Unit,
) {
    androidx.activity.compose.BackHandler(onBack = onBack)
    var rows by remember(token) { mutableStateOf<List<org.json.JSONObject>?>(null) }
    var error by remember { mutableStateOf("") }
    val revision by ForumPush.revision.collectAsState()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(token, lifecycle, revision) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (isActive) {
                try {
                    val data = AccountApi.notices(token)
                    val page = List(data.length()) { data.getJSONObject(it) }
                    rows = page
                    error = ""
                    if (page.any { !it.optBoolean("seen") }) {
                        AccountApi.markNoticesSeen(token, page.maxOf { it.getLong("id") })
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    error = e.message ?: "Не удалось загрузить уведомления"
                }
                delay(20_000)
            }
        }
    }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Уведомления", Modifier.weight(1f), color = Ink, fontWeight = FontWeight.Bold, fontSize = 20.sp)
            TextButton(onClick = onBack) { Text("Закрыть") }
        }
        LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item { PushSettings() }
            if (error.isNotEmpty()) item { MeetingError(error) }
            else if (rows == null) item { LinearProgressIndicator() }
            else if (rows.isNullOrEmpty()) item { Text("Пока нет уведомлений", color = Muted) }
            items(rows.orEmpty(), key = { it.getLong("id") }) { n ->
                val action = n.getString("action")
                val sessionId = n.optString("sessionId").takeUnless { it.isBlank() || n.isNull("sessionId") }
                val meetingId = n.optLong("meetingId").takeIf { it > 0 }
                val peer = n.optString("peer").takeUnless { n.isNull("peer") }.orEmpty()
                val topic = n.optString("topic").takeUnless { n.isNull("topic") }.orEmpty()
                val target = noticeTarget(action, sessionId != null, meetingId != null)
                val open: () -> Unit = {
                    when (target) {
                        NoticeTarget.Chats -> onChats()
                        NoticeTarget.Meetings -> onMeeting(action, meetingId)
                        NoticeTarget.Program -> onProgram(sessionId)
                        null -> Unit
                    }
                }
                Card(
                    Modifier.fillMaxWidth().then(if (target != null) Modifier.clickable(onClick = open) else Modifier),
                    colors = CardDefaults.cardColors(containerColor = Color.White),
                ) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        val reminder = programReminder(action)
                        Text(pushTitle(action, topic) ?: "Обновление", color = Teal, fontWeight = FontWeight.Bold,
                            maxLines = if (reminder != null) 3 else Int.MAX_VALUE, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                        val detail = if (reminder != null) reminder.takeIf { topic.isNotBlank() }.orEmpty()
                            else listOf(topic, peer).filter(String::isNotBlank).joinToString(" · ")
                        if (detail.isNotBlank()) Text(detail, color = Ink)
                        val time = n.optString("startsAt").takeUnless { it.isBlank() || n.isNull("startsAt") }
                            ?: n.optString("at")
                        runCatching { MeetingSlot(time, emptyList()).also { it.dateTime } }.getOrNull()?.let { slot ->
                            val table = n.optString("tableId").takeUnless { n.isNull("tableId") || it.isBlank() }
                            Text("${slot.dayLabel} · ${slot.timeLabel} МСК" + (table?.let { " · Стол $it" } ?: ""))
                        }
                        if (!n.isNull("reason") && n.optString("reason").isNotBlank()) Text(n.getString("reason"))
                        if (target != null) {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                TextButton(onClick = open) {
                                    Text(if (target == NoticeTarget.Program && sessionId != null) "К мероприятию"
                                        else target.button, color = Teal)
                                }
                                if (target == NoticeTarget.Chats && meetingParticipantId.matches(n.optString("peerId"))) {
                                    TextButton(onClick = { onChat(ChatPeer(n.getString("peerId"), peer,
                                        n.optString("organization"), n.optBoolean("hasAvatar"))) }) {
                                        Text("Открыть чат", color = Teal)
                                    }
                                }
                                if (action == "confirmed" || action == "reminder") VenueMapButton(token)
                            }
                        }
                    }
                }
            }
            item { Spacer(Modifier.height(8.dp)) }
        }
    }
}
