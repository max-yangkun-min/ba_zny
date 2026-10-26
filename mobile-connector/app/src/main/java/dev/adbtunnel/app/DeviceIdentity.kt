package dev.adbtunnel.app

import android.os.Build

/**
 * 这台手机的稳定身份。
 *
 * 服务端用 `ro.serialno` 把设备槽对上：同一台手机断线重连要复用同一行、同一
 * 端口，而不是每次变成一台"新手机"。原型按 `Build.MODEL` 认设备，两台同型号
 * 手机接入时后一台会把前一台顶掉。
 */
object DeviceIdentity {

    fun serial(): String {
        val ro = runCatching {
            val clazz = Class.forName("android.os.SystemProperties")
            val get = clazz.getMethod("get", String::class.java)
            (get.invoke(null, "ro.serialno") as? String)?.trim().orEmpty()
        }.getOrDefault("")
        return ro.ifEmpty { "${Build.MODEL}-${Build.ID}" }
    }
}
