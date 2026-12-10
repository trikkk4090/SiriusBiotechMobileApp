package ru.sirius.biotech

import android.content.res.AssetManager
import androidx.compose.ui.geometry.Offset
import org.json.JSONArray
import org.json.JSONObject
import java.util.PriorityQueue
import kotlin.math.abs

private data class WalkNode(val floor: Int, val point: Offset)
private data class WalkEdge(val from: Int, val to: Int, val meters: Double)
private data class WalkStep(val node: Int, val meters: Double)
private data class WalkStart(val point: Offset, val steps: List<WalkStep>)

internal class VenueOfflineNavigation private constructor(
    private val floors: Map<Int, VenueGeoReference>,
    private val nodes: List<WalkNode>,
    private val edges: List<WalkEdge>,
    private val entrances: Map<String, Int>,
    override val allowYandexFallback: Boolean,
) : VenueNavigation {
    private val adjacency = List(nodes.size) { mutableListOf<WalkStep>() }.also { graph ->
        for (edge in edges) {
            graph[edge.from].add(WalkStep(edge.to, edge.meters))
            graph[edge.to].add(WalkStep(edge.from, edge.meters))
        }
    }

    override fun hasCalibration(floor: Int) = floors.containsKey(floor)
    override fun supports(placeId: String) = placeId in entrances

    override fun reachableStarts(placeId: String?): Set<String> {
        val reachable = connectedNodes(placeId)
        return entrances.filter { (id, index) -> id != placeId && index in reachable }.keys
    }

    override fun walkways(placeId: String?, floor: Int): List<Pair<Offset, Offset>> {
        val reachable = connectedNodes(placeId)
        return edges.filter { it.from in reachable && it.to in reachable &&
            nodes[it.from].floor == floor && nodes[it.to].floor == floor
        }.map { nodes[it.from].point to nodes[it.to].point }
    }

    private fun connectedNodes(placeId: String?): Set<Int> {
        val destination = entrances[placeId] ?: return emptySet()
        val reachable = mutableSetOf(destination)
        val queue = ArrayDeque(listOf(destination))
        while (queue.isNotEmpty()) {
            for (step in adjacency[queue.removeFirst()]) {
                if (reachable.add(step.node)) queue.addLast(step.node)
            }
        }
        return reachable
    }

    override fun project(floor: Int, latitude: Double, longitude: Double): Offset? =
        floors[floor]?.project(latitude, longitude)?.takeIf { point ->
            venueFloors.any { it.level == floor && it.bounds.contains(point) }
        }

    override fun route(request: VenueRouteRequest): VenueRoute? {
        val destination = entrances[request.to.placeId] ?: return null
        if (nodes[destination].floor != request.to.floor) return null
        val start = start(request.from) ?: return null

        val best = DoubleArray(nodes.size) { Double.POSITIVE_INFINITY }
        val previous = IntArray(nodes.size) { -1 }
        val queue = PriorityQueue(compareBy<WalkStep> { it.meters })
        for (step in start.steps) {
            best[step.node] = step.meters
            queue.add(step)
        }
        while (queue.isNotEmpty()) {
            val current = queue.remove()
            if (current.node == destination) break
            if (current.meters > best[current.node]) continue
            for (step in adjacency[current.node]) {
                val distance = current.meters + step.meters
                if (distance < best[step.node]) {
                    best[step.node] = distance
                    previous[step.node] = current.node
                    queue.add(WalkStep(step.node, distance))
                }
            }
        }
        val distance = best[destination]
        if (!distance.isFinite() || distance < .1) return null
        val path = generateSequence(destination) { previous[it].takeIf { parent -> parent >= 0 } }
            .toList().asReversed()
        val segments = mutableListOf<Pair<Int, MutableList<Offset>>>()
        segments += request.from.floor to mutableListOf(start.point)
        for (index in path) {
            val node = nodes[index]
            if (segments.last().first != node.floor) segments += node.floor to mutableListOf()
            if (segments.last().second.lastOrNull() != node.point) segments.last().second += node.point
        }
        return VenueRoute(segments.map { (floor, points) -> VenueRouteSegment(floor, points) },
            distance, distance / 1.2, "Офлайн", transitions = segments.zipWithNext { a, b ->
                VenueRouteTransition(a.first, b.first, "Лифт")
            })
    }

    private fun start(origin: VenueRoutePoint): WalkStart? {
        if (origin.placeId != null) {
            val index = entrances[origin.placeId] ?: return null
            if (nodes[index].floor != origin.floor) return null
            return WalkStart(nodes[index].point, listOf(WalkStep(index, 0.0)))
        }
        var best: WalkStart? = null
        var nearest = 12.0
        for (edge in edges) {
            val a = nodes[edge.from]
            val b = nodes[edge.to]
            if (a.floor != origin.floor || b.floor != origin.floor) continue
            val line = b.point - a.point
            val delta = origin.position - a.point
            val scale = line.getDistanceSquared()
            if (scale == 0f) continue
            val fraction = ((delta.x * line.x + delta.y * line.y) / scale).coerceIn(0f, 1f)
            val snap = a.point + line * fraction
            val meters = (origin.position - snap).getDistance() * edge.meters / line.getDistance()
            if (meters < nearest) {
                nearest = meters
                best = WalkStart(snap, listOf(WalkStep(edge.from, edge.meters * fraction),
                    WalkStep(edge.to, edge.meters * (1 - fraction))))
            }
        }
        return best
    }

    companion object {
        fun load(assets: AssetManager): VenueOfflineNavigation =
            assets.open("venue/demo-navigation.json").bufferedReader().use { parse(JSONObject(it.readText())) }

        internal fun parse(json: JSONObject): VenueOfflineNavigation {
            val config = json.optJSONObject("floors") ?: JSONObject()
            val floors = venueFloors.mapNotNull { floor ->
                config.optJSONObject(floor.level.toString())?.optJSONArray("anchors")?.let {
                    floor.level to VenueGeoReference.parse(it)
                }
            }.toMap()
            val nodeData = json.getJSONArray("nodes")
            val entrances = mutableMapOf<String, Int>()
            val nodes = List(nodeData.length()) { index ->
                val entry = nodeData.getJSONObject(index)
                val floor = venueFloors.firstOrNull { it.level == entry.getInt("floor") }
                val point = entry.getJSONArray("plan").offset()
                require(floor != null && floor.bounds.contains(point))
                entry.optJSONArray("places")?.let { places ->
                    for (i in 0 until places.length()) require(entrances.put(places.getString(i), index) == null)
                }
                WalkNode(floor.level, point)
            }
            val edgeData = json.getJSONArray("edges")
            val edges = List(edgeData.length()) { index ->
                val entry = edgeData.getJSONArray(index)
                val from = entry.getInt(0)
                val to = entry.getInt(1)
                val meters = entry.getDouble(2)
                require(from in nodes.indices && to in nodes.indices && from != to && meters.isFinite() && meters > 0)
                WalkEdge(from, to, meters)
            }
            return VenueOfflineNavigation(floors, nodes, edges, entrances, json.optBoolean("allowYandexFallback"))
        }
    }
}

private class VenueGeoReference(
    private val latitude: Double,
    private val longitude: Double,
    private val origin: Offset,
    private val xAxis: Offset,
    private val yAxis: Offset,
    private val lat1: Double,
    private val lon1: Double,
    private val lat2: Double,
    private val lon2: Double,
    private val determinant: Double,
) {
    fun project(latitude: Double, longitude: Double): Offset {
        val lat = latitude - this.latitude
        val lon = longitude - this.longitude
        val a = (lat * lon2 - lon * lat2) / determinant
        val b = (lat1 * lon - lon1 * lat) / determinant
        return origin + xAxis * a.toFloat() + yAxis * b.toFloat()
    }

    companion object {
        fun parse(anchors: JSONArray): VenueGeoReference {
            require(anchors.length() == 3)
            val plan = List(3) { anchors.getJSONObject(it).getJSONArray("plan").offset() }
            val geo = List(3) { index ->
                anchors.getJSONObject(index).getJSONArray("geo").let { it.getDouble(0) to it.getDouble(1) }
            }
            require(geo.all { (lat, lon) -> lat in -90.0..90.0 && lon in -180.0..180.0 })
            val (latitude, longitude) = geo.first()
            val (lat1, lon1) = geo[1].let { (lat, lon) -> lat - latitude to lon - longitude }
            val (lat2, lon2) = geo[2].let { (lat, lon) -> lat - latitude to lon - longitude }
            val determinant = lat1 * lon2 - lon1 * lat2
            val xAxis = plan[1] - plan[0]
            val yAxis = plan[2] - plan[0]
            require(abs(determinant) > 1e-14 && abs(xAxis.x * yAxis.y - xAxis.y * yAxis.x) > .01f)
            return VenueGeoReference(latitude, longitude, plan[0], xAxis, yAxis, lat1, lon1, lat2, lon2, determinant)
        }
    }
}

private fun JSONArray.offset() = Offset(getDouble(0).toFloat(), getDouble(1).toFloat()).also {
    require(it.x.isFinite() && it.y.isFinite())
}
