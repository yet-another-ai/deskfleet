// AGP 9 bundles the Kotlin Gradle Plugin. Do not declare a standalone
// kotlin-gradle-plugin classpath here — it duplicates the built-in plugin.
plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.google.services) apply false
}

extra["minSdkVersion"] = libs.versions.minSdk.get().toInt()
extra["compileSdkVersion"] = libs.versions.compileSdk.get().toInt()
extra["targetSdkVersion"] = libs.versions.targetSdk.get().toInt()
