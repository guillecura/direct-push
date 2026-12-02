// The Android client of direct-push (clients/android): this phone's FCM token for a direct-push server (or any
// backend), Android 13's notification permission, channels, and the pushes that arrive while the app is open, shown
// the way the system shows the others. The token can only come from Google Play services, so this is the one place
// that needs a Firebase library (firebase-messaging); the server sends without any. Published from the repository's
// tags through JitPack (jitpack.yml at the root): com.github.guillecura:direct-push:<tag>.
plugins {
    id("com.android.library") version "9.4.1"
    // AGP 9 compiles Kotlin itself; this only pins the Kotlin Gradle plugin it compiles with (as the apps' root builds).
    kotlin("jvm") version "2.4.21" apply false
    `maven-publish`
}

android {
    namespace = "io.directpush"
    compileSdk = 35
    defaultConfig {
        minSdk = 24
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    testOptions {
        // The tests cover the parts that never touch Android: a stray framework call answers a default, not "Stub!".
        unitTests.isReturnDefaultValues = true
    }
    publishing {
        singleVariant("release") {
            withSourcesJar()
        }
    }
}

kotlin {
    jvmToolchain(17)
    // Compiled with Kotlin 2.4, but readable by apps on Kotlin 2.1 and later: a compiler reads metadata at most one
    // version ahead, so it is written as 2.2's, with 2.2's standard library (kotlinx-coroutines needs that one anyway).
    coreLibrariesVersion = "2.2.20"
    compilerOptions {
        apiVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2)
        languageVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2)
    }
}

dependencies {
    // Part of the API: DirectPushService is a FirebaseMessagingService, and apps may call FirebaseMessaging themselves.
    api(platform("com.google.firebase:firebase-bom:33.7.0"))
    api("com.google.firebase:firebase-messaging")
    // Part of the API too: PermissionRequester registers Android 13's prompt on a ComponentActivity, and a
    // DirectPushService subclass decorates a NotificationCompat.Builder.
    api("androidx.activity:activity:1.9.3")
    api("androidx.core:core:1.13.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    // Task.await(): FCM's token is a Play services Task.
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.11.0")
    testImplementation("junit:junit:4.13.2")
    // org.json is Android's own, but the JVM tests only see android.jar's stubs of it: the real one parses a device list.
    testImplementation("org.json:json:20240303")
}

// No version here: it is the project's, from gradle.properties or JitPack's -Pversion=<tag>.
publishing {
    publications {
        register<MavenPublication>("release") {
            groupId = "com.github.guillecura"
            artifactId = "direct-push"
            afterEvaluate { from(components["release"]) }
            pom {
                name.set("direct-push")
                description.set("The Android client of direct-push: the FCM token, the notification permission, channels and foreground pushes.")
                url.set("https://github.com/guillecura/direct-push")
                licenses {
                    license {
                        name.set("MIT")
                        url.set("https://opensource.org/licenses/MIT")
                    }
                }
            }
        }
    }
}
