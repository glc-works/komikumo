package id.glcode.msync.bridge

/**
 * Crash reports and app-open counts. Off until the web UI says the active profile, incognito state,
 * and the user's own switch all allow it (`apps/web/src/modules/usageStats.mjs`).
 */
interface AppTelemetry {
    val isSupported: Boolean

    fun setEnabled(enabled: Boolean)
}
