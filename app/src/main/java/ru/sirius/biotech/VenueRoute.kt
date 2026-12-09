package ru.sirius.biotech

import androidx.compose.ui.geometry.Offset
import org.json.JSONObject
import kotlin.math.ceil
import kotlin.math.roundToInt

internal data class VenueRoutePoint(
    val floor: Int,
    val position: Offset,
    val label: String,
    val placeId: String? = null,
) {
    constructor(floor: Int, place: VenuePlace) : this(floor, requireNotNull(place.position), place.mapLabel, place.id)

    fun toJson(): JSONObject {
        return JSONObject().put("floor", floor).put("x", position.x.toDouble()).put("y", position.y.toDouble())
    }
}

internal data class VenueRouteRequest(val from: VenueRoutePoint, val to: VenueRoutePoint)
internal data class VenueRouteSegment(val floor: Int, val points: List<Offset>)
internal data class VenueRouteTransition(val fromFloor: Int, val toFloor: Int, val connector: String)

internal data class VenueRoute(
    val segments: List<VenueRouteSegment>,
    val length: Double,
    val duration: Double,
    val source: String = "Яндекс Карты",
    val arrivalNote: String? = null,
    val transitions: List<VenueRouteTransition> = emptyList(),
) {
    val summary: String
        get() = "≈ ${length.roundToInt()} м · ${ceil(duration / 60).toInt().coerceAtLeast(1)} мин · $source"

    companion object {
        fun fromJson(json: JSONObject): VenueRoute {
            val segments = json.getJSONArray("segments")
            return VenueRoute(
                List(segments.length()) { index ->
                    val segment = segments.getJSONObject(index)
                    val points = segment.getJSONArray("points")
                    VenueRouteSegment(
                        segment.getInt("floor"),
                        List(points.length()) { pointIndex ->
                            val point = points.getJSONArray(pointIndex)
                            Offset(point.getDouble(0).toFloat(), point.getDouble(1).toFloat())
                        },
                    )
                },
                json.getDouble("length"),
                json.getDouble("duration"),
            )
        }
    }
}
