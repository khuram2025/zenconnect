// A small SIP registrar + proxy over WebSocket (on OkHttp's MockWebServer) for tests: digest auth
// like Kamailio (401 on REGISTER, 407 on INVITE), Record-Route, and routing between registered
// clients. Used by the JVM tests and by the app's instrumented tests on the emulator.
plugins {
    id("org.jetbrains.kotlin.jvm")
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

dependencies {
    api(libs.mockwebserver)
    api(libs.okhttp)
}
