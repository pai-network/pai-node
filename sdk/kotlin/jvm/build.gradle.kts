plugins {
    alias(libs.plugins.kotlin.jvm)
    `java-library`
    `maven-publish`
}

group = "net.painetwork"
version = "0.1.0"

kotlin {
    explicitApi()
    // What the package asks of an app: the Kotlin that Android's Gradle plugin 9 brings by itself, or a newer one.
    coreLibrariesVersion = "2.2.0"
    compilerOptions {
        languageVersion = org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2
        apiVersion = org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_11
        // Compiling on a newer Java must not let in a call that Java 11 does not have.
        freeCompilerArgs.add("-Xjdk-release=11")
        allWarningsAsErrors = true
    }
    sourceSets {
        main { kotlin.srcDir("../src/main/kotlin") }
        test {
            kotlin.srcDir("../src/test/kotlin")
            resources.srcDir("../src/test/resources")
        }
    }
}
java {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
    withSourcesJar()
}

dependencies {
    api(libs.coroutines)
    implementation(libs.okhttp)
    implementation(libs.lazysodium.java)
    implementation(libs.jna)
    testImplementation(libs.kotlin.test.junit)
}

publishing { publications.create<MavenPublication>("maven") { from(components["java"]) } }

publishing {
    publications.withType<MavenPublication> {
        pom {
            name = "PAI device SDK for Kotlin (JVM)"
            description = "Pairs a product with a person's PAI home node, and keeps its copy of their memories."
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

tasks.test {
    // The interoperability tests run against the node built at the repository root, which Gradle does not know about.
    outputs.upToDateWhen { false }
    systemProperty("pai.repository", rootDir.resolve("../..").canonicalPath)
    // A second process of the storage test uses the same classes.
    systemProperty("pai.classpath", sourceSets.test.get().runtimeClasspath.asPath)
    maxParallelForks = 3
    testLogging {
        events("failed", "skipped")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}
