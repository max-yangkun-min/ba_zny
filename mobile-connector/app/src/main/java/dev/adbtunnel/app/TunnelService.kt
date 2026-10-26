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
        private const val EXTRA_PORT = "port"

        fun start(
            ctx: Context,
            hubUrl: String,
            secret: String,
            serial: String,
            model: String,
            androidVersion: String,
            port: Int,
        ) {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString(EXTRA_HUB, hubUrl)
                .putString(EXTRA_SECRET, secret)
                .putString(EXTRA_SERIAL, serial)
                .putString(EXTRA_MODEL, model)
                .putString(EXTRA_ANDROID, androidVersion)
                .putInt(EXTRA_PORT, port)
                .putBoolean("enabled", true)
                .apply()

            val i = Intent(ctx, TunnelService::class.java).apply {
                putExtra(EXTRA_HUB, hubUrl)
                putExtra(EXTRA_SECRET, secret)
                putExtra(EXTRA_SERIAL, serial)
                putExtra(EXTRA_MODEL, model)
                putExtra(EXTRA_ANDROID, androidVersion)
                putExtra(EXTRA_PORT, port)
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
        val port = intent?.getIntExtra(EXTRA_PORT, 0)?.takeIf { it > 0 }
            ?: prefs.getInt(EXTRA_PORT, 5555)

        createChannel()
        startForeground(NOTIF_ID, buildNotification("连接中 · ${hostOf(hubUrl)}"))

        // A restart after the process was killed arrives with a null intent and
        // a fresh (not running) Go state, so this must always be attempted.
        if (mobile.Mobile.running()) {
            this@TunnelService.startWatching()
            return START_STICKY
        }
        try {
            mobile.Mobile.start(hubUrl, secret, serial, model, model, androidVersion, port.toLong())
        } catch (e: Exception) {
            // "already running" is benign; anything else means the tunnel is
            // down and the user needs to see it.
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
                val up = mobile.Mobile.connected()
                val text = if (up) "隧道已连接" else "正在重连…"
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
        super.onDestroy()
    }
}
