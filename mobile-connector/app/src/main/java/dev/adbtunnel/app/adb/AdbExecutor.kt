package dev.adbtunnel.app.adb

import android.content.Context
import android.os.Build
import android.util.Log
import io.github.muntashirakon.adb.AbsAdbConnectionManager
import io.github.muntashirakon.adb.android.AdbMdns
import java.security.PrivateKey
import java.security.cert.Certificate
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * 真 adb 执行通道（libadb-android）。手机 App 作为 adb 客户端，通过 mDNS 自动发现
 * 无线调试的配对/连接端口，完成 TLS 配对后连本机 adbd，把沙盒 remote-adb 的操作意图
 * 翻译成标准 adb 调用执行。
 *
 * 端口不再由用户手填：mDNS 监听系统广播的 `_adb-tls-pairing` / `_adb-tls-connect`，
 * 自动拿到配对端口与连接端口。实现参照 dsh-Go 的 AdbStarter。
 */
class AdbExecutor(private val context: Context, private val keys: AdbKeyStore) {
    private val manager = object : AbsAdbConnectionManager() {
        init {
            setApi(Build.VERSION.SDK_INT)
            setTimeout(8, TimeUnit.SECONDS)
        }
        override fun getPrivateKey(): PrivateKey = keys.privateKey()
        override fun getCertificate(): Certificate = keys.certificate()
        override fun getDeviceName(): String = "blade-mobile-connector"
    }

    private val guard = Any()

    @Volatile private var pairingMdns: AdbMdns? = null
    @Volatile private var connectMdns: AdbMdns? = null
    @Volatile private var pairPort: Int? = null
    @Volatile private var connectPort: Int? = null

    fun execute(op: String, serial: String, argJSON: String): String {
        return when (op) {
            "shell" -> executeShell(argJSON)
            else -> jsonError("not_supported", "remote-adb: error: command '$op' not supported")
        }
    }

    private fun executeShell(argJSON: String): String {
        val args = runCatching { JSONObject(argJSON) }.getOrNull()
        val argv = args?.optJSONArray("argv")
        if (argv == null || argv.length() == 0) {
            return jsonError("invalid_arguments", "remote-adb: error: shell requires a command")
        }
        val cmd = (0 until argv.length()).joinToString(" ") {
            argv.optString(it)
        }
        if (cmd.isBlank()) {
            return jsonError("invalid_arguments", "remote-adb: error: shell requires a command")
        }

        return try {
            synchronized(guard) {
                ensureConnected()
                val stream = manager.openStream("shell:$cmd")
                val stdout = stream.openInputStream().bufferedReader().use { it.readText() }
                jsonOk(stdout)
            }
        } catch (e: Exception) {
            Log.w(TAG, "shell failed", e)
            jsonError("exec_failed", "remote-adb: error: ${e.message}")
        }
    }

    /** 开始 mDNS 发现配对/连接端口。返回是否已启动。 */
    fun startDiscovery() {
        stopDiscovery()
        pairPort = null
        connectPort = null
        runCatching {
            pairingMdns = AdbMdns(context, AdbMdns.SERVICE_TYPE_TLS_PAIRING) { _, port ->
                pairPort = port
                Log.i(TAG, "pairing port discovered: $port")
            }.also { it.start() }
        }
        runCatching {
            connectMdns = AdbMdns(context, AdbMdns.SERVICE_TYPE_TLS_CONNECT) { _, port ->
                connectPort = port
                Log.i(TAG, "connect port discovered: $port")
            }.also { it.start() }
        }
    }

    /** 用 6 位配对码完成 TLS 配对。返回 null 成功，否则错误信息。 */
    fun pair(code: String): String? {
        if (!code.matches(Regex("\\d{6}"))) return "配对码须为 6 位数字"
        val port = pairPort ?: return "尚未发现配对端口，请确认已开启无线调试"
        if (port !in 1..65535) return "配对端口无效"
        return try {
            val ok = manager.pair("127.0.0.1", port, code)
            if (ok) null else "配对失败，请核对配对码"
        } catch (e: Exception) {
            Log.w(TAG, "pair failed", e)
            "配对失败：${e.javaClass.simpleName}"
        }
    }

    /** 是否已配对并可直接连接（有密钥且发现到连接端口）。 */
    fun hasConnectTarget(): Boolean = connectPort != null

    /** 是否发现到配对端口（说明无线调试已开启，可发起配对）。 */
    fun hasPairTarget(): Boolean = pairPort != null

    /** 尝试用发现的连接端口连 adbd；成功（TLS 通过，说明已配对）返回 true。 */
    fun tryConnect(): Boolean {
        if (manager.isConnected) return true
        val port = connectPort
        if (port == null || port !in 1..65535) return false
        return try {
            synchronized(guard) {
                manager.connect("127.0.0.1", port)
                manager.isConnected
            }
        } catch (e: Exception) {
            Log.w(TAG, "tryConnect failed", e)
            false
        }
    }

    /** 连接本机 adbd，用 mDNS 发现的连接端口（不再硬编码 5555）。 */
    private fun ensureConnected() {
        if (manager.isConnected) return
        val port = connectPort
        if (port != null && port in 1..65535) {
            manager.connect("127.0.0.1", port)
        } else {
            // 回退：读 getprop 探测的端口（某些 ROM 不广播 mDNS）。仍失败则报错。
            val fallback = detectAdbPort()
            manager.connect("127.0.0.1", fallback)
        }
        if (!manager.isConnected) {
            throw IllegalStateException("adb connect failed（未配对或无线调试未开启）")
        }
    }

    private fun detectAdbPort(): Int {
        val port = runCatching {
            ProcessBuilder("getprop", "service.adb.tcp.port")
                .redirectErrorStream(true).start().inputStream.bufferedReader().readText().trim()
        }.getOrNull()
        return port?.takeIf { it.isNotEmpty() && it != "0" }?.toIntOrNull() ?: 5555
    }

    private fun stopDiscovery() {
        runCatching { pairingMdns?.stop() }
        runCatching { connectMdns?.stop() }
        pairingMdns = null
        connectMdns = null
    }

    fun close() {
        stopDiscovery()
        runCatching { manager.disconnect() }
    }

    private fun jsonOk(stdout: String) = JSONObject()
        .put("ok", true)
        .put("stdout", stdout)
        .put("stderr", "")
        .put("exit_code", 0)
        .toString()

    private fun jsonError(code: String, reason: String) = JSONObject()
        .put("ok", false)
        .put("error", code)
        .put("stderr", reason)
        .put("exit_code", 1)
        .toString()

    companion object {
        private const val TAG = "AdbExecutor"

        @Volatile private var instance: AdbExecutor? = null

        /** 进程级单例：UI（配对）与 service（命令执行）共享同一个 adb 客户端。 */
        fun getInstance(context: Context): AdbExecutor =
            instance ?: synchronized(this) {
                instance ?: AdbExecutor(context.applicationContext, AdbKeyStore(context.applicationContext)).also { instance = it }
            }
    }
}
