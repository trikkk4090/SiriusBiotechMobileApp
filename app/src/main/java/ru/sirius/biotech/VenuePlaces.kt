package ru.sirius.biotech

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Groups
import androidx.compose.material.icons.filled.Elevator
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector

internal enum class VenueCategory(val label: String, val fill: Color, val content: Color) {
    Exhibition("Выставка", Color(0xFFCAEBDF), Color(0xFF176B58)),
    Hall("Залы", Color(0xFFDCDFF8), Color(0xFF454A8B)),
    Food("Питание", Color(0xFFF9E5C5), Color(0xFF87521D)),
    Service("Ориентиры", Color(0xFFD6E8F3), Color(0xFF235E78)),
    Offices("Офисы", Color(0xFFE9E6EE), Color(0xFF60576D)),
}

internal data class VenuePlace(
    val id: String,
    val title: String,
    val category: VenueCategory,
    val icon: ImageVector,
    val position: Offset?,
    val mapLabel: String = title,
    val overviewLabel: Boolean = false,
    val searchTerms: String = "",
    val fromDrawing: Boolean = false,
)

internal data class VenueArea(
    val outline: String,
    val category: VenueCategory,
    val placeId: String? = null,
)

internal data class VenueFloor(
    val level: Int,
    val bounds: Rect,
    val outline: String,
    val areas: List<VenueArea>,
    val places: List<VenuePlace>,
) {
    // Rotate the drawing to fit the map layout.
    fun toMap(point: Offset) = Offset(bounds.bottom - point.y, point.x - bounds.left)
    fun fromMap(point: Offset) = Offset(point.y + bounds.left, bounds.bottom - point.x)
}

private val demoBounds = Rect(12f, 12f, 418f, 248f)
private val roomPlans = listOf(
    "M 20,22 H 194 V 104 H 20 Z",
    "M 236,22 H 410 V 104 H 236 Z",
    "M 20,156 H 194 V 238 H 20 Z",
    "M 236,156 H 410 V 238 H 236 Z",
)
private val roomCenters = listOf(Offset(107f, 65f), Offset(323f, 65f), Offset(107f, 195f), Offset(323f, 195f))

internal val venueFloors = (1..2).map { level ->
    val rooms = roomCenters.mapIndexed { index, point ->
        val number = level * 100 + index + 1
        VenuePlace(
            id = "demo-$number",
            title = "Аудитория $number",
            category = VenueCategory.Hall,
            icon = Icons.Default.Groups,
            position = point,
            mapLabel = number.toString(),
            overviewLabel = true,
        )
    }
    val lift = VenuePlace(
        id = "demo-lift-$level",
        title = "Лифт",
        category = VenueCategory.Service,
        icon = Icons.Default.Elevator,
        position = Offset(215f, 130f),
    )
    VenueFloor(
        level = level,
        bounds = demoBounds,
        outline = "M 12,12 H 418 V 248 H 12 Z",
        areas = roomPlans.zip(rooms) { outline, room -> VenueArea(outline, room.category, room.id) },
        places = rooms + lift,
    )
}
