// Adapted from https://github.com/mihonapp/mihon
// Copyright The Mihon Open Source Project, Apache-2.0

package eu.kanade.tachiyomi

import id.glcode.msync.BuildConfig

@Suppress("UNUSED")
object AppInfo {
    fun getVersionCode(): Int = BuildConfig.VERSION_CODE
    fun getVersionName(): String = BuildConfig.VERSION_NAME
    fun getSupportedImageMimeTypes(): List<String> = listOf(
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
        "image/avif",
        "image/heif",
    )
}
