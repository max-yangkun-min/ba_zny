package dev.adbtunnel.app.adb

import android.content.Context
import android.util.Log
import dev.adbtunnel.app.proot.ProotRunner
import mobile.CommandHandler
import org.json.JSONObject

/**
 * Go 命令分发器 ↔ Kotlin 执行器的桥。
 *
 * Go 侧收到命令流后回调 [CommandHandler.execute]；这一层按 op 分流：
 *  - shell：优先走 PRoot（零权限的 Linux 命令），失败再回头看是否回退 adbd。
 *  - 其余：走 [AdbExecutor]（真 adb / Shizuku，阶段 2）。
 */
class CommandBridge(context: Context, executor: AdbExecutor) : CommandHandler {
    private val executor = executor
    private val proot = ProotRunner(context.applicationContext)

    override fun execute(op: String, serial: String, argJSON: String): String {
        Log.i(TAG, "execute op=$op serial=$serial args=$argJSON")
        return when (op) {
            "shell" -> executeShell(argJSON)
            else -> executor.execute(op, serial, argJSON)
        }
    }

    /** shell 命令优先走 PRoot：简单 Linux 命令零权限执行，无需配对/无线调试。 */
    private fun executeShell(argJSON: String): String {
        val args = runCatching { JSONObject(argJSON) }.getOrNull()
        val argv = args?.optJSONArray("argv")
        if (argv == null || argv.length() == 0) {
            return jsonError("invalid_arguments", "remote-mobile: error: shell requires a command")
        }
        val cmd = (0 until argv.length()).joinToString(" ") { argv.optString(it) }
        if (cmd.isBlank()) {
            return jsonError("invalid_arguments", "remote-mobile: error: shell requires a command")
        }

        val r = proot.exec(cmd)
        if (r.error != null) {
            return jsonError("exec_failed", "remote-mobile: error: ${r.error}")
        }
        return JSONObject()
            .put("ok", true)
            .put("stdout", r.stdout)
            .put("stderr", r.stderr)
            .put("exit_code", r.exitCode)
            .toString()
    }

    private fun jsonError(code: String, reason: String) = JSONObject()
        .put("ok", false)
        .put("error", code)
        .put("stderr", reason)
        .put("exit_code", 1)
        .toString()

    companion object {
        private const val TAG = "CommandBridge"
    }
}
