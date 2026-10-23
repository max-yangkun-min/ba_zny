package cn.com.bladeai.personalagent

import org.junit.Assert.*
import org.junit.Test

class NavigationTest {
    private val policy = Navigation("https://pa.example.com")
    @Test fun mainWindowKeepsOnlyThePAOrigin() {
        assertTrue(policy.isPA("https://pa.example.com:443/chat"))
        listOf("https://pa.example.com.attacker.test", "https://pa.example.com@attacker.test", "https://user@pa.example.com", "http://pa.example.com", "https://pa.example.com:444", "file:///etc/passwd", "about:blank", "javascript:alert(1)").forEach { assertFalse(it, policy.isPA(it)) }
        assertFalse(policy.isPA(null))
    }
    @Test fun loginWindowsAllowHttpsWithoutGrantingPAIdentity() {
        assertTrue(policy.isHttps("https://login.example.com/oauth"))
        assertFalse(policy.isPA("https://login.example.com/oauth"))
        assertFalse(policy.isHttps("intent://login"))
    }
    @Test fun onlyOwnedFileRoutesCanUseAuthenticatedDownloads() {
        assertTrue(policy.isFileDownload("https://pa.example.com/api/files/1234-abcd"))
        assertFalse(policy.isFileDownload("https://external.test/api/files/1234"))
        assertFalse(policy.isFileDownload("https://pa.example.com/api/auth/me"))
    }
}
