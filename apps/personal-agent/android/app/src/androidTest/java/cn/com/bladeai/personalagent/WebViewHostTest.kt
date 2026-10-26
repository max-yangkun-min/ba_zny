package cn.com.bladeai.personalagent

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.net.Uri
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicReference
import java.io.ByteArrayOutputStream

@RunWith(AndroidJUnit4::class)
class WebViewHostTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val device = UiDevice.getInstance(instrumentation)
    private fun webViews(view: View): List<WebView> = if (view is WebView) listOf(view) else if (view is ViewGroup) (0 until view.childCount).flatMap { webViews(view.getChildAt(it)) } else emptyList()
    private fun page(scenario: ActivityScenario<MainActivity>, html: String) = scenario.onActivity { activity ->
        webViews(activity.window.decorView).first().apply {
            stopLoading()
            // A null history URL reports about:blank to the native origin checks.
            loadDataWithBaseURL(BuildConfig.PA_URL, "<meta name='viewport' content='width=device-width,initial-scale=1'><style>button{font-size:24px;padding:20px}body{font-size:20px}</style>$html", "text/html", "UTF-8", BuildConfig.PA_URL)
        }
    }
    private fun find(text: String): androidx.test.uiautomator.UiObject2 {
        val item = device.wait(Until.findObject(By.text(text)), 10000)
        if (item == null) {
            val hierarchy = ByteArrayOutputStream()
            device.dumpWindowHierarchy(hierarchy)
            fail("Missing $text; hierarchy: $hierarchy")
        }
        return item!!
    }
    private fun click(text: String) { find(text).click() }

    @Test fun loginPopupRetainsOpenerAndClosesAfterPostMessage() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            page(scenario, """<button onclick="openLogin()">测试登录</button><p id="state">等待授权</p><script>function openLogin(){const child=window.open('about:blank','login');child.document.write(`<button onclick="window.opener.postMessage(123,'*');window.close()">完成测试授权</button>`);child.document.close()}addEventListener('message',e=>{if(e.data===123)document.getElementById('state').textContent='登录完成'})</script>""")
            click("测试登录")
            click("完成测试授权")
            find("登录完成")
            scenario.onActivity { assertEquals(1, webViews(it.window.decorView).size) }
        }
    }

    @Test fun sandboxedArtifactCannotOpenTheSystemPicker() {
        val selected = AtomicReference<Intent>()
        val monitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action != Intent.ACTION_OPEN_DOCUMENT) return null
                selected.set(intent)
                return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
            }
        }
        instrumentation.addMonitor(monitor)
        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                page(scenario, """<p id="state">等待预览</p><iframe sandbox="allow-scripts" srcdoc="<input id='file' type='file' hidden oncancel='parent.postMessage(123,&quot;*&quot;)'><button onclick='document.getElementById(&quot;file&quot;).click()'>预览内选择文件</button>"></iframe><script>addEventListener('message',e=>{if(e.data===123)document.getElementById('state').textContent='预览文件选择已拒绝'})</script>""")
                click("预览内选择文件")
                find("预览文件选择已拒绝")
                assertNull(selected.get())
            }
        } finally { instrumentation.removeMonitor(monitor) }
    }

    @Test fun systemPickerContentUriIsReadableByTheWebFileInput() {
        val selected = AtomicReference<Intent>()
        val monitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action != Intent.ACTION_OPEN_DOCUMENT) return null
                selected.set(intent)
                return Instrumentation.ActivityResult(Activity.RESULT_OK, Intent().setData(Uri.parse("content://cn.com.bladeai.personalagent.fixture/report.txt")).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            }
        }
        instrumentation.addMonitor(monitor)
        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                page(scenario, """<input id="file" type="file" multiple hidden><button onclick="document.getElementById('file').click()">选择附件</button><p id="state">未选择附件</p><script>document.getElementById('file').onchange=async e=>{const file=e.target.files[0];document.getElementById('state').textContent=file.name+'|'+await file.text()}</script>""")
                click("选择附件")
                find("report.txt|${FixtureProvider.CONTENT}")
                assertEquals(true, selected.get().getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
                assertTrue(selected.get().hasCategory(Intent.CATEGORY_OPENABLE))
            }
        } finally { instrumentation.removeMonitor(monitor) }
    }
    @Test fun sdkAuthorizationOpensBrowserWithProofForThisApp() {
        val opened = AtomicReference<Intent>()
        val captured = java.util.concurrent.CountDownLatch(1)
        val monitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action != Intent.ACTION_VIEW || intent.data?.path != "/api/auth/sdk/authorize") return null
                opened.set(intent); captured.countDown()
                return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
            }
        }
        instrumentation.addMonitor(monitor)
        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                val authorize = "https://ba.example.test/api/auth/sdk/authorize?client_origin=${Uri.encode(BuildConfig.PA_URL)}&state=original-pa-request-state"
                page(scenario, """<button onclick="window.open('$authorize','login')">浏览器登录</button>""")
                click("浏览器登录")
                assertTrue(captured.await(10, java.util.concurrent.TimeUnit.SECONDS))
                assertEquals("pa", opened.get().data!!.getQueryParameter("android_app"))
                assertEquals("original-pa-request-state", opened.get().data!!.getQueryParameter("state"))
                assertNotNull(opened.get().data!!.getQueryParameter("code_challenge"))
                click("取消登录 / 返回助手")
                assertTrue(device.wait(Until.gone(By.text("取消登录 / 返回助手")), 5000))
                assertFalse(instrumentation.targetContext.getSharedPreferences("browser-login", Activity.MODE_PRIVATE).contains("pending"))
            }
        } finally {
            instrumentation.removeMonitor(monitor)
            instrumentation.targetContext.getSharedPreferences("browser-login", Activity.MODE_PRIVATE).edit().clear().commit()
        }
    }

}
