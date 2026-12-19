plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.serialization")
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
        versionCode = 28
        versionName = "0.9.13"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    flavorDimensions += "distribution"
    productFlavors {
        create("store") {
            dimension = "distribution"
            buildConfigField("boolean", "ENABLE_APK_EXTENSIONS", "false")
            buildConfigField("String", "DISTRIBUTION_FLAVOR", "\"store\"")
        }
        create("full") {
            dimension = "distribution"
            buildConfigField("boolean", "ENABLE_APK_EXTENSIONS", "true")
            buildConfigField("String", "DISTRIBUTION_FLAVOR", "\"full\"")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
                "proguard-rules-full.pro",
            )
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

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.core:core-splashscreen:1.0.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.1")
    implementation("androidx.work:work-runtime-ktx:2.10.1")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("com.squareup.okhttp3:okhttp:5.5.1")

    // Opt-in Mihon/Keiyoushi APK extension ABI dependencies (full sideload flavor only)
    "fullImplementation"("uy.kohesive.injekt:injekt-core:1.16.1")
    "fullImplementation"("io.reactivex:rxjava:1.3.8")
    "fullImplementation"("org.jsoup:jsoup:1.24.1")
    "fullImplementation"("androidx.preference:preference-ktx:1.2.1")

    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testImplementation("io.kotest:kotest-assertions-core:6.2.7")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.11.0")
}
