package id.glcode.msync.bridge

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

@Serializable
data class ApkRepoSourceEntry(
    val id: String = "",
    val name: String = "",
    val lang: String = "",
    val baseUrl: String = "",
)

@Serializable
data class ApkRepoExtensionEntry(
    val name: String = "",
    val pkg: String = "",
    val apk: String = "",
    val lang: String = "all",
    val code: Long = 0L,
    val version: String = "",
    val nsfw: Int = 0,
    val sources: List<ApkRepoSourceEntry> = emptyList(),
)

@Serializable
data class ApkCatalogItemDto(
    val name: String,
    val pkg: String,
    val apk: String,
    val apkUrl: String,
    val iconUrl: String,
    val lang: String,
    val code: Long,
    val version: String,
    val nsfw: Boolean,
    val sources: List<ApkRepoSourceEntry> = emptyList(),
)

/**
 * Pure Keiyoushi / Tachiyomi `index.min.json` URL normalizer and catalog parser,
 * decoupled from Android framework classes for JVM unit testing across all flavors.
 */
object ApkExtensionRepoParser {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        encodeDefaults = true
    }

    fun normalizeRepoIndexUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        val parsed = trimmed.toHttpUrlOrNull()
            ?: throw IllegalArgumentException("Invalid repository URL")
        if (parsed.scheme != "https") {
            throw IllegalArgumentException("Repository URL must use https://")
        }
        if (parsed.encodedPath.endsWith("/index.min.json", ignoreCase = true) ||
            parsed.encodedPath.endsWith("/index.json", ignoreCase = true)
        ) {
            return parsed.toString()
        }
        val base = parsed.toString().trimEnd('/')
        return "$base/index.min.json"
    }

    fun repoBaseUrl(indexUrl: String): String {
        val normalized = normalizeRepoIndexUrl(indexUrl)
        val slash = normalized.lastIndexOf('/')
        return if (slash > "https://".length) normalized.substring(0, slash) else normalized
    }

    fun parseCatalog(indexUrl: String, rawJson: String): List<ApkCatalogItemDto> {
        val base = repoBaseUrl(indexUrl).trimEnd('/')
        val entries = json.decodeFromString<List<ApkRepoExtensionEntry>>(rawJson)
        return entries
            .filter { it.pkg.isNotBlank() && it.apk.isNotBlank() }
            .map { entry ->
                val cleanName = entry.name.removePrefix("Tachiyomi: ").ifBlank { entry.pkg }
                ApkCatalogItemDto(
                    name = cleanName,
                    pkg = entry.pkg.trim(),
                    apk = entry.apk.trim(),
                    apkUrl = "$base/apk/${entry.apk.trim().trimStart('/')}",
                    iconUrl = "$base/icon/${entry.pkg.trim()}.png",
                    lang = entry.lang.ifBlank { "all" },
                    code = entry.code,
                    version = entry.version,
                    nsfw = entry.nsfw != 0,
                    sources = entry.sources,
                )
            }
    }
}

/**
 * Flavor-abstracted host for opt-in Tachiyomi/Mihon/Keiyoushi `.apk` extensions.
 * `store` flavor compiles a minimal no-op stub with zero DEX/package-query code;
 * `full` flavor compiles the private/shared extension loader and ABI shim.
 */
interface ApkExtensionHost {
    val isSupported: Boolean
    val distributionFlavor: String

    suspend fun handleAction(action: String, payloadJson: String): String
}
