package cn.com.bladeai.personalagent

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class HttpError(val status: Int) : Exception("HTTP $status")

object PaHttp {
    fun get(path: String, cookie: String? = null): JSONObject {
        require(path.startsWith("/") && !path.startsWith("//"))
        val connection = URL(BuildConfig.PA_URL + path).openConnection() as HttpURLConnection
        connection.connectTimeout = 10000
        connection.readTimeout = 15000
        // Native requests never send session cookies across redirects.
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Accept", "application/json")
        if (cookie != null) connection.setRequestProperty("Cookie", cookie)
        try {
            if (connection.responseCode != 200) throw HttpError(connection.responseCode)
            return connection.inputStream.bufferedReader().use { reader ->
                val body = reader.readText()
                require(body.length <= 100000) { "Response too large" }
                JSONObject(body)
            }
        } finally { connection.disconnect() }
    }
}
