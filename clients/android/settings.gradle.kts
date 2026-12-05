// ZenConnect Android app. The SIP stack (:sip), API client (:core) and the fake SIP server used in
// tests (:fakesip) are plain Kotlin/JVM, so they build and test anywhere. The Android app (:app)
// is included only where an Android SDK is installed (CI, Android Studio).
pluginManagement {
    repositories {
        if (System.getenv("CI") == "true") maven("https://maven-central.storage-download.googleapis.com/maven2/")
        gradlePluginPortal()
        mavenCentral()
        google()
    }
    plugins {
        id("com.android.application") version "8.13.0"
        id("org.jetbrains.kotlin.jvm") version "2.2.20"
        id("org.jetbrains.kotlin.android") version "2.2.20"
        id("org.jetbrains.kotlin.plugin.compose") version "2.2.20"
        id("org.jetbrains.kotlin.plugin.serialization") version "2.2.20"
    }
}

// On CI, Maven Central often answers 429 to shared GitHub runners: use Google's official
// Maven Central mirror first there.
val centralMirror = "https://maven-central.storage-download.googleapis.com/maven2/"
val onCi = System.getenv("CI") == "true"

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        if (onCi) maven(centralMirror)
        mavenCentral()
        google {
            content {
                includeGroupByRegex("androidx\\..*")
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google\\.android.*")
                includeGroup("com.google.testing.platform")
            }
        }
    }
}

rootProject.name = "zenconnect-android"

include(":sip", ":core", ":fakesip")

val localSdk = file("local.properties").takeIf { it.exists() }?.readLines()
    ?.any { it.trim().startsWith("sdk.dir=") } == true
if (System.getenv("ANDROID_HOME") != null || System.getenv("ANDROID_SDK_ROOT") != null || localSdk) {
    include(":app")
} else {
    logger.lifecycle("No Android SDK found: building the JVM modules only (:sip, :core, :fakesip)")
}
