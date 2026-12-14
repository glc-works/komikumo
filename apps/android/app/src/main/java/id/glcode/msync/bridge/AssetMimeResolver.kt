package id.glcode.msync.bridge

import java.net.URI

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
