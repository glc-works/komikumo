# Preserve Tachiyomi/Mihon extension ABI surface for dynamically loaded DEX extensions (full flavor only)
-keep class eu.kanade.tachiyomi.source.** { *; }
-keep class eu.kanade.tachiyomi.network.** { *; }
-keep class eu.kanade.tachiyomi.util.** { *; }
-keep class eu.kanade.tachiyomi.AppInfo { *; }
-keep class tachiyomi.core.common.util.lang.** { *; }
-keep class uy.kohesive.injekt.** { *; }
-keep class rx.** { *; }
-keep class org.jsoup.** { *; }
-keep class androidx.preference.** { *; }
-keep class okhttp3.** { *; }
-keep class okio.** { *; }
-keep class kotlinx.serialization.** { *; }

-dontwarn rx.**
-dontwarn uy.kohesive.injekt.**
-dontwarn org.jsoup.**

# Firebase looks these up by reflection (same rule as komikumo-android). No effect without Firebase.
-keep class com.google.firebase.installations.** { *; }
-keep interface com.google.firebase.installations.** { *; }
