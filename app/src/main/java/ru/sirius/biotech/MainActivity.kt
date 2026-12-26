package ru.sirius.biotech

import android.os.Bundle
import android.content.Intent
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.BackHandler
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.pullToRefresh
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.sp
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs

internal val Ink = Color(0xFF122A3A)
internal val Muted = Color(0xFF758692)
internal val Teal = Color(0xFF087E78)
internal val Mint = Color(0xFFDDF3ED)
internal val Canvas = Color(0xFFF5F7F6)
internal val Line = Color(0xFFE8EDEC)

class MainActivity : ComponentActivity() {
    internal var pushTap by mutableStateOf<Intent?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null && intent.hasExtra(PUSH_DESTINATION)) pushTap = intent
        setContent { AccountRoot() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.hasExtra(PUSH_DESTINATION)) pushTap = intent
    }
}

data class Person(val name: String, val title: String, val org: String, val category: String, val initials: String, val color: Color, val tags: List<String>, val about: String, val avatarBytes: ByteArray? = null, val id: String = name, val hasRemoteAvatar: Boolean = false, val avatarVersion: String = "") {
    val avatarKey get() = if (hasRemoteAvatar) "$id?$avatarVersion" else null
}
data class Post(val author: String, val initials: String, val org: String, val time: String, val title: String, val body: String, val tags: List<String>, val color: Color)

private enum class RefreshState { Idle, Background, Manual }

@Composable
internal fun MainExperience(
    account: AccountSession,
    onLogout: () -> Unit,
    onLogoutAll: () -> Unit,
    onSessionExpired: () -> Unit,
    onEditProfile: () -> Unit,
    onVisibilitySaved: suspend (AccountSession) -> Unit,
    onDeleteAccount: (String, Boolean) -> Unit,
) {
    val pager = rememberPagerState { MainTab.entries.size }
    var notificationsOpen by remember { mutableStateOf(false) }
    var selectedPerson by remember { mutableStateOf<Person?>(null) }
    var profileOpen by remember { mutableStateOf(false) }
    var savingVisibility by remember(account.id) { mutableStateOf(false) }
    var visibilityError by remember(account.id) { mutableStateOf<String?>(null) }
    var chatWith by remember(account.id) { mutableStateOf<ChatPeer?>(null) }
    var meetingPerson by remember(account.id) { mutableStateOf<Pair<String, String>?>(null) }
    var meetingSection by rememberSaveable(account.id) { mutableStateOf(MeetingSection.Incoming) }
    var focusMeeting by remember(account.id) { mutableStateOf<Long?>(null) }
    val peopleState = rememberSaveableStateHolder()
    var catalog by remember(account.token) { mutableStateOf<ParticipantCatalog?>(null) }
    // Keep the filtered rows in memory so the restored scroll offset applies to the right list.
    val peopleResults = remember(account.token) { mutableStateOf(emptyList<Person>()) }
    var catalogError by remember(account.token) { mutableStateOf<String?>(null) }
    var catalogRefresh by remember(account.token) { mutableStateOf(RefreshState.Idle) }
    var selectedProgramDate by rememberSaveable(account.id) { mutableStateOf<String?>(null) }
    var onlySaved by rememberSaveable(account.id) { mutableStateOf(false) }
    var programDetail by rememberSaveable(account.id) { mutableStateOf<String?>(null) }
    var unread by remember(account.token) { mutableIntStateOf(0) }
    val pushRevision by ForumPush.revision.collectAsState()
    val context = LocalContext.current
    val programLock = remember(account.token) { Mutex() }
    var savingFavorite by remember(account.token) { mutableStateOf(false) }
    var savedTalks by remember(account.token) { mutableStateOf(emptySet<String>()) }
    var programDays by remember(account.token) { mutableStateOf<Map<LocalDate, List<ProgramSession>>?>(null) }
    var programError by remember(account.token) { mutableStateOf<String?>(null) }
    var programRefresh by remember(account.token) { mutableStateOf(RefreshState.Idle) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val expireSession by rememberUpdatedState(onSessionExpired)
    val meetingInbox = remember(account.id, account.token) {
        MeetingInbox(context.applicationContext, account.token, account.id) { expireSession() }
    }
    val chats = remember(account.id, account.token) { ChatRepository(context, account) }
    val chatRevision by chats.revision.collectAsState()
    var chatBadges by remember(chats) { mutableStateOf(ChatBadges()) }
    var chatSyncError by remember(chats) { mutableStateOf<String?>(null) }
    var feedPosts by remember(account.token) { mutableStateOf<List<Post>?>(null) }
    var newsError by remember(account.token) { mutableStateOf<String?>(null) }
    var newsRefresh by remember(account.token) { mutableStateOf(RefreshState.Idle) }
    val scope = rememberCoroutineScope()
    val focusManager = LocalFocusManager.current

    fun changeVisibility(email: ContactVisibility, phone: ContactVisibility) {
        if (savingVisibility || (email == account.emailVisibility && phone == account.phoneVisibility)) return
        savingVisibility = true
        visibilityError = null
        scope.launch {
            try {
                AccountApi.saveVisibility(account.token, email, phone)
                onVisibilitySaved(account.copy(emailVisibility = email, phoneVisibility = phone))
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if ((error as? ApiException)?.status == 401) onSessionExpired()
                else visibilityError = "Не удалось сохранить видимость контактов. Повторите выбор."
            } finally {
                savingVisibility = false
            }
        }
    }

    fun selectTab(tab: MainTab) {
        notificationsOpen = false
        scope.launch {
            // A long animated scroll composes and measures unrelated screens mid-transition.
            if (abs(tab.ordinal - pager.currentPage) > 1) {
                pager.scrollToPage(tab.ordinal)
            } else {
                pager.animateScrollToPage(tab.ordinal, animationSpec = tween(320))
            }
        }
    }

    fun openMeetingNotice(action: String, id: Long?) {
        focusMeeting = id
        meetingSection = meetingDestination(action, meetingInbox.meetings?.find { it.id == id })
        selectTab(MainTab.Meetings)
    }

    fun openProgramNotice(id: String?) {
        onlySaved = id != null
        programDetail = id
        selectTab(MainTab.Program)
    }

    PushPermission(account.token)
    val activity = LocalActivity.current as? MainActivity
    val tap = activity?.pushTap
    var noticesKey by remember { mutableIntStateOf(0) }
    LaunchedEffect(tap) {
        val destination = tap?.getStringExtra(PUSH_DESTINATION) ?: return@LaunchedEffect
        activity?.pushTap = null
        profileOpen = false
        selectedPerson = null
        chatWith = null
        meetingPerson = null
        programDetail = null
        when (noticeTarget(destination)) {
            NoticeTarget.Chats -> selectTab(MainTab.Chats)
            NoticeTarget.Meetings -> openMeetingNotice(destination, null)
            NoticeTarget.Program -> openProgramNotice(null)
            null -> if (destination == "chats") selectTab(MainTab.Chats) else {
                noticesKey++
                notificationsOpen = true
            }
        }
    }
    LaunchedEffect(pager.settledPage) { focusManager.clearFocus() }

    LaunchedEffect(account.token, lifecycle, notificationsOpen, pushRevision) {
        if (notificationsOpen) {
            unread = 0
            return@LaunchedEffect
        }
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (isActive) {
                try {
                    unread = AccountApi.unreadNotices(account.token)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if ((e as? ApiException)?.status == 401) { onSessionExpired(); return@repeatOnLifecycle }
                }
                delay(20_000)
            }
        }
    }

    suspend fun refreshNews(force: Boolean) {
        if (newsRefresh != RefreshState.Idle) return
        newsRefresh = if (force) RefreshState.Manual else RefreshState.Background
        try {
            feedPosts = AccountApi.news(account.token, force)
            newsError = null
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if ((error as? ApiException)?.status == 401) onSessionExpired()
            else newsError = (error as? ApiException)?.message ?: "Не удалось обновить новости."
        } finally {
            newsRefresh = RefreshState.Idle
        }
    }

    suspend fun refreshProgram(force: Boolean) {
        if (programRefresh != RefreshState.Idle) return
        programRefresh = if (force) RefreshState.Manual else RefreshState.Background
        try {
            programLock.withLock {
                val program = AccountApi.program(account.token, force)
                programDays = program.byDate
                savedTalks = program.favoriteIds
                programError = null
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if ((error as? ApiException)?.status == 401) onSessionExpired()
            else programError = (error as? ApiException)?.message ?: "Не удалось обновить программу."
        } finally {
            programRefresh = RefreshState.Idle
        }
    }

    fun toggleFavorite(id: String) {
        if (savingFavorite) return
        val save = id !in savedTalks
        savingFavorite = true
        scope.launch {
            try {
                programLock.withLock {
                    savedTalks = AccountApi.setFavorite(account.token, id, save)
                    programError = null
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if ((error as? ApiException)?.status == 401) onSessionExpired()
                else programError = (error as? ApiException)?.message ?: "Не удалось изменить избранное. Повторите попытку."
            } finally {
                savingFavorite = false
            }
        }
    }

    var catalogRequest by remember(account.token) { mutableIntStateOf(0) }
    val catalogVisible = !notificationsOpen && !profileOpen && chatWith == null &&
        (pager.settledPage == MainTab.People.ordinal || pager.settledPage == MainTab.Chats.ordinal)
    LaunchedEffect(account.token, lifecycle, catalogVisible, catalogRequest) {
        if (!catalogVisible) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            var since: String? = null
            while (isActive) {
                try {
                    val next = AccountApi.participants(account.token, since)
                    if (next != null) {
                        catalog = next
                        selectedPerson = selectedPerson?.let { next.person(it.id) }
                        since = next.revision.takeIf(String::isNotEmpty)
                    }
                    catalogRefresh = RefreshState.Idle
                    catalogError = null
                    // Older API versions return a snapshot without a long-poll cursor.
                    if (since == null) delay(5_000)
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    catalogRefresh = RefreshState.Idle
                    if ((error as? ApiException)?.status == 401) {
                        onSessionExpired()
                        return@repeatOnLifecycle
                    }
                    catalogError = if (catalog == null) "Не удалось загрузить список. Повторим автоматически."
                        else "Данные могут быть устаревшими. Восстанавливаем связь…"
                    since = null
                    delay(3_000)
                }
            }
        }
    }
    fun refreshCatalog() {
        catalogRefresh = RefreshState.Manual
        catalogRequest++
    }
    // A pager can compose adjacent pages before the user actually visits them.
    val tabsVisible = !profileOpen && !notificationsOpen && selectedPerson == null && chatWith == null &&
        meetingPerson == null && programDetail == null
    val chatListVisible = tabsVisible && pager.settledPage == MainTab.Chats.ordinal
    val meetingsVisible = tabsVisible && pager.settledPage == MainTab.Meetings.ordinal
    val openPeer = chatWith?.id?.takeIf { !profileOpen && meetingPerson == null }
    val chatsVisible = chatListVisible || openPeer != null
    LaunchedEffect(chats, chatRevision, chatListVisible, openPeer, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            try {
                chatBadges = chats.badges(chatListVisible, openPeer)
            } catch (e: android.database.sqlite.SQLiteException) {
                chatSyncError = "Не удалось обновить счётчики сообщений."
            }
        }
    }
    LaunchedEffect(chats, chatsVisible, lifecycle, pushRevision) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (isActive) {
                try {
                    chats.sync()
                    chatSyncError = null
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    if ((error as? ApiException)?.status == 401) {
                        expireSession()
                        return@repeatOnLifecycle
                    }
                    chatSyncError = "Не удалось обновить сообщения. Повторим автоматически."
                }
                delay(if (chatsVisible) 5_000 else 20_000)
            }
        }
    }
    LaunchedEffect(meetingInbox, meetingsVisible, lifecycle, pushRevision) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            if (meetingsVisible) launch {
                snapshotFlow { meetingInbox.meetings }.collect { meetingInbox.acknowledge() }
            }
            while (isActive) {
                meetingInbox.refresh()
                delay(if (meetingsVisible) 10_000 else 20_000)
            }
        }
    }
    LaunchedEffect(account.token, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (isActive) {
                refreshNews(force = false)
                delay(60_000)
            }
        }
    }
    LaunchedEffect(account.token, lifecycle, pager.settledPage, notificationsOpen) {
        if (!notificationsOpen && pager.settledPage == MainTab.Program.ordinal) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (isActive) {
                    refreshProgram(force = false)
                    delay(60_000)
                }
            }
        }
    }

    BackHandler(onlySaved && !notificationsOpen && chatWith == null && !profileOpen && pager.settledPage == MainTab.Program.ordinal) { onlySaved = false }
    val initials = remember(account.fullName) {
        account.fullName.split(" ").mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString("").ifBlank { "У" }
    }
    Scaffold(containerColor = Canvas, bottomBar = {
        if (!profileOpen && selectedPerson == null && chatWith == null) {
            val invitations = if (meetingsVisible) 0 else meetingInbox.newInvitations
            MainNavigation(MainTab.entries[pager.targetPage],
                unreadChats = if (chatListVisible) 0 else chatBadges.newChats, invitations = invitations,
            ) { tab ->
                if (tab == MainTab.Meetings && invitations > 0) meetingSection = MeetingSection.Incoming
                focusMeeting = null
                selectTab(tab)
            }
        }
    }) { padding ->
        when {
            profileOpen -> ProfileScreen(
                account, onBack = { profileOpen = false }, onLogout, onLogoutAll, onEditProfile, onDeleteAccount,
                savingVisibility, visibilityError, ::changeVisibility,
            )
            chatWith != null -> {
                val peer = chatWith!!
                key(peer.id) {
                    ChatScreen(peer, account.id, chats, chatSyncError, onMeet = { meetingPerson = peer.id to peer.name }, onBack = { chatWith = null }, onSessionExpired = onSessionExpired)
                }
            }
            selectedPerson != null -> {
                val person = selectedPerson!!
                val peer = ChatPeer.fromPerson(person)
                PersonScreen(person, account.token, onBack = { selectedPerson = null },
                    onMeet = if (meetingParticipantId.matches(person.id)) ({ meetingPerson = person.id to person.name }) else null,
                    onChat = peer?.let { { chatWith = it } })
            }
            else -> Column(Modifier.fillMaxSize().padding(padding)) {
                TopBar(initials = initials, avatarBytes = account.avatarBytes, unread = if (notificationsOpen) 0 else unread,
                    onProfile = { profileOpen = true }, onNotifications = { notificationsOpen = true })
                if (notificationsOpen) {
                    key(noticesKey) {
                        NotificationsScreen(account.token, onBack = { notificationsOpen = false },
                            onChat = { chatWith = it },
                            onChats = { selectTab(MainTab.Chats) },
                            onMeeting = ::openMeetingNotice,
                            onProgram = ::openProgramNotice)
                    }
                } else HorizontalPager(state = pager, modifier = Modifier.fillMaxSize()) { page ->
                    when (MainTab.entries[page]) {
                        MainTab.Feed -> FeedScreen(
                            posts = feedPosts.orEmpty(),
                            loading = feedPosts == null && newsError == null,
                            error = newsError,
                            refresh = newsRefresh,
                            onRefresh = { scope.launch { refreshNews(force = true) } },
                            onPeople = { selectTab(MainTab.People) }
                        )
                        MainTab.People -> {
                            val current = catalog
                            if (current == null) {
                                LinearProgressIndicator(Modifier.fillMaxWidth())
                                catalogError?.let { ContentError(it) }
                            } else peopleState.SaveableStateProvider(account.id) {
                                PeopleScreen(
                                    peopleResults, current, catalogError, catalogRefresh,
                                    onRefresh = ::refreshCatalog,
                                    onPerson = { selectedPerson = it },
                                )
                            }
                        }
                        MainTab.Meetings -> MeetingsScreen(
                            token = account.token,
                            inbox = meetingInbox,
                            focusId = focusMeeting,
                            onFocused = { focusMeeting = null },
                            section = meetingSection,
                            onSection = { meetingSection = it },
                            onPeople = { selectTab(MainTab.People) },
                            onSessionExpired = onSessionExpired,
                        )
                        MainTab.Program -> ProgramScreen(
                            token = account.token,
                            byDate = programDays.orEmpty(),
                            selectedDate = selectedProgramDate,
                            onDate = { selectedProgramDate = it.toString() },
                            onlySaved = onlySaved,
                            onSavedOnly = { onlySaved = it },
                            saved = savedTalks,
                            savingFavorite = savingFavorite,
                            onToggleSaved = ::toggleFavorite,
                            onDetails = { programDetail = it },
                            onChat = { chatWith = it },
                            loading = programDays == null && programError == null,
                            error = programError,
                            refresh = programRefresh,
                            onRefresh = { scope.launch { refreshProgram(force = true) } },
                        )
                        MainTab.Chats -> ChatsScreen(
                            repository = chats,
                            unreadByPeer = chatBadges.unreadByPeer,
                            participants = catalog?.chatPeers.orEmpty(),
                            catalogLoading = catalog == null || catalogRefresh != RefreshState.Idle,
                            catalogError = catalogError,
                            syncError = chatSyncError,
                            onRefreshParticipants = ::refreshCatalog,
                            onOpen = { chatWith = it },
                        )
                    }
                }
            }
        }
    }
    programDetail?.let { id ->
        val session = programDays?.values?.firstNotNullOfOrNull { day -> day.find { it.id == id } }
        if (session != null) {
            ProgramDetailDialog(session, id in savedTalks, !savingFavorite,
                onSave = { toggleFavorite(id) },
                onChat = { programDetail = null; chatWith = it },
                onDismiss = { programDetail = null })
        } else if (programDays != null && programRefresh == RefreshState.Idle) {
            AlertDialog(onDismissRequest = { programDetail = null },
                text = { Text("Мероприятие больше не опубликовано.") },
                confirmButton = { TextButton(onClick = { programDetail = null }) { Text("Закрыть") } })
        }
    }
    meetingPerson?.let { person ->
        MeetingDialog(
            token = account.token,
            peerId = person.first, peerName = person.second,
            onDismiss = { meetingPerson = null },
            onOpenMeetings = { section ->
                meetingPerson = null
                chatWith = null
                selectedPerson = null
                meetingSection = section
                selectTab(MainTab.Meetings)
            },
            onSessionExpired = onSessionExpired,
        )
    }
}

@Composable private fun TopBar(initials: String, avatarBytes: ByteArray?, unread: Int, onProfile: () -> Unit, onNotifications: () -> Unit) {
    Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 20.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) { Text("СИРИУС", fontSize = 11.sp, fontWeight = FontWeight.Bold, color = Teal, letterSpacing = 2.sp); Text("БИОТЕХ", fontSize = 18.sp, fontWeight = FontWeight.ExtraBold, color = Ink, letterSpacing = 1.sp) }
        Box(Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
            .clickable(role = Role.Button, onClick = onNotifications), contentAlignment = Alignment.Center) {
            Icon(Icons.Default.NotificationsNone, "Уведомления", tint = Ink)
            if (unread > 0) {
                Box(Modifier.align(Alignment.TopEnd)) { UnreadBadge(unread, "Непрочитанных уведомлений") }
            }
        }
        UserAvatar(avatarBytes, initials, 38, Modifier.clickable(onClick = onProfile))
    }
}

@Composable internal fun ScreenTitle(title: String, subtitle: String? = null, trailing: (@Composable () -> Unit)? = null) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 15.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) { Text(title, fontSize = 26.sp, fontWeight = FontWeight.Bold, color = Ink); if (subtitle != null) Text(subtitle, color = Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 3.dp)) }
        trailing?.invoke()
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
private fun RefreshableList(
    refresh: RefreshState,
    onRefresh: () -> Unit,
    spacing: Dp = 10.dp,
    overscrollEnabled: Boolean = true,
    content: LazyListScope.() -> Unit,
) {
    val state = rememberPullToRefreshState()
    val manual = refresh == RefreshState.Manual
    Box(Modifier.fillMaxSize().pullToRefresh(
        isRefreshing = manual,
        state = state,
        enabled = refresh != RefreshState.Background,
        onRefresh = onRefresh,
    )) {
        val overscroll = LocalOverscrollConfiguration.current
        CompositionLocalProvider(LocalOverscrollConfiguration provides overscroll.takeIf { overscrollEnabled }) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(bottom = 20.dp),
                verticalArrangement = Arrangement.spacedBy(spacing),
                content = content,
            )
        }
        PullToRefreshDefaults.Indicator(
            state = state, isRefreshing = manual, modifier = Modifier.align(Alignment.TopCenter),
            containerColor = Color.White, color = Teal,
        )
    }
}

@Composable private fun FeedScreen(posts: List<Post>, loading: Boolean, error: String?, refresh: RefreshState, onRefresh: () -> Unit, onPeople: () -> Unit) {
    RefreshableList(refresh, onRefresh, spacing = 14.dp, overscrollEnabled = false) {
        item {
            Column(Modifier.padding(horizontal = 16.dp)) {
                Card(shape = RoundedCornerShape(25.dp), colors = CardDefaults.cardColors(containerColor = Ink)) {
                    Column(Modifier.fillMaxWidth().padding(22.dp)) {
                        Text("Наука встречается\nс возможностями", fontSize = 27.sp, lineHeight = 32.sp, fontWeight = FontWeight.Bold, color = Color.White)
                        Spacer(Modifier.height(8.dp)); Text("Саммит разработчиков лекарственных препаратов", fontSize = 13.sp, color = Color(0xFFC8D5D8))
                        Spacer(Modifier.height(20.dp)); Button(onClick = onPeople, shape = RoundedCornerShape(14.dp), colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFA9E4D2), contentColor = Ink)) { Text("Найти участников", fontWeight = FontWeight.Bold); Spacer(Modifier.width(6.dp)); Icon(Icons.Default.ArrowForward, null, Modifier.size(17.dp)) }
                    }
                }
            }
        }
        item {
            ScreenTitle("Новости сообщества", "Главное о саммите и биотехнологиях") {
                IconButton(onClick = onRefresh, enabled = refresh == RefreshState.Idle) {
                    Icon(Icons.Default.Refresh, "Обновить новости", tint = Teal)
                }
            }
        }
        if (loading) item { Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(color = Teal) } }
        if (error != null) item {
            ContentError(error)
        }
        items(posts, contentType = { "post" }) { post -> PostCard(post) }
        if (!loading && error == null && posts.isEmpty()) item { EmptyState("Новостей пока нет", "Опубликованные записи из панели появятся здесь автоматически.", Icons.Default.DynamicFeed) }
    }
}

@Composable private fun ContentError(message: String) {
    Surface(Modifier.fillMaxWidth().padding(horizontal = 16.dp), color = Color(0xFFFFF3E0), shape = RoundedCornerShape(14.dp)) {
        Text(message, Modifier.padding(13.dp), color = Color(0xFF8A5315), fontSize = 12.sp)
    }
}

@Composable private fun PostCard(post: Post) {
    Card(Modifier.fillMaxWidth().padding(horizontal = 16.dp), shape = RoundedCornerShape(22.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) {
        Column(Modifier.padding(17.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) { Avatar(post.initials, post.color, 40); Spacer(Modifier.width(10.dp)); Column(Modifier.weight(1f)) { Text(post.author, fontWeight = FontWeight.SemiBold, color = Ink, fontSize = 14.sp); Text(post.org, color = Muted, fontSize = 11.sp) }; Text(post.time, color = Muted, fontSize = 10.sp) }
            Spacer(Modifier.height(14.dp)); Text(post.title, fontWeight = FontWeight.Bold, color = Ink, fontSize = 17.sp)
            if (post.body.isNotBlank()) Text(post.body, Modifier.padding(top = 6.dp), color = Color(0xFF53636D), fontSize = 13.sp, lineHeight = 19.sp)
            if (post.tags.isNotEmpty()) Row(Modifier.padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(7.dp)) { post.tags.forEach { Tag(it) } }
        }
    }
}

@Composable private fun PeopleScreen(
    results: MutableState<List<Person>>,
    catalog: ParticipantCatalog,
    error: String?,
    refresh: RefreshState,
    onRefresh: () -> Unit,
    onPerson: (Person) -> Unit,
) {
    var search by rememberSaveable { mutableStateOf("") }
    var selectedCategory by rememberSaveable { mutableStateOf("Все") }
    var selectedOrganization by rememberSaveable { mutableStateOf("Все") }
    var selectedTag by rememberSaveable { mutableStateOf("Все") }
    var result by results
    val unfiltered = search.isBlank() && selectedCategory == "Все" && selectedOrganization == "Все" && selectedTag == "Все"
    val visible = if (unfiltered) catalog.people else result
    val picks = remember(catalog, visible, unfiltered) {
        if (unfiltered) catalog.recommended else catalog.recommended.filter { it in visible }
    }
    LaunchedEffect(catalog, search, selectedCategory, selectedOrganization, selectedTag) {
        if (selectedCategory !in catalog.categories) selectedCategory = "Все"
        if (selectedOrganization !in catalog.organizations) selectedOrganization = "Все"
        if (selectedTag !in catalog.tags) selectedTag = "Все"
        result = catalog.search(search, selectedCategory, selectedOrganization, selectedTag)
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text("Люди", Modifier.weight(1f), fontSize = 24.sp, fontWeight = FontWeight.Bold, color = Ink)
            Text("Всего ${catalog.total}, включая вас", fontSize = 12.sp, color = Muted)
        }
        OutlinedTextField(value = search, onValueChange = { search = it }, placeholder = { Text("ФИО, организация, должность, интересы…", fontSize = 13.sp) }, leadingIcon = { Icon(Icons.Default.Search, null, tint = Muted) }, trailingIcon = { if (search.isNotEmpty()) IconButton(onClick = { search = "" }) { Icon(Icons.Default.Close, null) } }, singleLine = true, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp), colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Teal, unfocusedContainerColor = Color.White, focusedContainerColor = Color.White))
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 13.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CatalogFilter("Категория", selectedCategory, catalog.categories) { selectedCategory = it }
            CatalogFilter("Организация", selectedOrganization, catalog.organizations) { selectedOrganization = it }
            CatalogFilter("Интерес", selectedTag, catalog.tags) { selectedTag = it }
        }
        RefreshableList(refresh, onRefresh) {
            if (error != null) item { ContentError(error) }
            item(key = "suggestions") {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    PeopleHeading("Рекомендации", picks.size)
                    if (picks.isEmpty()) {
                        val message = when {
                            !unfiltered -> "Среди рекомендаций нет совпадений с поиском."
                            catalog.model in setOf("loading", "indexing") -> "Подбираем участников по вашим интересам…"
                            else -> "Совпадений пока нет. Добавьте интересы или расскажите о себе в профиле."
                        }
                        Text(message, Modifier.fillMaxWidth().padding(horizontal = 16.dp)
                            .background(Mint, RoundedCornerShape(16.dp)).padding(14.dp),
                            color = Teal, fontSize = 13.sp, lineHeight = 18.sp)
                    } else {
                        LazyRow(contentPadding = PaddingValues(horizontal = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            items(picks, key = { it.id }) { person ->
                                RecommendedPerson(person, catalog.reasons.getValue(person.id)) { onPerson(person) }
                            }
                        }
                    }
                }
            }
            item(key = "directory") {
                HorizontalDivider(Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = Line)
                PeopleHeading(if (unfiltered) "Все участники" else "Результаты поиска", visible.size)
            }
            items(visible, key = { it.id }, contentType = { "person" }) { person ->
                PersonCard(person, onClick = { onPerson(person) })
            }
            if (visible.isEmpty()) item {
                Text(if (unfiltered) "Пока нет других участников." else "Попробуйте изменить запрос или фильтр.",
                    Modifier.padding(horizontal = 20.dp), fontSize = 14.sp, color = Muted)
            }
        }
    }
}

@Composable
private fun PeopleHeading(label: String, count: Int) {
    Row(Modifier.padding(horizontal = 20.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(label, fontSize = 17.sp, fontWeight = FontWeight.Bold, color = Ink)
        Text(count.toString(), Modifier.padding(start = 8.dp).background(Mint, CircleShape)
            .padding(horizontal = 8.dp, vertical = 2.dp), fontSize = 12.sp, color = Teal, fontWeight = FontWeight.Bold)
    }
}

@Composable
private fun RecommendedPerson(person: Person, reason: String, onClick: () -> Unit) {
    Surface(onClick = onClick, modifier = Modifier.width(252.dp), color = Mint, shape = RoundedCornerShape(18.dp)) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.background(Color.White, CircleShape).padding(3.dp)) {
                    UserAvatar(person.avatarBytes, person.initials, 40, remoteId = person.avatarKey)
                }
                Column(Modifier.weight(1f)) {
                    Text(person.name, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Bold,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(person.title, color = Teal, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            Text(reason, color = Ink, fontSize = 12.sp, fontWeight = FontWeight.Medium,
                maxLines = 2, overflow = TextOverflow.Ellipsis, lineHeight = 16.sp)
        }
    }
}

@Composable private fun CatalogFilter(label: String, selected: String, options: List<String>, onSelected: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        FilterPill(if (selected == "Все") label else "$label: $selected", selected != "Все") { expanded = true }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            val optionItem: @Composable (String) -> Unit = { option ->
                DropdownMenuItem(
                    text = { Text(if (option == "Все") "Все $label" else option) },
                    onClick = { onSelected(option); expanded = false },
                )
            }
            if (options.size <= 8) {
                options.forEach { optionItem(it) }
            } else {
                // DropdownMenu asks for both intrinsic dimensions. LazyColumn needs explicit bounds.
                LazyColumn(Modifier.size(width = 280.dp, height = 320.dp)) {
                    items(options) { optionItem(it) }
                }
            }
        }
    }
}

@Composable
private fun PersonCard(person: Person, onClick: () -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp)
            .background(Color.White, RoundedCornerShape(20.dp))
            .clickable(onClick = onClick).padding(15.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            UserAvatar(person.avatarBytes, person.initials, 48, remoteId = person.avatarKey)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(person.name, fontWeight = FontWeight.Bold, fontSize = 15.sp, color = Ink)
                Text(person.title, color = Muted, fontSize = 12.sp)
                Text(person.org, color = Teal, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            }
            Icon(Icons.Default.ChevronRight, null, tint = Muted)
        }
        Text(person.category, Modifier.padding(top = 7.dp), color = Teal, fontSize = 11.sp, fontWeight = FontWeight.Medium)
        if (person.about.isNotBlank()) {
            Text(
                person.about, Modifier.padding(top = 8.dp), maxLines = 2,
                overflow = TextOverflow.Ellipsis, color = Color(0xFF596A73), fontSize = 12.sp, lineHeight = 17.sp,
            )
        }
        if (person.tags.isNotEmpty()) {
            Row(Modifier.horizontalScroll(rememberScrollState()).padding(top = 11.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (index in 0 until minOf(3, person.tags.size)) Tag(person.tags[index])
            }
        }
    }
}

@Composable private fun PersonScreen(person: Person, token: String, onBack: () -> Unit, onMeet: (() -> Unit)?, onChat: (() -> Unit)?) {
    BackHandler(onBack = onBack)
    Column(Modifier.fillMaxSize().background(Canvas).safeDrawingPadding()) {
        Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) { IconButton(onClick = onBack) { Icon(Icons.Default.ArrowBack, "Назад", tint = Ink) }; Text("Профиль участника", fontWeight = FontWeight.SemiBold, color = Ink, fontSize = 17.sp) }
        Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Card(shape = RoundedCornerShape(24.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.fillMaxWidth().padding(22.dp), horizontalAlignment = Alignment.CenterHorizontally) { UserAvatar(person.avatarBytes, person.initials, 82, remoteId = person.avatarKey); Spacer(Modifier.height(14.dp)); Text(person.name, fontWeight = FontWeight.Bold, fontSize = 22.sp, color = Ink); Text(person.title, color = Muted, fontSize = 14.sp); Text(person.org, color = Teal, fontSize = 14.sp, fontWeight = FontWeight.SemiBold); Spacer(Modifier.height(12.dp)); Tag(person.category) } }
            Card(shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.padding(18.dp)) { Text("О себе", fontWeight = FontWeight.Bold, fontSize = 17.sp, color = Ink); Spacer(Modifier.height(8.dp)); Text(person.about.ifBlank { "Описание не указано" }, color = Color(0xFF53636D), fontSize = 14.sp, lineHeight = 21.sp); if (person.tags.isNotEmpty()) { Spacer(Modifier.height(16.dp)); Text("Интересы", fontWeight = FontWeight.Bold, color = Ink); Row(Modifier.horizontalScroll(rememberScrollState()).padding(top = 9.dp), horizontalArrangement = Arrangement.spacedBy(7.dp)) { person.tags.forEach { Tag(it) } } } } }
            if (meetingParticipantId.matches(person.id)) ParticipantContacts(token, person.id)
            if (onMeet != null || onChat != null) {
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (onMeet != null) Button(onClick = onMeet, modifier = Modifier.weight(1f), shape = RoundedCornerShape(14.dp)) {
                        Icon(Icons.Default.CalendarMonth, null, Modifier.size(17.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Назначить встречу", fontSize = 12.sp)
                    }
                    if (onChat != null) OutlinedButton(onClick = onChat, shape = RoundedCornerShape(14.dp)) {
                        Icon(Icons.Default.ChatBubbleOutline, "Написать", Modifier.size(18.dp))
                    }
                }
            }
        }
    }
}

private val programDayFormat = DateTimeFormatter.ofPattern("d MMMM", Locale.forLanguageTag("ru"))
private val programHeadingFormat = DateTimeFormatter.ofPattern("d MMMM yyyy · EEEE", Locale.forLanguageTag("ru"))

@Composable private fun ProgramScreen(
    token: String,
    byDate: Map<LocalDate, List<ProgramSession>>,
    selectedDate: String?,
    onDate: (LocalDate) -> Unit,
    onlySaved: Boolean,
    onSavedOnly: (Boolean) -> Unit,
    saved: Set<String>,
    savingFavorite: Boolean,
    onToggleSaved: (String) -> Unit,
    onDetails: (String) -> Unit,
    onChat: (ChatPeer) -> Unit,
    loading: Boolean,
    error: String?,
    refresh: RefreshState,
    onRefresh: () -> Unit,
) {
    val activeDate = byDate.keys.firstOrNull { it.toString() == selectedDate } ?: byDate.keys.firstOrNull()
    val showYear = byDate.isNotEmpty() && byDate.keys.first().year != byDate.keys.last().year
    val favorites = remember(byDate, saved) {
        byDate.mapValues { (_, day) -> day.filter { it.id in saved } }.filterValues { it.isNotEmpty() }
    }
    val groups = if (onlySaved) favorites else byDate.filterKeys { it == activeDate }
    val controls: @Composable () -> Unit = {
        ScreenTitle(if (onlySaved) "Избранное" else "Программа") {
            IconButton(onClick = onRefresh, enabled = refresh == RefreshState.Idle) {
                Icon(Icons.Default.Refresh, "Обновить программу", tint = Teal)
            }
        }
        OutlinedButton(onClick = { onSavedOnly(!onlySaved) },
            modifier = Modifier.padding(horizontal = 16.dp).fillMaxWidth(),
            border = BorderStroke(1.dp, Teal),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = Teal, containerColor = Color.White)) {
            Icon(if (onlySaved) Icons.AutoMirrored.Filled.ArrowBack else Icons.Default.Bookmark, null, Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
            Text(if (onlySaved) "Вся программа" else "Избранное · ${favorites.values.sumOf { it.size }}")
        }
        if (!onlySaved && activeDate != null) {
            Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                byDate.keys.forEach { date ->
                    val label = date.format(programDayFormat)
                    FilterPill(if (showYear) "$label ${date.year}" else label, date == activeDate) { onDate(date) }
                }
            }
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val scrollControls = maxHeight < 520.dp * androidx.compose.ui.platform.LocalDensity.current.fontScale
        Column(Modifier.fillMaxSize()) {
            if (!scrollControls) controls()
            BoxWithConstraints(Modifier.fillMaxWidth().weight(1f)) {
                val viewport = maxHeight
                key(onlySaved, if (onlySaved) null else activeDate) {
                    RefreshableList(refresh, onRefresh, spacing = 12.dp) {
                        if (scrollControls) item { Column { controls() } }
                        if (loading) item {
                            Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(color = Teal)
                            }
                        }
                        if (error != null) item { ContentError(error) }
                        groups.forEach { (date, sessions) ->
                            item {
                                Text(date.format(programHeadingFormat), Modifier.padding(start = 20.dp, top = 8.dp),
                                    fontWeight = FontWeight.Bold, color = Ink)
                            }
                            items(sessions, key = { it.id }, contentType = { "session" }) { session ->
                                ProgramSessionCard(session, session.id in saved, !savingFavorite, viewport,
                                    onSave = { onToggleSaved(session.id) }, onDetails = { onDetails(session.id) }, onChat = onChat)
                            }
                        }
                        if (!loading && error == null && groups.isEmpty()) item {
                            if (onlySaved) EmptyState("В избранном пока пусто", "Нажмите на закладку у мероприятия. Здесь появится ваше расписание на все дни.", Icons.Default.BookmarkBorder)
                            else EmptyState("Программа пока пуста", "Сессии из панели организатора появятся здесь.", Icons.Default.CalendarMonth)
                        }
                        item { VenueMapButton(token) }
                    }
                }
            }
        }
    }
}

@Composable
private fun ParticipantContacts(token: String, peerId: String) {
    var details by remember(token, peerId) { mutableStateOf("Загрузка…") }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(token, peerId, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            details = "Загрузка…"
            details = try {
                AccountApi.contacts(token, peerId).joinToString("\n").ifBlank { "Нет доступных контактов" }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                "Не удалось загрузить контакты"
            }
        }
    }
    Card(shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) {
        Column(Modifier.fillMaxWidth().padding(18.dp)) {
            Text("Контакты", fontWeight = FontWeight.Bold, color = Ink)
            Text(details, Modifier.padding(top = 8.dp), color = Muted, fontSize = 13.sp)
        }
    }
}

@Composable
private fun VisibilityOptions(
    title: String, selected: ContactVisibility, enabled: Boolean, onSelect: (ContactVisibility) -> Unit,
) {
    Text(title, fontWeight = FontWeight.SemiBold, color = Ink, modifier = Modifier.padding(top = 12.dp))
    ContactVisibility.entries.forEach { option ->
        Row(
            Modifier.fillMaxWidth().selectable(selected == option, enabled, Role.RadioButton) { onSelect(option) }
                .heightIn(min = 48.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RadioButton(selected == option, onClick = null, enabled = enabled, modifier = Modifier.padding(horizontal = 12.dp))
            Text(option.label, color = Ink, fontSize = 14.sp)
        }
    }
}

@Composable
private fun ProfileScreen(
    account: AccountSession,
    onBack: () -> Unit,
    onLogout: () -> Unit,
    onLogoutAll: () -> Unit,
    onEditProfile: () -> Unit,
    onDeleteAccount: (String, Boolean) -> Unit,
    saving: Boolean,
    error: String?,
    onChange: (ContactVisibility, ContactVisibility) -> Unit,
) {
    BackHandler(onBack = onBack)
    var confirmDelete by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().background(Canvas).safeDrawingPadding()) {
        Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) { IconButton(onClick = onBack) { Icon(Icons.Default.ArrowBack, "Назад", tint = Ink) }; Text("Мой профиль", fontWeight = FontWeight.SemiBold, color = Ink, fontSize = 17.sp); Spacer(Modifier.weight(1f)); TextButton(onClick = onEditProfile) { Text("Изменить анкету") } }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Card(shape = RoundedCornerShape(22.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Row(Modifier.fillMaxWidth().padding(18.dp), verticalAlignment = Alignment.CenterVertically) { UserAvatar(account.avatarBytes, account.fullName.split(" ").mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString(""), 64); Column(Modifier.padding(start = 14.dp).weight(1f)) { Text(account.fullName, fontWeight = FontWeight.Bold, color = Ink, fontSize = 18.sp); Text(account.positionStatus, color = Muted, fontSize = 13.sp); Text(account.organization, color = Teal, fontSize = 12.sp) } } }
            Card(Modifier.fillMaxWidth(), shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.fillMaxWidth().padding(17.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) { Text("Информация", fontWeight = FontWeight.Bold, color = Ink, fontSize = 16.sp); ProfileField("Категория", account.category); ProfileField("Интересы", account.interests.joinToString(" · ").ifBlank { "Не указаны" }); ProfileField("О себе", account.about.ifBlank { "Не указано" }) } }
            Card(shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) {
                Column(Modifier.padding(17.dp)) {
                    Text("Кто видит мои контакты", fontWeight = FontWeight.Bold, color = Ink)
                    if (saving) LinearProgressIndicator(Modifier.fillMaxWidth())
                    if (error != null) Text(error, color = MaterialTheme.colorScheme.error)
                    VisibilityOptions("Электронная почта", account.emailVisibility, !saving) {
                        onChange(it, account.phoneVisibility)
                    }
                    HorizontalDivider()
                    VisibilityOptions("Телефон", account.phoneVisibility, !saving) {
                        onChange(account.emailVisibility, it)
                    }
                }
            }
            Card(shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.padding(17.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) { Text("Настройки", fontWeight = FontWeight.Bold, color = Ink); SettingsRow(Icons.Default.NotificationsNone, "Уведомления"); if (account.policyVersion > 0) PasswordSettings(account); SettingsRow(Icons.Default.HelpOutline, "Помощь и поддержка"); Text(account.email, color = Muted, fontSize = 11.sp, modifier = Modifier.padding(top = 8.dp)); OutlinedButton(onClick = onLogout, modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) { Text("Выйти на этом устройстве") }; TextButton(onClick = onLogoutAll, modifier = Modifier.fillMaxWidth()) { Text("Выйти на всех устройствах") }; TextButton(onClick = { confirmDelete = true }, modifier = Modifier.fillMaxWidth()) { Text("Удалить аккаунт", color = Color(0xFFB2473E)) } } }
        }
        var password by remember(account.id, confirmDelete) { mutableStateOf("") }
        val scope = rememberCoroutineScope()
        var byCode by remember(confirmDelete) { mutableStateOf(false) }
        var codeInfo by remember(confirmDelete) { mutableStateOf("") }
        if (confirmDelete) AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Удалить аккаунт?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Анкета и учётная запись будут удалены. Это действие нельзя отменить.")
                    if (account.policyVersion > 0) {
                        TextButton(onClick = {
                            scope.launch {
                                try {
                                    AccountApi.deleteCode(account.token)
                                    byCode = true
                                    password = ""
                                    codeInfo = "Введите код удаления из письма."
                                } catch (e: Exception) { codeInfo = e.message.orEmpty() }
                            }
                        }) { Text("Получить код удаления") }
                        if (codeInfo.isNotEmpty()) Text(codeInfo)
                    }
                    OutlinedTextField(password, { password = it }, label = { Text(if (byCode) "Код удаления" else "Текущий пароль") },
                        singleLine = true,
                        keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(
                            keyboardType = androidx.compose.ui.text.input.KeyboardType.Password),
                        visualTransformation = androidx.compose.ui.text.input.PasswordVisualTransformation())
                }
            },
            confirmButton = { TextButton(enabled = password.isNotEmpty(), onClick = { onDeleteAccount(password, byCode); password = ""; confirmDelete = false }) { Text("Удалить", color = Color(0xFFB2473E)) } },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Отмена") } }
        )
    }
}
@Composable private fun ProfileField(label: String, value: String) { Column { Text(label.uppercase(), fontSize = 9.sp, color = Muted, fontWeight = FontWeight.Bold, letterSpacing = 1.sp); Text(value, Modifier.padding(top = 3.dp), color = Ink, fontSize = 13.sp) } }
@Composable private fun SettingsRow(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String) { Row(Modifier.fillMaxWidth().clickable {}.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) { Icon(icon, null, tint = Teal, modifier = Modifier.size(20.dp)); Text(label, Modifier.weight(1f).padding(start = 11.dp), color = Ink, fontSize = 13.sp); Icon(Icons.Default.ChevronRight, null, tint = Muted, modifier = Modifier.size(18.dp)) } }



@Composable internal fun EmptyState(title: String, text: String, icon: androidx.compose.ui.graphics.vector.ImageVector, onAction: (() -> Unit)? = null) { Column(Modifier.fillMaxWidth().padding(horizontal = 30.dp).padding(top = 54.dp), horizontalAlignment = Alignment.CenterHorizontally) { Box(Modifier.size(66.dp).clip(CircleShape).background(Mint), Alignment.Center) { Icon(icon, null, tint = Teal, modifier = Modifier.size(30.dp)) }; Text(title, Modifier.padding(top = 15.dp), fontWeight = FontWeight.Bold, color = Ink, fontSize = 17.sp); Text(text, Modifier.padding(top = 6.dp), color = Muted, fontSize = 13.sp, lineHeight = 19.sp); if (onAction != null) Button(onClick = onAction, Modifier.padding(top = 16.dp), shape = RoundedCornerShape(12.dp)) { Text("Найти участников") } } }
@Composable private fun Avatar(initials: String, color: Color, size: Int) { Box(Modifier.size(size.dp).clip(CircleShape).background(color), contentAlignment = Alignment.Center) { Text(initials, fontSize = (size / 3.3).sp, color = Ink, fontWeight = FontWeight.Bold) } }
@Composable
internal fun Tag(text: String) {
    Text(
        text, color = Color(0xFF50656B), fontSize = 9.sp, maxLines = 1,
        modifier = Modifier.background(Color(0xFFF0F4F3), CircleShape).padding(horizontal = 9.dp, vertical = 5.dp),
    )
}
@Composable internal fun FilterPill(label: String, selected: Boolean, onClick: () -> Unit) { Surface(onClick = onClick, shape = RoundedCornerShape(50), color = if (selected) Teal else Color.White, border = if (selected) null else BorderStroke(1.dp, Line)) { Text(label, modifier = Modifier.padding(horizontal = 13.dp, vertical = 9.dp), color = if (selected) Color.White else Color(0xFF53636D), fontSize = 11.sp, fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal) } }
