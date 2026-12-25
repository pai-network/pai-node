plugins {
    alias(libs.plugins.android.library)
    `maven-publish`
}

group = "net.painetwork"
version = "0.1.0"

android {
    namespace = "net.painetwork.device"
    compileSdk = 36

    defaultConfig {
        // java.nio.file, which the file storage needs, came with Android 8.
        minSdk = 26
        testInstrumentationRunner = "net.painetwork.device.BenchRunner"
        consumerProguardFiles("consumer-rules.pro")
        // What the libraries it uses ask of an app themselves. Left out, the package would ask for the version it was compiled with.
        aarMetadata { minCompileSdk = 34 }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    sourceSets {
        getByName("main") { kotlin.directories.add("../src/main/kotlin") }
        // The same tests as on the JVM, on a device or an emulator.
        getByName("androidTest") {
            kotlin.directories.add("../src/test/kotlin")
            resources.directories.add("../src/test/resources")
        }
    }
    publishing { singleVariant("release") { withSourcesJar() } }
}

kotlin {
    explicitApi()
    // What the package asks of an app: the Kotlin that Android's Gradle plugin 9 brings by itself, or a newer one.
    coreLibrariesVersion = "2.2.0"
    compilerOptions {
        languageVersion = org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2
        apiVersion = org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_11
        allWarningsAsErrors = true
    }
}

dependencies {
    api(libs.coroutines)
    implementation(libs.okhttp)
    // As files, without what they ask for: lazysodium-android asks for a JNA that has no library for Android in it.
    implementation(variantOf(libs.lazysodium.android) { artifactType("aar") })
    implementation(variantOf(libs.jna) { artifactType("aar") })
    androidTestImplementation(libs.kotlin.test.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.junit)
}

publishing { publications.create<MavenPublication>("release") { afterEvaluate { from(components["release"]) } } }

publishing {
    publications.withType<MavenPublication> {
        pom {
            name = "PAI device SDK for Android"
            description = "Pairs an app with a person's PAI home node, and keeps its copy of their memories."
            url = "https://github.com/pai-network/pai-node"
            licenses {
                license {
                    name = "Apache-2.0"
                    url = "https://www.apache.org/licenses/LICENSE-2.0.txt"
                }
            }
        }
    }
}
