package dev.adbtunnel.app.daemon

import android.content.Context
import android.util.Log
import dev.adbtunnel.app.proot.ProotRunner
import dev.adbtunnel.app.proot.RootfsInstaller
import mobile.DaemonExecutor
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import android.util.Base64

/**
 * 手机 daemon 执行器：实现 Go 侧 [DaemonExecutor] 接口，把 daemonrpc 请求落地。
 *
 * - execute_command → PRoot 执行（简单 Linux 命令零权限）。
 * - read_file / write_file / list_dir / path_info → 直接文件 IO（proot rootfs 路径），
 *   不必为每次文件操作起一个 proot 进程。
 *
 * 路径映射：daemonrpc 的 path 是沙盒视角路径，这里相对 proot rootfs 解析；绝对路径
 * （如 /workspace/xxx）拼到 rootfs 目录下。
 */
class DaemonBridge(context: Context) : DaemonExecutor {
    private val appContext = context.applicationContext
    private val proot = ProotRunner(appContext)
    private val rootfs: File by lazy { RootfsInstaller.rootfsDir(appContext) }

    override fun execute(method: String, paramsJSON: String): String {
        Log.i(TAG, "daemon execute method=$method params=$paramsJSON")
        return try {
            when (method) {
                "execute_command" -> executeCommand(paramsJSON)
                "read_file" -> readFile(paramsJSON)
                "write_file" -> writeFile(paramsJSON)
                "list_dir" -> listDir(paramsJSON)
                "path_info" -> pathInfo(paramsJSON)
                "prepare_execution" -> prepareExecution(paramsJSON)
                "cancel_execution" -> cancelExecution(paramsJSON)
                else -> jsonError("unknown_method", "unknown method: $method")
            }
        } catch (e: Exception) {
            Log.w(TAG, "execute $method failed", e)
            jsonError("internal", e.message ?: e.javaClass.simpleName)
        }
    }

    // ---- 执行生命周期（对齐电脑 daemon 的 prepare/cancel） ----

    /** 方案 A 每次 exec 起新 proot 进程，没有长驻执行，prepare 直接确认就绪。 */
    private fun prepareExecution(paramsJSON: String): String {
        val p = JSONObject(paramsJSON)
        val id = p.optString("execution_id", "").trim()
        if (id.isEmpty()) {
            return jsonError("bad_params", "execution_id is required")
        }
        return JSONObject()
            .put("ok", true)
            .put("result", JSONObject().put("prepared", true))
            .toString()
    }

    /** 方案 A 无长驻执行可取消，统一回 cancelled=false（不报错，避免破坏调用方）。 */
    private fun cancelExecution(paramsJSON: String): String {
        val p = JSONObject(paramsJSON)
        val id = p.optString("execution_id", "").trim()
        if (id.isEmpty()) {
            return jsonError("bad_params", "execution_id is required")
        }
        return JSONObject()
            .put("ok", true)
            .put("result", JSONObject().put("cancelled", false))
            .toString()
    }

    // ---- execute_command ----

    private fun executeCommand(paramsJSON: String): String {
        val p = JSONObject(paramsJSON)
        // daemonrpc 支持 command（shell 字符串）或 argv（数组）二选一。
        var command = p.optString("command", "").trim()
        val argv = p.optJSONArray("argv")
        if (command.isEmpty() && argv != null && argv.length() > 0) {
            command = (0 until argv.length()).joinToString(" ") {
                shellQuote(argv.optString(it))
            }
        }
        if (command.isEmpty()) {
            return jsonError("bad_params", "command is required")
        }

        // cwd 映射：相对 rootfs 的路径，proot 里 --cwd 用绝对路径时需在 rootfs 内。
        // 简单起见，命令统一走 /bin/sh -c，cwd 通过 cd 前缀表达。
        val cwd = p.optString("cwd", "").trim()
        val full = if (cwd.isEmpty()) command else "cd ${shellQuote(cwd)} && $command"

        // timeout_sec 是 daemonrpc 的请求超时（秒），转成毫秒传给 proot；缺省时用
        // ProotRunner 的默认 30s。
        val timeoutSec = p.optDouble("timeout_sec", 0.0)
        val timeoutMs = if (timeoutSec > 0) (timeoutSec * 1000).toLong() else 30_000L

        val r = proot.exec(full, timeoutMs)
        if (r.error != null && r.exitCode != -1) {
            return jsonError("exec_failed", r.error)
        }
        // daemon 契约是单个合并的 output 流（stdout+stderr），电脑 daemon 也是把
        // stderr 写进同一个 output。这里合并，避免 `echo err >&2` 这类命令在远端
        // 只看到空输出。
        val output = if (r.stderr.isNotEmpty()) {
            if (r.stdout.isNotEmpty()) r.stdout + r.stderr else r.stderr
        } else {
            r.stdout
        }
        val timedOut = r.exitCode == -1
        return JSONObject()
            .put("ok", true)
            .put("result", JSONObject()
                .put("exit_code", if (timedOut) null else r.exitCode)
                .put("output", output)
                .put("timed_out", timedOut)
                .put("truncated", false))
            .toString()
    }

    // ---- read_file ----

    private fun readFile(paramsJSON: String): String {
        val p = JSONObject(paramsJSON)
        val path = resolvePath(p.optString("path", ""))
        val f = File(path)
        if (!f.isFile) {
            return jsonError("not_found", "file not found: ${p.optString("path")}")
        }
        val bytes = f.readBytes()
        val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
        return JSONObject()
            .put("ok", true)
            .put("result", JSONObject().put("content_base64", b64))
            .toString()
    }

    // ---- write_file ----

    private fun writeFile(paramsJSON: String): String {
        val p = JSONObject(paramsJSON)
        val path = resolvePath(p.optString("path", ""))
        val b64 = p.optString("content_base64", "")
        val bytes = try {
            Base64.decode(b64, Base64.DEFAULT)
        } catch (e: Exception) {
            return jsonError("bad_params", "invalid content_base64")
        }
        val f = File(path)
        f.parentFile?.mkdirs()
        f.writeBytes(bytes)
        return JSONObject()
            .put("ok", true)
            .put("result", JSONObject().put("written", true))
            .toString()
    }

    // ---- list_dir ----

    private fun listDir(paramsJSON: String): String {
        val p = JSONObject(paramsJSON)
        val path = resolvePath(p.optString("path", ""))
        val dir = File(path)
        if (!dir.isDirectory) {
            return jsonError("not_found", "dir not found: ${p.optString("path")}")
        }
        val entries = JSONArray()
        dir.listFiles()?.sortedBy { it.name }?.forEach { f ->
            entries.put(JSONObject()
                .put("name", f.name)
                .put("is_dir", f.isDirectory)
                .put("size", f.length())
                .put("created_at", f.lastModified() / 1000.0))
        }
        return JSONObject()
            .put("ok", true)
            .put("result", entries)
            .toString()
    }

    // ---- path_info ----

    private fun pathInfo(paramsJSON: String): String {
        val p = JSONObject(paramsJSON)
        val path = resolvePath(p.optString("path", ""))
        val f = File(path)
        val result = JSONObject()
            .put("exists", f.exists())
            .put("is_dir", f.isDirectory)
            .put("canonical_path", f.canonicalPath)
        if (f.isFile) result.put("size", f.length())
        return JSONObject()
            .put("ok", true)
            .put("result", result)
            .toString()
    }

    // ---- helpers ----

    /** 把 daemonrpc 的沙盒视角路径映射到 proot rootfs 下的实际文件路径。 */
    private fun resolvePath(path: String): String {
        val clean = path.trim().removePrefix("/")
        return File(rootfs, clean).absolutePath
    }

    private fun shellQuote(s: String): String = "'" + s.replace("'", "'\\''") + "'"

    private fun jsonError(code: String, reason: String): String = JSONObject()
        .put("ok", false)
        .put("error", reason)
        .put("code", code)
        .toString()

    companion object {
        private const val TAG = "DaemonBridge"
    }
}
