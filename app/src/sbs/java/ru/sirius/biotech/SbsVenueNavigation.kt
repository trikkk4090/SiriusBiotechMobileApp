package ru.sirius.biotech

import android.content.res.AssetManager
import androidx.compose.ui.geometry.Offset
import com.gmcnav.navi.core.Building
import com.gmcnav.navi.core.Connector
import com.gmcnav.navi.core.GridPt
import com.gmcnav.navi.core.Place
import com.gmcnav.navi.core.Planner
import com.gmcnav.navi.core.Route
import com.gmcnav.navi.core.Room
import com.gmcnav.navi.core.Router
import com.gmcnav.navi.core.Search

internal class SbsVenueNavigation(assets: AssetManager) : VenueNavigation {
    // Both transforms map absolute metres in the navigator to the drawing coordinates used by the app.
    private val drawings = mapOf(
        1 to DrawingTransform(2.273432, .723823, -88.564566, .723294, -2.274417, 512.680353),
        2 to DrawingTransform(2.16, 0.0, 65.0, 0.0, -2.16, 954.0),
    )
    private val building = Building { path -> assets.open("sbs/$path") }.apply {
        connectSecondFloorDoorways(assets, this)
        // Keep connector flights between the displayed floors, including lifts that also stop at floor 3.
        val supportedConnectors = conns.mapNotNull { connector ->
            val floors = connector.floors.filter { it in drawings }
            if (floors.isEmpty()) null else Connector(
                connector.id, connector.kind, connector.name, floors,
                connector.pos.filterKeys { it in floors }, connector.near, connector.bbox,
            )
        }
        conns.clear()
        conns.addAll(supportedConnectors)
    }
    private val search = Search(building)
    private val planner = Planner(building, Router(building).apply { userLevel = 0 })
    private val secondFloorDoors = building.doors.asSequence().filter { it.floor == 2 }
        .flatMap { door -> door.rooms.asSequence().filter { it != 0 }.map { it to door } }
        .groupBy({ it.first }, { it.second })
    private val rooms = building.rooms.values.filterNot { it.void }.flatMap { room ->
        room.nums.mapIndexed { index, number -> (room.floor to codeKey(number)) to RoomLabel(room, index) }
    }.groupBy({ it.first }, { it.second })
    private val namedItems = search.items.flatMap { item ->
        val name = item.title.substringAfter(" · ", item.title)
        listOf(name, name.substringBeforeLast(" (")).map(::normalizeSearchText).distinct()
            .map { (item.floor to it) to item }
    }.groupBy({ it.first }, { it.second })
    private val drawingPlaces = venueFloors.associate { floor ->
        floor.level to (floor.places + VenueDetails.loadPlaces(assets, floor))
    }
    private val sbsRoomsOnSecondFloor = buildList {
        val floor = 2
        val mapping = drawings.getValue(floor)
        val knownCodes = drawingPlaces.getValue(floor).mapTo(HashSet()) { codeKey(it.mapLabel) }
        for ((key, labels) in rooms) {
            if (key.first != floor || key.second.isBlank() || key.second in knownCodes) continue
            for (label in labels) {
                val match = matchRoomLabel(mapping, label) ?: continue
                val (room, index) = label
                add(venueRoomPlace(
                    id = "sbs-$floor-${room.id}-$index",
                    number = room.nums[index],
                    name = room.names.getOrNull(index).orEmpty(),
                    position = match.position,
                ) to match)
            }
        }
    }

    private val destinations = buildMap {
        for ((place, match) in sbsRoomsOnSecondFloor) put(place.id, match)
        for (floor in venueFloors) {
            val mapping = drawings.getValue(floor.level)
            val places = drawingPlaces.getValue(floor.level)
            val marksByCode = places.groupingBy { codeKey(it.mapLabel) }.eachCount()
            for (place in places) {
                val code = codeKey(place.mapLabel)
                val roomLabels = rooms[floor.level to code].orEmpty()
                val match = if (roomLabels.isEmpty()) {
                    matchByName(floor.level, mapping, place) ?: matchDrawingPoint(floor.level, mapping, place)
                } else {
                    matchRoom(mapping, place, roomLabels, marksByCode.getValue(code))
                }
                if (match != null) put(place.id, match)
            }
        }
    }

    private val supersededMarks = buildSet {
        val marks = drawingPlaces.getValue(2).filter { it.fromDrawing && it.mapLabel.firstOrNull()?.isDigit() == true }
        for (group in marks.groupBy { codeKey(it.mapLabel) to normalizeSearchText(it.title) }.values) {
            if (group.size < 2) continue
            val sameRoomNumber = group.mapNotNull { mark ->
                val match = destinations[mark.id] ?: return@mapNotNull null
                val room = building.rooms[match.place.roomId] ?: return@mapNotNull null
                if (room.nums.none { codeKey(it) == codeKey(mark.mapLabel) }) return@mapNotNull null
                Triple(mark.id, match.position, room)
            }
            val primary = sameRoomNumber.singleOrNull { (_, _, room) ->
                room.reach && room.id in secondFloorDoors
            } ?: continue
            // Identical numbered marks can occur on two neighboring CAD regions. Keep the one with an entrance.
            for ((id, position, room) in sameRoomNumber) {
                if (!room.reach && room.id !in secondFloorDoors && (position - primary.second).getDistance() <= 24f) {
                    add(id)
                }
            }
        }
    }

    private fun matchRoomLabel(mapping: DrawingTransform, label: RoomLabel): Match? {
        val (room, index) = label
        val coordinates = room.labels.getOrNull(index)
        val goal = coordinates?.let { search.placeFromRoomNum(room, index) }
            ?.takeIf { isInsideRoom(it, room) }
            ?: search.placeFromRoom(room).takeIf { isInsideRoom(it, room) }
            ?: return null
        val position = if (coordinates == null) mapping.toDrawing(goal.x, goal.y)
            else mapping.toDrawing(coordinates[0], coordinates[1])
        return Match(position, goal).takeIf { isOnDrawing(room.floor, position) }
    }

    private fun matchRoom(
        mapping: DrawingTransform,
        place: VenuePlace,
        labels: List<RoomLabel>,
        markCount: Int,
    ): Match? {
        val candidates = labels.mapNotNull { matchRoomLabel(mapping, it) }
        val position = place.position ?: return candidates.singleOrNull().takeIf { labels.size == 1 }
        val nearby = candidates.minByOrNull { (it.position - position).getDistanceSquared() }
            ?.takeIf { (it.position - position).getDistance() <= 16f }
        if (nearby != null) return nearby.copy(position = position)

        // Use the SBS label when the CAD sheet and SBS each identify this number only once.
        val (room, index) = labels.singleOrNull() ?: return null
        val drawingName = normalizeSearchText(place.title.substringAfter(" · ", ""))
        val sbsName = normalizeSearchText(room.names.getOrNull(index).orEmpty())
        return candidates.singleOrNull().takeIf {
            markCount == 1 && (drawingName.isBlank() || sbsName.isBlank() || drawingName == sbsName)
        }
    }

    private fun isInsideRoom(place: Place, room: Room): Boolean = place.goals.any { goal ->
        goal.cell >= 0 && building.roomIdCell(goal.fi, goal.cell / building.cols, goal.cell % building.cols) == room.id
    }

    private fun matchByName(floor: Int, mapping: DrawingTransform, place: VenuePlace): Match? {
        if (place.mapLabel.firstOrNull()?.isDigit() == true) return null
        val fi = building.fi(floor)
        val matches = namedItems[floor to normalizeSearchText(place.title)].orEmpty().mapNotNull { item ->
            val position = mapping.toDrawing(item.x, item.y)
            if (!isOnDrawing(floor, position)) return@mapNotNull null
            val destination = item.mk()
            val goals = destination.goals.filter { it.fi == fi && it.cell >= 0 }
            if (goals.isEmpty()) return@mapNotNull null
            Match(position, Place(
                destination.kind, destination.title, destination.sub, floor, destination.x, destination.y,
                goals, destination.roomId, destination.connId, destination.approx,
            ))
        }
        val position = place.position ?: return matches.singleOrNull()
        val nearby = matches.minByOrNull { (it.position - position).getDistanceSquared() }
            ?.takeIf { (it.position - position).getDistance() <= 16f }
            ?.copy(position = position)
        return nearby ?: matches.singleOrNull()?.takeIf { !place.fromDrawing }
    }

    private fun matchDrawingPoint(floor: Int, mapping: DrawingTransform, place: VenuePlace): Match? {
        val position = place.position ?: return null
        if (!isOnDrawing(floor, position)) return null
        val (x, y) = mapping.toMetres(position)
        val roomId = building.roomIdAt(building.fi(floor), x, y)
        // A drawing-only marker can be used as a point when it lies on an indoor SBS cell.
        if (roomId != 0) {
            val room = building.rooms[roomId] ?: return null
            if (room.void || roomId in building.outdoorRooms) return null
            return search.placeFromPoint(floor, x, y, place.title)?.let { Match(position, it, drawingPoint = true) }
        }
        if (floor != 2) return null
        val (cellX, cellY) = unambiguousCellNearMark(floor, x, y) ?: return null
        return search.placeFromPoint(floor, cellX, cellY, place.title)
            ?.let { Match(position, it, drawingPoint = true) }
    }

    private fun unambiguousCellNearMark(floor: Int, x: Double, y: Double): Pair<Double, Double>? {
        val fi = building.fi(floor)
        val row = building.row(y)
        val col = building.col(x)
        val radius = 0.9
        val ring = kotlin.math.ceil(radius / building.res).toInt()
        var roomId = 0
        var closestDistance = radius * radius
        var closest: Pair<Double, Double>? = null
        for (r in row - ring..row + ring) for (c in col - ring..col + ring) {
            val cellX = building.xOf(c)
            val cellY = building.yOf(r)
            val distance = (cellX - x) * (cellX - x) + (cellY - y) * (cellY - y)
            if (distance > radius * radius) continue
            val id = building.roomIdCell(fi, r, c)
            if (id == 0) continue
            if (roomId != 0 && id != roomId) return null
            roomId = id
            if (distance <= closestDistance) {
                closestDistance = distance
                closest = cellX to cellY
            }
        }
        val room = building.rooms[roomId] ?: return null
        return closest.takeUnless { room.void || roomId in building.outdoorRooms }
    }

    override val allowYandexFallback = false
    override fun includesPlace(placeId: String) = placeId !in supersededMarks
    override fun supports(placeId: String) = includesPlace(placeId) && destinations.containsKey(placeId)
    override fun positionFor(placeId: String) = destinations[placeId]?.position?.takeIf { includesPlace(placeId) }
    override fun additionalPlaces(floor: Int) =
        if (floor == 2) sbsRoomsOnSecondFloor.map { it.first } else emptyList()
    override fun reachableStarts(placeId: String?) = destinations.keys.filterTo(mutableSetOf()) {
        it != placeId && includesPlace(it)
    }
    override fun walkways(placeId: String?, floor: Int): List<Pair<Offset, Offset>> = emptyList()
    override fun canPickStart(placeId: String?, floor: Int) = placeId in destinations && floor in drawings
    override fun canStartAt(floor: Int, position: Offset): Boolean {
        val mapping = drawings[floor] ?: return false
        val (x, y) = mapping.toMetres(position)
        return isOnDrawing(floor, position) && building.snapXY(building.fi(floor), x, y, 4.0) >= 0
    }
    override fun hasCalibration(floor: Int) = floor in drawings && building.planToLonLat != null

    override fun project(floor: Int, latitude: Double, longitude: Double): Offset? {
        if (!hasCalibration(floor)) return null
        val (x, y) = building.fromLonLat(longitude, latitude)
        val point = drawings.getValue(floor).toDrawing(x, y)
        return point.takeIf { canStartAt(floor, it) }
    }

    @Synchronized
    override fun route(request: VenueRouteRequest): VenueRoute? {
        val from = resolve(request.from) ?: return null
        val to = resolve(request.to) ?: return null
        val drawingPoint = destinations[request.to.placeId]?.drawingPoint == true
        val direct = planner.plan(from, to).firstNotNullOfOrNull { route ->
            val arrivalNote = when {
                route.accessStop != null -> "Маршрут до контрольной точки. ${route.accessStop?.note()}."
                route.unreachable -> "Маршрут до ближайшей доступной точки. Проход к месту не найден."
                drawingPoint -> "Маршрут до отметки на схеме."
                else -> null
            }
            toVenueRoute(route, arrivalNote)?.let { route to it }
        }
        if (direct != null && !direct.first.unreachable) return direct.second
        return routeByMarkedDoor(from, to, drawingPoint) ?: direct?.second
    }

    private fun routeByMarkedDoor(from: Place, to: Place, drawingPoint: Boolean): VenueRoute? {
        val startDoor = markedDoorApproach(from)
        val endDoor = markedDoorApproach(to)
        val options = buildList {
            if (endDoor != null) add(from to endDoor)
            if (startDoor != null) add(startDoor to to)
            if (startDoor != null && endDoor != null) add(startDoor to endDoor)
        }
        for ((start, end) in options) {
            val arrivalNote = listOfNotNull(
                "Начало у двери помещения ${from.title}.".takeIf { start === startDoor },
                when {
                    end === endDoor -> "Маршрут до размеченной двери. Проход внутрь не подтверждён."
                    drawingPoint -> "Маршрут до отметки на схеме."
                    else -> null
                },
            ).joinToString(" ")
            val route = planner.plan(start, end).firstNotNullOfOrNull {
                if (it.unreachable || it.accessStop != null) null else toVenueRoute(it, arrivalNote)
            }
            if (route != null) return route
        }
        return null
    }

    private fun markedDoorApproach(place: Place): Place? {
        if (place.floor != 2 || (place.kind != "room" && place.kind != "point")) return null
        val destinationRoom = building.rooms[place.roomId] ?: return null
        if (destinationRoom.reach) return null
        val fi = building.fi(place.floor)
        val searchRadius = 1.5
        val radiusCells = kotlin.math.ceil(searchRadius / building.res).toInt()
        val goals = secondFloorDoors[place.roomId].orEmpty().asSequence().flatMap { door ->
            door.rooms.asSequence().mapNotNull { roomId ->
                val room = building.rooms[roomId] ?: return@mapNotNull null
                if (roomId == place.roomId || room.void || roomId in building.outdoorRooms) return@mapNotNull null
                val cell = building.snap(fi, building.row(door.y), building.col(door.x), radiusCells, roomId)
                if (cell < 0) return@mapNotNull null
                val x = building.xOf(cell % building.cols)
                val y = building.yOf(cell / building.cols)
                GridPt(fi, cell).takeIf { kotlin.math.hypot(x - door.x, y - door.y) <= searchRadius }
            }
        }.distinct().toList()
        if (goals.isEmpty()) return null
        return Place("zone", place.title, place.sub, place.floor, place.x, place.y, goals)
    }

    private fun toVenueRoute(route: Route, arrivalNote: String?): VenueRoute? {
        if (route.legs.isEmpty() || route.legs.any { it.floor !in drawings }) return null
        val segments = route.legs.map { leg ->
            val mapping = drawings.getValue(leg.floor)
            VenueRouteSegment(leg.floor, leg.xs.indices.map { index ->
                mapping.toDrawing(leg.xs[index], leg.ys[index])
            })
        }
        if (segments.any { segment ->
                segment.points.isEmpty() || segment.points.any { !isOnDrawing(segment.floor, it) }
            }) return null
        return VenueRoute(segments, route.walk, route.time, "Офлайн", arrivalNote, routeTransitions(route))
    }

    private fun routeTransitions(route: Route): List<VenueRouteTransition> = route.connSteps.map { step ->
        val connector = step.conn?.shortName ?: when (step.kind) {
            "lift" -> "Лифт"
            "escalator" -> "Эскалатор"
            else -> "Лестница"
        }
        VenueRouteTransition(building.floorOf(step.fromFi), building.floorOf(step.toFi), connector)
    }

    private fun resolve(point: VenueRoutePoint): Place? {
        if (point.placeId != null) {
            return destinations[point.placeId]?.place?.takeIf { includesPlace(point.placeId) && it.floor == point.floor }
        }
        if (!canStartAt(point.floor, point.position)) return null
        val (x, y) = drawings.getValue(point.floor).toMetres(point.position)
        return search.placeFromPoint(point.floor, x, y, point.label)
    }

    private fun isOnDrawing(floor: Int, point: Offset) =
        venueFloors.any { it.level == floor && it.bounds.contains(point) }

    private fun codeKey(number: String) = number.lowercase()
        .filterNot(Char::isWhitespace)
        .map { character -> ROOM_CODE_CHARACTERS[character] ?: character }
        .joinToString("")
        .replace(ROOM_SUFFIX_DOT, "")

    private data class RoomLabel(val room: Room, val index: Int)
    private data class Match(val position: Offset, val place: Place, val drawingPoint: Boolean = false)
}

private val ROOM_CODE_CHARACTERS = "abcekmoptyx‐‑–—".zip("авсекмортух----").toMap()
private val ROOM_SUFFIX_DOT = Regex("(?<=\\d)\\.(?=[а-я]$)")

private data class DrawingTransform(
    val a: Double, val b: Double, val shiftX: Double,
    val c: Double, val d: Double, val shiftY: Double,
) {
    fun toDrawing(x: Double, y: Double) = Offset(
        (a * x + b * y + shiftX).toFloat(),
        (c * x + d * y + shiftY).toFloat(),
    )

    fun toMetres(point: Offset): Pair<Double, Double> {
        val x = point.x - shiftX
        val y = point.y - shiftY
        val determinant = a * d - b * c
        return (d * x - b * y) / determinant to (a * y - c * x) / determinant
    }
}
