package id.glcode.msync.bridge

import android.content.Context
import android.util.Log
import com.google.firebase.analytics.FirebaseAnalytics
import com.google.firebase.crashlytics.FirebaseCrashlytics

/** Firebase Analytics and Crashlytics. Collection starts disabled in the full flavor's manifest. */
class PlatformTelemetry(private val context: Context) : AppTelemetry {
    override val isSupported: Boolean = true

    override fun setEnabled(enabled: Boolean) {
        try {
            FirebaseAnalytics.getInstance(context).setAnalyticsCollectionEnabled(enabled)
            val crashlytics = FirebaseCrashlytics.getInstance()
            if (crashlytics.isCrashlyticsCollectionEnabled == enabled) return
            // Crashes kept while collection was off may come from a private profile: drop, never send.
            if (enabled) crashlytics.deleteUnsentReports()
            crashlytics.isCrashlyticsCollectionEnabled = enabled
        } catch (e: Exception) {
            Log.w("MsyncTelemetry", "Firebase is unavailable", e)
        }
    }
}
