package dev.adbtunnel.app

import android.graphics.Typeface
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import dev.adbtunnel.app.proot.ProotRunner
import java.io.File

/**
 * 临时调试终端：每次命令通过 ProotRunner.exec 在 Ubuntu rootfs 里执行。
 *
 * 因为每条命令是一个独立 proot 进程，cd 不持久。这里用一个 App 侧状态 currentDir
 * 模拟持久：`cd <path>` 只更新 currentDir，其他命令自动以 `cd <当前目录> &&` 前缀执行。
 * 这只是验证 proot 底座的调试入口，不是产品形态。
 */
class ProotTerminalActivity : AppCompatActivity() {

    private val runner by lazy { ProotRunner(applicationContext) }
    private var currentDir = "/root"
    private lateinit var output: TextView
    private lateinit var input: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 24, 24, 24)
            setBackgroundColor(0xFF1E1F24.toInt())
        }

        val title = TextView(this).apply {
            text = "Proot 终端（调试）"
            setTextColor(0xFF6CB2EB.toInt())
            textSize = 16f
        }
        root.addView(title)

        val scroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        output = TextView(this).apply {
            setTextColor(0xFFE6E7EA.toInt())
            textSize = 13f
            typeface = Typeface.MONOSPACE
            text = "\$ cd $currentDir\n"
        }
        scroll.addView(output)
        root.addView(scroll)

        val inputRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val prompt = TextView(this).apply {
            text = "\$ "
            setTextColor(0xFF5CB87A.toInt())
            textSize = 14f
            typeface = Typeface.MONOSPACE
        }
        input = EditText(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setTextColor(0xFFE6E7EA.toInt())
            textSize = 14f
            typeface = Typeface.MONOSPACE
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            setHint("输入命令，回车执行")
        }
        input.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == android.view.inputmethod.EditorInfo.IME_ACTION_DONE ||
                actionId == android.view.inputmethod.EditorInfo.IME_ACTION_SEND ||
                actionId == android.view.inputmethod.EditorInfo.IME_NULL
            ) {
                runCommand(input.text.toString())
                true
            } else false
        }
        inputRow.addView(prompt)
        inputRow.addView(input)
        root.addView(inputRow)

        val runBtn = TextView(this).apply {
            text = "执行"
            gravity = Gravity.CENTER
            setTextColor(0xFF1E1F24.toInt())
            setBackgroundColor(0xFF5CB87A.toInt())
            setPadding(24, 16, 24, 16)
        }
        runBtn.setOnClickListener { runCommand(input.text.toString()) }
        root.addView(runBtn)

        setContentView(root)
    }

    private fun runCommand(line: String) {
        val cmd = line.trim()
        if (cmd.isEmpty()) return
        append("\$ cd $currentDir\n\$ $cmd\n")

        if (cmd.startsWith("cd ")) {
            val target = cmd.removePrefix("cd ").trim()
            currentDir = resolve(target)
            append("(cd -> $currentDir)\n")
            input.text.clear()
            return
        }

        // 其他命令：以 cd <当前目录> && 前缀，模拟 cd 持久。
        val full = "cd ${shellQuote(currentDir)} && $cmd"
        Thread {
            val r = runner.exec(full, timeoutMs = 60_000)
            runOnUiThread {
                if (r.stdout.isNotEmpty()) append(r.stdout)
                if (r.stderr.isNotEmpty()) append("[stderr]\n" + r.stderr)
                if (r.error != null) append("[error] ${r.error}\n")
                append("(exit ${r.exitCode})\n")
            }
        }.start()
        input.text.clear()
    }

    private fun resolve(target: String): String {
        if (target.isEmpty()) return currentDir
        if (target == "~") return "/root"
        if (target.startsWith("/")) return normalize(target)
        if (target == ".") return currentDir
        if (target == "..") return if (currentDir == "/") "/" else File(currentDir).parent ?: "/"
        // 相对路径：拼接 + 规范化
        val joined = if (currentDir == "/") "/$target" else "$currentDir/$target"
        return normalize(joined)
    }

    private fun normalize(path: String): String {
        val parts = path.split('/').filter { it.isNotEmpty() }
        val out = mutableListOf<String>()
        for (p in parts) {
            when (p) {
                "." -> {}
                ".." -> if (out.isNotEmpty()) out.removeAt(out.size - 1)
                else -> out.add(p)
            }
        }
        return "/" + out.joinToString("/")
    }

    private fun shellQuote(s: String): String = "'" + s.replace("'", "'\\''") + "'"

    private fun append(text: String) {
        output.append(text)
    }
}
