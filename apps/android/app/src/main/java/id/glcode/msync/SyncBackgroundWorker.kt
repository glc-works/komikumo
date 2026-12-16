package id.glcode.msync

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import id.glcode.msync.bridge.NativeFetchRequest
import id.glcode.msync.bridge.NativeHttpClient
import id.glcode.msync.bridge.NotificationHelper
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.util.Base64
import java.util.concurrent.TimeUnit

@Serializable
data class BackgroundSyncConfig(
    val enabled: Boolean = false,
    val baseUrl: String = "",
    val authHeader: String = "",
    val devicesPrefix: String = "devices",
    val localDeviceId: String = "",
    val lastKnownSyncMs: Long = 0L,
    val wifiOnly: Boolean = false,
)

/**
 * Lightweight Play-Store-clean WorkManager job that periodically probes peer device
 * `head.json` timestamps on GLC Drive / WebDAV while MSync is closed and notifies the
 * user when another device (e.g. Mihon Sync or Desktop) has pushed newer progress.
 */
class SyncBackgroundWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(KEY_CONFIG, null) ?: return Result.success()
        val cfg = runCatching { json.decodeFromString(BackgroundSyncConfig.serializer(), raw) }.getOrNull()
            ?: return Result.success()
        if (!cfg.enabled || cfg.baseUrl.isBlank() || cfg.authHeader.isBlank()) {
            return Result.success()
        }

        val http = NativeHttpClient()
        val cleanBase = cfg.baseUrl.trimEnd('/')
        val cleanPrefix = cfg.devicesPrefix.trim('/')
        val devicesUrl = "$cleanBase/$cleanPrefix/"
        val lastKnown = maxOf(cfg.lastKnownSyncMs, prefs.getLong(KEY_LAST_NOTIFIED_MS, 0L))

        return try {
            val propfindResp = http.execute(
                NativeFetchRequest(
                    url = devicesUrl,
                    method = "PROPFIND",
                    headers = mapOf(
                        "Authorization" to cfg.authHeader,
                        "Depth" to "1",
                    ),
                ),
            )
            if (propfindResp.status !in 200..299) {
                return Result.success()
            }
            val xml = String(Base64.getDecoder().decode(propfindResp.bodyBase64), Charsets.UTF_8)
            val peerIds = extractPeerDeviceIds(xml, cleanPrefix, cfg.localDeviceId)
            var newestPeerMs = lastKnown
            var newestPeerName = ""

            for (peerId in peerIds.take(6)) {
                val headUrl = "$cleanBase/$cleanPrefix/$peerId/head.json"
                val headResp = runCatching {
                    http.execute(
                        NativeFetchRequest(
                            url = headUrl,
                            method = "GET",
                            headers = mapOf("Authorization" to cfg.authHeader),
                        ),
                    )
                }.getOrNull() ?: continue
                if (headResp.status !in 200..299) continue
                val headRaw = String(Base64.getDecoder().decode(headResp.bodyBase64), Charsets.UTF_8)
                val obj = runCatching { json.decodeFromString<JsonObject>(headRaw) }.getOrNull() ?: continue
                val peerTs = obj["updatedAtMs"]?.jsonPrimitive?.longOrNull
                    ?: obj["updatedAt"]?.jsonPrimitive?.longOrNull
                    ?: 0L
                if (peerTs > newestPeerMs) {
                    newestPeerMs = peerTs
                    newestPeerName = obj["deviceName"]?.jsonPrimitive?.content ?: peerId
                }
            }

            if (newestPeerMs > lastKnown) {
                prefs.edit().putLong(KEY_LAST_NOTIFIED_MS, newestPeerMs).apply()
                NotificationHelper.ensureChannels(applicationContext)
                NotificationHelper.showNotification(
                    context = applicationContext,
                    channelKey = "updates",
                    notifId = NOTIF_ID_BG_SYNC,
                    title = "New reading progress synced",
                    body = if (newestPeerName.isNotBlank()) {
                        "Updated from $newestPeerName — tap to refresh your MSync library."
                    } else {
                        "Another device updated your library — tap to sync now."
                    },
                )
            }
            Result.success()
        } catch (_: Exception) {
            Result.retry()
        }
    }

    companion object {
        private const val PREFS_NAME = "msync_bg_sync_v1"
        private const val KEY_CONFIG = "config_json"
        private const val KEY_LAST_NOTIFIED_MS = "last_notified_ms"
        private const val WORK_NAME = "msync_periodic_sync_check"
        private const val NOTIF_ID_BG_SYNC = 2012

        private val json = Json {
            ignoreUnknownKeys = true
            isLenient = true
        }

        private val HREF_REGEX = Regex("<(?:[a-zA-Z0-9_-]+:)?href[^>]*>([^<]+)</(?:[a-zA-Z0-9_-]+:)?href>", RegexOption.IGNORE_CASE)

        fun extractPeerDeviceIds(xml: String, devicesPrefix: String, localDeviceId: String): List<String> {
            val cleanPrefix = devicesPrefix.trim('/')
            val marker = "/$cleanPrefix/"
            val ids = LinkedHashSet<String>()
            for (match in HREF_REGEX.findAll(xml)) {
                val href = match.groupValues.getOrNull(1)?.trim() ?: continue
                val idx = href.indexOf(marker)
                if (idx < 0) continue
                val remainder = href.substring(idx + marker.length).trim('/')
                if (remainder.isEmpty() || remainder.contains('/')) continue
                if (remainder != localDeviceId) {
                    ids.add(remainder)
                }
            }
            return ids.toList()
        }

        fun configure(context: Context, configJson: String) {
            val appCtx = context.applicationContext
            val cfg = runCatching { json.decodeFromString(BackgroundSyncConfig.serializer(), configJson) }.getOrNull()
                ?: return
            val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            if (!cfg.enabled || cfg.baseUrl.isBlank() || cfg.authHeader.isBlank()) {
                prefs.edit().remove(KEY_CONFIG).apply()
                WorkManager.getInstance(appCtx).cancelUniqueWork(WORK_NAME)
                return
            }
            prefs.edit()
                .putString(KEY_CONFIG, configJson)
                .putLong(KEY_LAST_NOTIFIED_MS, maxOf(cfg.lastKnownSyncMs, prefs.getLong(KEY_LAST_NOTIFIED_MS, 0L)))
                .apply()

            val constraints = Constraints.Builder()
                .setRequiredNetworkType(if (cfg.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                .build()
            val req = PeriodicWorkRequestBuilder<SyncBackgroundWorker>(6, TimeUnit.HOURS)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(appCtx).enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                req,
            )
        }
    }
}
