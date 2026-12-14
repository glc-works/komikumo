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
