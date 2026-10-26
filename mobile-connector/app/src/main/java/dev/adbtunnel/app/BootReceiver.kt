package dev.adbtunnel.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Restarts the tunnel after a reboot when the user had left it enabled.
 *
 * "Enabled" is a user intent persisted in SharedPreferences, not the Go state,
 * because the Go state does not survive a reboot. Without this the user would
 * have to reopen the app after every restart and the tunnel would silently
 * stay down.
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        if (!TunnelService.isEnabled(ctx)) return

        val prefs = ctx.getSharedPreferences("tunnel", Context.MODE_PRIVATE)
        // A null address means the user never filled the form, so there is
        // nothing to restore.
        val hubUrl = prefs.getString("relay", null) ?: return
        val secret = prefs.getString("secret", "") ?: ""
        val port = prefs.getInt("port", 5555)

        TunnelService.start(
            ctx,
            hubUrl,
            secret,
            DeviceIdentity.serial(),
            android.os.Build.MODEL,
            android.os.Build.VERSION.RELEASE,
            port,
        )
    }
}
