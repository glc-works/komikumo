import com.google.firebase.crashlytics.buildtools.gradle.CrashlyticsExtension
import com.google.gms.googleservices.GoogleServicesPlugin

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// Firebase is compiled into the full flavor only, and only when its config file is present, so forks
// and local builds work without one. The store flavor never contains it.
val hasFirebaseConfig = file("src/full/google-services.json").exists()

// Umami website ID for Komikumo Exp (full flavor only). Empty means nothing is counted.
val umamiWebsiteId = System.getenv("UMAMI_WEBSITE_ID").orEmpty().trim()
require(umamiWebsiteId.isEmpty() || umamiWebsiteId.matches(Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"))) {
    "UMAMI_WEBSITE_ID is set but is not a valid Umami website ID (UUID)."
}

android {
    namespace = "id.glcode.msync"
    compileSdk {
        version = release(37) {
            minorApiLevel = 2
        }
    }

    defaultConfig {
        applicationId = "id.glcode.msync"
        minSdk = 26
        targetSdk = 35
        versionCode = 31
        versionName = "0.9.16"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    flavorDimensions += "distribution"
    productFlavors {
        create("store") {
            dimension = "distribution"
            buildConfigField("boolean", "ENABLE_APK_EXTENSIONS", "false")
            buildConfigField("String", "DISTRIBUTION_FLAVOR", "\"store\"")
            buildConfigField("String", "UMAMI_WEBSITE_ID", "\"\"")
        }
        create("full") {
            dimension = "distribution"
            buildConfigField("boolean", "ENABLE_APK_EXTENSIONS", "true")
            buildConfigField("String", "DISTRIBUTION_FLAVOR", "\"full\"")
            buildConfigField("String", "UMAMI_WEBSITE_ID", "\"$umamiWebsiteId\"")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
                "proguard-rules-full.pro",
            )
        }
    }

    sourceSets {
        getByName("store") {
            kotlin.directories.add("src/telemetryNoop/kotlin")
        }
        getByName("full") {
            kotlin.directories.add(if (hasFirebaseConfig) "src/telemetryFirebase/kotlin" else "src/telemetryNoop/kotlin")
        }
    }

    val releaseStorePath = System.getenv("MSYNC_KEYSTORE_PATH")
    if (!releaseStorePath.isNullOrBlank() && file(releaseStorePath).exists()) {
        signingConfigs {
            create("release") {
                storeFile = file(releaseStorePath)
                storePassword = System.getenv("MSYNC_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("MSYNC_KEY_ALIAS")
                keyPassword = System.getenv("MSYNC_KEY_PASSWORD")
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
                enableV4Signing = false
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    testOptions {
        unitTests.all {
            it.useJUnitPlatform()
        }
    }

    packaging {
        resources {
            excludes += setOf(
                "META-INF/LICENSE*",
                "META-INF/NOTICE*",
                "META-INF/DEPENDENCIES",
                "META-INF/*.version",
                "kotlin-tooling-metadata.json",
            )
        }
    }
}

if (hasFirebaseConfig) {
    apply(plugin = "com.google.gms.google-services")
    apply(plugin = "com.google.firebase.crashlytics")

    extensions.configure<GoogleServicesPlugin.GoogleServicesPluginConfig> {
        // The store flavor has no config file on purpose.
        missingGoogleServicesStrategy = GoogleServicesPlugin.MissingGoogleServicesStrategy.IGNORE
    }
    android.productFlavors.named("store") {
        (this as ExtensionAware).extensions.configure<CrashlyticsExtension> {
            mappingFileUploadEnabled = false
        }
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.core:core-splashscreen:1.0.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.1")
    implementation("androidx.work:work-runtime-ktx:2.10.1")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("com.squareup.okhttp3:okhttp:5.5.1")

    // Opt-in APK extension ABI dependencies (full sideload flavor only)
    "fullImplementation"("uy.kohesive.injekt:injekt-core:1.16.1")
    "fullImplementation"("io.reactivex:rxjava:1.3.8")
    "fullImplementation"("org.jsoup:jsoup:1.24.1")
    "fullImplementation"("androidx.preference:preference-ktx:1.2.1")

    if (hasFirebaseConfig) {
        "fullImplementation"(platform("com.google.firebase:firebase-bom:35.2.0"))
        "fullImplementation"("com.google.firebase:firebase-analytics")
        "fullImplementation"("com.google.firebase:firebase-crashlytics")
    }

    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testImplementation("io.kotest:kotest-assertions-core:6.2.7")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.11.0")
}
