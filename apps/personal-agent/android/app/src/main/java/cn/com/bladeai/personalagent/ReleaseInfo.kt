package cn.com.bladeai.personalagent

data class ReleaseInfo(val code: Long, val name: String, val notes: String) {
    init { require(code > 0 && name.isNotBlank() && notes.isNotBlank()) { "Invalid release information" } }
    fun isNewerThan(installedCode: Long) = code > installedCode
}
