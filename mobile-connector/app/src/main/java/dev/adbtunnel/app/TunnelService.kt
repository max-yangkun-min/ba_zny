package dev.adbtunnel.app

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import dev.adbtunnel.app.adb.AdbExecutor
import dev.adbtunnel.app.adb.CommandBridge
import dev.adbtunnel.app.daemon.DaemonBridge

/**
 * Foreground service that keeps the Go tunnel alive.
 *
 * The tunnel is a long-lived socket, so it must survive the activity being
 * backgrounded. Android kills plain background threads with the process; a
 * foreground service is the only supported way to keep it running.
 *
 * State lives in three places, and they disagree unless this class keeps them
 * in sync:
 *
 *   - the service process (is it running at all)
 *   - the Go tunnel loop (is the socket actually up)
 *   - the UI (what the user sees)
 *
 * Android may restart this service after killing the process (START_STICKY)
 * with a null intent, which wipes the Go state while the service stays alive.
 * onStartCommand therefore reloads the saved parameters and reconnects instead
 * of returning early.
 */
class TunnelService : android.app.Service() {

    companion object {
        private const val CHANNEL_ID = "tunnel"
        private const val NOTIF_ID = 1
        private const val PREFS = "tunnel"

        // "relay" kept as the storage key so an upgraded build keeps the value the
        // user already connected with; its content is now the hub URL.
        private const val EXTRA_HUB = "relay"
        private const val EXTRA_SECRET = "secret"
        private const val EXTRA_SERIAL = "serial"
        private const val EXTRA_MODEL = "model"
        private const val EXTRA_ANDROID = "android_version"

        fun start(
            ctx: Context,
            hubUrl: String,
            secret: String,
            serial: String,
            model: String,
            androidVersion: String,
        ) {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString(EXTRA_HUB, hubUrl)
                .putString(EXTRA_SECRET, secret)
                .putString(EXTRA_SERIAL, serial)
                .putString(EXTRA_MODEL, model)
                .putString(EXTRA_ANDROID, androidVersion)
                .putBoolean("enabled", true)
                .apply()

            val i = Intent(ctx, TunnelService::class.java).apply {
                putExtra(EXTRA_HUB, hubUrl)
                putExtra(EXTRA_SECRET, secret)
                putExtra(EXTRA_SERIAL, serial)
                putExtra(EXTRA_MODEL, model)
                putExtra(EXTRA_ANDROID, androidVersion)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i)
            } else {
                ctx.startService(i)
            }
        }

        fun stop(ctx: Context) {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putBoolean("enabled", false)
                .apply()
            ctx.stopService(Intent(ctx, TunnelService::class.java))
        }

        /** Whether the user asked for the tunnel to be up. */
        fun isEnabled(ctx: Context): Boolean =
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getBoolean("enabled", false)

        /**
         * Whether the service process is currently alive.
         *
         * This is the authoritative answer to "is the tunnel running": the Go
         * in-memory flag resets whenever Android recreates the process, so it
         * cannot be trusted from the UI.
         */
        fun isRunning(ctx: Context): Boolean {
            val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                ?: return false
            @Suppress("DEPRECATION")
            return am.getRunningServices(Int.MAX_VALUE).any {
                it.service.className == TunnelService::class.java.name
            }
        }
    }

    private val handler = Handler(Looper.getMainLooper())
    private var ticker: Runnable? = null
    private var lastNotified = ""

    /** 命令执行器：进程级单例，启动隧道前注入 Go 侧。 */
    private var adbExecutor: AdbExecutor? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
        val hubUrl = intent?.getStringExtra(EXTRA_HUB)
            ?: prefs.getString(EXTRA_HUB, null)
            ?: return stopAndNotSticky()
        val secret = intent?.getStringExtra(EXTRA_SECRET)
            ?: prefs.getString(EXTRA_SECRET, "")
            ?: ""
        val serial = intent?.getStringExtra(EXTRA_SERIAL)
            ?: prefs.getString(EXTRA_SERIAL, null)
            ?: DeviceIdentity.serial()
        val model = intent?.getStringExtra(EXTRA_MODEL)
            ?: prefs.getString(EXTRA_MODEL, Build.MODEL)
            ?: Build.MODEL
        val androidVersion = intent?.getStringExtra(EXTRA_ANDROID)
            ?: prefs.getString(EXTRA_ANDROID, Build.VERSION.RELEASE)
            ?: Build.VERSION.RELEASE

        createChannel()
        startForeground(NOTIF_ID, buildNotification("连接中 · ${hostOf(hubUrl)}"))
        try {
            // 手机 = daemon 节点：注入执行器（命令走 PRoot，文件走 rootfs），连 /ws/daemon。
            // 不再走 remote-adb 的 adb/无线调试通道。
            mobile.Mobile.setDaemonExecutor(DaemonBridge(applicationContext))
            val daemonBackend = daemonOriginOf(hubUrl)
            if (daemonBackend != null) {
                mobile.Mobile.startDaemon(daemonBackend, secret, serial, model ?: Build.MODEL)
            }
        } catch (e: Exception) {
            // 服务重启/重复启动时 daemon 已在跑（重连循环活跃），StartDaemon 会抛
            // "already running"——那是良性状态，不是错误，不能走到 stopSelf 把健康
            // 的 daemon 一并停掉。只有真正的启动失败才停服务。
            if (e.message?.contains("already running") == true) {
                this@TunnelService.startWatching()
                return START_STICKY
            }
            notify("启动失败: ${e.message}")
            stopSelf()
            return START_NOT_STICKY
        }

        this@TunnelService.startWatching()
        return START_STICKY
    }

    private fun stopAndNotSticky(): Int {
        stopSelf()
        return START_NOT_STICKY
    }

    /**
     * Mirrors the Go tunnel state into the notification.
     *
     * The service can outlive the tunnel loop, so "service running" alone would
     * show a green light while every adb connection fails.
     */
    private fun startWatching() {
        if (ticker != null) return
        val r = object : Runnable {
            override fun run() {
                val up = mobile.Mobile.daemonConnected()
                val text = if (up) "已连接" else "正在重连…"
                if (text != lastNotified) {
                    lastNotified = text
                    notify(text)
                }
                handler.postDelayed(this, 1000)
            }
        }
        ticker = r
        handler.post(r)
    }

    /** 通知里只显示主机名：完整 URL 一眼看不出是哪个服务器。 */
    private fun hostOf(url: String): String = url
        .removePrefix("wss://")
        .removePrefix("ws://")
        .substringBefore("/")

    /** 把隧道 hub URL（.../api/mobile/hub）归一成 daemon 的 backend origin（scheme://host）。 */
    private fun daemonOriginOf(url: String): String? {
        val t = url.trim().trimEnd('/')
        if (t.isEmpty()) return null
        val schemeEnd = t.indexOf("://")
        if (schemeEnd < 0) return null
        val scheme = when {
            t.startsWith("https://") -> "wss"
            t.startsWith("http://") -> "ws"
            t.startsWith("wss://") -> "wss"
            t.startsWith("ws://") -> "ws"
            else -> return null
        }
        val rest = t.substring(schemeEnd + 3)
        val host = rest.substringBefore('/')
        return "$scheme://$host"
    }

    private fun notify(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIF_ID, buildNotification(text))
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setOngoing(true)
            .setContentIntent(open)
            .build()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, getString(R.string.app_name), NotificationManager.IMPORTANCE_LOW),
        )
    }

    // No binding: the service is started, not bound. Returning null is the
    // contract for started-only services.
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        ticker?.let { handler.removeCallbacks(it) }
        ticker = null
        mobile.Mobile.stop()
        mobile.Mobile.stopDaemon()
        super.onDestroy()
    }
}
