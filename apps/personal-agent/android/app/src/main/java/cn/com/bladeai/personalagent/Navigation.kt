package cn.com.bladeai.personalagent

import java.net.URI

class Navigation(private val paOrigin: String) {
    fun isPA(value: String?): Boolean = try { origin(URI(value ?: "")) == origin(URI(paOrigin)) } catch (_: Exception) { false }
    fun isHttps(value: String?): Boolean = try {
        val uri = URI(value ?: "")
        uri.scheme == "https" && !uri.host.isNullOrBlank() && uri.rawUserInfo == null
    } catch (_: Exception) { false }
    fun isFileDownload(value: String?) = isPA(value) && try { URI(value).path.matches(Regex("/api/files/[A-Za-z0-9-]+")) } catch (_: Exception) { false }
    private fun origin(uri: URI): String? {
        if (uri.scheme != "https" || uri.host == null || uri.rawUserInfo != null) return null
        return "https://${uri.host.lowercase()}:${if (uri.port == -1) 443 else uri.port}"
    }
}
