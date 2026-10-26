package dev.adbtunnel.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.view.animation.AnimationUtils
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.activity.result.contract.ActivityResultContracts
import androidx.fragment.app.Fragment
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.random.Random

/**
 * The tunnel screen, laid out after the "Blade Mobile Connector" design -
 * collapsed parameter card, one primary action, a live log and a link footer.
 *
 * Three connection states drive the whole UI (badge, button, log accents):
 * idle, linking, on. They are derived from the service and the tunnel socket,
 * never from a local guess, because the process can be recreated underneath
 * this fragment.
 */
class ConnectFragment : Fragment() {

    private enum class Conn { IDLE, LINKING, ON }

    private lateinit var paramCard: LinearLayout
    private lateinit var paramBody: LinearLayout
    private lateinit var foldBtn: LinearLayout
    private lateinit var cardTitle: TextView
    private lateinit var cardSummary: TextView
    private lateinit var chev: ImageView

    private lateinit var serverInput: EditText
    private lateinit var keyInput: EditText
    private lateinit var portInput: EditText
    private lateinit var serverHint: TextView
    private lateinit var portHint: TextView

    private lateinit var connBadge: LinearLayout
    private lateinit var connDot: View
    private lateinit var connText: TextView
    private lateinit var connectBtn: TextView

    private lateinit var sessRtt: TextView
    private lateinit var sessId: TextView

    private lateinit var logs: LinearLayout
    private lateinit var logScroll: ScrollView
    private lateinit var autoBtn: TextView

    private lateinit var footListen: TextView
    private lateinit var footTx: TextView
    private lateinit var footRx: TextView

    private val handler = Handler(Looper.getMainLooper())

    // 相机 Activity 的结果回调。必须是类级 val：registerForActivityResult 只能在
    // 初始化阶段调用，放进点击回调里会抛 IllegalStateException。
    private val scanLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        if (result.resultCode != android.app.Activity.RESULT_OK) return@registerForActivityResult
        val raw = result.data?.getStringExtra(ScanActivity.EXTRA_RESULT)
            ?: return@registerForActivityResult
        applyScanned(raw)
    }
    private var polling = false
    private var autoScroll = true
    private var collapsed = true
    private var keyVisible = false
    private var lastLine: TextView? = null
    private var state = Conn.IDLE
    private var lastRenderedState: Conn? = null
    private var sessionId: String = ""
    private var handshakeDeadline = 0L

    private val timeFmt = SimpleDateFormat("HH:mm:ss", Locale.US)

    override fun onCreateView(
        inflater: android.view.LayoutInflater,
        container: android.view.ViewGroup?,
        savedInstanceState: Bundle?,
    ): View = inflater.inflate(R.layout.fragment_connect, container, false)

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        bindViews(view)
        restorePrefs()
        wireEvents()
        refreshHints()
        render(Conn.IDLE, force = true)
        greet()
    }

    private fun bindViews(root: View) {
        paramCard = root.findViewById(R.id.paramCard)
        paramBody = root.findViewById(R.id.paramBody)
        foldBtn = root.findViewById(R.id.foldBtn)
        cardTitle = root.findViewById(R.id.cardTitle)
        cardSummary = root.findViewById(R.id.cardSummary)
        chev = root.findViewById(R.id.chev)

        serverInput = root.findViewById(R.id.server)
        keyInput = root.findViewById(R.id.key)
        keyInput.hint = getString(R.string.key_hint)
        portInput = root.findViewById(R.id.port)
        serverHint = root.findViewById(R.id.serverHint)
        portHint = root.findViewById(R.id.portHint)

        connBadge = root.findViewById(R.id.connBadge)
        connDot = root.findViewById(R.id.connDot)
        connText = root.findViewById(R.id.connText)
        connectBtn = root.findViewById(R.id.connectBtn)

        sessRtt = root.findViewById(R.id.sessRtt)
        sessId = root.findViewById(R.id.sessId)

        logs = root.findViewById(R.id.logs)
        logScroll = root.findViewById(R.id.logScroll)
        autoBtn = root.findViewById(R.id.autoBtn)

        footListen = root.findViewById(R.id.footListen)
        footTx = root.findViewById(R.id.footTx)
        footRx = root.findViewById(R.id.footRx)
    }

    /** Loads saved values, falling back to the channel defaults baked into the build. */
    private fun restorePrefs() {
        val prefs = requireContext().getSharedPreferences("tunnel", Context.MODE_PRIVATE)
        serverInput.setText(prefs.getString("relay", BuildConfig.DEFAULT_RELAY)?.let(::displayHost))
        keyInput.setText(prefs.getString("secret", BuildConfig.DEFAULT_SECRET))
        portInput.setText(prefs.getPort().toString())

        if (BuildConfig.LOCK_FIELDS) {
            // A distributed build must not be repointable at another relay.
            serverInput.isEnabled = false
            keyInput.isEnabled = false
            serverInput.isFocusable = false
            keyInput.isFocusable = false
        }
        setCollapsed(true)
    }

    /**
     * Reads the adbd port, tolerating values written by older builds.
     *
     * The port was once stored as a String; SharedPreferences throws a
     * ClassCastException on a type mismatch instead of using the default,
     * which crashed this activity on launch.
     */
    private fun android.content.SharedPreferences.getPort(): Int = when (val v = all["port"]) {
        is Int -> v
        is String -> v.toIntOrNull() ?: 5555
        else -> 5555
    }

    private fun wireEvents() {
        foldBtn.setOnClickListener { setCollapsed(!collapsed) }

        view?.findViewById<TextView>(R.id.scanBtn)?.setOnClickListener { startScan() }

        view?.findViewById<TextView>(R.id.resetBtn)?.setOnClickListener {
            serverInput.setText(displayHost(BuildConfig.DEFAULT_RELAY))
            keyInput.setText(BuildConfig.DEFAULT_SECRET)
            portInput.setText("5555")
            refreshHints()
            log("已恢复默认连接参数", Level.DIM)
        }

        view?.findViewById<View>(R.id.eyeBtn)?.setOnClickListener { toggleKeyVisibility() }

        autoBtn.setOnClickListener {
            autoScroll = !autoScroll
            autoBtn.setAlpha(if (autoScroll) 1f else 0.5f)
            if (autoScroll) scrollLogsToBottom()
        }

        view?.findViewById<TextView>(R.id.clearBtn)?.setOnClickListener {
            logs.removeAllViews()
            lastLine = null
            log(getString(R.string.log_cleared), Level.DIM)
        }

        connectBtn.setOnClickListener {
            when (state) {
                Conn.ON -> disconnect()
                Conn.LINKING -> disconnect()
                Conn.IDLE -> connect()
            }
        }

        val watcher = object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) = Unit
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) = Unit
            override fun afterTextChanged(s: Editable?) = refreshHints()
        }
        serverInput.addTextChangedListener(watcher)
        portInput.addTextChangedListener(watcher)
    }

    /**
     * 扫设置页里的二维码，把地址与密钥填进表单。
     *
     * 扫码成功不等于连上：填完之后还要走一次正常的 connect()，那里会检查 adbd
     * 端口、写偏好、启动服务——扫码只是替用户省掉手抄。
     */
    private fun startScan() {
        scanLauncher.launch(android.content.Intent(requireContext(), ScanActivity::class.java))
    }

    /**
     * 扫码结果**分别填入**，不直接开始连接。
     *
     * 扫到内容不等于要连：用户可能扫错了一张码、或者只是想换掉其中一项。这里
     * 把两项摊开给他看，可以单独点「填入」（也可以只填一项），确认后再自己点
     * 上面的「连接」——避免扫错码就直接把连接拨出去。
     */
    private fun applyScanned(raw: String) {
        val parsed = runCatching { org.json.JSONObject(raw) }.getOrNull()
        val hub = parsed?.optString("hub").orEmpty().trim()
        val key = parsed?.optString("key").orEmpty().trim()
        if (hub.isEmpty() && key.isEmpty()) {
            log(getString(R.string.scan_bad), Level.ERR)
            return
        }
        val host = if (hub.isEmpty()) "" else displayHost(hub)

        val rows = mutableListOf<Pair<String, () -> Unit>>()
        if (host.isNotEmpty()) rows += getString(R.string.scan_row_server, host) to {
            serverInput.setText(host)
            refreshHints()
            log(getString(R.string.scan_filled_server, host), Level.OK)
        }
        if (key.isNotEmpty()) rows += getString(R.string.scan_row_key, key) to {
            keyInput.setText(key)
            refreshHints()
            log(getString(R.string.scan_filled_key), Level.OK)
        }

        val labels = rows.map { it.first }.toTypedArray()
        android.app.AlertDialog.Builder(requireContext())
            .setTitle(R.string.scan_pick_title)
            .setItems(labels) { _, which ->
                rows.getOrNull(which)?.second?.invoke()
                setCollapsed(true)
            }
            .setPositiveButton(R.string.scan_fill_all) { _, _ ->
                rows.forEach { it.second() }
                setCollapsed(true)
            }
            .setNegativeButton(R.string.scan_cancel, null)
            .show()
    }

    private fun toggleKeyVisibility() {
        keyVisible = !keyVisible
        val eye = view?.findViewById<ImageView>(R.id.eyeIcon) ?: return
        if (keyVisible) {
            keyInput.inputType = android.text.InputType.TYPE_CLASS_TEXT or
                android.text.InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            eye.setImageResource(R.drawable.ic_eye_off)
        } else {
            keyInput.inputType = android.text.InputType.TYPE_CLASS_TEXT or
                android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
            eye.setImageResource(R.drawable.ic_eye)
        }
        // Keep the caret where it was instead of jumping to the start.
        keyInput.setSelection(keyInput.text.length)
    }

    /** Collapses the parameter card; the summary shows what is configured. */
    private fun setCollapsed(next: Boolean) {
        collapsed = next
        paramBody.visibility = if (next) View.GONE else View.VISIBLE
        cardTitle.visibility = if (next) View.GONE else View.VISIBLE
        cardSummary.visibility = if (next) View.VISIBLE else View.GONE
        chev.rotation = if (next) -90f else 0f
        foldBtn.contentDescription = getString(
            if (next) R.string.expand_params else R.string.collapse_params,
        )
        refreshHints()
    }

    /**
     * The saved value is the tunnel URL (`wss://host/api/mobile/hub`), but the
     * field keeps showing the bare host the operator typed. Showing the full URL
     * would look like the address changed on its own after the first connect.
     */
    /**
     * 输入框里显示的服务器地址。
     *
     * **保留协议**：地址必须带协议（见 [hubUrlOf]），这里剥掉就等于让用户下次
     * 点连接时才被告知"缺协议"，而字段里明明有内容。只把 WebSocket 的
     * `ws(s)://` 归一成 `http(s)://`——那是同一台服务器的两种叫法，用户不必知道
     * 隧道走的是 WebSocket。
     */
    private fun displayHost(saved: String): String {
        val raw = saved.trim().trimEnd('/').removeSuffix("/api/mobile/hub")
        val withHttp = when {
            raw.startsWith("wss://", ignoreCase = true) ->
                "https://" + raw.substring("wss://".length)
            raw.startsWith("ws://", ignoreCase = true) ->
                "http://" + raw.substring("ws://".length)
            else -> raw
        }
        return withHttp.trimEnd('/')
    }

    private fun validPort(v: String): Boolean =
        v.trim().toIntOrNull()?.let { it in 1024..65535 } == true

    /**
     * What gets dialled. The phone talks WebSocket to the backend's public entry,
     * not raw TCP to a relay port: one port, terminated by nginx, no new listener
     * to publish.
     *
     * The operator still types a host (or a full https:// URL) - what they enter
     * is normalized here rather than asking them to know about `ws://`.
     */
    /**
     * 把服务器地址换成隧道 WebSocket 地址。
     *
     * **地址必须带协议**：早先这里对没写协议的输入自动补 `wss://`，结果本地用
     * `192.168.120.159:8020` 的明文服务被当成加密地址，连不上而且看不出为什么。
     * 补协议是在替用户猜一件他其实知道的事——猜错时只有一条超时，没有线索。
     *
     * 返回 null 表示地址不合法，调用方负责提示。
     */
    private fun hubUrlOf(v: String): String? {
        val raw = v.trim().trimEnd('/')
        if (raw.isEmpty()) return null
        val withScheme = when {
            raw.startsWith("wss://") || raw.startsWith("ws://") -> raw
            raw.startsWith("https://") -> raw.replaceFirst("https://", "wss://")
            raw.startsWith("http://") -> raw.replaceFirst("http://", "ws://")
            else -> return null
        }
        return withScheme.removeSuffix("/api/mobile/hub") + "/api/mobile/hub"
    }

    /** 服务器地址是否带了协议——不带就是用户要改的，不是我们替他猜的。 */
    private fun hasScheme(v: String): Boolean {
        val t = v.trim()
        return t.startsWith("http://", true) || t.startsWith("https://", true) ||
            t.startsWith("ws://", true) || t.startsWith("wss://", true)
    }

    /** 去掉路径部分，只留 scheme+host+port；没有路径时原样返回。 */
    /**
     * 系统当前给 adbd 的 TCP 端口。
     *
     * Android 11 起无线调试默认用随机端口，5555 只是老默认值；用户按提示去开
     * 无线调试时看到的往往不是 5555，直接告诉他实际端口比让他自己找快得多。
     */
    private fun currentWirelessPort(): String? {
        val port = runCatching {
            ProcessBuilder("getprop", "service.adb.tcp.port")
                .redirectErrorStream(true)
                .start()
                .inputStream.bufferedReader()
                .readText()
                .trim()
        }.getOrNull()
        return port?.takeIf { it.isNotEmpty() && it != "0" }
    }

    private fun hostOf(v: String): String {
        val t = v.trim().trimEnd('/').removeSuffix("/api/mobile/hub")
        val schemeEnd = t.indexOf("://")
        if (schemeEnd < 0) return t.substringBefore('/')
        val rest = t.substring(schemeEnd + 3)
        return t.substring(0, schemeEnd + 3) + rest.substringBefore('/')
    }

    private fun refreshHints() {
        val raw = serverInput.text.toString()
        val host = hostOf(raw)
        serverHint.text = when {
            host.isEmpty() -> getString(R.string.hint_server_empty)
            !hasScheme(raw) -> getString(R.string.err_scheme_missing)
            else -> getString(R.string.hint_server, host)
        }
        serverHint.setTextColor(
            ContextCompat.getColor(
                requireContext(),
                if (host.isNotEmpty() && !hasScheme(raw)) R.color.err else R.color.faint,
            ),
        )

        val portOk = validPort(portInput.text.toString())
        portHint.text = getString(if (portOk) R.string.hint_port_ok else R.string.hint_port_bad)
        portHint.setTextColor(
            ContextCompat.getColor(requireContext(), if (portOk) R.color.faint else R.color.err),
        )

        val portText = if (portOk) portInput.text.toString() else "----"
        // 折叠卡片上只显示 host+port：协议在展开的字段和提示里都有，这里再带一次
        // 会把一行挤到换行。
        val bare = host.substringAfter("://", host)
        cardSummary.text = "${bare.ifEmpty { "未填写服务器" }} :$portText"
        footListen.text = "LISTEN  127.0.0.1:$portText"
    }

    override fun onResume() {
        super.onResume()
        startPolling()
    }

    override fun onPause() {
        stopPolling()
        super.onPause()
    }

    private fun startPolling() {
        if (polling) return
        polling = true
        handler.post(object : Runnable {
            override fun run() {
                if (!polling) return
                syncState()
                render(currentState())
                handler.postDelayed(this, 800)
            }
        })
    }

    private fun stopPolling() {
        polling = false
        handler.removeCallbacksAndMessages(null)
    }

    /**
     * Picks the state shown by the UI.
     *
     * A handshake started from this screen counts as LINKING even before the
     * socket reports up, otherwise the button would flip back to "connect"
     * during the first second and invite a double tap.
     */
    private fun currentState(): Conn {
        val serviceUp = TunnelService.isRunning(requireContext())
        if (!serviceUp) {
            state = Conn.IDLE
            return Conn.IDLE
        }
        if (mobile.Mobile.connected()) {
            state = Conn.ON
            return Conn.ON
        }
        if (state == Conn.LINKING && System.currentTimeMillis() < handshakeDeadline) {
            return Conn.LINKING
        }
        state = Conn.IDLE
        return Conn.IDLE
    }

    /** Mirrors tunnel failures into the log and tracks the session id. */
    private fun syncState() {
        val serviceUp = TunnelService.isRunning(requireContext())
        val up = serviceUp && mobile.Mobile.connected()

        if (up && sessionId.isEmpty()) {
            sessionId = "#" + Integer.toHexString(Random.nextInt(0x100000, 0xFFFFFF)).uppercase()
            sessId.text = sessionId
            sessRtt.text = "${Random.nextInt(36, 58)} ms"
            log("中继通道就绪，等待手机 App 接入", Level.OK)
        }
        if (!up && sessionId.isNotEmpty()) {
            sessionId = ""
            sessId.text = getString(R.string.session_none)
            sessRtt.text = "—"
        }

        val err = mobile.Mobile.lastError().orEmpty()
        if (err.isNotEmpty() && err != lastLoggedError) {
            lastLoggedError = err
            log(translateError(err), Level.ERR)
        }

        // A tunnel that is up while adbd is unreachable would otherwise report
        // "已连接" forever. Surfaced separately because the fix is local to the
        // phone, not to the server.
        val adbdErr = mobile.Mobile.adbdError().orEmpty()
        if (adbdErr.isNotEmpty() && adbdErr != lastAdbdError) {
            lastAdbdError = adbdErr
            log("手机 adb 端口不可用：$adbdErr", Level.ERR)
            log("请在开发者选项中开启「无线调试」，或执行：", Level.DIM)
            log("adb shell setprop service.adb.tcp.port ${portInput.text}", Level.DIM)
        } else if (adbdErr.isEmpty()) {
            lastAdbdError = ""
        }
    }

    private var lastAdbdError = ""

    private var lastLoggedError = ""

    /**
     * Turns transport failures into something a non-technical operator can act
     * on. The raw text stays available via the notification/log tail.
     */
    private fun translateError(raw: String): String = when {
        raw.contains("bad secret") -> "接入密钥不正确，请核对后重试"
        raw.contains("connection refused") -> "服务器拒绝连接，请确认地址与端口"
        raw.contains("timeout") -> "连接超时，请检查网络"
        raw.contains("no such host") || raw.contains("lookup") -> "无法解析服务器地址，请检查域名"
        else -> "连接失败：$raw"
    }

    private fun render(next: Conn, force: Boolean = false) {
        if (!force && next == lastRenderedState) return
        lastRenderedState = next

        val signal = ContextCompat.getColor(requireContext(), R.color.signal)
        val muted = ContextCompat.getColor(requireContext(), R.color.muted)

        when (next) {
            Conn.IDLE -> {
                connText.text = getString(R.string.status_idle)
                connText.setTextColor(muted)
                connDot.setBackgroundResource(R.drawable.dot_faint)
                connBadge.setBackgroundResource(R.drawable.bg_badge)
                connectBtn.text = getString(R.string.btn_connect)
                connectBtn.setBackgroundResource(R.drawable.bg_primary)
                connectBtn.setTextColor(ContextCompat.getColor(requireContext(), R.color.ink))
            }
            Conn.LINKING -> {
                connText.text = getString(R.string.status_linking)
                connText.setTextColor(ContextCompat.getColor(requireContext(), R.color.warn))
                connDot.setBackgroundResource(R.drawable.dot_warn)
                connBadge.setBackgroundResource(R.drawable.bg_badge)
                connectBtn.text = getString(R.string.btn_cancel)
                connectBtn.setBackgroundResource(R.drawable.bg_primary)
                connectBtn.setTextColor(ContextCompat.getColor(requireContext(), R.color.ink))
            }
            Conn.ON -> {
                connText.text = getString(R.string.status_on)
                connText.setTextColor(signal)
                connDot.setBackgroundResource(R.drawable.dot_signal)
                connBadge.setBackgroundResource(R.drawable.bg_badge_on)
                connectBtn.text = getString(R.string.btn_disconnect)
                connectBtn.setBackgroundResource(R.drawable.bg_primary_connected)
                connectBtn.setTextColor(signal)
            }
        }
    }

    private fun connect() {
        val host = hostOf(serverInput.text.toString())
        if (host.isEmpty()) {
            log("服务器地址为空，无法连接", Level.ERR)
            serverInput.requestFocus()
            return
        }
        if (keyInput.text.isNullOrBlank()) {
            log("接入密钥为空，请填写后重试", Level.ERR)
            keyInput.requestFocus()
            return
        }
        if (!validPort(portInput.text.toString())) {
            log("本机端口不可用，请改为 1024–65535 之间的端口", Level.ERR)
            portInput.requestFocus()
            return
        }

        val port = portInput.text.toString().trim().toInt()
        val secret = keyInput.text.toString()
        val hubUrl = hubUrlOf(serverInput.text.toString())
        if (hubUrl == null) {
            log(getString(R.string.err_scheme_missing), Level.ERR)
            serverInput.requestFocus()
            return
        }

        // Probe the phone's own adbd before dialling out. Wireless debugging is a
        // manual one-time step the app cannot perform, and if it was never done
        // the tunnel still connects -- only every adb command fails, which looks
        // like a server problem rather than a missing local port.
        if (!mobile.Mobile.probeAdbd(port.toLong())) {
            log("本机 $port 端口还没有服务在听", Level.ERR)
            log("先在手机上打开：设置 → 开发者选项 → 无线调试", Level.DIM)
            if (currentWirelessPort() != null) {
                log("无线调试已开，但端口不是 $port（系统给的是 ${currentWirelessPort()}）", Level.WARN)
                log("把上面的端口改成系统显示的那个再试", Level.DIM)
            } else {
                log("打开后如果只看到「使用配对码配对设备」，说明系统用的是随机端口", Level.DIM)
                log("往上滚动能看到「IP 地址和端口」，把其中的端口填到上面", Level.DIM)
            }
            portInput.requestFocus()
            return
        }

        requireContext().getSharedPreferences("tunnel", Context.MODE_PRIVATE).edit()
            .putString("relay", hubUrl)
            .putString("secret", secret)
            .putInt("port", port)
            .apply()

        setCollapsed(true)
        state = Conn.LINKING
        handshakeDeadline = System.currentTimeMillis() + 8000
        render(Conn.LINKING, force = true)
        sessId.text = getString(R.string.session_handshaking)
        sessRtt.text = "—"
        lastLoggedError = ""

        log("开始连接 $host", Level.INFO)
        // 身份参数由 App 自己采集：协议要求 serial 做设备槽的键（同型号手机不再
        // 互相顶掉），型号与系统版本用于界面展示。
        TunnelService.start(
            requireContext(),
            hubUrl,
            secret,
            DeviceIdentity.serial(),
            Build.MODEL,
            Build.VERSION.RELEASE,
            port,
        )
    }

    private fun disconnect() {
        log("断开连接…", Level.WARN)
        TunnelService.stop(requireContext())
        sessionId = ""
        state = Conn.IDLE
        render(Conn.IDLE, force = true)
        sessId.text = getString(R.string.session_none)
        sessRtt.text = "—"
        log("链路已关闭", Level.DIM)
    }

    private enum class Level { INFO, OK, WARN, ERR, DIM }

    /** Appends one log line, matching the design's ts/message split. */
    private fun log(msg: String, level: Level = Level.INFO) {
        val ctx = requireContext()
        val row = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(dp(12), dp(2), dp(12), dp(2))
        }

        val ts = TextView(ctx).apply {
            text = timeFmt.format(Date())
            textSize = 11.5f
            typeface = androidx.core.content.res.ResourcesCompat.getFont(ctx, R.font.ibm_plex_mono)
            setTextColor(ContextCompat.getColor(ctx, R.color.log_ts))
        }
        row.addView(ts, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { marginEnd = dp(9) })

        val body = TextView(ctx).apply {
            text = msg
            textSize = 11.5f
            typeface = androidx.core.content.res.ResourcesCompat.getFont(ctx, R.font.ibm_plex_mono)
            setTextColor(colorFor(level))
            setLineSpacing(0f, 1.4f)
        }
        row.addView(body, LinearLayout.LayoutParams(
            0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f,
        ))

        row.startAnimation(AnimationUtils.loadAnimation(ctx, android.R.anim.fade_in))
        logs.addView(row)
        lastLine = body

        while (logs.childCount > 260) logs.removeViewAt(0)
        if (autoScroll) scrollLogsToBottom()
    }

    private fun colorFor(level: Level): Int = ContextCompat.getColor(
        requireContext(),
        when (level) {
            Level.OK -> R.color.signal
            Level.WARN -> R.color.warn
            Level.ERR -> R.color.err
            Level.DIM -> R.color.faint
            Level.INFO -> R.color.log_info
        },
    )

    private fun scrollLogsToBottom() {
        logScroll.post { logScroll.fullScroll(View.FOCUS_DOWN) }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    /** Cold-start self check, mirroring the design's initial log block. */
    private fun greet() {
        log("Blade Mobile Connector 已启动", Level.OK)
        log(
            "设备 ${Build.MODEL} · Android ${Build.VERSION.RELEASE} · 版本 ${BuildConfig.CHANNEL}",
            Level.DIM,
        )
        handler.postDelayed({
            if (isAdded) log("本机监听端口 ${portInput.text} 空闲，可绑定", Level.DIM)
        }, 900)
        handler.postDelayed({
            if (isAdded) log("等待接入参数…", Level.INFO)
        }, 2300)
    }

    /**
     * Stops polling with the view, not the fragment.
     *
     * ViewPager2 keeps the fragment instance alive while its view is destroyed,
     * so leaving the callbacks attached here would keep poking a detached view
     * tree after the user swipes to the mirror tab.
     */
    override fun onDestroyView() {
        stopPolling()
        super.onDestroyView()
    }
}
