package id.glcode.msync.bridge

/**
 * Flavor-abstracted in-app APK updater.
 * - `full` flavor streams the release APK into cacheDir and invokes Android's package installer via FileProvider.
 * - `store` flavor compiles a minimal no-op stub with zero REQUEST_INSTALL_PACKAGES permission or installer code.
 */
interface AppSelfUpdater {
    val isSupported: Boolean

    suspend fun downloadAndInstall(
        downloadUrl: String,
        versionTag: String,
        onProgress: (phase: String, downloadedBytes: Long, totalBytes: Long, message: String) -> Unit,
    )
}
