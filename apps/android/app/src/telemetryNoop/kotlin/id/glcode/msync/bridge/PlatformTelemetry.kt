package id.glcode.msync.bridge

import android.content.Context

/** Used by the store flavor, and by full builds without a `google-services.json`. */
class PlatformTelemetry(@Suppress("UNUSED_PARAMETER") context: Context) : AppTelemetry {
    override val isSupported: Boolean = false

    override fun setEnabled(enabled: Boolean) = Unit
}
