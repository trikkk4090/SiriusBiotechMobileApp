package ru.sirius.biotech

import android.content.res.AssetManager
import android.graphics.BitmapFactory
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Accessible
import androidx.compose.material.icons.filled.Elevator
import androidx.compose.material.icons.filled.Escalator
import androidx.compose.material.icons.filled.MeetingRoom
import androidx.compose.material.icons.filled.Wc
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import org.json.JSONObject

internal data class VenueDetails(
    val places: List<VenuePlace>,
    val walls: FloatArray,
    val plan: ImageBitmap? = null,
) {
    companion object {
        // The map and navigation engine read the same immutable drawings concurrently.
        private val placesByFloor = java.util.concurrent.ConcurrentHashMap<Int, List<VenuePlace>>()

        fun loadPlaces(assets: AssetManager, floor: VenueFloor): List<VenuePlace> =
            placesByFloor.computeIfAbsent(floor.level) { readPlaces(readDrawing(assets, floor), floor) }

        fun load(assets: AssetManager, floor: VenueFloor): VenueDetails {
            val markers = loadPlaces(assets, floor)
            val plan = assets.open("venue/sbs-floor-${floor.level}.png").use { BitmapFactory.decodeStream(it) }
            if (plan != null) {
                plan.prepareToDraw()
                return VenueDetails(markers, FloatArray(0), plan.asImageBitmap())
            }
            val segments = readDrawing(assets, floor).getJSONArray("walls")
            val walls = FloatArray(segments.length() * 4)
            for (index in 0 until segments.length()) {
                val segment = segments.getJSONArray(index)
                for (coordinate in 0..3) walls[index * 4 + coordinate] = segment.getDouble(coordinate).toFloat()
            }
            return VenueDetails(markers, walls)
        }

        private fun readDrawing(assets: AssetManager, floor: VenueFloor): JSONObject =
            assets.open("venue/details-${floor.level}.json").bufferedReader().use { JSONObject(it.readText()) }

        private fun readPlaces(json: JSONObject, floor: VenueFloor): List<VenuePlace> {
            val places = json.getJSONArray("places")
            return List(places.length()) { index ->
                val entry = places.getJSONArray(index)
                venueRoomPlace(
                    id = "dwg-${floor.level}-$index",
                    number = entry.getString(0),
                    name = entry.getString(1),
                    position = if (entry.length() == 4) {
                        Offset(entry.getDouble(2).toFloat(), entry.getDouble(3).toFloat())
                    } else null,
                )
            }
        }
    }
}

internal fun venueRoomPlace(id: String, number: String, name: String, position: Offset?): VenuePlace {
    val title = listOf(number, name).filter(String::isNotBlank).joinToString(" · ")
    val isRestroom = name.contains("санузел", ignoreCase = true) ||
        name.contains("сан.узел", ignoreCase = true) || name.contains("туалет", ignoreCase = true)
    return VenuePlace(
        id = id,
        title = title,
        category = VenueCategory.Service,
        icon = when {
            isRestroom -> Icons.Default.Wc
            name.contains("эскалатор", ignoreCase = true) -> Icons.Default.Escalator
            name.contains("лифт", ignoreCase = true) -> Icons.Default.Elevator
            name.contains("пандус", ignoreCase = true) -> Icons.Default.Accessible
            else -> Icons.Default.MeetingRoom
        },
        position = position,
        mapLabel = number.ifBlank { name },
        searchTerms = if (isRestroom) "туалет санузел wc" else "помещение",
        fromDrawing = true,
    )
}
