package id.glcode.msync.bridge

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

data class ResolvedAsset(
    val assetPath: String,
    val mimeType: String,
    val encoding: String?,
)

/**
 * Resolves local bundled MSync web + Rust WASM assets served on the canonical
 * `https://msync-app.glcode.id/` origin so GLC OAuth PKCE redirect URIs work
 * seamlessly while every app file loads offline from APK assets.
 */
object AssetMimeResolver {
    const val APP_HOST = "msync-app.glcode.id"
    const val APP_ORIGIN = "https://$APP_HOST/"
    const val HUB_HOST = "komikumo.com"
    val HUB_HOSTS = setOf("komikumo.com", "msync.glcode.id")

    private val IN_APP_HOSTS = setOf(
        APP_HOST,
        "account.glcode.id",
        "panel.glcode.id",
    )

    fun isAppAssetUrl(rawUrl: String): Boolean {
        val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return false
        return uri.scheme.equals("https", ignoreCase = true) &&
            uri.host.equals(APP_HOST, ignoreCase = true)
    }

    fun shouldLoadInWebView(rawUrl: String): Boolean {
        val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme == "blob" || scheme == "data" || scheme == "about") return true
        if (scheme != "https") return false
        val host = uri.host?.lowercase() ?: return false
        return host in IN_APP_HOSTS
    }

    private fun parseQueryMap(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isBlank()) continue
            val idx = pair.indexOf('=')
            val rawKey = if (idx >= 0) pair.substring(0, idx) else pair
            val rawVal = if (idx >= 0) pair.substring(idx + 1) else ""
            val k = runCatching { URLDecoder.decode(rawKey, "UTF-8") }.getOrDefault(rawKey).trim()
            val v = runCatching { URLDecoder.decode(rawVal, "UTF-8") }.getOrDefault(rawVal).trim()
            if (k.isNotEmpty()) out[k] = v
        }
        return out
    }

    private fun enc(v: String): String = URLEncoder.encode(v, "UTF-8")

    private fun humanizeSlug(slug: String): String =
        slug.trim().trim('/').replace('-', ' ').replace('_', ' ').replace(Regex("\\s+"), " ").trim()

    /**
     * Maps `komikumo://` and `msync://` custom scheme links and `https://msync.glcode.id/...` App Links
     * into safe canonical `https://msync-app.glcode.id/?...` URLs handled by the WebView app.
     */
    fun resolveDeepLinkToAppUrl(rawUri: String?): String? {
        val trimmed = rawUri?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.lowercase().orEmpty()
        val path = uri.rawPath.orEmpty().trim('/')
        val query = parseQueryMap(uri.rawQuery)

        if (scheme == "msync" || scheme == "komikumo") {
            val route = host.ifEmpty { path.substringBefore('/') }.lowercase()
            val remainder = if (host.isNotEmpty()) path else path.substringAfter('/', "")
            return when (route) {
                "add-repo", "repo" -> {
                    val repoUrl = query["url"] ?: query["addRepo"] ?: return null
                    if (!repoUrl.startsWith("https://", ignoreCase = true) && !repoUrl.startsWith("http://", ignoreCase = true)) {
                        return null
                    }
                    val key = query["key"].orEmpty()
                    if (key.isNotEmpty()) {
                        "${APP_ORIGIN}?addRepo=${enc(repoUrl)}&key=${enc(key)}"
                    } else {
                        "${APP_ORIGIN}?addRepo=${enc(repoUrl)}"
                    }
                }
                "search" -> {
                    val q = query["q"] ?: humanizeSlug(remainder)
                    if (q.isBlank()) null else "${APP_ORIGIN}?q=${enc(q)}"
                }
                "title", "titles", "series", "manga" -> {
                    val slug = remainder.trim('/').substringBefore('/')
                    val q = query["q"].orEmpty().ifBlank { humanizeSlug(slug) }
                    if (slug.isBlank() && q.isBlank()) return null
                    val params = mutableListOf<String>()
                    if (slug.isNotBlank()) params.add("openTitle=${enc(slug)}")
                    if (q.isNotBlank()) params.add("q=${enc(q)}")
                    "${APP_ORIGIN}?${params.joinToString("&")}"
                }
                "sync" -> "${APP_ORIGIN}?open=sync"
                "l", "list", "lists" -> {
                    val slug = remainder.trim('/').substringBefore('/').trim()
                    if (slug.isBlank()) null else "${APP_ORIGIN}?importList=${enc(slug)}"
                }
                else -> null
            }
        }

        if (scheme == "https" && (host in HUB_HOSTS || host == APP_HOST)) {
            if (host == APP_HOST) return trimmed
            val segments = path.split('/').filter { it.isNotBlank() }
            val first = segments.firstOrNull()?.lowercase().orEmpty()
            return when (first) {
                "work", "works", "title", "titles", "series", "manga" -> {
                    val slug = segments.getOrNull(1)?.let {
                        runCatching { URLDecoder.decode(it, "UTF-8") }.getOrDefault(it)
                    }.orEmpty().trim()
                    val q = query["q"].orEmpty().ifBlank { humanizeSlug(slug) }
                    if (slug.isBlank() && q.isBlank()) return null
                    val params = mutableListOf<String>()
                    if (slug.isNotBlank()) params.add("openTitle=${enc(slug)}")
                    if (q.isNotBlank()) params.add("q=${enc(q)}")
                    "${APP_ORIGIN}?${params.joinToString("&")}"
                }
                "l", "list", "lists" -> {
                    val slug = segments.getOrNull(1)?.let {
                        runCatching { URLDecoder.decode(it, "UTF-8") }.getOrDefault(it)
                    }.orEmpty().trim()
                    if (slug.isBlank()) null else "${APP_ORIGIN}?importList=${enc(slug)}"
                }
                "add-repo" -> {
                    val repoUrl = query["url"] ?: query["addRepo"] ?: return null
                    if (!repoUrl.startsWith("https://", ignoreCase = true) && !repoUrl.startsWith("http://", ignoreCase = true)) {
                        return null
                    }
                    val key = query["key"].orEmpty()
                    if (key.isNotEmpty()) {
                        "${APP_ORIGIN}?addRepo=${enc(repoUrl)}&key=${enc(key)}"
                    } else {
                        "${APP_ORIGIN}?addRepo=${enc(repoUrl)}"
                    }
                }
                else -> null
            }
        }

        return null
    }

    fun resolveAppAsset(rawPath: String?): ResolvedAsset? {
        val cleanPath = (rawPath ?: "").trim()
        if (cleanPath.contains('\u0000') || cleanPath.contains('\\')) return null

        val withoutLeadingSlash = cleanPath.removePrefix("/")
        val relative = when {
            withoutLeadingSlash.isEmpty() || withoutLeadingSlash == "apps/web" || withoutLeadingSlash == "apps/web/" -> "index.html"
            withoutLeadingSlash.startsWith("apps/web/") -> withoutLeadingSlash.removePrefix("apps/web/")
            else -> withoutLeadingSlash
        }.trimEnd('/')

        val normalizedSegments = mutableListOf<String>()
        for (segment in relative.split('/')) {
            if (segment.isEmpty() || segment == ".") continue
            if (segment == "..") {
                // Match browser URL resolution (e.g. `../../../../packages/...` from `/src/modules/`)
                if (normalizedSegments.isNotEmpty()) {
                    normalizedSegments.removeAt(normalizedSegments.lastIndex)
                }
                continue
            }
            normalizedSegments.add(segment)
        }

        val finalRel = if (normalizedSegments.isEmpty()) {
            "index.html"
        } else {
            normalizedSegments.joinToString("/")
        }

        val (mime, encoding) = mimeAndEncodingFor(finalRel)
        return ResolvedAsset(
            assetPath = "msync/$finalRel",
            mimeType = mime,
            encoding = encoding,
        )
    }

    fun mimeAndEncodingFor(path: String): Pair<String, String?> {
        val ext = path.substringAfterLast('.', "").lowercase()
        return when (ext) {
            "html", "htm" -> "text/html" to "utf-8"
            "mjs", "js" -> "application/javascript" to "utf-8"
            "css" -> "text/css" to "utf-8"
            "json" -> "application/json" to "utf-8"
            "webmanifest" -> "application/manifest+json" to "utf-8"
            "wasm" -> "application/wasm" to null
            "svg" -> "image/svg+xml" to "utf-8"
            "png" -> "image/png" to null
            "jpg", "jpeg" -> "image/jpeg" to null
            "webp" -> "image/webp" to null
            "avif" -> "image/avif" to null
            "gif" -> "image/gif" to null
            "ico" -> "image/x-icon" to null
            "woff2" -> "font/woff2" to null
            "txt" -> "text/plain" to "utf-8"
            else -> "application/octet-stream" to null
        }
    }
}
