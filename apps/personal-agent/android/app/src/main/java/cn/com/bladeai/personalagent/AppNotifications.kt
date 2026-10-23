package cn.com.bladeai.personalagent

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.webkit.CookieManager
import java.util.concurrent.ExecutorService

/** Visible-app delivery. Background push must use a separately configured device provider. */
class AppNotifications(private val activity: MainActivity, private val io: ExecutorService, private val handler: Handler) {
    private val manager = activity.getSystemService(NotificationManager::class.java)
    private val preferences = activity.getSharedPreferences("notifications", 0)
    private var active = false
    private var inFlight = false
    private var generation = 0
    private var session: String? = null
    private var owner: String? = null
    private var cursor: Long? = null
    val enabled: Boolean get() = preferences.getBoolean("enabled", false)
    init { manager.createNotificationChannel(NotificationChannel(CHANNEL, "助手消息", NotificationManager.IMPORTANCE_DEFAULT)) }

    fun setEnabled(value: Boolean) {
        preferences.edit().putBoolean("enabled", value).apply()
        reset()
        if (value && active) schedule(0)
    }
    fun hasPermission(): Boolean = manager.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33 || activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
    fun start() { active = true; schedule(0) }
    fun stop() { active = false; generation++; handler.removeCallbacks(poll) }
    fun reset() { generation++; session = null; owner = null; cursor = null; manager.cancelAll() }
    private fun currentSession() = CookieManager.getInstance().getCookie(BuildConfig.PA_URL)?.split(';')?.map { it.trim() }?.find { it.startsWith("pa_session=") }
    private fun schedule(delay: Long) { handler.removeCallbacks(poll); if (active) handler.postDelayed(poll, delay) }
    private data class Batch(val owner: String, val cursor: Long, val messages: List<Pair<String, String>>)
    private val poll = object : Runnable {
        override fun run() {
            if (!active || inFlight) return
            if (!enabled || !hasPermission()) { schedule(15000); return }
            val cookie = currentSession()
            if (cookie != session) { reset(); session = cookie }
            if (cookie == null) { schedule(15000); return }
            val version = generation
            val after = cursor?.let { "?after=$it" }.orEmpty()
            inFlight = true
            io.execute {
                val result = runCatching {
                    val response = PaHttp.get("/api/android/messages$after", cookie)
                    val messages = response.getJSONArray("messages")
                    Batch(response.getString("owner"), response.getLong("cursor"), (0 until messages.length()).map { index ->
                        val message = messages.getJSONObject(index)
                        message.getString("id") to message.getString("content")
                    })
                }
                handler.post {
                    inFlight = false
                    if (!active) return@post
                    if (generation != version || cookie != currentSession()) { schedule(0); return@post }
                    result.onSuccess { response ->
                        // A new authenticated identity always starts with a fresh baseline.
                        if (owner != null && owner != response.owner) { reset(); session = cookie }
                        else {
                            if (owner != null) response.messages.lastOrNull()?.let { (_, content) ->
                                show(if (response.messages.size > 1) "助手发来了 ${response.messages.size} 条消息：$content" else content)
                            }
                            owner = response.owner; cursor = response.cursor
                        }
                    }.onFailure { if (it is HttpError && it.status == 401) reset() }
                    schedule(15000)
                }
            }
        }
    }
    @android.annotation.SuppressLint("MissingPermission") // hasPermission checks both OS and app notification permission.
    private fun show(content: String) {
        if (!hasPermission()) return
        val open = Intent(activity, MainActivity::class.java).apply { flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP }
        val pending = PendingIntent.getActivity(activity, 0, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val public = Notification.Builder(activity, CHANNEL).setSmallIcon(R.drawable.ic_notification).setContentTitle("个人助手").setContentText("你有一条新消息").build()
        val notification = Notification.Builder(activity, CHANNEL).setSmallIcon(R.drawable.ic_notification).setContentTitle("个人助手")
            .setContentText(content).setStyle(Notification.BigTextStyle().bigText(content)).setContentIntent(pending)
            .setAutoCancel(true).setOnlyAlertOnce(true).setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(public).build()
        manager.notify(CHANNEL, 0, notification)
    }
    companion object { private const val CHANNEL = "assistant-messages" }
}
