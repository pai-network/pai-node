pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "pai-device-kotlin"

// The same sources (src/main/kotlin) make two packages: one for the JVM, one for Android.
include(":pai-device")
project(":pai-device").projectDir = file("jvm")

// Building the Android package needs the Android SDK. Without one the JVM package is still built and tested.
fun sdkIn(folder: File): String? = folder.resolve("local.properties").takeIf { it.exists() }
    ?.let { file -> java.util.Properties().apply { file.inputStream().use { load(it) } }.getProperty("sdk.dir") }
val ownSdk = sdkIn(rootDir) ?: listOf("ANDROID_HOME", "ANDROID_SDK_ROOT").firstNotNullOfOrNull { name -> System.getenv(name)?.takeIf { it.isNotEmpty() } }
// An app that includes this build usually names its SDK in its own local.properties only. The Android plugin looks
// for that file in each build by itself, so this one gets a copy of the line, as Android Studio would write it.
val sdk = ownSdk ?: gradle.parent?.let { app -> generateSequence(app.startParameter.currentDir) { it.parentFile }.firstNotNullOfOrNull(::sdkIn) }?.also { found ->
    val own = file("local.properties")
    if (!own.exists()) own.outputStream().use { out -> java.util.Properties().apply { setProperty("sdk.dir", found) }.store(out, "Written by settings.gradle.kts, from the app that includes this build. Not for version control.") }
}
if (sdk != null) {
    include(":pai-device-android")
    project(":pai-device-android").projectDir = file("android")
} else {
    logger.lifecycle("No Android SDK (ANDROID_HOME, or sdk.dir in local.properties): only the JVM package is built.")
}
