package id.glcode.msync.bridge

import android.content.Context

/**
 * Clean Play Store / AppGallery stub: zero dynamic code loading, zero package queries,
 * zero `eu.kanade.tachiyomi.*` runtime footprint.
 */
class PlatformApkExtensionHost(
    @Suppress("UNUSED_PARAMETER") context: Context,
    @Suppress("UNUSED_PARAMETER") httpClient: NativeHttpClient,
) : ApkExtensionHost {
    override val isSupported: Boolean = false
    override val distributionFlavor: String = "store"

    override suspend fun handleAction(action: String, payloadJson: String): String {
        throw UnsupportedOperationException(
            "APK extensions are not enabled in the Store flavor. Install MSync Android Full APK to opt in.",
        )
    }
}
