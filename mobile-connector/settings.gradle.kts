pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        // libadb-android（ADB 配对/客户端）发布在 jitpack。
        maven { url = uri("https://jitpack.io") }
    }
}
rootProject.name = "blade-mobile-connector"
include(":app")
