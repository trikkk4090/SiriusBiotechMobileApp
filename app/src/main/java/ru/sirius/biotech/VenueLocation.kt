package ru.sirius.biotech

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.CancellationSignal
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicInteger

internal const val VenueLocationAccuracyMeters = 12f

internal fun Context.hasPreciseVenueLocation() =
    ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) ==
        PackageManager.PERMISSION_GRANTED

@SuppressLint("MissingPermission")
internal suspend fun currentVenueLocation(context: Context): Location? {
    if (!context.hasPreciseVenueLocation()) return null
    val manager = context.getSystemService(LocationManager::class.java) ?: return null
    return withTimeoutOrNull(10_000) {
        callbackFlow {
            val providers = listOf("fused", LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
                .filter { it in manager.allProviders && manager.isProviderEnabled(it) }
            val signals = providers.map { CancellationSignal() }
            val pending = AtomicInteger(signals.size)
            if (signals.isEmpty()) close()
            for ((provider, signal) in providers.zip(signals)) {
                try {
                    LocationManagerCompat.getCurrentLocation(manager, provider, signal, ContextCompat.getMainExecutor(context)) { fix ->
                        if (fix != null && fix.hasAccuracy() && fix.accuracy in 0f..VenueLocationAccuracyMeters) trySend(fix)
                        if (pending.decrementAndGet() == 0) close()
                    }
                } catch (_: SecurityException) {
                    if (pending.decrementAndGet() == 0) close()
                } catch (_: IllegalArgumentException) {
                    if (pending.decrementAndGet() == 0) close()
                }
            }
            awaitClose { signals.forEach(CancellationSignal::cancel) }
        }.firstOrNull()
    }
}
