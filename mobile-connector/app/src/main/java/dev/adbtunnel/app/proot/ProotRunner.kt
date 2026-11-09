package dev.adbtunnel.app.proot

import android.content.Context
import android.util.Log
import java.io.File

/**
 * 用 proot 在 Ubuntu rootfs 里执行一条 shell 命令，返回 stdout/stderr/退出码。
 *
 * 方案 A：每次 exec 起一个 proot 进程，跑完即收。proot invocation 参照 dsh-Go
 * 的 launch_template（runtime/lib/rtbuild.py 的 launch_template），proot 二进制
 * 是 Termux 包的 libproot.so（已 patch DT_NEEDED libtalloc.so.2 -> libtalloc.so）。
 */
class ProotRunner(private val context: Context) {

    data class Result(val exitCode: Int, val stdout: String, val stderr: String, val error: String?)

    private val nativeLibDir: String = context.applicationInfo.nativeLibraryDir
    private val rootfs: File by lazy { RootfsInstaller.rootfsDir(context) }
    private val tmpDir: File by lazy { File(context.cacheDir, "proot-tmp").apply { mkdirs() } }

    /** 执行一条 shell 命令（在 Ubuntu guest 里以 /bin/sh -c 跑）。 */
    fun exec(command: String, timeoutMs: Long = 30_000): Result {
        return try {
            val argv = buildArgv(command)
            val env = buildEnv()
            Log.i(TAG, "proot exec: ${argv.joinToString(" ")}")
            val proc = ProcessBuilder(argv)
                .directory(context.filesDir)
                .apply { environment().putAll(env) }
                .start()

            // 并发 drain stdout/stderr，再 waitFor(timeout)。顺序读会死锁（stderr
            // 写满管道时子进程阻塞，而主线程还在等 stdout EOF）；先读后 wait 则让
            // 超时永远不触发（readText 等 EOF 时 waitFor 还没开始）。
            val stdoutFuture = java.util.concurrent.CompletableFuture.supplyAsync {
                proc.inputStream.bufferedReader().use { it.readText() }
            }
            val stderrFuture = java.util.concurrent.CompletableFuture.supplyAsync {
                proc.errorStream.bufferedReader().use { it.readText() }
            }

            val finished = proc.waitFor(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
            if (!finished) {
                proc.destroyForcibly()
                proc.waitFor(5, java.util.concurrent.TimeUnit.SECONDS)
            }
            val stdout = stdoutFuture.get(5, java.util.concurrent.TimeUnit.SECONDS)
            val stderr = stderrFuture.get(5, java.util.concurrent.TimeUnit.SECONDS)
            if (!finished) {
                Result(-1, stdout, stderr, "proot 执行超时")
            } else {
                Result(proc.exitValue(), stdout, stderr, null)
            }
        } catch (e: Exception) {
            Log.w(TAG, "proot exec failed", e)
            Result(-1, "", "", e.message)
        }
    }

    /** proot argv：libproot.so + flags + mounts + env -i + /bin/sh -c。 */
    private fun buildArgv(command: String): List<String> {
        val root = rootfs.absolutePath
        val proot = "$nativeLibDir/libproot.so"
        return buildList {
            add(proot)
            addAll(listOf("--kill-on-exit", "--link2symlink", "--sysvipc", "-L", "-0"))
            add("--rootfs=$root")
            add("--cwd=/root")
            // 标准 mounts（参照 dsh-Go）。
            addAll(listOf("-b", "/dev"))
            addAll(listOf("-b", "/dev/urandom:/dev/random"))
            addAll(listOf("-b", "/proc"))
            addAll(listOf("-b", "/proc/self/fd:/dev/fd"))
            addAll(listOf("-b", "/proc/self/fd/0:/dev/stdin"))
            addAll(listOf("-b", "/proc/self/fd/1:/dev/stdout"))
            addAll(listOf("-b", "/proc/self/fd/2:/dev/stderr"))
            addAll(listOf("-b", "/sys"))
            addAll(listOf("-b", "/system"))
            addAll(listOf("-b", "/apex"))
            // guest 命令。
            add("/usr/bin/env")
            add("-i")
            add("HOME=/root")
            add("PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
            add("LANG=C.UTF-8")
            add("TMPDIR=/tmp")
            add("/bin/sh")
            add("-c")
            add(command)
        }
    }

    private fun buildEnv(): Map<String, String> = mapOf(
        "PROOT_LOADER" to "$nativeLibDir/libproot-loader.so",
        "PROOT_TMP_DIR" to tmpDir.absolutePath,
        "PROOT_L2S_DIR" to "${rootfs.absolutePath}/root/.l2s",
        "LD_LIBRARY_PATH" to nativeLibDir,
    )

    companion object {
        private const val TAG = "ProotRunner"
    }
}
