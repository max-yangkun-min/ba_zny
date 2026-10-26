package cn.com.bladeai.personalagent

import cn.com.bladeai.mobile.BrowserLogin
import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.*
import android.window.OnBackInvokedDispatcher
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private val navigation = Navigation(BuildConfig.PA_URL)
    private val io = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var root: LinearLayout
    private lateinit var content: FrameLayout
    private lateinit var web: WebView
    private lateinit var status: TextView
    private var popup: WebView? = null
    private var popupStatus: TextView? = null
    private var chooser: ValueCallback<Array<Uri>>? = null
    private lateinit var browserLogin: BrowserLogin
    private var updateBusy = false
    private var resumed = false
    private var failed = false
    private lateinit var notifications: AppNotifications

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Own both system-bar and IME insets; avoid double padding on Android 11–14.
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        window.statusBarColor = Color.rgb(25, 26, 28)
        root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.rgb(25, 26, 28)) }
        val toolbar = LinearLayout(this).apply { gravity = android.view.Gravity.CENTER_VERTICAL; setPadding(dp(12), 0, dp(8), 0) }
        toolbar.addView(TextView(this).apply { text = "个人助手"; textSize = 17f; setTextColor(Color.WHITE) }, LinearLayout.LayoutParams(0, dp(48), 1f))
        toolbar.addView(Button(this).apply { text = "设置"; setOnClickListener { settings() } })
        root.addView(toolbar)
        status = TextView(this).apply { text = "正在连接个人助手…"; setTextColor(Color.WHITE); setPadding(dp(16), dp(10), dp(16), dp(10)); setOnClickListener { load() } }
        root.addView(status)
        content = FrameLayout(this)
        root.addView(content, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
        // Android 15 draws edge to edge: apply real system bar insets to the host.
        root.setOnApplyWindowInsetsListener { view, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars())
                val keyboard = insets.getInsets(android.view.WindowInsets.Type.ime())
                view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, keyboard.bottom))
            }
            insets
        }
        web = createWebView(false)
        content.addView(web, FrameLayout.LayoutParams(-1, -1))
        notifications = AppNotifications(this, io, handler)
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { goBack() }
        browserLogin = BrowserLogin(this, "pa") { notifications.reset(); closePopup(); load() }
        browserLogin.handle(intent)
        load()
    }

    @Suppress("SetJavaScriptEnabled")
    private fun createWebView(login: Boolean): WebView = WebView(this).apply {
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.setSupportMultipleWindows(!login)
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.allowFileAccess = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
        webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (!login && navigation.isPA(request.url.toString()) && request.method == "POST" && request.url.path in listOf("/api/auth/logout", "/api/auth/complete")) {
                    handler.post { if (::notifications.isInitialized) notifications.reset() }
                }
                return null
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                val url = request.url.toString()
                if (login && request.url.path == "/api/auth/sdk/authorize"
                    && navigation.isPA(request.url.getQueryParameter("client_origin"))) {
                    browserLogin.begin(request.url, BuildConfig.PA_URL + "/api/auth/complete")
                    return true
                }
                if (login) return !navigation.isHttps(url)
                if (navigation.isPA(url)) return false
                if (request.hasGesture() && navigation.isHttps(url)) external(url)
                return true
            }
            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                if (!login) { failed = false; status.text = "正在连接个人助手…"; status.visibility = View.VISIBLE }
                else popupStatus?.text = Uri.parse(url.orEmpty()).host?.let { "登录：$it" } ?: "正在打开登录…"
            }
            override fun onPageFinished(view: WebView, url: String?) {
                CookieManager.getInstance().flush()
                if (!login && !failed && navigation.isPA(url)) {
                    // Click events do not cross iframe documents, unlike onShowFileChooser's view.url.
                    view.evaluateJavascript("""
                        if (!window.__paTakeFileRequest) {
                            let requested = false;
                            document.addEventListener('click', e => {
                                if (e.target instanceof HTMLInputElement && e.target.type === 'file') requested = true;
                            }, true);
                            window.__paTakeFileRequest = () => { const value = requested; requested = false; return value; };
                        }
                    """.trimIndent(), null)
                    status.visibility = View.GONE; notifyResume()
                }
            }
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    if (!login) showError() else popupStatus?.text = "登录页面暂时无法打开，请返回后重试"
                }
            }
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, error: WebResourceResponse) {
                if (request.isForMainFrame && error.statusCode >= 400) {
                    if (!login) showError() else popupStatus?.text = "登录页面暂时不可用，请返回后重试"
                }
            }
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: android.net.http.SslError) {
                handler.cancel()
                if (!login) showError() else popupStatus?.text = "无法确认登录页面安全，请返回后重试"
            }
        }
        webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                if (login || !isUserGesture || !navigation.isPA(view.url)) return false
                closePopup()
                val child = createWebView(true)
                popup = child
                val panel = LinearLayout(this@MainActivity).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.WHITE) }
                popupStatus = TextView(this@MainActivity).apply { text = "正在打开登录…"; setPadding(dp(12), dp(8), dp(12), dp(8)) }
                panel.addView(popupStatus)
                panel.addView(Button(this@MainActivity).apply { text = "取消登录 / 返回助手"; setOnClickListener { browserLogin.cancel(); closePopup() } })
                panel.addView(child, LinearLayout.LayoutParams(-1, 0, 1f))
                content.addView(panel, FrameLayout.LayoutParams(-1, -1))
                (resultMsg.obj as WebView.WebViewTransport).webView = child
                resultMsg.sendToTarget()
                return true
            }
            override fun onCloseWindow(window: WebView) { if (window === popup) closePopup() }
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                if (login || view !== web || !navigation.isPA(view.url)) return false
                // Consume only a file-input click observed in the trusted top-level PA document.
                view.evaluateJavascript("window.__paTakeFileRequest?.() === true") { allowed ->
                    if (allowed != "true" || !navigation.isPA(view.url) || isDestroyed) {
                        callback.onReceiveValue(null)
                        return@evaluateJavascript
                    }
                    chooser?.onReceiveValue(null)
                    chooser = callback
                    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE); type = "*/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                        val types = params.acceptTypes.filter { it.contains('/') }.toTypedArray()
                        if (types.isNotEmpty()) putExtra(Intent.EXTRA_MIME_TYPES, types)
                    }
                    try { startActivityForResult(intent, FILE_REQUEST) }
                    catch (_: ActivityNotFoundException) { chooser?.onReceiveValue(null); chooser = null; toast("无法打开文件选择器，请检查手机文件应用") }
                }
                return true
            }
        }
        if (!login) setDownloadListener { url, userAgent, disposition, mime, _ -> download(url, userAgent, disposition, mime) }
    }

    private fun load() { closePopup(); web.loadUrl(BuildConfig.PA_URL) }
    private fun showError() { failed = true; status.text = "暂时无法连接，请检查网络。点这里重新连接"; status.visibility = View.VISIBLE }
    private fun closePopup() {
        val child = popup ?: return
        popup = null
        popupStatus = null
        val panel = child.parent as? ViewGroup
        panel?.removeView(child)
        content.removeView(panel)
        child.destroy()
    }
    private fun notifyResume() {
        if (resumed && !failed && navigation.isPA(web.url)) web.evaluateJavascript("window.dispatchEvent(new Event('pa:resume'))", null)
    }
    override fun onResume() {
        super.onResume(); resumed = true
        if (::web.isInitialized) { web.onResume(); notifyResume() }
        if (::notifications.isInitialized) notifications.start()
    }
    override fun onPause() {
        resumed = false
        if (::notifications.isInitialized) notifications.stop()
        CookieManager.getInstance().flush()
        web.onPause(); super.onPause()
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent); setIntent(intent)
        if (::browserLogin.isInitialized && browserLogin.handle(intent)) return
        closePopup()
        if (failed) load() else notifyResume()
    }
    @Deprecated("Handled by OnBackInvokedCallback on Android 13+")
    override fun onBackPressed() { goBack() }
    private fun goBack() {
        when { popup != null -> { browserLogin.cancel(); closePopup() }; web.canGoBack() -> web.goBack(); else -> moveTaskToBack(true) }
    }
    @Deprecated("Platform file picker callback")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != FILE_REQUEST) return
        val callback = chooser; chooser = null
        val uris = if (resultCode == RESULT_OK) data?.clipData?.let { clip -> (0 until clip.itemCount).map { clip.getItemAt(it).uri }.toTypedArray() }
            ?: data?.data?.let { arrayOf(it) } else null
        // Only system-granted content URIs are accepted; WebView reads them for this upload.
        callback?.onReceiveValue(uris?.filter { it.scheme == "content" }?.toTypedArray())
    }
    override fun onDestroy() {
        notifications.stop(); chooser?.onReceiveValue(null); chooser = null; closePopup()
        content.removeView(web); web.destroy(); io.shutdownNow(); super.onDestroy()
    }

    private fun settings() {
        val items = arrayOf("当前版本 ${BuildConfig.VERSION_NAME}（${BuildConfig.VERSION_CODE}）", "检查更新", "官方下载与安装说明", "消息通知", "重新连接")
        AlertDialog.Builder(this).setTitle("个人助手 · 设置").setItems(items) { _, which ->
            when (which) { 1 -> checkUpdate(); 2 -> external("https://dl.bladeai.com.cn/#pa-android"); 3 -> notificationSettings(); 4 -> load() }
        }.setNegativeButton("关闭", null).show()
    }
    private fun checkUpdate() {
        if (updateBusy) { toast("正在检查更新…"); return }
        updateBusy = true; toast("正在检查更新…")
        io.execute {
            val release = runCatching {
                val json = PaHttp.release()
                require(json.getString("product") == "pa" && json.getString("platform") == "android")
                ReleaseInfo(json.getLong("versionCode"), json.getString("versionName"), json.getString("notes"))
            }
            handler.post {
                updateBusy = false
                if (isDestroyed) return@post
                release.onSuccess { info ->
                    val newer = info.isNewerThan(BuildConfig.VERSION_CODE.toLong())
                    AlertDialog.Builder(this).setTitle(if (newer) "发现新版本 ${info.name}" else "当前已是最新版本")
                        .setMessage("已安装：${BuildConfig.VERSION_NAME}\n官方版本：${info.name}\n\n${info.notes}")
                        .setPositiveButton(if (newer) "前往官方下载" else "查看下载页") { _, _ -> external("https://dl.bladeai.com.cn/#pa-android") }
                        .setNegativeButton("稍后", null).show()
                }.onFailure { AlertDialog.Builder(this).setTitle("检查更新未完成").setMessage("暂时无法读取官方版本，请检查网络后重试。")
                    .setPositiveButton("重试") { _, _ -> checkUpdate() }.setNegativeButton("关闭", null).show() }
            }
        }
    }
    private fun notificationSettings() {
        if (notifications.enabled) {
            AlertDialog.Builder(this).setTitle("消息通知已开启").setMessage("当前仅在 App 打开时提醒。重新打开助手后，会同步离开期间的消息。")
                .setPositiveButton("系统通知设置") { _, _ -> openNotificationSettings() }
                .setNeutralButton("关闭消息提醒") { _, _ -> notifications.setEnabled(false) }.setNegativeButton("返回", null).show()
            return
        }
        AlertDialog.Builder(this).setTitle("开启消息通知").setMessage("允许个人助手在通知栏提醒你查看新消息。当前支持 App 运行期间的提醒。")
            .setPositiveButton("开启") { _, _ ->
                notifications.setEnabled(true)
                requestNotificationPermission()
            }.setNegativeButton("稍后", null).show()
    }
    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_REQUEST)
        } else if (!notifications.hasPermission()) openNotificationSettings()
    }
    private fun openNotificationSettings() {
        startActivity(Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName))
    }
    private fun download(url: String, userAgent: String, disposition: String, mime: String) {
        if (!navigation.isFileDownload(url)) { toast("请通过助手中的附件入口下载文件"); return }
        val name = URLUtil.guessFileName(url, disposition, mime).replace(Regex("[/\\\\\\r\\n]"), "_").take(160)
        try {
            val request = DownloadManager.Request(Uri.parse(url)).setTitle(name).setMimeType(mime)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .addRequestHeader("User-Agent", userAgent).addRequestHeader("Cookie", CookieManager.getInstance().getCookie(BuildConfig.PA_URL).orEmpty())
            if (Build.VERSION.SDK_INT >= 29) request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            else request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name)
            getSystemService(DownloadManager::class.java).enqueue(request); toast("已开始下载，可在系统下载中查看")
        } catch (_: Exception) { toast("下载未完成，请检查存储空间后重试") }
    }
    private fun external(url: String) {
        if (!navigation.isHttps(url)) return
        try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: ActivityNotFoundException) { toast("没有可打开链接的浏览器") }
    }
    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
    companion object { private const val FILE_REQUEST = 11; private const val NOTIFICATION_REQUEST = 12 }
}
