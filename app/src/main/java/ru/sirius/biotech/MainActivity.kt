package ru.sirius.biotech

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.runtime.saveable.rememberSaveable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

internal val Ink = Color(0xFF122A3A)
internal val Muted = Color(0xFF758692)
internal val Teal = Color(0xFF087E78)
internal val Mint = Color(0xFFDDF3ED)
internal val Canvas = Color(0xFFF5F7F6)
internal val Line = Color(0xFFE8EDEC)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { AccountRoot() }
    }
}

data class Person(val name: String, val title: String, val org: String, val category: String, val initials: String, val color: Color, val tags: List<String>, val about: String, val avatarBytes: ByteArray? = null)
data class Post(val author: String, val initials: String, val org: String, val time: String, val title: String, val body: String, val tags: List<String>, val color: Color, val url: String = "")

private val people = listOf(
    Person("Анна Белова", "Директор по развитию", "БиоФарм Лаб", "Партнёр", "АБ", Color(0xFFDDEEE8), listOf("Инвестиции", "Онкология", "Партнёрство"), "Развиваю портфель инновационных проектов в фармацевтике. Ищу перспективные команды и научные разработки для сотрудничества."),
    Person("Михаил Соколов", "Основатель", "NeuroStart", "Спикер", "МС", Color(0xFFE8E4F5), listOf("Нейротехнологии", "Стартапы", "Инвестиции"), "Создаю решения на стыке биотехнологий и машинного обучения. Открыт к диалогу с инвесторами и исследовательскими группами."),
    Person("Екатерина Орлова", "Научный сотрудник", "Университет «Сириус»", "Сотрудник научно-образовательной организации", "ЕО", Color(0xFFF7E8D5), listOf("Генная терапия", "Исследования"), "Изучаю новые подходы к разработке таргетной терапии. Буду рада обмену опытом и научным контактам."),
    Person("Дмитрий Волков", "Венчурный партнёр", "Вектор Капитал", "Партнёр", "ДВ", Color(0xFFDCE9F5), listOf("Венчурные инвестиции", "Биотех"), "Инвестирую в ранние биотехнологические компании. Интересуют сильные научные команды и масштабируемые решения.")
)

private val SearchSeparators = Regex("[^\\p{L}\\p{N}]+")

internal fun normalizeSearchText(value: String) = value.lowercase().replace('ё', 'е').replace(SearchSeparators, " ").trim()

private fun editDistance(left: String, right: String): Int {
    if (left.isEmpty()) return right.length
    var previous = IntArray(right.length + 1) { it }
    for (i in left.indices) {
        val current = IntArray(right.length + 1)
        current[0] = i + 1
        for (j in right.indices) current[j + 1] = minOf(current[j] + 1, previous[j + 1] + 1, previous[j] + if (left[i] == right[j]) 0 else 1)
        previous = current
    }
    return previous[right.length]
}

private fun fuzzyTokenMatches(query: String, candidate: String): Boolean {
    if (candidate.startsWith(query) || candidate.contains(query)) return true
    if (query.length < 3 || kotlin.math.abs(query.length - candidate.length) > if (query.length >= 7) 2 else 1) return false
    return editDistance(query, candidate) <= if (query.length >= 7) 2 else 1
}

private fun matchesCatalogQuery(person: Person, query: String): Boolean {
    val terms = normalizeSearchText(query).split(' ').filter(String::isNotBlank)
    if (terms.isEmpty()) return true
    val searchable = normalizeSearchText(listOf(person.name, person.org, person.title, person.about, person.tags.joinToString(" ")).joinToString(" ")).split(' ')
    return terms.all { term -> searchable.any { token -> fuzzyTokenMatches(term, token) } }
}

@Composable
internal fun MainExperience(account: AccountSession, onLogout: () -> Unit, onEditProfile: () -> Unit, onDeleteAccount: () -> Unit) {
    var tab by remember { mutableStateOf("Лента") }
    var selectedPerson by remember { mutableStateOf<Person?>(null) }
    var profileOpen by remember { mutableStateOf(false) }
    var chatWith by remember { mutableStateOf<Person?>(null) }
    var meetingPerson by remember { mutableStateOf<Person?>(null) }
    var requestSent by remember { mutableStateOf(false) }
    var search by remember { mutableStateOf("") }
    var directoryPeople by remember { mutableStateOf<List<Person>?>(null) }
    var selectedProgramDate by rememberSaveable(account.id) { mutableStateOf<String?>(null) }
    var onlySaved by remember { mutableStateOf(false) }
    var savedTalks by remember(account.id) { mutableStateOf(emptySet<String>()) }
    var programSessions by remember(account.token) { mutableStateOf<List<ProgramSession>?>(null) }
    var programError by remember(account.token) { mutableStateOf<String?>(null) }
    var programRefreshing by remember(account.token) { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var sentMessagesByChat by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var feedPosts by remember(account.token) { mutableStateOf<List<Post>?>(null) }
    var newsError by remember(account.token) { mutableStateOf<String?>(null) }
    var newsRefreshing by remember(account.token) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    suspend fun refreshNews(force: Boolean) {
        if (newsRefreshing) return
        newsRefreshing = true
        try {
            feedPosts = AccountApi.news(account.token, force)
            newsError = null
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            newsError = (error as? ApiException)?.message ?: "Не удалось обновить новости."
        } finally {
            newsRefreshing = false
        }
    }

    suspend fun refreshProgram(force: Boolean) {
        if (programRefreshing) return
        programRefreshing = true
        try {
            programSessions = AccountApi.program(account.token, force)
            programError = null
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            programError = (error as? ApiException)?.message ?: "Не удалось обновить программу."
        } finally {
            programRefreshing = false
        }
    }

    LaunchedEffect(account.token) {
        directoryPeople = runCatching { AccountApi.participants(account.token) }.getOrNull()
    }
    LaunchedEffect(account.token) {
        while (isActive) {
            refreshNews(force = false)
            delay(60_000)
        }
    }
    LaunchedEffect(account.token, tab) {
        if (tab == "Программа") {
            while (isActive) {
                refreshProgram(force = false)
                delay(60_000)
            }
        }
    }
    val catalogPeople = directoryPeople ?: people

    MaterialTheme(colorScheme = lightColorScheme(primary = Teal, onPrimary = Color.White, background = Canvas, surface = Color.White, onSurface = Ink)) {
        Scaffold(containerColor = Canvas, bottomBar = {
            if (!profileOpen && selectedPerson == null && chatWith == null) {
                NavigationBar(containerColor = Color.White, tonalElevation = 0.dp) {
                    listOf(Triple("Лента", Icons.Default.DynamicFeed, "Лента"), Triple("Люди", Icons.Default.Groups, "Люди"), Triple("Встречи", Icons.Default.Handshake, "Встречи"), Triple("Программа", Icons.Default.CalendarMonth, "Программа"), Triple("Чаты", Icons.Default.Forum, "Чаты")).forEach { (label, icon, screen) ->
                        NavigationBarItem(selected = tab == screen, onClick = { tab = screen }, icon = { Icon(icon, null) }, label = { Text(label, fontSize = 10.sp) }, colors = NavigationBarItemDefaults.colors(selectedIconColor = Teal, selectedTextColor = Teal, indicatorColor = Mint))
                    }
                }
            }
        }) { padding ->
            when {
                profileOpen -> ProfileScreen(account = account, onBack = { profileOpen = false }, onLogout = onLogout, onEditProfile = onEditProfile, onDeleteAccount = onDeleteAccount)
                chatWith != null -> ChatScreen(person = chatWith!!, messages = sentMessagesByChat[chatWith!!.name].orEmpty(), message = message, onMessage = { message = it }, onSend = { if (message.isNotBlank()) { sentMessagesByChat = sentMessagesByChat + (chatWith!!.name to (sentMessagesByChat[chatWith!!.name].orEmpty() + message)); message = "" } }, onBack = { chatWith = null })
                selectedPerson != null -> PersonScreen(person = selectedPerson!!, onBack = { selectedPerson = null }, onMeet = { meetingPerson = selectedPerson }, onChat = { chatWith = selectedPerson })
                else -> Column(Modifier.fillMaxSize().padding(padding)) {
            TopBar(initials = account.fullName.split(" ").mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString("").ifBlank { "У" }, avatarBytes = account.avatarBytes, onProfile = { profileOpen = true }, onNotifications = { tab = "Уведомления" })
                    when (tab) {
                        "Лента" -> FeedScreen(
                            posts = feedPosts.orEmpty(),
                            loading = feedPosts == null && newsError == null,
                            error = newsError,
                            refreshing = newsRefreshing,
                            onRefresh = { scope.launch { refreshNews(force = true) } },
                            onPeople = { tab = "Люди" }
                        )
                        "Люди" -> PeopleScreen(search, { search = it }, catalogPeople, onPerson = { selectedPerson = it })
                        "Встречи" -> MeetingsScreen(account.token, onPeople = { tab = "Люди" })
                        "Программа" -> ProgramScreen(
                            token = account.token,
                            sessions = programSessions.orEmpty(),
                            selectedDate = selectedProgramDate,
                            onDate = { selectedProgramDate = it.toString() },
                            onlySaved = onlySaved,
                            onSavedOnly = { onlySaved = it },
                            saved = savedTalks,
                            onToggleSaved = { id -> savedTalks = if (id in savedTalks) savedTalks - id else savedTalks + id },
                            loading = programSessions == null && programError == null,
                            error = programError,
                            refreshing = programRefreshing,
                            onRefresh = { scope.launch { refreshProgram(force = true) } },
                        )
                        "Чаты" -> ChatsScreen(messagesByChat = sentMessagesByChat, onOpen = { chatWith = it })
                        else -> NotificationsScreen(onBack = { tab = "Лента" })
                    }
                }
            }
        }
        if (meetingPerson != null) {
            MeetingDialog(person = meetingPerson!!, sent = requestSent, onDismiss = { meetingPerson = null; requestSent = false }, onSend = { requestSent = true })
        }
    }
}

@Composable private fun TopBar(initials: String, avatarBytes: ByteArray?, onProfile: () -> Unit, onNotifications: () -> Unit) {
    Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 20.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) { Text("SIRIUS", fontSize = 11.sp, fontWeight = FontWeight.Bold, color = Teal, letterSpacing = 2.sp); Text("BIOTECH", fontSize = 18.sp, fontWeight = FontWeight.ExtraBold, color = Ink, letterSpacing = 1.sp) }
        IconButton(onClick = onNotifications) { BadgedBox(badge = { Badge { Text("2") } }) { Icon(Icons.Default.NotificationsNone, "Уведомления", tint = Ink) } }
        UserAvatar(avatarBytes, initials, 38, Modifier.clickable(onClick = onProfile))
    }
}

@Composable private fun ScreenTitle(title: String, subtitle: String? = null, trailing: (@Composable () -> Unit)? = null) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 15.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) { Text(title, fontSize = 26.sp, fontWeight = FontWeight.Bold, color = Ink); if (subtitle != null) Text(subtitle, color = Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 3.dp)) }
        trailing?.invoke()
    }
}

@Composable private fun FeedScreen(posts: List<Post>, loading: Boolean, error: String?, refreshing: Boolean, onRefresh: () -> Unit, onPeople: () -> Unit) {
    LazyColumn(contentPadding = PaddingValues(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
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
                IconButton(onClick = onRefresh, enabled = !refreshing) {
                    if (refreshing) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    else Icon(Icons.Default.Refresh, "Обновить новости", tint = Teal)
                }
            }
        }
        if (loading) item { Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(color = Teal) } }
        if (error != null) item {
            ContentError(error)
        }
        items(posts) { post -> PostCard(post) }
        if (!loading && error == null && posts.isEmpty()) item { EmptyState("Новостей пока нет", "Опубликованные записи из панели появятся здесь автоматически.", Icons.Default.DynamicFeed) }
        item { Text("Рекомендации для вас", Modifier.padding(start = 20.dp, top = 4.dp), fontWeight = FontWeight.Bold, fontSize = 18.sp, color = Ink) }
        item { RecommendationCard(person = people[1], onClick = onPeople) }
    }
}

@Composable private fun ContentError(message: String) {
    Surface(Modifier.fillMaxWidth().padding(horizontal = 16.dp), color = Color(0xFFFFF3E0), shape = RoundedCornerShape(14.dp)) {
        Text(message, Modifier.padding(13.dp), color = Color(0xFF8A5315), fontSize = 12.sp)
    }
}

@Composable private fun PostCard(post: Post) {
    val uriHandler = androidx.compose.ui.platform.LocalUriHandler.current
    Card(Modifier.fillMaxWidth().padding(horizontal = 16.dp), shape = RoundedCornerShape(22.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) {
        Column(Modifier.padding(17.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) { Avatar(post.initials, post.color, 40); Spacer(Modifier.width(10.dp)); Column(Modifier.weight(1f)) { Text(post.author, fontWeight = FontWeight.SemiBold, color = Ink, fontSize = 14.sp); Text(post.org, color = Muted, fontSize = 11.sp) }; Text(post.time, color = Muted, fontSize = 10.sp) }
            Spacer(Modifier.height(14.dp)); Text(post.title, fontWeight = FontWeight.Bold, color = Ink, fontSize = 17.sp)
            if (post.body.isNotBlank()) Text(post.body, Modifier.padding(top = 6.dp), color = Color(0xFF53636D), fontSize = 13.sp, lineHeight = 19.sp)
            if (post.tags.isNotEmpty()) Row(Modifier.padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(7.dp)) { post.tags.forEach { Tag(it) } }
            if (post.url.isNotBlank()) TextButton(onClick = { runCatching { uriHandler.openUri(post.url) } }, modifier = Modifier.padding(top = 6.dp)) { Text("Подробнее"); Spacer(Modifier.width(5.dp)); Icon(Icons.Default.OpenInNew, null, Modifier.size(16.dp)) }
        }
    }
}

@Composable private fun PeopleScreen(search: String, onSearch: (String) -> Unit, sourcePeople: List<Person>, onPerson: (Person) -> Unit) {
    var selectedCategory by remember { mutableStateOf("Все") }
    var selectedOrganization by remember { mutableStateOf("Все") }
    var selectedTag by remember { mutableStateOf("Все") }
    val categories = listOf("Все") + sourcePeople.map { it.category }.filter(String::isNotBlank).distinct().sorted()
    val organizations = listOf("Все") + sourcePeople.map { it.org }.filter(String::isNotBlank).distinct().sorted()
    val tags = listOf("Все") + sourcePeople.flatMap { it.tags }.filter(String::isNotBlank).distinct().sorted()
    val result = sourcePeople.filter { person ->
        matchesCatalogQuery(person, search) &&
            (selectedCategory == "Все" || person.category == selectedCategory) &&
            (selectedOrganization == "Все" || person.org == selectedOrganization) &&
            (selectedTag == "Все" || selectedTag in person.tags)
    }
    Column(Modifier.fillMaxSize()) {
        ScreenTitle("Участники", "Знакомьтесь и находите партнёров")
        OutlinedTextField(value = search, onValueChange = onSearch, placeholder = { Text("ФИО, организация, должность, интересы…", fontSize = 13.sp) }, leadingIcon = { Icon(Icons.Default.Search, null, tint = Muted) }, trailingIcon = { if (search.isNotEmpty()) IconButton(onClick = { onSearch("") }) { Icon(Icons.Default.Close, null) } }, singleLine = true, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp), colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Teal, unfocusedContainerColor = Color.White, focusedContainerColor = Color.White))
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 13.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CatalogFilter("Категория", selectedCategory, categories) { selectedCategory = it }
            CatalogFilter("Организация", selectedOrganization, organizations) { selectedOrganization = it }
            CatalogFilter("Интерес", selectedTag, tags) { selectedTag = it }
        }
        LazyColumn(contentPadding = PaddingValues(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item { Text("${result.size} участника рядом с вашими интересами", Modifier.padding(horizontal = 20.dp, vertical = 2.dp), color = Muted, fontSize = 12.sp) }
            items(result) { PersonCard(it, onClick = { onPerson(it) }) }
            if (result.isEmpty()) item { EmptyState("Никого не нашли", "Попробуйте изменить запрос или фильтр.", Icons.Default.SearchOff) }
        }
    }
}

@Composable private fun CatalogFilter(label: String, selected: String, options: List<String>, onSelected: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        FilterPill(if (selected == "Все") label else "$label: $selected", selected != "Все") { expanded = true }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            options.forEach { option -> DropdownMenuItem(text = { Text(if (option == "Все") "Все $label" else option) }, onClick = { onSelected(option); expanded = false }) }
        }
    }
}

@Composable private fun PersonCard(person: Person, onClick: () -> Unit) {
    Card(Modifier.fillMaxWidth().padding(horizontal = 16.dp).clickable(onClick = onClick), shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) {
        Column(Modifier.padding(15.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) { UserAvatar(person.avatarBytes, person.initials, 48); Spacer(Modifier.width(12.dp)); Column(Modifier.weight(1f)) { Text(person.name, fontWeight = FontWeight.Bold, fontSize = 15.sp, color = Ink); Text(person.title, color = Muted, fontSize = 12.sp); Text(person.org, color = Teal, fontSize = 12.sp, fontWeight = FontWeight.Medium) }; Icon(Icons.Default.ChevronRight, null, tint = Muted) }
            Text(person.category, Modifier.padding(top = 7.dp), color = Teal, fontSize = 11.sp, fontWeight = FontWeight.Medium)
            if (person.about.isNotBlank()) Text(person.about, Modifier.padding(top = 8.dp), maxLines = 2, overflow = TextOverflow.Ellipsis, color = Color(0xFF596A73), fontSize = 12.sp, lineHeight = 17.sp)
            if (person.tags.isNotEmpty()) Row(Modifier.padding(top = 11.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) { person.tags.take(3).forEach { Tag(it) } }
        }
    }
}

@Composable private fun RecommendationCard(person: Person, onClick: () -> Unit) {
    Card(Modifier.fillMaxWidth().padding(horizontal = 16.dp).clickable(onClick = onClick), shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) {
        Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically) { Avatar(person.initials, person.color, 46); Spacer(Modifier.width(12.dp)); Column(Modifier.weight(1f)) { Text("Может быть полезно", color = Teal, fontSize = 10.sp, fontWeight = FontWeight.Bold); Text(person.name, color = Ink, fontWeight = FontWeight.Bold); Text("Общие интересы: инвестиции, биотех", color = Muted, fontSize = 11.sp) }; Icon(Icons.Default.ArrowForward, null, tint = Teal) }
    }
}

@Composable private fun PersonScreen(person: Person, onBack: () -> Unit, onMeet: () -> Unit, onChat: () -> Unit) {
    Column(Modifier.fillMaxSize().background(Canvas)) {
        Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) { IconButton(onClick = onBack) { Icon(Icons.Default.ArrowBack, "Назад", tint = Ink) }; Text("Профиль участника", fontWeight = FontWeight.SemiBold, color = Ink, fontSize = 17.sp) }
        Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Card(shape = RoundedCornerShape(24.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.fillMaxWidth().padding(22.dp), horizontalAlignment = Alignment.CenterHorizontally) { UserAvatar(person.avatarBytes, person.initials, 82); Spacer(Modifier.height(14.dp)); Text(person.name, fontWeight = FontWeight.Bold, fontSize = 22.sp, color = Ink); Text(person.title, color = Muted, fontSize = 14.sp); Text(person.org, color = Teal, fontSize = 14.sp, fontWeight = FontWeight.SemiBold); Spacer(Modifier.height(12.dp)); Tag(person.category) } }
            Card(shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.padding(18.dp)) { Text("О себе", fontWeight = FontWeight.Bold, fontSize = 17.sp, color = Ink); Spacer(Modifier.height(8.dp)); Text(person.about.ifBlank { "Описание не указано" }, color = Color(0xFF53636D), fontSize = 14.sp, lineHeight = 21.sp); if (person.tags.isNotEmpty()) { Spacer(Modifier.height(16.dp)); Text("Интересы", fontWeight = FontWeight.Bold, color = Ink); Row(Modifier.padding(top = 9.dp), horizontalArrangement = Arrangement.spacedBy(7.dp)) { person.tags.forEach { Tag(it) } } } } }
            Card(shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.padding(18.dp)) { Text("Контакты", fontWeight = FontWeight.Bold, color = Ink); Text("Контактные данные откроются после принятия встречи", Modifier.padding(top = 8.dp), color = Muted, fontSize = 12.sp) } }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) { Button(onClick = onMeet, modifier = Modifier.weight(1f), shape = RoundedCornerShape(14.dp)) { Icon(Icons.Default.CalendarMonth, null, Modifier.size(17.dp)); Spacer(Modifier.width(6.dp)); Text("Назначить встречу", fontSize = 12.sp) }; OutlinedButton(onClick = onChat, shape = RoundedCornerShape(14.dp)) { Icon(Icons.Default.ChatBubbleOutline, null, Modifier.size(18.dp)) } }
        }
    }
}

@Composable private fun MeetingDialog(person: Person, sent: Boolean, onDismiss: () -> Unit, onSend: () -> Unit) {
    var topic by remember { mutableStateOf("") }
    var slot by remember { mutableStateOf("17 мая · 10:00") }
    var table by remember { mutableStateOf("Стол 04") }
    AlertDialog(onDismissRequest = onDismiss, shape = RoundedCornerShape(24.dp), title = { Text(if (sent) "Заявка отправлена" else "Запрос на встречу", fontWeight = FontWeight.Bold, color = Ink) }, text = {
        if (sent) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { Icon(Icons.Default.CheckCircle, null, tint = Teal, modifier = Modifier.size(38.dp)); Text("Заявка для ${person.name} отправлена. Встреча появится в расписании после подтверждения.", color = Muted, fontSize = 14.sp) }
        else Column(verticalArrangement = Arrangement.spacedBy(12.dp)) { Text("${person.name} · 30 минут", color = Muted, fontSize = 13.sp); Text("Свободное время", fontWeight = FontWeight.SemiBold, color = Ink); Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) { listOf("10:00", "11:30", "14:00").forEachIndexed { i, time -> FilterPill(time, slot.endsWith(time)) { slot = "${17 + i} мая · $time" } } }; Text("Свободный стол", fontWeight = FontWeight.SemiBold, color = Ink); Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) { listOf("Стол 04", "Стол 12", "Стол 18").forEach { FilterPill(it, table == it) { table = it } } }; OutlinedTextField(topic, { topic = it }, label = { Text("Тема встречи (необязательно)") }, placeholder = { Text("Например, совместный проект") }, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth(), maxLines = 2) }
    }, confirmButton = { Button(onClick = if (sent) onDismiss else onSend, shape = RoundedCornerShape(12.dp)) { Text(if (sent) "Готово" else "Отправить заявку") } }, dismissButton = { if (!sent) TextButton(onClick = onDismiss) { Text("Отмена") } })
}

@Composable private fun MeetingsScreen(token: String, onPeople: () -> Unit) {
    var section by remember { mutableStateOf("Входящие") }
    Column(Modifier.fillMaxSize()) {
        ScreenTitle("Встречи", "Ваши деловые знакомства")
        VenueMapButton(token)
        Row(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) { listOf("Входящие", "Исходящие", "Принятые").forEach { FilterPill(it, section == it) { section = it } } }
        if (section == "Входящие") LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(top = 14.dp, bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) { items(listOf(people[0], people[2])) { RequestCard(it, incoming = true) } }
        else if (section == "Принятые") LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(top = 14.dp)) { item { MeetingConfirmedCard() } }
        else EmptyState("Пока нет заявок", "Найдите интересных участников и предложите им встречу.", Icons.Default.EventAvailable, onAction = onPeople)
    }
}

@Composable private fun RequestCard(person: Person, incoming: Boolean) {
    var state by remember { mutableStateOf("ожидает ответа") }
    Card(Modifier.fillMaxWidth().padding(horizontal = 16.dp), shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.padding(16.dp)) { Row(verticalAlignment = Alignment.CenterVertically) { Avatar(person.initials, person.color, 44); Spacer(Modifier.width(10.dp)); Column(Modifier.weight(1f)) { Text(person.name, fontWeight = FontWeight.Bold, color = Ink); Text("${person.org} · ${person.title}", color = Muted, fontSize = 11.sp) }; Text("● $state", fontSize = 9.sp, color = Teal) }; Row(Modifier.padding(top = 13.dp), verticalAlignment = Alignment.CenterVertically) { Icon(Icons.Default.Schedule, null, tint = Teal, modifier = Modifier.size(17.dp)); Text("  18 мая · 11:30 · Стол 12", fontSize = 12.sp, color = Ink) }; Text("Обсудить возможности сотрудничества", Modifier.padding(top = 8.dp), color = Muted, fontSize = 12.sp); if (incoming && state == "ожидает ответа") Row(Modifier.padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) { Button(onClick = { state = "принята" }, shape = RoundedCornerShape(10.dp), modifier = Modifier.weight(1f)) { Text("Принять") }; OutlinedButton(onClick = { state = "отклонена" }, shape = RoundedCornerShape(10.dp), modifier = Modifier.weight(1f)) { Text("Предложить другое") } } } }
}

@Composable private fun MeetingConfirmedCard() { Card(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp), shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.padding(17.dp)) { Row(verticalAlignment = Alignment.CenterVertically) { Avatar("МС", people[1].color, 44); Spacer(Modifier.width(10.dp)); Column(Modifier.weight(1f)) { Text(people[1].name, fontWeight = FontWeight.Bold, color = Ink); Text("NeuroStart · Основатель", color = Muted, fontSize = 11.sp) }; Tag("Подтверждена") }; Text("18 мая · 14:00", Modifier.padding(top = 13.dp), fontWeight = FontWeight.SemiBold, color = Teal); Text("Стол 07 · Зона партнёринга", color = Muted, fontSize = 12.sp); Text("Контакты доступны после встречи", color = Muted, fontSize = 11.sp, modifier = Modifier.padding(top = 8.dp)) } } }

private val programDayFormat = DateTimeFormatter.ofPattern("d MMMM", Locale.forLanguageTag("ru"))
private val programHeadingFormat = DateTimeFormatter.ofPattern("d MMMM yyyy · EEEE", Locale.forLanguageTag("ru"))

@Composable private fun ProgramScreen(
    token: String,
    sessions: List<ProgramSession>,
    selectedDate: String?,
    onDate: (LocalDate) -> Unit,
    onlySaved: Boolean,
    onSavedOnly: (Boolean) -> Unit,
    saved: Set<String>,
    onToggleSaved: (String) -> Unit,
    loading: Boolean,
    error: String?,
    refreshing: Boolean,
    onRefresh: () -> Unit,
) {
    val byDate = remember(sessions) { sessions.groupBy(ProgramSession::date).toSortedMap() }
    val activeDate = byDate.keys.firstOrNull { it.toString() == selectedDate } ?: byDate.keys.firstOrNull()
    val showYear = byDate.keys.map(LocalDate::getYear).distinct().size > 1
    val list = activeDate?.let(byDate::get).orEmpty().filter { !onlySaved || it.id in saved }

    Column(Modifier.fillMaxSize()) {
        ScreenTitle("Программа") {
            IconButton(onClick = onRefresh, enabled = !refreshing) {
                if (refreshing) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                else Icon(Icons.Default.Refresh, "Обновить программу", tint = Teal)
            }
            IconButton(onClick = { onSavedOnly(!onlySaved) }) {
                Icon(if (onlySaved) Icons.Default.Bookmark else Icons.Default.BookmarkBorder, "Избранное", tint = Teal)
            }
        }
        if (activeDate != null) {
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                byDate.keys.forEach { date ->
                    val label = date.format(programDayFormat)
                    FilterPill(if (showYear) "$label ${date.year}" else label, date == activeDate) { onDate(date) }
                }
            }
            Text(
                activeDate.format(programHeadingFormat),
                Modifier.padding(horizontal = 20.dp, vertical = 14.dp),
                fontWeight = FontWeight.Bold, color = Ink,
            )
        }
        LazyColumn(contentPadding = PaddingValues(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (loading) item {
                Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = Teal)
                }
            }
            if (error != null) item { ContentError(error) }
            items(list, key = { it.id }) { session ->
                ProgramSessionCard(session, session.id in saved) { onToggleSaved(session.id) }
            }
            if (!loading && error == null && list.isEmpty()) item {
                if (onlySaved && activeDate != null) {
                    EmptyState("В избранном на этот день пока пусто", "Сохраняйте интересные сессии, чтобы собрать своё расписание.", Icons.Default.BookmarkBorder)
                } else {
                    EmptyState("Программа пока пуста", "Сессии из панели организатора появятся здесь.", Icons.Default.CalendarMonth)
                }
            }
            item { VenueMapButton(token) }
        }
    }
}

@Composable private fun ProgramSessionCard(session: ProgramSession, saved: Boolean, onSave: () -> Unit) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    Card(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = Color.White),
    ) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val timeAndRoom = listOf(session.timeRange, session.room).filter(String::isNotBlank).joinToString(" · ")
                if (timeAndRoom.isNotBlank()) Text(timeAndRoom, fontWeight = FontWeight.SemiBold, color = Teal, fontSize = 13.sp)
                Text(session.title, fontWeight = FontWeight.Bold, color = Ink, fontSize = 15.sp)
                if (session.description.isNotBlank()) {
                    Text(
                        session.description, color = Muted, fontSize = 12.sp,
                        maxLines = if (expanded) Int.MAX_VALUE else 3, overflow = TextOverflow.Ellipsis,
                    )
                    TextButton(onClick = { expanded = !expanded }) { Text(if (expanded) "Свернуть" else "Подробнее") }
                } else if (session.speakers.isNotBlank()) {
                    Text(session.speakers, color = Muted, fontSize = 12.sp)
                }
            }
            IconButton(onClick = onSave) {
                Icon(
                    if (saved) Icons.Default.Bookmark else Icons.Default.BookmarkBorder,
                    if (saved) "Убрать из избранного" else "Добавить в избранное",
                    tint = Teal,
                )
            }
        }
    }
}


@Composable private fun ChatsScreen(messagesByChat: Map<String, List<String>>, onOpen: (Person) -> Unit) {
    var search by remember { mutableStateOf("") }
    var newChatOpen by remember { mutableStateOf(false) }
    val filtered = people.filter { search.isBlank() || it.name.contains(search, true) || it.org.contains(search, true) }
    Column(Modifier.fillMaxSize()) { ScreenTitle("Сообщения", "Личные и групповые чаты", trailing = { IconButton(onClick = { newChatOpen = true }) { Icon(Icons.Default.Edit, "Новое сообщение", tint = Teal) } }); OutlinedTextField(value = search, onValueChange = { search = it }, placeholder = { Text("Поиск по имени") }, leadingIcon = { Icon(Icons.Default.Search, null) }, singleLine = true, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp), colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Teal, unfocusedContainerColor = Color.White)); LazyColumn(Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) { items(filtered) { person -> ChatRow(person, messagesByChat[person.name]?.lastOrNull()) { onOpen(person) } } } }
    if (newChatOpen) AlertDialog(onDismissRequest = { newChatOpen = false }, title = { Text("Новое сообщение") }, text = { Column { Text("Выберите участника", color = Muted, fontSize = 12.sp); filtered.forEach { person -> TextButton(onClick = { newChatOpen = false; onOpen(person) }, modifier = Modifier.fillMaxWidth()) { Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.Start) { Text(person.name, color = Ink); Text(person.org, color = Teal, fontSize = 11.sp) } } } } }, confirmButton = { TextButton(onClick = { newChatOpen = false }) { Text("Закрыть") } })
}
@Composable private fun ChatRow(person: Person, latestMessage: String?, onClick: () -> Unit) { Row(Modifier.fillMaxWidth().clickable(onClick = onClick).background(Color.White).padding(horizontal = 18.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) { Avatar(person.initials, person.color, 48); Spacer(Modifier.width(12.dp)); Column(Modifier.weight(1f)) { Text(person.name, fontWeight = FontWeight.SemiBold, color = Ink, fontSize = 14.sp); Text(latestMessage ?: "Нет сообщений", color = Muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 4.dp)) }; Column(horizontalAlignment = Alignment.End) { Text(if (latestMessage != null) "только что" else "", color = Muted, fontSize = 10.sp); Spacer(Modifier.height(6.dp)); if (latestMessage != null) Surface(color = Mint, shape = CircleShape) { Text("1", color = Teal, fontSize = 10.sp, modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp)) } } } }

@Composable private fun ChatScreen(person: Person, messages: List<String>, message: String, onMessage: (String) -> Unit, onSend: () -> Unit, onBack: () -> Unit) {
    Column(Modifier.fillMaxSize().background(Color(0xFFF2F5F4))) {
        Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 10.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) { IconButton(onClick = onBack) { Icon(Icons.Default.ArrowBack, "Назад", tint = Ink) }; Avatar(person.initials, person.color, 38); Column(Modifier.padding(start = 9.dp).weight(1f)) { Text(person.name, fontWeight = FontWeight.SemiBold, color = Ink, fontSize = 14.sp); Text("Участник саммита", color = Muted, fontSize = 10.sp) }; IconButton(onClick = {}) { Icon(Icons.Default.MoreVert, "Ещё", tint = Ink) } }
        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("СЕГОДНЯ", Modifier.align(Alignment.CenterHorizontally), color = Muted, fontSize = 10.sp)
            MessageBubble("Здравствуйте! Буду на сессии в зале «Сириус». Буду рад познакомиться.", false)
            MessageBubble("Добрый день! Давайте обсудим после выступления.", true)
            messages.forEach { MessageBubble(it, true) }
        }
        Row(Modifier.fillMaxWidth().background(Color.White).padding(10.dp), verticalAlignment = Alignment.CenterVertically) { IconButton(onClick = {}) { Icon(Icons.Default.Add, "Вложение", tint = Teal) }; OutlinedTextField(value = message, onValueChange = onMessage, placeholder = { Text("Сообщение…", fontSize = 13.sp) }, shape = RoundedCornerShape(18.dp), modifier = Modifier.weight(1f), maxLines = 4, colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Teal)); IconButton(onClick = onSend, enabled = message.isNotBlank()) { Icon(Icons.Default.Send, "Отправить", tint = if (message.isNotBlank()) Teal else Muted) } }
    }
}
@Composable private fun MessageBubble(text: String, mine: Boolean) { Column(Modifier.fillMaxWidth(), horizontalAlignment = if (mine) Alignment.End else Alignment.Start) { Surface(color = if (mine) Teal else Color.White, shape = RoundedCornerShape(18.dp), shadowElevation = 1.dp) { Text(text, Modifier.widthIn(max = 285.dp).padding(horizontal = 14.dp, vertical = 10.dp), color = if (mine) Color.White else Ink, fontSize = 13.sp, lineHeight = 19.sp) }; Text("10:42", Modifier.padding(top = 3.dp, start = 4.dp, end = 4.dp), color = Muted, fontSize = 9.sp) } }

@Composable private fun ProfileScreen(account: AccountSession, onBack: () -> Unit, onLogout: () -> Unit, onEditProfile: () -> Unit, onDeleteAccount: () -> Unit) {
    var visibility by remember { mutableStateOf("После принятия встречи") }
    var confirmDelete by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().background(Canvas)) {
        Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) { IconButton(onClick = onBack) { Icon(Icons.Default.ArrowBack, "Назад", tint = Ink) }; Text("Мой профиль", fontWeight = FontWeight.SemiBold, color = Ink, fontSize = 17.sp); Spacer(Modifier.weight(1f)); TextButton(onClick = onEditProfile) { Text("Изменить анкету") } }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Card(shape = RoundedCornerShape(22.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Row(Modifier.fillMaxWidth().padding(18.dp), verticalAlignment = Alignment.CenterVertically) { UserAvatar(account.avatarBytes, account.fullName.split(" ").mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString(""), 64); Column(Modifier.padding(start = 14.dp).weight(1f)) { Text(account.fullName, fontWeight = FontWeight.Bold, color = Ink, fontSize = 18.sp); Text(account.positionStatus, color = Muted, fontSize = 13.sp); Text(account.organization, color = Teal, fontSize = 12.sp) } } }
            Card(Modifier.fillMaxWidth(), shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.fillMaxWidth().padding(17.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) { Text("Информация", fontWeight = FontWeight.Bold, color = Ink, fontSize = 16.sp); ProfileField("Категория", account.category); ProfileField("Интересы", account.interests.joinToString(" · ").ifBlank { "Не указаны" }); ProfileField("О себе", account.about.ifBlank { "Не указано" }) } }
            Card(shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.padding(17.dp)) { Text("Кто видит мои контакты", fontWeight = FontWeight.Bold, color = Ink); Spacer(Modifier.height(8.dp)); listOf("Все участники", "После принятия встречи", "Никто").forEach { option -> Row(Modifier.fillMaxWidth().clickable { visibility = option }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) { RadioButton(visibility == option, onClick = { visibility = option }, colors = RadioButtonDefaults.colors(selectedColor = Teal)); Text(option, color = Ink, fontSize = 13.sp) } }; Text("Контактные данные откроются только в выбранном режиме.", color = Muted, fontSize = 11.sp) } }
            Card(shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Column(Modifier.padding(17.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) { Text("Настройки", fontWeight = FontWeight.Bold, color = Ink); SettingsRow(Icons.Default.NotificationsNone, "Уведомления"); SettingsRow(Icons.Default.Security, "Конфиденциальность"); SettingsRow(Icons.Default.HelpOutline, "Помощь и поддержка"); Text(account.email, color = Muted, fontSize = 11.sp, modifier = Modifier.padding(top = 8.dp)); OutlinedButton(onClick = onLogout, modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) { Text("Выйти из аккаунта") }; TextButton(onClick = { confirmDelete = true }, modifier = Modifier.fillMaxWidth()) { Text("Удалить аккаунт", color = Color(0xFFB2473E)) } } }
        }
        if (confirmDelete) AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Удалить аккаунт?") },
            text = { Text("Анкета и учётная запись будут удалены. Это действие нельзя отменить.") },
            confirmButton = { TextButton(onClick = { confirmDelete = false; onDeleteAccount() }) { Text("Удалить", color = Color(0xFFB2473E)) } },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Отмена") } }
        )
    }
}
@Composable private fun ProfileField(label: String, value: String) { Column { Text(label.uppercase(), fontSize = 9.sp, color = Muted, fontWeight = FontWeight.Bold, letterSpacing = 1.sp); Text(value, Modifier.padding(top = 3.dp), color = Ink, fontSize = 13.sp) } }
@Composable private fun SettingsRow(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String) { Row(Modifier.fillMaxWidth().clickable {}.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) { Icon(icon, null, tint = Teal, modifier = Modifier.size(20.dp)); Text(label, Modifier.weight(1f).padding(start = 11.dp), color = Ink, fontSize = 13.sp); Icon(Icons.Default.ChevronRight, null, tint = Muted, modifier = Modifier.size(18.dp)) } }

@Composable private fun NotificationsScreen(onBack: () -> Unit) { Column(Modifier.fillMaxSize()) { ScreenTitle("Уведомления", "Всё важное в одном месте", trailing = { IconButton(onClick = onBack) { Icon(Icons.Default.Close, "Закрыть") } }); listOf("Анна Белова приняла вашу заявку на встречу", "Новая сессия добавлена в программу", "Михаил Соколов написал вам").forEachIndexed { i, text -> Card(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 5.dp), shape = RoundedCornerShape(16.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) { Row(Modifier.padding(15.dp), verticalAlignment = Alignment.CenterVertically) { Icon(listOf(Icons.Default.EventAvailable, Icons.Default.Campaign, Icons.Default.ChatBubbleOutline)[i], null, tint = Teal); Column(Modifier.padding(start = 11.dp)) { Text(text, color = Ink, fontSize = 13.sp); Text(listOf("5 минут назад", "Вчера", "Вчера")[i], color = Muted, fontSize = 10.sp, modifier = Modifier.padding(top = 4.dp)) } } } } } }

@Composable private fun EmptyState(title: String, text: String, icon: androidx.compose.ui.graphics.vector.ImageVector, onAction: (() -> Unit)? = null) { Column(Modifier.fillMaxWidth().padding(horizontal = 30.dp).padding(top = 54.dp), horizontalAlignment = Alignment.CenterHorizontally) { Box(Modifier.size(66.dp).clip(CircleShape).background(Mint), Alignment.Center) { Icon(icon, null, tint = Teal, modifier = Modifier.size(30.dp)) }; Text(title, Modifier.padding(top = 15.dp), fontWeight = FontWeight.Bold, color = Ink, fontSize = 17.sp); Text(text, Modifier.padding(top = 6.dp), color = Muted, fontSize = 13.sp, lineHeight = 19.sp); if (onAction != null) Button(onClick = onAction, Modifier.padding(top = 16.dp), shape = RoundedCornerShape(12.dp)) { Text("Найти участников") } } }
@Composable private fun Avatar(initials: String, color: Color, size: Int) { Box(Modifier.size(size.dp).clip(CircleShape).background(color), contentAlignment = Alignment.Center) { Text(initials, fontSize = (size / 3.3).sp, color = Ink, fontWeight = FontWeight.Bold) } }
@Composable private fun Tag(text: String) { Surface(color = Color(0xFFF0F4F3), shape = RoundedCornerShape(50)) { Text(text, color = Color(0xFF50656B), fontSize = 9.sp, modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp), maxLines = 1) } }
@Composable private fun FilterPill(label: String, selected: Boolean, onClick: () -> Unit) { Surface(onClick = onClick, shape = RoundedCornerShape(50), color = if (selected) Teal else Color.White, border = if (selected) null else BorderStroke(1.dp, Line)) { Text(label, modifier = Modifier.padding(horizontal = 13.dp, vertical = 9.dp), color = if (selected) Color.White else Color(0xFF53636D), fontSize = 11.sp, fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal) } }
