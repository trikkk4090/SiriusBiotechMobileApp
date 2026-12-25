package ru.sirius.biotech

import android.Manifest
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Map
import androidx.compose.material.icons.filled.MyLocation
import androidx.compose.material.icons.filled.Place
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONException
import java.io.IOException

@Composable
internal fun VenueMapButton(token: String) {
    var open by rememberSaveable { mutableStateOf(false) }
    Card(
        onClick = { open = true },
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = Mint),
    ) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Default.Map, contentDescription = null, tint = Teal)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text("Карта площадки", color = Ink, fontWeight = FontWeight.Bold)
                Text("Найдите залы и ориентиры ГМЦ", color = Ink, style = MaterialTheme.typography.bodySmall)
            }
            Icon(Icons.Default.ChevronRight, contentDescription = null, tint = Teal)
        }
    }
    if (open) VenueMapDialog(token, onDismiss = { open = false })
}

private enum class VenueFinderMode { Search, Floor, RouteStart }

private sealed interface RouteLoad {
    data object Loading : RouteLoad
    data class Ready(val route: VenueRoute) : RouteLoad
    data class Failed(val message: String) : RouteLoad
}

private data class VenueSearchEntry(val floor: VenueFloor, val place: VenuePlace) {
    val roomCode = roomSearchKey(place.mapLabel)
    val searchable = normalizeSearchText(
        "${place.title} ${place.mapLabel} ${place.category.label} ${place.searchTerms} " +
            "${floor.level} этаж ${floor.level}-й этаж"
    )
}

@Composable
private fun VenueMapDialog(token: String, onDismiss: () -> Unit) {
    var level by rememberSaveable { mutableIntStateOf(1) }
    var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
    var finderMode by rememberSaveable { mutableStateOf<VenueFinderMode?>(null) }
    var focusRequest by remember { mutableIntStateOf(0) }
    var routeRequest by remember { mutableStateOf<VenueRouteRequest?>(null) }
    var routeAttempt by remember { mutableIntStateOf(0) }
    var startTarget by remember { mutableStateOf<VenueRoutePoint?>(null) }
    var startMarker by remember { mutableStateOf<Offset?>(null) }
    var startFromGps by remember { mutableStateOf(false) }
    var chooseLocationFloor by remember { mutableStateOf(false) }
    var locatingFloor by remember { mutableStateOf<Int?>(null) }
    var locationMessage by remember { mutableStateOf<String?>(null) }
    val floor = venueFloors.first { it.level == level }
    val context = LocalContext.current
    val assets = context.assets
    val navigation by produceState<VenueNavigation?>(null, assets) {
        value = withContext(Dispatchers.IO) {
            try {
                loadVenueNavigation(assets)
            } catch (_: IOException) {
                null
            } catch (_: IllegalArgumentException) {
                null
            } catch (_: JSONException) {
                null
            } catch (_: ReflectiveOperationException) {
                null
            }
        }
    }
    var locationPermissionGranted by remember { mutableStateOf(false) }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        locationPermissionGranted = context.hasPreciseVenueLocation()
        if (!locationPermissionGranted && locatingFloor != null) {
            locatingFloor = null
            locationMessage = "Для автоопределения нужна точная геопозиция. Укажите точку на схеме."
        }
    }
    val requestedFloor = locatingFloor
    LaunchedEffect(requestedFloor, locationPermissionGranted) {
        if (requestedFloor == null || !locationPermissionGranted) return@LaunchedEffect
        val fix = currentVenueLocation(context)
        val point = fix?.let { navigation?.project(requestedFloor, it.latitude, it.longitude) }
        locatingFloor = null
        startMarker = point
        startFromGps = point != null
        locationMessage = when {
            point != null -> "Проверьте точку на схеме. Нажмите на карту, чтобы уточнить её."
            fix == null -> "Точная геопозиция недоступна. Укажите точку на схеме."
            else -> "Геопозиция вне схемы этого этажа. Укажите точку вручную."
        }
    }
    val details by produceState<Map<Int, VenueDetails?>?>(null, assets) {
        value = withContext(Dispatchers.IO) {
            venueFloors.associate { floor ->
                floor.level to try {
                    VenueDetails.load(assets, floor)
                } catch (_: IOException) {
                    null
                } catch (_: JSONException) {
                    null
                }
            }
        }
    }
    val mappedDetails = remember(details, navigation) {
        details?.mapValues { (floor, detail) -> detail?.let {
            it.copy(
                places = it.places.filter { place -> navigation?.includesPlace(place.id) != false }.map { place ->
                    navigation?.positionFor(place.id)?.let { position -> place.copy(position = position) } ?: place
                } + navigation?.additionalPlaces(floor).orEmpty(),
            )
        } }
    }
    val landmarks = remember(navigation) {
        venueFloors.associateWith { floor ->
            floor.places.map { place ->
                navigation?.positionFor(place.id)?.let { position -> place.copy(position = position) } ?: place
            }
        }
    }
    val places = remember(mappedDetails, landmarks) {
        venueFloors.associateWith { landmarks.getValue(it) + mappedDetails?.get(it.level)?.places.orEmpty() }
    }
    val mapFloor = remember(floor, landmarks) { floor.copy(places = landmarks.getValue(floor)) }
    val selected = places.getValue(floor).find { it.id == selectedId }
    val startWalkways = remember(startTarget, level, navigation) {
        startTarget?.let { navigation?.walkways(it.placeId, level) }.orEmpty()
    }
    val canPickStart = startTarget?.let { navigation?.canPickStart(it.placeId, level) } == true ||
        navigation?.allowYandexFallback == true
    val activeRequest = routeRequest
    val routeLoad = if (activeRequest == null) null else key(activeRequest, routeAttempt) {
        val result by produceState<RouteLoad>(RouteLoad.Loading, token, navigation) {
            value = try {
                val local = withContext(Dispatchers.Default) { navigation?.route(activeRequest) }
                when {
                    local != null -> RouteLoad.Ready(local)
                    navigation?.allowYandexFallback == true -> RouteLoad.Ready(AccountApi.venueRoute(token, activeRequest))
                    else -> RouteLoad.Failed("Для этих точек пока нет проверенного прохода на офлайн-схеме.")
                }
            } catch (error: ApiException) {
                RouteLoad.Failed(error.message ?: "Не удалось построить маршрут.")
            } catch (_: IOException) {
                RouteLoad.Failed("Нет связи с сервером маршрутов.")
            } catch (_: JSONException) {
                RouteLoad.Failed("Сервер вернул неполные данные маршрута.")
            }
        }
        result
    }

    fun selectPlace(place: VenuePlace) {
        routeRequest = null
        selectedId = place.id
        focusRequest++
    }

    fun startRoute(origin: VenueRoutePoint, destination: VenueRoutePoint) {
        locatingFloor = null
        startTarget = null
        startMarker = null
        selectedId = null
        level = origin.floor
        routeRequest = VenueRouteRequest(origin, destination)
    }

    VenueFullScreenDialog(onDismiss) {
        Row(
            Modifier.fillMaxWidth().padding(start = 4.dp, end = 16.dp, top = 4.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onDismiss) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, "Закрыть карту", tint = Ink)
            }
            Column {
                Text("Карта площадки", color = Ink, style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold)
                Text("Главный медиацентр", color = MapSecondaryText, style = MaterialTheme.typography.bodySmall)
            }
        }
        Surface(
            onClick = { finderMode = VenueFinderMode.Search },
            enabled = startTarget == null,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).heightIn(min = 52.dp),
            shape = RoundedCornerShape(16.dp),
            color = Color.White,
            border = BorderStroke(1.dp, MapBorder),
        ) {
            Row(
                Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Default.Search, null, tint = Teal)
                Text("Найти зал или ориентир", color = MapSecondaryText, style = MaterialTheme.typography.bodyLarge)
            }
        }
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp)) {
            venueFloors.forEachIndexed { index, candidate ->
                SegmentedButton(
                    selected = level == candidate.level,
                    onClick = {
                        if (level != candidate.level) {
                            locatingFloor = null
                            startMarker = null
                            startFromGps = false
                            if (startTarget != null) locationMessage = "Укажите точку на выбранном этаже."
                            level = candidate.level
                            selectedId = null
                        }
                    },
                    shape = SegmentedButtonDefaults.itemShape(index, venueFloors.size),
                    colors = SegmentedButtonDefaults.colors(
                        activeContainerColor = Mint,
                        activeContentColor = Teal,
                        activeBorderColor = Teal,
                        inactiveContainerColor = Color.White,
                        inactiveContentColor = Ink,
                        inactiveBorderColor = MapBorder,
                    ),
                    label = { Text("${candidate.level}-й этаж") },
                )
            }
        }
        key(floor.level) {
            val route = (routeLoad as? RouteLoad.Ready)?.route
            val pickStart: ((Offset) -> Unit)? = if (startTarget == null) null else { point ->
                locatingFloor = null
                val canStart = navigation?.canStartAt(level, point) != false
                startMarker = point.takeIf { canStart }
                startFromGps = false
                locationMessage = if (canStart) null else "Выберите точку рядом с проходом."
            }
            VenueFloorMap(mapFloor, mappedDetails?.get(level), selected, focusRequest, route, startWalkways, startMarker, startFromGps,
                pickStart, ::selectPlace,
                Modifier.weight(1f).fillMaxWidth())
        }
        Surface(
            modifier = Modifier.fillMaxWidth(),
            color = Color.White,
            shadowElevation = 4.dp,
        ) {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                val target = startTarget
                if (target != null) {
                    Text("Откуда идти?", color = Ink, style = MaterialTheme.typography.titleMedium)
                    val hint = if (!canPickStart) {
                        "Для этой цели выберите ${target.floor}-й этаж."
                    } else if (startWalkways.isNotEmpty()) "Выберите своё положение вдоль выделенного прохода."
                    else "Укажите своё положение на схеме."
                    Text(listOfNotNull(locationMessage, hint.takeIf { locationMessage == null ||
                        !canPickStart }).joinToString(" "),
                        color = MapSecondaryText, style = MaterialTheme.typography.bodyMedium)
                    if (locatingFloor != null) LinearProgressIndicator(Modifier.fillMaxWidth().padding(vertical = 6.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onClick = {
                            locatingFloor = null
                            startTarget = null
                            startMarker = null
                        }) { Text("Отмена") }
                        Button(
                            onClick = {
                                startMarker?.let { point ->
                                    startRoute(VenueRoutePoint(level, point,
                                        if (startFromGps) "Моё местоположение" else "Точка на схеме"), target)
                                }
                            },
                            enabled = startMarker != null && canPickStart,
                        ) { Text("Начать отсюда") }
                    }
                } else if (activeRequest != null && routeLoad != null) {
                    val cloudEnabled = navigation?.allowYandexFallback == true
                    RouteCard(activeRequest, routeLoad, level,
                        retryLabel = if (cloudEnabled) "Повторить" else "Изменить старт",
                        onRetry = {
                            if (cloudEnabled) routeAttempt++ else {
                                routeRequest = null
                                startTarget = activeRequest.to
                                startMarker = null
                                startFromGps = false
                                locationMessage = null
                            }
                        },
                        onClose = { routeRequest = null },
                        onShowFloor = { level = it })
                } else if (selected != null) {
                    Row(Modifier.heightIn(min = 52.dp), verticalAlignment = Alignment.CenterVertically) {
                        PlaceIcon(selected)
                        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                            Text(selected.title, color = Ink, style = MaterialTheme.typography.titleMedium)
                            Text(placeSubtitle(level, selected), color = MapSecondaryText,
                                style = MaterialTheme.typography.bodySmall)
                        }
                        IconButton(onClick = { selectedId = null }) {
                            Icon(Icons.Default.Close, "Снять выделение", tint = MapSecondaryText)
                        }
                    }
                    if (selected.position != null && (navigation?.supports(selected.id) == true ||
                            navigation?.allowYandexFallback == true)) {
                        FilledTonalButton(
                            onClick = { finderMode = VenueFinderMode.RouteStart },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("Маршрут сюда")
                        }
                    } else if (navigation != null) {
                        val message = if (selected.position == null) "У этого места нет точной отметки на схеме."
                            else "Для этого места нет навигационной точки."
                        Text(message, color = MapSecondaryText,
                            style = MaterialTheme.typography.bodySmall)
                    }
                }
                if (startTarget == null) TextButton(
                    onClick = { finderMode = VenueFinderMode.Floor },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    contentPadding = PaddingValues(horizontal = 0.dp),
                ) {
                    if (selected == null) Icon(Icons.Default.Place, null, tint = Teal)
                    Text(
                        "Места на этаже",
                        Modifier.weight(1f).padding(start = if (selected == null) 12.dp else 0.dp),
                        color = Teal,
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Icon(Icons.Default.ChevronRight, null, tint = Teal)
                }
            }
        }
    }

    finderMode?.let { mode ->
        val destination = if (mode == VenueFinderMode.RouteStart && selected?.position != null) {
            VenueRoutePoint(level, selected)
        } else null
        if (mode == VenueFinderMode.RouteStart && destination == null) return@let
        val availableStarts = if (destination == null || navigation?.allowYandexFallback == true) null
            else remember(navigation, destination.placeId) { navigation?.reachableStarts(destination.placeId).orEmpty() }
        VenueFinderDialog(mode, floor, places, details, destination, availableStarts, onDismiss = { finderMode = null },
            onMapStart = if (destination == null) null else { useLocation ->
                finderMode = null
                startTarget = destination
                startMarker = null
                startFromGps = false
                locationMessage = null
                chooseLocationFloor = useLocation
            }
        ) { resultFloor, place ->
            if (destination != null) {
                startRoute(VenueRoutePoint(resultFloor.level, place), destination)
            } else {
                level = resultFloor.level
                selectPlace(place)
            }
            finderMode = null
        }
    }
    if (chooseLocationFloor) AlertDialog(
        onDismissRequest = { chooseLocationFloor = false },
        title = { Text("На каком вы этаже?") },
        text = { Text("Этаж нужно выбрать вручную.") },
        dismissButton = { TextButton(onClick = { chooseLocationFloor = false }) { Text("Отмена") } },
        confirmButton = {
            Row {
                for (candidate in venueFloors) {
                    TextButton(onClick = {
                        chooseLocationFloor = false
                        level = candidate.level
                        selectedId = null
                        if (navigation?.hasCalibration(level) != true) {
                            locationMessage = "Для этого этажа пока нет геопривязки. Укажите себя на схеме."
                        } else {
                            locatingFloor = level
                            locationMessage = "Определяем ваше местоположение."
                            locationPermissionGranted = context.hasPreciseVenueLocation()
                            if (!locationPermissionGranted) permission.launch(arrayOf(
                                Manifest.permission.ACCESS_FINE_LOCATION,
                                Manifest.permission.ACCESS_COARSE_LOCATION,
                            ))
                        }
                    }) { Text("${candidate.level}-й этаж") }
                }
            }
        },
    )
}

private val MapSecondaryText = Color(0xFF52676D)
private val MapBorder = Color(0xFFCEDBD8)

@Composable
private fun RouteCard(
    request: VenueRouteRequest,
    load: RouteLoad,
    currentFloor: Int,
    retryLabel: String,
    onRetry: () -> Unit,
    onClose: () -> Unit,
    onShowFloor: (Int) -> Unit,
) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("Маршрут по ГМЦ", color = Ink, style = MaterialTheme.typography.titleMedium)
            Text(
                "${request.from.label} → ${request.to.label}",
                color = Ink, style = MaterialTheme.typography.bodyMedium, maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        IconButton(onClick = onClose) { Icon(Icons.Default.Close, "Закрыть маршрут", tint = MapSecondaryText) }
    }
    when (load) {
        RouteLoad.Loading -> {
            Text("Строим маршрут", color = MapSecondaryText, style = MaterialTheme.typography.bodySmall)
            LinearProgressIndicator(Modifier.fillMaxWidth().padding(vertical = 8.dp))
        }
        is RouteLoad.Ready -> {
            Text(load.route.summary, color = MapSecondaryText, style = MaterialTheme.typography.bodySmall)
            load.route.arrivalNote?.let { Text(it, color = Ink, style = MaterialTheme.typography.bodyMedium) }
            load.route.transitions.firstOrNull { it.fromFloor == currentFloor }?.let { transition ->
                TextButton(onClick = { onShowFloor(transition.toFloor) }, contentPadding = PaddingValues(0.dp)) {
                    Text("${transition.connector} → ${transition.toFloor}-й этаж")
                }
            }
        }
        is RouteLoad.Failed -> {
            Text(load.message, color = Ink, style = MaterialTheme.typography.bodyMedium)
            TextButton(onClick = onRetry, contentPadding = PaddingValues(0.dp)) { Text(retryLabel) }
        }
    }
}

private fun placeSubtitle(level: Int, place: VenuePlace): String {
    val detail = when {
        place.position == null -> "Без отметки на схеме"
        place.fromDrawing -> "По плану ГМЦ"
        else -> place.category.label
    }
    return "$level-й этаж · $detail"
}

@Composable
private fun VenueFullScreenDialog(onDismiss: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    val screenHeight = LocalConfiguration.current.screenHeightDp.dp
    val systemInsets = WindowInsets.safeDrawing.asPaddingValues()
    // A non-platform-width dialog can be measured against the whole display on API 35+.
    // Size the content to the activity's usable height so the footer stays above navigation.
    val maxHeight = (screenHeight - systemInsets.calculateTopPadding() - systemInsets.calculateBottomPadding())
        .coerceAtLeast(0.dp)
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(Modifier.heightIn(max = maxHeight).fillMaxSize(), color = Canvas) {
            Column(Modifier.fillMaxSize().imePadding(), content = content)
        }
    }
}

@Composable
private fun PlaceIcon(place: VenuePlace) {
    Surface(Modifier.size(42.dp), shape = CircleShape, color = place.category.fill) {
        Box(contentAlignment = Alignment.Center) {
            Icon(place.icon, null, Modifier.size(22.dp), tint = place.category.content)
        }
    }
}

@Composable
private fun VenueFinderDialog(
    mode: VenueFinderMode,
    currentFloor: VenueFloor,
    places: Map<VenueFloor, List<VenuePlace>>,
    details: Map<Int, VenueDetails?>?,
    destination: VenueRoutePoint?,
    availableStarts: Set<String>?,
    onDismiss: () -> Unit,
    onMapStart: ((Boolean) -> Unit)?,
    onSelect: (VenueFloor, VenuePlace) -> Unit,
) {
    var query by rememberSaveable { mutableStateOf("") }
    val allFloors = mode != VenueFinderMode.Floor
    val focusRequester = remember { FocusRequester() }
    val index by produceState<List<VenueSearchEntry>?>(null, mode, currentFloor, places, destination, availableStarts) {
        value = withContext(Dispatchers.Default) {
            val floors = if (allFloors) venueFloors else listOf(currentFloor)
            floors.flatMap { floor -> places.getValue(floor).filter { place ->
                destination == null || (place.position != null && place.id != destination.placeId &&
                    (availableStarts == null || place.id in availableStarts))
            }.map { VenueSearchEntry(floor, it) } }
        }
    }
    val entries = index
    val input = query
    val matches by produceState<List<VenueSearchEntry>?>(null, entries, input) {
        if (entries == null) return@produceState
        value = withContext(Dispatchers.Default) {
            val normalized = normalizeSearchText(input)
            val tokens = normalized.split(' ').filter(String::isNotBlank)
            val numberQuery = normalized.firstOrNull()?.isDigit() == true &&
                tokens.none { it.length >= 2 && it.all(Char::isLetter) }
            val code = roomSearchKey(normalized)
            entries.filter { entry ->
                val label = entry.place.mapLabel
                if (numberQuery && entry.place.fromDrawing && label.firstOrNull()?.isDigit() == true) {
                    entry.roomCode.contains(code)
                } else {
                    tokens.all { entry.searchable.contains(it) }
                }
            }.sortedWith(compareByDescending<VenueSearchEntry> { entry ->
                code.isNotEmpty() && entry.roomCode == code
            }.thenBy { (_, place) -> place.position == null })
        }
    }
    val results = matches.orEmpty()

    VenueFullScreenDialog(onDismiss) {
        Row(Modifier.padding(start = 4.dp, end = 16.dp, top = 4.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onDismiss) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, "Вернуться к карте", tint = Ink)
            }
            Text(
                when (mode) {
                    VenueFinderMode.RouteStart -> "Откуда идти?"
                    VenueFinderMode.Search -> "Поиск по карте"
                    VenueFinderMode.Floor -> "Места · ${currentFloor.level}-й этаж"
                },
                color = Ink,
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
            )
        }
        if (onMapStart != null) {
            FilledTonalButton(onClick = { onMapStart(true) },
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
                Icon(Icons.Default.MyLocation, null)
                Text("От моего местоположения", Modifier.padding(start = 8.dp))
            }
            TextButton(onClick = { onMapStart(false) }, modifier = Modifier.padding(horizontal = 16.dp)) {
                Text("Указать точку на схеме")
            }
        }
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).focusRequester(focusRequester),
            label = { Text("Название или номер помещения") },
            leadingIcon = { Icon(Icons.Default.Search, null) },
            trailingIcon = {
                if (query.isNotEmpty()) IconButton(onClick = { query = "" }) {
                    Icon(Icons.Default.Close, "Очистить поиск")
                }
            },
            shape = RoundedCornerShape(16.dp),
            singleLine = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        )
        if (mode == VenueFinderMode.Search) LaunchedEffect(Unit) { focusRequester.requestFocus() }
        if (details == null || matches == null) {
            LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp))
        } else if (details.getValue(currentFloor.level) == null || (allFloors && details.values.any { it == null })) {
            Text("Часть помещений не загрузилась", Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                color = MapSecondaryText, style = MaterialTheme.typography.bodySmall)
        }
        if (results.isEmpty() && details != null && matches != null) {
            Text("Ничего не найдено. Попробуйте другое название.",
                Modifier.padding(24.dp), color = MapSecondaryText)
        } else {
            LazyColumn(
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(results, key = { (_, place) -> place.id }) { (floor, place) ->
                    Surface(
                        onClick = { onSelect(floor, place) },
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(16.dp),
                        color = Color.White,
                    ) {
                        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                            PlaceIcon(place)
                            Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                                Text(place.title, color = Ink, style = MaterialTheme.typography.titleSmall)
                                Text(placeSubtitle(floor.level, place),
                                    style = MaterialTheme.typography.bodySmall, color = MapSecondaryText)
                            }
                            Icon(Icons.Default.ChevronRight, null, tint = Teal)
                        }
                    }
                }
            }
        }
    }
}

private val RoomCodeSeparators = Regex("[^\\p{L}\\p{N}]")

private fun roomSearchKey(value: String): String =
    normalizeSearchText(value).replace(RoomCodeSeparators, "")
        .map { char ->
            val index = "abcekmoptyx".indexOf(char)
            if (index >= 0) "авсекмортух"[index] else char
        }.joinToString("")

