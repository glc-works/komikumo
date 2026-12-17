package id.glcode.msync.bridge

import android.content.Context

class PlatformAppSelfUpdater(@Suppress("UNUSED_PARAMETER") context: Context) : AppSelfUpdater {
    override val isSupported: Boolean = false

    override suspend fun downloadAndInstall(
        downloadUrl: String,
        versionTag: String,
        onProgress: (phase: String, downloadedBytes: Long, totalBytes: Long, message: String) -> Unit,
    ) {
        onProgress("unsupported", 0L, 0L, "Updates for Store builds are handled via your app store.")
    }
}
