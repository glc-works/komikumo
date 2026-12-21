package id.glcode.msync.bridge

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.util.Base64

@Serializable
data class AppUpdateResult(
    val currentVersion: String,
    val latestTag: String? = null,
    val latestVersion: String? = null,
    val hasUpdate: Boolean = false,
    val downloadUrl: String? = null,
    val releaseUrl: String? = null,
    val releaseNotes: String = "",
    val assetSizeBytes: Long = 0L,
)

@Serializable
private data class GitHubReleaseDto(
    @SerialName("tag_name") val tagName: String = "",
    val draft: Boolean = false,
    @SerialName("html_url") val htmlUrl: String = "",
    val body: String = "",
    val assets: List<GitHubAssetDto> = emptyList(),
)

@Serializable
private data class GitHubAssetDto(
    val name: String = "",
    val size: Long = 0L,
    @SerialName("browser_download_url") val browserDownloadUrl: String = "",
)

/**
 * Checks GitHub Releases on `glc-works/komikumo` for newer `android-v*` builds.
 * Pure comparison & JSON parsing are decoupled from network I/O for fast JVM unit tests.
 */
object AppUpdateChecker {
    const val RELEASES_API_URL =
        "https://api.github.com/repos/glc-works/komikumo/releases?per_page=15"

    private const val MAX_RELEASE_NOTES_CHARS = 2400

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    fun toJson(result: AppUpdateResult): String =
        json.encodeToString(AppUpdateResult.serializer(), result)

    fun isTrustedUpdateUrl(rawUrl: String): Boolean {
        val trimmed = rawUrl.trim()
        if (!trimmed.startsWith("https://", ignoreCase = true)) return false
        return trimmed.startsWith("https://github.com/glc-works/komikumo/releases/download/", ignoreCase = true) ||
            trimmed.startsWith("https://github.com/glc-works/msync/releases/download/", ignoreCase = true) ||
            trimmed.startsWith("https://objects.githubusercontent.com/", ignoreCase = true) ||
            trimmed.startsWith("https://release-assets.githubusercontent.com/", ignoreCase = true)
    }

    fun parseAndroidTagVersion(tag: String): String? {
        val trimmed = tag.trim()
        if (!trimmed.startsWith("android-v", ignoreCase = true)) return null
        val version = trimmed.substring("android-v".length).trim()
        return version.takeIf { it.isNotEmpty() && it[0].isDigit() }
    }

    fun compareSemver(a: String, b: String): Int {
        val partsA = a.substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
        val partsB = b.substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
        val maxLen = maxOf(partsA.size, partsB.size, 3)
        for (i in 0 until maxLen) {
            val va = partsA.getOrElse(i) { 0 }
            val vb = partsB.getOrElse(i) { 0 }
            if (va != vb) return va.compareTo(vb)
        }
        return 0
    }

    fun findLatestAndroidRelease(
        releasesJson: String,
        currentVersion: String,
        preferredFlavor: String = "full",
    ): AppUpdateResult {
        val releases = json.decodeFromString<List<GitHubReleaseDto>>(releasesJson)
        var best: Pair<String, GitHubReleaseDto>? = null

        for (rel in releases) {
            if (rel.draft) continue
            val ver = parseAndroidTagVersion(rel.tagName) ?: continue
            val currentBest = best
            if (currentBest == null || compareSemver(ver, currentBest.first) > 0) {
                best = ver to rel
            }
        }

        val (latestVersion, release) = best ?: return AppUpdateResult(currentVersion = currentVersion)
        val flavorSuffix = "-${preferredFlavor.lowercase()}.apk"
        val apkAsset = release.assets.firstOrNull { it.name.endsWith(flavorSuffix, ignoreCase = true) }
            ?: release.assets.firstOrNull { it.name.endsWith(".apk", ignoreCase = true) }
        val hasUpdate = compareSemver(latestVersion, currentVersion) > 0
        val cleanNotes = release.body.trim().take(MAX_RELEASE_NOTES_CHARS)
        return AppUpdateResult(
            currentVersion = currentVersion,
            latestTag = release.tagName,
            latestVersion = latestVersion,
            hasUpdate = hasUpdate,
            downloadUrl = apkAsset?.browserDownloadUrl ?: release.htmlUrl,
            releaseUrl = release.htmlUrl,
            releaseNotes = cleanNotes,
            assetSizeBytes = apkAsset?.size ?: 0L,
        )
    }

    suspend fun checkForUpdate(
        httpClient: NativeHttpClient,
        currentVersion: String,
        preferredFlavor: String = "full",
    ): AppUpdateResult {
        return try {
            val resp = httpClient.execute(
                NativeFetchRequest(
                    url = RELEASES_API_URL,
                    method = "GET",
                    headers = mapOf(
                        "Accept" to "application/vnd.github+json",
                        "User-Agent" to "MSync-Android/$currentVersion",
                    ),
                ),
            )
            if (resp.status !in 200..299) {
                return AppUpdateResult(currentVersion = currentVersion)
            }
            val body = String(Base64.getDecoder().decode(resp.bodyBase64), Charsets.UTF_8)
            findLatestAndroidRelease(body, currentVersion, preferredFlavor)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            AppUpdateResult(currentVersion = currentVersion)
        }
    }
}
