plugins {
    id("com.android.application") version "8.7.2"
    id("org.jetbrains.kotlin.android") version "2.0.21"
}

// Per-channel defaults. A channel is selected with -Pchannel=<name>, e.g.
//   gradle assembleRelease -Pchannel=customerA
// Values land in BuildConfig and are read by MainActivity when a field has no
// user-saved value yet.
//
// Note: DEFAULT_SECRET is compiled into the APK and can be extracted by anyone
// who has the file. It is only kept for prefilling an on-premise relay; the
// product path pairs with a one-time code instead (see the settings page).
// "relay" is the backend origin the app dials. The app appends
// /api/mobile/hub itself, so only scheme + host (+ port) belongs here.
val channels = mapOf(
    "internal" to mapOf(
        "relay" to "http://192.168.120.159:8020",
        "secret" to "",
        "lockFields" to "false",
    ),
    "customerA" to mapOf(
        "relay" to "https://blade.example.com",
        "secret" to "",
        "lockFields" to "false",
    ),
)
val selectedChannel: String = (project.findProperty("channel") as String?) ?: "internal"
val channelConfig: Map<String, String> = channels[selectedChannel]
    ?: error("unknown channel '$selectedChannel', known: ${channels.keys}")

android {
    namespace = "dev.adbtunnel.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.adbtunnel.app"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1"

        buildConfigField("String", "CHANNEL", "\"$selectedChannel\"")
        buildConfigField("String", "DEFAULT_RELAY", "\"${channelConfig["relay"]}\"")
        buildConfigField("String", "DEFAULT_SECRET", "\"${channelConfig["secret"]}\"")
        // When true the server address and secret fields are read-only, so a
        // distributed build cannot be pointed at a different relay.
        buildConfigField("boolean", "LOCK_FIELDS", channelConfig["lockFields"]!!)
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    packaging {
        // proot 的 .so 必须解压到 nativeLibraryDir 才能真正作为可执行 elf 跑；
        // 默认的 APK 内打包（extractNativeLibs=false）会让 libproot.so 以载体形式存在，无法直接 exec。
        jniLibs {
            useLegacyPackaging = true
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
}

dependencies {
    implementation(files("libs/tunnel.aar"))
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core-ktx:1.13.1")
    // Material is kept for the theme; the two-page shell (TabLayout +
    // ViewPager2) and the LAN mirror dependencies (libwebrtc, NanoHTTPD) are gone
    // with the mirror tab: screen preview is produced in the sandbox over the
    // tunnel, so this app has one job and no local media stack. That also drops
    // the ~60MB org.webrtc payload from the APK.
    implementation("com.google.android.material:material:1.12.0")
    // 扫码填写接入密钥。自己写 CameraX + ZXing 预览要处理对焦、旋转、光线，
    // 而扫码是"失败一次用户就再也不用了"的功能——用 Google 的本地识别换这 3MB。
    implementation("androidx.camera:camera-camera2:1.3.4")
    implementation("androidx.camera:camera-lifecycle:1.3.4")
    implementation("androidx.camera:camera-view:1.3.4")
    implementation("com.google.mlkit:barcode-scanning:17.2.0")

    // remote-adb：ADB 配对与客户端（真 adb 执行通道）。与 dsh-Go 同一套依赖。
    implementation("com.github.MuntashirAkon:libadb-android:3.1.1") // Apache-2.0 选项；拉入 spake2-android (LGPL-3.0)
    implementation("org.conscrypt:conscrypt-android:2.8.0")         // Apache-2.0：libadb TLS/配对
    implementation("org.bouncycastle:bcpkix-jdk15to18:1.81")         // MIT：自签名 adb 客户端证书

    // rootfs tar.gz 解压（ProotInstaller）。
    implementation("org.apache.commons:commons-compress:1.26.2")
}
