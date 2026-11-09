package dev.adbtunnel.app

import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * Single-screen shell: one page, one job — keep the adb tunnel up.
 *
 * The prototype had a second "镜像" tab that captured the screen on the phone and
 * served it over WebRTC on the LAN. That path is gone on purpose: the agent's
 * sandbox sits in a datacenter and cannot reach a private LAN address, so the
 * phone-as-WebRTC-server channel can never work in the product. Screen preview is
 * now produced inside the sandbox (`blade-mobiled` pushes scrcpy-server over the
 * tunnel), so this app no longer needs MediaProjection, WebRTC or a local HTTP
 * server at all.
 */
class MainActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        applySystemBars()
        // 临时调试入口：浮动按钮进入 proot 终端（验证 PRoot 底座用）。
        addTerminalButton()
    }

    private fun addTerminalButton() {
        val btn = TextView(this).apply {
            text = "Proot 终端"
            gravity = Gravity.CENTER
            setTextColor(0xFF1E1F24.toInt())
            setBackgroundColor(0xFF5CB87A.toInt())
            setPadding(32, 20, 32, 20)
        }
        val lp = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.BOTTOM or Gravity.END,
        ).apply {
            setMargins(0, 0, 32, 64)
        }
        btn.setOnClickListener {
            startActivity(Intent(this, ProotTerminalActivity::class.java))
        }
        (findViewById<View>(R.id.tabRoot) as? FrameLayout)?.addView(btn, lp)
    }

    /**
     * Pads the layout below the system bars.
     *
     * targetSdk 35 forces edge-to-edge, so the layout starts at y=0 and the content
     * would otherwise sit under the clock and battery icons. Requesting the inset
     * at runtime is reliable across ROMs, unlike fitsSystemWindows which is ignored
     * in edge-to-edge mode.
     */
    private fun applySystemBars() {
        val root = findViewById<View>(R.id.tabRoot)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout(),
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
    }
}
