package ru.sirius.biotech

import android.app.Activity
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID

@Composable
internal fun ChatsScreen(
    repository: ChatRepository,
    unreadByPeer: Map<String, Int>,
    participants: List<ChatPeer>,
    catalogLoading: Boolean,
    catalogError: String?,
    syncError: String?,
    onRefreshParticipants: () -> Unit,
    onOpen: (ChatPeer) -> Unit,
) {
    val revision by repository.revision.collectAsState()
    var inbox by remember(repository) { mutableStateOf<List<ChatMessage>?>(null) }
    var cacheError by remember(repository) { mutableStateOf<String?>(null) }
    LaunchedEffect(repository, revision) {
        try {
            inbox = repository.inbox()
            cacheError = null
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            cacheError = "Не удалось открыть список чатов на устройстве."
        }
    }

    var search by rememberSaveable { mutableStateOf("") }
    var newChatOpen by rememberSaveable { mutableStateOf(false) }
    val entries = remember(inbox, search) {
        val query = search.trim()
        if (query.isEmpty()) inbox.orEmpty() else inbox.orEmpty().filter { it.peer.matches(query) }
    }
    Column(Modifier.fillMaxSize()) {
        ScreenTitle("Сообщения", "Личные чаты", trailing = {
            IconButton(onClick = { newChatOpen = true; onRefreshParticipants() }) {
                Icon(Icons.Default.Edit, "Новое сообщение", tint = Teal)
            }
        })
        ChatSearch(search, { search = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp))
        (cacheError ?: syncError)?.let { ChatStatus(it) }
        if (inbox == null && cacheError == null) {
            LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 12.dp))
        } else if (entries.isEmpty() && cacheError == null) {
            ChatStatus(if (search.isBlank()) "Чатов пока нет." else "Чаты не найдены.")
        }
        LazyColumn(Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            items(entries, key = { it.peer.id }) { message ->
                ChatRow(message, unreadByPeer[message.peer.id] ?: 0) { onOpen(message.peer) }
            }
        }
    }

    if (newChatOpen) {
        var recipientSearch by rememberSaveable { mutableStateOf("") }
        val matches = remember(participants, recipientSearch) {
            val query = recipientSearch.trim()
            if (query.isEmpty()) participants else participants.filter { it.matches(query) }
        }
        AlertDialog(
            onDismissRequest = { newChatOpen = false },
            title = { Text("Новое сообщение") },
            text = {
                Column {
                    ChatSearch(recipientSearch, { recipientSearch = it }, Modifier.fillMaxWidth())
                    if (catalogLoading) LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 8.dp))
                    if (matches.isEmpty() && !catalogLoading) {
                        ChatStatus(if (catalogError == null) "Участники не найдены." else "Не удалось загрузить список участников.")
                    }
                    LazyColumn(Modifier.heightIn(max = 300.dp)) {
                        items(matches, key = { it.id }) { peer ->
                            Row(
                                Modifier.fillMaxWidth().clickable { newChatOpen = false; onOpen(peer) }.padding(vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                PeerAvatar(peer, 36)
                                Column(Modifier.padding(start = 10.dp)) {
                                    Text(peer.name, color = Ink)
                                    if (peer.organization.isNotBlank()) Text(peer.organization, color = Muted, fontSize = 12.sp)
                                }
                            }
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { newChatOpen = false }) { Text("Закрыть") } },
        )
    }
}

private fun ChatPeer.matches(query: String): Boolean =
    name.contains(query, ignoreCase = true) || organization.contains(query, ignoreCase = true)

@Composable
private fun ChatSearch(search: String, onChange: (String) -> Unit, modifier: Modifier) {
    OutlinedTextField(
        value = search, onValueChange = onChange, placeholder = { Text("Поиск по имени") },
        leadingIcon = { Icon(Icons.Default.Search, null) }, singleLine = true,
        shape = RoundedCornerShape(14.dp), modifier = modifier,
        colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Teal, unfocusedContainerColor = Color.White),
    )
}

@Composable
private fun PeerAvatar(peer: ChatPeer, size: Int) {
    UserAvatar(null, peer.initials, size, remoteId = peer.id.takeIf { peer.hasAvatar })
}

@Composable
private fun ChatRow(message: ChatMessage, unread: Int, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).background(Color.White).padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PeerAvatar(message.peer, 48)
        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
            Text(message.peer.name, color = Ink, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
            val preview = message.mediaType?.let { ChatMediaKind.fromMimeType(it)?.label ?: "Вложение" } ?: message.text
            Text(preview, color = if (unread > 0) Ink else Muted, fontSize = 12.sp,
                fontWeight = if (unread > 0) FontWeight.Medium else FontWeight.Normal,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(chatTimestamp(message.sentAt), color = if (unread > 0) Teal else Muted, fontSize = 10.sp)
            UnreadBadge(unread, "Непрочитанных сообщений")
        }
    }
}

@Composable
internal fun ChatScreen(
    peer: ChatPeer,
    accountId: String,
    repository: ChatRepository,
    syncError: String?,
    onMeet: () -> Unit,
    onBack: () -> Unit,
    onSessionExpired: () -> Unit,
) {
    BackHandler(onBack = onBack)
    val revision by repository.revision.collectAsState()
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val listState = rememberLazyListState()
    var limit by rememberSaveable { mutableIntStateOf(50) }
    var page by remember(repository, peer.id) { mutableStateOf<ChatPage?>(null) }
    var cacheError by remember { mutableStateOf<String?>(null) }
    var sendError by remember { mutableStateOf<String?>(null) }
    var sending by remember { mutableStateOf(false) }
    var draft by rememberSaveable { mutableStateOf("") }
    var clientId by rememberSaveable { mutableStateOf<String?>(null) }
    var upload by remember { mutableStateOf<ChatUpload?>(null) }
    var uploadId by remember { mutableStateOf<String?>(null) }
    var preparing by remember { mutableStateOf(false) }
    var openMedia by remember { mutableStateOf<ChatMessage?>(null) }
    var editing by remember { mutableStateOf<ChatMessage?>(null) }
    var deleting by remember { mutableStateOf<ChatMessage?>(null) }
    var changeBusy by remember { mutableStateOf(false) }
    var changeError by remember { mutableStateOf<String?>(null) }
    var fileBusy by remember { mutableStateOf(false) }
    var fileFeedback by remember { mutableStateOf<String?>(null) }
    var pendingSave by remember { mutableStateOf<File?>(null) }
    val saveFile = pendingSave
    DisposableEffect(saveFile) { onDispose { saveFile?.delete() } }
    val savePicker = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val file = pendingSave
        val target = result.data?.data
        if (result.resultCode == Activity.RESULT_OK && file != null && target != null) {
            scope.launch {
                try {
                    withContext(Dispatchers.IO) {
                        val output = context.contentResolver.openOutputStream(target, "w")
                            ?: throw IOException("Cannot open destination")
                        output.use { file.inputStream().use { input -> input.copyChatMediaTo(it) } }
                    }
                    fileFeedback = "Файл сохранён."
                } catch (error: CancellationException) {
                    throw error
                } catch (_: Exception) {
                    fileFeedback = "Не удалось сохранить файл."
                } finally {
                    pendingSave = null
                    fileBusy = false
                }
            }
        } else {
            pendingSave = null
            fileBusy = false
        }
    }

    fun saveAttachment(message: ChatMessage) {
        val mimeType = message.mediaType ?: return
        if (fileBusy) return
        fileBusy = true
        fileFeedback = null
        scope.launch {
            val file = File(context.cacheDir, "chat-save-${UUID.randomUUID()}")
            var pickerOpened = false
            try {
                repository.downloadMedia(message.id, mimeType, file)
                pendingSave = file
                savePicker.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = mimeType
                    putExtra(Intent.EXTRA_TITLE, message.attachmentName())
                })
                pickerOpened = true
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if ((error as? ApiException)?.status == 401) onSessionExpired()
                else fileFeedback = (error as? ApiException)?.message ?: "Не удалось скачать файл."
            } finally {
                if (!pickerOpened) {
                    file.delete()
                    pendingSave = null
                    fileBusy = false
                }
            }
        }
    }

    fun openAttachment(message: ChatMessage) {
        if (ChatMediaKind.fromMimeType(message.mediaType) != ChatMediaKind.Audio) {
            openMedia = message
            return
        }
        if (fileBusy) return
        fileBusy = true
        fileFeedback = null
        scope.launch {
            try {
                openChatAudio(context, repository, message)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if ((error as? ApiException)?.status == 401) onSessionExpired()
                else fileFeedback = (error as? ApiException)?.message ?: "Не удалось открыть аудио."
            } finally {
                fileBusy = false
            }
        }
    }

    fun changeMessage(message: ChatMessage, replacement: String?) {
        if (changeBusy) return
        changeBusy = true
        changeError = null
        scope.launch {
            try {
                if (replacement == null) repository.delete(message.id) else repository.edit(message, replacement)
                editing = null
                deleting = null
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if ((error as? ApiException)?.status == 401) onSessionExpired()
                else changeError = (error as? ApiException)?.message ?: "Не удалось изменить сообщение."
            } finally {
                changeBusy = false
            }
        }
    }
    val uploadFile = upload?.file
    DisposableEffect(uploadFile) { onDispose { uploadFile?.delete() } }
    val pickMedia = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            preparing = true
            sendError = null
            scope.launch {
                try {
                    upload = prepareChatUpload(context, uri)
                    uploadId = UUID.randomUUID().toString()
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    sendError = (error as? ChatMediaException)?.message ?: "Не удалось прочитать файл."
                } finally {
                    preparing = false
                }
            }
        }
    }

    LaunchedEffect(repository, peer.id, revision, limit) {
        try {
            val updated = repository.history(peer.id, limit)
            val wasAtEnd = listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset == 0
            val previousId = page?.messages?.firstOrNull()?.id
            val newest = updated.messages.firstOrNull()
            page = updated
            openMedia?.let { open -> if (updated.messages.none { it.id == open.id }) openMedia = null }
            cacheError = null
            if (newest != null && previousId != newest.id && (wasAtEnd || newest.senderId == accountId)) {
                listState.requestScrollToItem(0)
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            cacheError = "Не удалось открыть историю на устройстве."
        }
    }

    Column(Modifier.fillMaxSize().background(Canvas).safeDrawingPadding().imePadding()) {
        Row(
            Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Назад", tint = Ink) }
            PeerAvatar(peer, 38)
            Column(Modifier.weight(1f).padding(start = 9.dp)) {
                Text(peer.name, color = Ink, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                if (peer.organization.isNotBlank()) Text(peer.organization, color = Muted, fontSize = 11.sp)
            }
            androidx.compose.material3.TextButton(onClick = onMeet) { Text("Встреча") }
        }
        (cacheError ?: syncError)?.let { ChatStatus(it) }
        if (page == null && cacheError == null) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (page?.messages?.isEmpty() == true) ChatStatus("В этом чате пока нет сообщений.")
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(), state = listState, reverseLayout = true,
            contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(page?.messages.orEmpty(), key = { it.id }) { message ->
                MessageBubble(
                    message, message.senderId == accountId, repository,
                    onOpenMedia = { openAttachment(message) }, onSave = { saveAttachment(message) },
                    onEdit = { changeError = null; editing = message },
                    onDelete = { changeError = null; deleting = message },
                )
            }
            if (page?.hasMore == true) {
                item {
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        TextButton(onClick = { limit += 50 }) { Text("Показать более ранние сообщения") }
                    }
                }
            }
        }
        sendError?.let { ChatStatus(it) }
        fileFeedback?.let { ChatStatus(it) }
        if (fileBusy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (preparing) LinearProgressIndicator(Modifier.fillMaxWidth())
        upload?.let { pending ->
            val kind = ChatMediaKind.fromMimeType(pending.mimeType)
            Row(
                Modifier.fillMaxWidth().background(Color.White).padding(start = 16.dp, end = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (kind != null) ChatMediaIcon(kind, Teal)
                Text(kind?.label ?: "Вложение", Modifier.weight(1f), color = Ink)
                IconButton(enabled = !sending && !preparing, onClick = {
                    upload = null
                    uploadId = null
                    sendError = null
                }) { Icon(Icons.Default.Close, "Удалить вложение из сообщения", tint = Muted) }
            }
        }
        Row(
            Modifier.fillMaxWidth().background(Color.White).padding(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(
                enabled = !sending && !preparing,
                onClick = { pickMedia.launch(ChatMediaKind.acceptedMimeTypes) },
            ) { Icon(Icons.Default.AttachFile, "Прикрепить медиафайл", tint = Teal) }
            OutlinedTextField(
                value = draft, onValueChange = {
                    draft = it.take(CHAT_MESSAGE_LIMIT)
                    clientId = null
                    sendError = null
                },
                enabled = !sending && upload == null, placeholder = { Text("Сообщение…", fontSize = 13.sp) },
                shape = RoundedCornerShape(18.dp), modifier = Modifier.weight(1f), maxLines = 4,
                colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Teal),
            )
            IconButton(
                enabled = (upload != null || draft.isNotBlank()) && !sending && !preparing,
                onClick = {
                    val pending = upload
                    val requestId = if (pending != null) checkNotNull(uploadId)
                    else clientId ?: UUID.randomUUID().toString().also { clientId = it }
                    val text = draft.trim()
                    sending = true
                    sendError = null
                    scope.launch {
                        try {
                            repository.send(peer.id, text, requestId, pending)
                            if (pending == null) {
                                draft = ""
                                clientId = null
                            } else {
                                upload = null
                                uploadId = null
                            }
                        } catch (error: CancellationException) {
                            throw error
                        } catch (error: Exception) {
                            val apiError = error as? ApiException
                            if (apiError?.status == 401) onSessionExpired()
                            else sendError = apiError?.message ?: (error as? ChatMediaException)?.message
                                ?: "Не удалось отправить. Нажмите ещё раз, чтобы повторить."
                        } finally {
                            sending = false
                        }
                    }
                },
            ) {
                if (sending) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                else Icon(Icons.AutoMirrored.Filled.Send, "Отправить", tint = if (upload != null || draft.isNotBlank()) Teal else Muted)
            }
        }
    }
    openMedia?.let { message ->
        ChatMediaKind.fromMimeType(message.mediaType)?.let { kind ->
            ChatMediaDialog(
                message, kind, repository, onClose = { openMedia = null },
                onSave = { saveAttachment(message) }, onSessionExpired = onSessionExpired,
            )
        }
    }
    editing?.let { message ->
        key(message.id) {
            EditChatMessageDialog(message, changeBusy, changeError, { editing = null }) { changeMessage(message, it) }
        }
    }
    deleting?.let { message ->
        AlertDialog(
            onDismissRequest = { if (!changeBusy) deleting = null },
            title = { Text("Удалить сообщение?") },
            text = { Text(changeError ?: "Сообщение исчезнет из чата у обоих участников.") },
            dismissButton = { TextButton(enabled = !changeBusy, onClick = { deleting = null }) { Text("Отмена") } },
            confirmButton = {
                TextButton(enabled = !changeBusy, onClick = { changeMessage(message, null) }) { Text("Удалить") }
            },
        )
    }
}

@Composable
private fun MessageBubble(
    message: ChatMessage,
    mine: Boolean,
    repository: ChatRepository,
    onOpenMedia: () -> Unit,
    onSave: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    val foreground = if (mine) Color.White else Ink
    val kind = ChatMediaKind.fromMimeType(message.mediaType)
    val hasActions = mine || kind != null
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (mine) Alignment.End else Alignment.Start) {
        Row(verticalAlignment = Alignment.Top) {
            Surface(
                modifier = Modifier.widthIn(max = 260.dp),
                color = if (mine) Teal else Color.White,
                shape = RoundedCornerShape(18.dp),
                shadowElevation = 1.dp,
            ) {
                Column {
                    when (kind) {
                        ChatMediaKind.Photo -> ChatPhotoThumbnail(message, repository, onOpenMedia)
                        ChatMediaKind.Audio, ChatMediaKind.Video -> Row(
                            Modifier.clickable(onClickLabel = "Открыть вложение", onClick = onOpenMedia)
                                .padding(horizontal = 14.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            ChatMediaIcon(kind, foreground)
                            Column {
                                Text(kind.label, color = foreground, fontSize = 13.sp)
                                if (kind == ChatMediaKind.Audio) {
                                    Text("Открыть с помощью…", color = foreground, fontSize = 12.sp)
                                }
                            }
                        }
                        null -> Unit
                    }
                    if (message.text.isNotBlank() || kind == null) {
                        Text(
                            message.text.ifBlank { "Вложение недоступно" },
                            Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                            color = foreground, fontSize = 13.sp, lineHeight = 19.sp,
                        )
                    }
                }
            }
            if (hasActions) {
                var actionsOpen by remember { mutableStateOf(false) }
                Box {
                    IconButton(onClick = { actionsOpen = true }, modifier = Modifier.size(40.dp)) {
                        Icon(Icons.Default.MoreVert, "Действия с сообщением", tint = Muted)
                    }
                    DropdownMenu(expanded = actionsOpen, onDismissRequest = { actionsOpen = false }) {
                        if (kind != null) DropdownMenuItem(text = { Text("Скачать") }, onClick = {
                            actionsOpen = false
                            onSave()
                        })
                        if (mine) {
                            DropdownMenuItem(text = { Text("Редактировать") }, onClick = {
                                actionsOpen = false
                                onEdit()
                            })
                            DropdownMenuItem(text = { Text("Удалить") }, onClick = {
                                actionsOpen = false
                                onDelete()
                            })
                        }
                    }
                }
            }
        }
        val timestamp = chatTimestamp(message.sentAt)
        Text(
            if (message.editedAt == null) timestamp else "изменено · $timestamp",
            Modifier.padding(top = 3.dp, end = if (mine) 44.dp else 0.dp),
            color = Muted, fontSize = 10.sp,
        )
    }
}

@Composable
private fun EditChatMessageDialog(
    message: ChatMessage,
    busy: Boolean,
    error: String?,
    onClose: () -> Unit,
    onSave: (String) -> Unit,
) {
    var text by rememberSaveable(message.id) { mutableStateOf(message.text) }
    AlertDialog(
        onDismissRequest = { if (!busy) onClose() },
        title = { Text(if (message.mediaType == null) "Редактировать сообщение" else "Редактировать подпись") },
        text = {
            Column {
                OutlinedTextField(
                    value = text, onValueChange = { text = it.take(CHAT_MESSAGE_LIMIT) },
                    enabled = !busy, maxLines = 6, modifier = Modifier.fillMaxWidth(),
                    label = { Text(if (message.mediaType == null) "Сообщение" else "Подпись") },
                )
                error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 8.dp)) }
            }
        },
        dismissButton = { TextButton(enabled = !busy, onClick = onClose) { Text("Отмена") } },
        confirmButton = {
            TextButton(
                enabled = !busy && (message.mediaType != null || text.isNotBlank()) && text.trim() != message.text,
                onClick = { onSave(text.trim()) },
            ) { Text("Сохранить") }
        },
    )
}

@Composable
private fun ChatStatus(text: String) {
    Text(text, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), color = Muted, fontSize = 12.sp)
}

private val chatTime = DateTimeFormatter.ofPattern("HH:mm")
private val chatDateTime = DateTimeFormatter.ofPattern("dd.MM.yyyy HH:mm")

private fun chatTimestamp(sentAt: String): String {
    val time = Instant.parse(sentAt).atZone(ZoneId.systemDefault())
    return if (time.toLocalDate() == LocalDate.now()) time.format(chatTime) else time.format(chatDateTime)
}
