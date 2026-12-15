-keepattributes *Annotation*, InnerClasses, Signature
-dontnote kotlinx.serialization.**

# Preserve kotlinx.serialization generated serializers for NativeHttpClient DTOs
-keep,includedescriptorclasses class id.glcode.msync.**$$serializer { *; }
-keepclassmembers class id.glcode.msync.** {
    *** Companion;
}
-keepclasseswithmembers class id.glcode.msync.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# Preserve WebView @JavascriptInterface bridge methods under R8 minification
-keepclassmembers class id.glcode.msync.** {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface

# Preserve Room / WorkManager reflection-instantiated databases, workers, and initializers under R8 full mode
-keep class * extends androidx.room.RoomDatabase {
    <init>();
}
-keep class androidx.work.impl.WorkDatabase {
    <init>();
    *;
}
-keep class androidx.work.impl.WorkDatabase_Impl {
    <init>();
    *;
}
-keep class * extends androidx.work.ListenableWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
    *;
}
-keep class * extends androidx.work.CoroutineWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
    *;
}
-keep class id.glcode.msync.SyncBackgroundWorker {
    *;
}
-keep class * extends androidx.work.InputMerger {
    public <init>();
    *;
}
-keep class * implements androidx.startup.Initializer {
    public <init>();
    *;
}

