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
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.net.URLEncoder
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
    val refreshToken: String = "",
    val tokenEndpoint: String = "",
    val clientId: String = "",
    val fallbackBaseUrls: List<String> = emptyList(),
)

@Serializable
data class RotatedOAuthTokens(
    val accessToken: String,
    val refreshToken: String,
    val expiresAtMs: Long = 0L,
    val updatedAtMs: Long = 0L,
)

/**
 * Lightweight Play-Store-clean WorkManager job that periodically probes peer device
 * `head.json` timestamps on GLC Drive / WebDAV while MSync is closed and notifies the
 * user when another device (e.g. Mihon Sync or Desktop) has pushed newer progress.
 * Automatically refreshes expired OAuth access tokens on HTTP 401 and hands rotated
 * tokens back to the WebView on next open.
 */
class SyncBackgroundWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(KEY_CONFIG, null) ?: return Result.success()
        var cfg = runCatching { json.decodeFromString(BackgroundSyncConfig.serializer(), raw) }.getOrNull()
            ?: return Result.success()
        if (!cfg.enabled || cfg.baseUrl.isBlank() || cfg.authHeader.isBlank()) {
            return Result.success()
        }

        val http = NativeHttpClient()
        val cleanPrefix = cfg.devicesPrefix.trim('/')
        val candidateBases = buildList {
            val primary = cfg.baseUrl.trimEnd('/')
            if (primary.isNotBlank()) add(primary)
            for (fb in cfg.fallbackBaseUrls) {
                val clean = fb.trim().trimEnd('/')
                if (clean.isNotBlank() && clean != primary && !contains(clean)) {
                    add(clean)
                }
            }
        }
        val lastKnown = maxOf(cfg.lastKnownSyncMs, prefs.getLong(KEY_LAST_NOTIFIED_MS, 0L))

        return try {
            var newestPeerMs = lastKnown
            var newestPeerName = ""
            var sawAuthFailure = false
            var refreshedThisRun = false

            for (cleanBase in candidateBases) {
                val devicesUrl = "$cleanBase/$cleanPrefix/"
                var propfindResp = http.execute(
                    NativeFetchRequest(
                        url = devicesUrl,
                        method = "PROPFIND",
                        headers = mapOf(
                            "Authorization" to cfg.authHeader,
                            "Depth" to "1",
                        ),
                    ),
                )

                if (propfindResp.status == 401 &&
                    !refreshedThisRun &&
                    cfg.refreshToken.isNotBlank() &&
                    cfg.tokenEndpoint.isNotBlank() &&
                    cfg.clientId.isNotBlank()
                ) {
                    refreshedThisRun = true
                    val rotated = refreshOAuthAccessToken(
                        http = http,
                        tokenEndpoint = cfg.tokenEndpoint,
                        clientId = cfg.clientId,
                        refreshToken = cfg.refreshToken,
                    )
                    if (rotated != null) {
                        cfg = cfg.copy(
                            authHeader = "Bearer ${rotated.accessToken}",
                            refreshToken = rotated.refreshToken,
                        )
                        prefs.edit()
                            .putString(KEY_CONFIG, json.encodeToString(BackgroundSyncConfig.serializer(), cfg))
                            .putString(KEY_ROTATED_TOKENS_JSON, json.encodeToString(RotatedOAuthTokens.serializer(), rotated))
                            .putBoolean(KEY_NOTIFIED_REAUTH, false)
                            .apply()
                        propfindResp = http.execute(
                            NativeFetchRequest(
                                url = devicesUrl,
                                method = "PROPFIND",
                                headers = mapOf(
                                    "Authorization" to cfg.authHeader,
                                    "Depth" to "1",
                                ),
                            ),
                        )
                    }
                }

                if (propfindResp.status == 401) {
                    sawAuthFailure = true
                    continue
                }
                if (propfindResp.status !in 200..299) {
                    continue
                }

                // Auth succeeded: clear any stale re-auth notification flag
                if (prefs.getBoolean(KEY_NOTIFIED_REAUTH, false)) {
                    prefs.edit().putBoolean(KEY_NOTIFIED_REAUTH, false).apply()
                }
                sawAuthFailure = false

                val xml = String(Base64.getDecoder().decode(propfindResp.bodyBase64), Charsets.UTF_8)
                val peerIds = extractPeerDeviceIds(xml, cleanPrefix, cfg.localDeviceId)

                for (peerId in peerIds.take(6)) {
                    val headUrl = "$cleanBase/$cleanPrefix/$peerId/head.json"
                    val headResp = try {
                        http.execute(
                            NativeFetchRequest(
                                url = headUrl,
                                method = "GET",
                                headers = mapOf("Authorization" to cfg.authHeader),
                            ),
                        )
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        null
                    } ?: continue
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
            }

            if (sawAuthFailure && !prefs.getBoolean(KEY_NOTIFIED_REAUTH, false)) {
                prefs.edit().putBoolean(KEY_NOTIFIED_REAUTH, true).apply()
                NotificationHelper.ensureChannels(applicationContext)
                NotificationHelper.showNotification(
                    context = applicationContext,
                    channelKey = "sync",
                    notifId = NOTIF_ID_REAUTH,
                    title = "Sync session expired",
                    body = "Open Komikumo Exp and sign in again to resume automatic cloud sync.",
                )
            } else if (newestPeerMs > lastKnown) {
                prefs.edit().putLong(KEY_LAST_NOTIFIED_MS, newestPeerMs).apply()
                NotificationHelper.ensureChannels(applicationContext)
                NotificationHelper.showNotification(
                    context = applicationContext,
                    channelKey = "updates",
                    notifId = NOTIF_ID_BG_SYNC,
                    title = "New reading progress synced",
                    body = if (newestPeerName.isNotBlank()) {
                        "Updated from $newestPeerName — tap to refresh your Komikumo Exp library."
                    } else {
                        "Another device updated your library — tap to sync now."
                    },
                )
            }
            Result.success()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            Result.retry()
        }
    }

    companion object {
        private const val PREFS_NAME = "msync_bg_sync_v1"
        private const val KEY_CONFIG = "config_json"
        private const val KEY_LAST_NOTIFIED_MS = "last_notified_ms"
        private const val KEY_ROTATED_TOKENS_JSON = "rotated_tokens_json"
        private const val KEY_NOTIFIED_REAUTH = "notified_reauth"
        private const val WORK_NAME = "msync_periodic_sync_check"
        private const val NOTIF_ID_BG_SYNC = 2012
        private const val NOTIF_ID_REAUTH = 2013

        private val json = Json {
            ignoreUnknownKeys = true
            isLenient = true
            encodeDefaults = true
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

        suspend fun refreshOAuthAccessToken(
            http: NativeHttpClient,
            tokenEndpoint: String,
            clientId: String,
            refreshToken: String,
        ): RotatedOAuthTokens? {
            if (tokenEndpoint.isBlank() || clientId.isBlank() || refreshToken.isBlank()) return null
            val form = listOf(
                "grant_type" to "refresh_token",
                "client_id" to clientId,
                "refresh_token" to refreshToken,
            ).joinToString("&") { (k, v) ->
                "${URLEncoder.encode(k, "UTF-8")}=${URLEncoder.encode(v, "UTF-8")}"
            }
            val resp = try {
                http.execute(
                    NativeFetchRequest(
                        url = tokenEndpoint,
                        method = "POST",
                        headers = mapOf(
                            "Content-Type" to "application/x-www-form-urlencoded",
                            "Accept" to "application/json",
                        ),
                        bodyBase64 = Base64.getEncoder().encodeToString(form.toByteArray(Charsets.UTF_8)),
                    ),
                )
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            } ?: return null
            if (resp.status !in 200..299) return null
            val body = runCatching {
                String(Base64.getDecoder().decode(resp.bodyBase64), Charsets.UTF_8)
            }.getOrNull() ?: return null
            val obj = runCatching { json.decodeFromString<JsonObject>(body) }.getOrNull() ?: return null
            val access = obj["access_token"]?.jsonPrimitive?.content?.trim().orEmpty()
            if (access.isBlank()) return null
            val nextRefresh = obj["refresh_token"]?.jsonPrimitive?.content?.trim().orEmpty().ifBlank { refreshToken }
            val expiresInSec = obj["expires_in"]?.jsonPrimitive?.longOrNull ?: 3600L
            val now = System.currentTimeMillis()
            return RotatedOAuthTokens(
                accessToken = access,
                refreshToken = nextRefresh,
                expiresAtMs = now + expiresInSec * 1000L,
                updatedAtMs = now,
            )
        }

        fun consumeRotatedTokensJson(context: Context): String {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val raw = prefs.getString(KEY_ROTATED_TOKENS_JSON, null) ?: return ""
            prefs.edit().remove(KEY_ROTATED_TOKENS_JSON).apply()
            return raw
        }

        fun configure(context: Context, configJson: String) {
            val appCtx = context.applicationContext
            val cfg = runCatching { json.decodeFromString(BackgroundSyncConfig.serializer(), configJson) }.getOrNull()
                ?: return
            val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            if (!cfg.enabled || cfg.baseUrl.isBlank() || cfg.authHeader.isBlank()) {
                prefs.edit()
                    .remove(KEY_CONFIG)
                    .remove(KEY_ROTATED_TOKENS_JSON)
                    .putBoolean(KEY_NOTIFIED_REAUTH, false)
                    .apply()
                WorkManager.getInstance(appCtx).cancelUniqueWork(WORK_NAME)
                return
            }
            prefs.edit()
                .putString(KEY_CONFIG, configJson)
                .putBoolean(KEY_NOTIFIED_REAUTH, false)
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
