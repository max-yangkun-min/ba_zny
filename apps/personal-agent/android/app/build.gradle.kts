import java.net.URI
import groovy.json.JsonSlurper

plugins { id("com.android.application"); id("org.jetbrains.kotlin.android") }

val paUrl = providers.gradleProperty("paUrl").getOrElse("https://pa.preview.bladeai.com.cn")
val endpoint = URI(paUrl)
require(endpoint.scheme == "https" && endpoint.host != null && endpoint.rawUserInfo == null && endpoint.rawQuery == null && endpoint.rawFragment == null && endpoint.path.orEmpty().trim('/').isEmpty()) { "paUrl must be an HTTPS origin" }
val clientVersion = JsonSlurper().parse(file("../package.json")) as Map<*, *>
val signingPath = providers.gradleProperty("paKeystore").orNull

android {
    sourceSets.getByName("androidTest").java.srcDir("../../../../android/shared/src/androidTest/java")
    sourceSets.getByName("main").java.srcDir("../../../../android/shared/src/main/java")
    namespace = "cn.com.bladeai.personalagent"
    compileSdk = 35
    defaultConfig {
        applicationId = "cn.com.bladeai.personalagent"
        minSdk = 26
        targetSdk = 35
        versionCode = providers.gradleProperty("paVersionCode").getOrElse(clientVersion["versionCode"].toString()).toInt()
        versionName = providers.gradleProperty("paVersionName").getOrElse(clientVersion["version"].toString())
        require(versionCode!! > 0)
        buildConfigField("String", "PA_URL", "\"${endpoint.toASCIIString().trimEnd('/')}\"")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    signingConfigs {
        create("official") {
            if (signingPath != null) {
                storeFile = file(signingPath)
                storePassword = providers.gradleProperty("paStorePassword").get()
                keyAlias = providers.gradleProperty("paKeyAlias").get()
                keyPassword = providers.gradleProperty("paKeyPassword").get()
            }
        }
    }
    buildTypes {
        debug { applicationIdSuffix = ".debug"; versionNameSuffix = "-debug" }
        release { signingConfig = signingConfigs.getByName("official"); isMinifyEnabled = false }
    }
    buildFeatures { buildConfig = true }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    testOptions { unitTests.isReturnDefaultValues = true }
}
tasks.configureEach {
    if (name == "preReleaseBuild") doFirst { require(signingPath != null) { "Official release requires team signing properties; use assembleDebug for testing" } }
}
dependencies {
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test:core:1.6.1")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.3.0")
}
