package ru.sirius.biotech

import android.content.res.AssetManager
import androidx.compose.ui.geometry.Offset

internal interface VenueNavigation {
    val allowYandexFallback: Boolean
    fun includesPlace(placeId: String): Boolean = true
    fun supports(placeId: String): Boolean
    fun positionFor(placeId: String): Offset? = null
    fun additionalPlaces(floor: Int): List<VenuePlace> = emptyList()
    fun reachableStarts(placeId: String?): Set<String>
    fun walkways(placeId: String?, floor: Int): List<Pair<Offset, Offset>>
    fun canPickStart(placeId: String?, floor: Int): Boolean = walkways(placeId, floor).isNotEmpty()
    fun canStartAt(floor: Int, position: Offset): Boolean = true
    fun hasCalibration(floor: Int): Boolean
    fun project(floor: Int, latitude: Double, longitude: Double): Offset?
    fun route(request: VenueRouteRequest): VenueRoute?
}

internal fun loadVenueNavigation(assets: AssetManager): VenueNavigation = VenueOfflineNavigation.load(assets)
