package dev.adbtunnel.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import dev.adbtunnel.app.adb.AdbExecutor

/**
 * LADB 式配对助手（对标 dsh-Go AdbPairingNotification）：一条悬浮通知携带 RemoteInput 文本框，
 * 用户停留在系统「无线调试」页看配对码的同时，直接下拉通知输码，不必切回本 App——
 * 切应用是配对码失效的常见原因（码是临时的，一离开设置页就过期）。
 *
 * 通知上另有一个「去开启无线调试」按钮，点它跳转系统设置页刷出配对码。
 * 用 framework android.app API（minSdk 26），不引额外 support 依赖。
 */
object AdbPairingNotification {
    const val CHANNEL_ID = "adb_pairing"
    const val NOTIFICATION_ID = 0x05D4
    const val CODE_KEY = "pairing_code"
    private const val ACTION_SUBMIT = "dev.adbtunnel.app.PHONE_ADB_PAIR_CODE"
    private const val ACTION_OPEN = "dev.adbtunnel.app.PHONE_ADB_OPEN_SETTINGS"

    fun show(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "无线调试配对", NotificationManager.IMPORTANCE_HIGH)
        )

        val remoteInput = RemoteInput.Builder(CODE_KEY).setLabel("6 位配对码").build()
        val submit = Intent(ACTION_SUBMIT).setPackage(context.packageName)
        val submitPending = PendingIntent.getBroadcast(
            context, 0, submit, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        )
        val inputAction = Notification.Action.Builder(android.R.drawable.ic_menu_edit, "输入配对码", submitPending)
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(false)
            .build()

        val open = Intent(ACTION_OPEN).setPackage(context.packageName)
        val openPending = PendingIntent.getBroadcast(
            context, 1, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        )
        val openAction = Notification.Action.Builder(android.R.drawable.ic_menu_preferences, "去开启无线调试", openPending)
            .build()

        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("无线调试配对")
            .setContentText("在手机上找到 6 位配对码，下拉输入")
            .setOngoing(true)
            .addAction(inputAction)
            .addAction(openAction)
            .build()
        manager.notify(NOTIFICATION_ID, notification)
    }

    fun dismiss(context: Context) {
        context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
    }

    /** 展示配对结果，并附一个「回到 App」点击。 */
    private fun showResult(context: Context, ok: Boolean, error: String? = null) {
        val text = if (ok) "配对成功，正在连接…" else ("配对失败：" + (error ?: "未知原因"))
        val open = PendingIntent.getActivity(
            context, NOTIFICATION_ID,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        context.getSystemService(NotificationManager::class.java).notify(
            NOTIFICATION_ID,
            Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("无线调试配对")
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(open)
                .setOnlyAlertOnce(true)
                .setAutoCancel(true)
                .build(),
        )
    }

    /** 从通知的 RemoteInput 里取用户输入的码。 */
    fun codeFrom(intent: Intent): String? =
        RemoteInput.getResultsFromIntent(intent)?.getCharSequence(CODE_KEY)?.toString()?.trim()

    /** 注册在 Manifest；收到配对码则后台配对，成功后从偏好恢复并启动隧道。 */
    class Receiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                ACTION_OPEN -> {
                    // 跳转系统「无线调试 / 开发者选项」设置页，让用户开调试、刷出配对码。
                    openWirelessDebugging(context)
                }
                ACTION_SUBMIT -> {
                    val code = codeFrom(intent) ?: return
                    Log.i("AdbPairing", "notification: received code")
                    // 配对要开 socket，不能在主线程（NetworkOnMainThreadException）。
                    Thread {
                        val executor = AdbExecutor.getInstance(context)
                        executor.startDiscovery()
                        // 给 mDNS 一点时间发现配对端口。
                        Thread.sleep(1500)
                        val error = executor.pair(code)
                        if (error == null) {
                            showResult(context, ok = true)
                            startTunnelFromPrefs(context)
                        } else {
                            showResult(context, ok = false, error = error)
                        }
                    }.start()
                }
            }
        }

        private fun openWirelessDebugging(context: Context) {
            val direct = runCatching {
                context.startActivity(
                    Intent("android.settings.ADB_WIRELESS_SETTINGS")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
                true
            }.getOrDefault(false)
            if (direct) return
            runCatching {
                context.startActivity(
                    Intent(android.provider.Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }
        }

        /** 配对成功后，从偏好读上次填写的服务器/密钥，直接启动隧道。 */
        private fun startTunnelFromPrefs(context: Context) {
            val prefs = context.getSharedPreferences("tunnel", Context.MODE_PRIVATE)
            val hubUrl = prefs.getString("relay", null) ?: return
            val secret = prefs.getString("secret", "") ?: ""
            TunnelService.start(
                context,
                hubUrl,
                secret,
                DeviceIdentity.serial(),
                Build.MODEL,
                Build.VERSION.RELEASE,
            )
        }
    }
}
