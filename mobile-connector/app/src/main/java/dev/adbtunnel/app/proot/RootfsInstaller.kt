package dev.adbtunnel.app.proot

import android.content.Context
import android.util.Log
import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import java.io.File
import java.io.FileOutputStream

/**
 * 首次启动把 assets 里的 Ubuntu Base rootfs（tar.gz）解压到 App 私有目录，
 * 之后 proot 以 `--rootfs=<该目录>` 运行。解压幂等：已有标记文件则跳过。
 */
object RootfsInstaller {
    private const val TAG = "RootfsInstaller"
    // 源文件 assets/rootfs-arm64.tar.gz（29MB gzip），但 aapt 打包时会把 .gz
    // 自动解压成 .tar（106MB），APK 内实际是纯 tar 而非 gzip。所以这里直接按
    // TarArchiveInputStream 读，不加 gzip 解压——加上反而会因找不到 gzip 头失败。
    private const val ASSET_NAME = "rootfs-arm64.tar"
    private const val MARKER = ".rootfs-ok"

    fun rootfsDir(context: Context): File {
        val dir = File(context.filesDir, "rootfs").apply { mkdirs() }
        val marker = File(dir, MARKER)
        if (!marker.isFile) {
            extract(context, dir)
            marker.writeText("1")
        }
        return dir
    }

    private fun extract(context: Context, dest: File) {
        dest.listFiles()?.forEach { it.deleteRecursively() }
        context.assets.open(ASSET_NAME).use { raw ->
            TarArchiveInputStream(raw).use { tar ->
                var entry: TarArchiveEntry? = tar.nextEntry
                var count = 0
                var symlinks = 0
                val buffer = ByteArray(64 * 1024)
                while (entry != null) {
                    val out = File(dest, entry.name)
                    when {
                        entry.isDirectory -> out.mkdirs()
                        entry.isSymbolicLink -> {
                            out.parentFile?.mkdirs()
                            out.delete()
                            java.nio.file.Files.createSymbolicLink(out.toPath(), java.nio.file.Paths.get(entry.linkName))
                            symlinks++
                        }
                        else -> {
                            out.parentFile?.mkdirs()
                            FileOutputStream(out).use { os ->
                                var n = tar.read(buffer)
                                while (n >= 0) {
                                    os.write(buffer, 0, n)
                                    n = tar.read(buffer)
                                }
                            }
                            // 保留可执行位（/bin/sh /bin/bash 等需要）。
                            if (entry.mode and 0b001_000_000 != 0) out.setExecutable(true)
                        }
                    }
                    count++
                    entry = tar.nextEntry
                }
                Log.i(TAG, "rootfs extracted: $count entries ($symlinks symlinks) -> ${dest.path}")
            }
        }
    }
}
