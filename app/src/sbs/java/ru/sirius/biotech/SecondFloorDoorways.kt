package ru.sirius.biotech

import android.content.res.AssetManager
import com.gmcnav.navi.core.Building
import com.gmcnav.navi.core.Json
import com.gmcnav.navi.core.arr
import com.gmcnav.navi.core.int
import com.gmcnav.navi.core.obj
import com.gmcnav.navi.core.str
import java.security.MessageDigest

internal fun connectSecondFloorDoorways(assets: AssetManager, building: Building) {
    val floor = building.fi(2)
    if (floor < 0) return
    val data = assets.open("venue/second-floor-doorways.json").bufferedReader().use {
        Json.parse(it.readText()).obj()
    }
    if (data["cols"].int() != building.cols || data["rows"].int() != building.rows) return

    val hash = assets.open("sbs/map/places.json").use { input ->
        MessageDigest.getInstance("SHA-256").digest(input.readBytes()).joinToString("") { byte ->
            (byte.toInt() and 0xff).toString(16).padStart(2, '0')
        }
    }
    // These links were checked against the door positions and access rules of this SBS data.
    if (!hash.equals(data["placesSha256"].str(), ignoreCase = true)) return

    val grid = building.grids[floor]
    for (entry in data["links"].arr()) {
        val door = entry.obj()
        val row = door["row"].int()
        val (left, right) = door["columns"].arr().map { it.int() }
        val (leftRoom, rightRoom) = door["roomIds"].arr().map { it.int() }
        if (!building.inGrid(row, left) || !building.inGrid(row, right) || right - left !in 2..6) continue
        if (building.roomIdCell(floor, row, left) != leftRoom ||
            building.roomIdCell(floor, row, right) != rightRoom) continue

        val gap = (row * building.cols + left + 1) until (row * building.cols + right)
        if (gap.any { grid[it].toInt() != 0 }) continue
        for (cell in gap) grid[cell] = leftRoom.toShort()
    }
}
