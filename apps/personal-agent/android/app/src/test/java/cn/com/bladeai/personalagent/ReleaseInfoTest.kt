package cn.com.bladeai.personalagent

import org.junit.Assert.*
import org.junit.Test

class ReleaseInfoTest {
    @Test fun upgradeUsesTheBuildNumberRatherThanLexicalVersionNames() {
        val release = ReleaseInfo(20, "0.10.0", "修复附件")
        assertTrue(release.isNewerThan(19))
        assertFalse(release.isNewerThan(20))
        assertFalse(release.isNewerThan(21))
    }
    @Test(expected = IllegalArgumentException::class) fun malformedReleaseIsAnError() {
        ReleaseInfo(0, "", "")
    }
}
