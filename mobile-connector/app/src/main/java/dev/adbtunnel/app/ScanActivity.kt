package dev.adbtunnel.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.FrameLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * 扫设置页里的二维码，把服务器地址与接入密钥填回表单。
 *
 * 独立 Activity 而不是 Fragment 里的相机预览：相机的生命周期必须跟窗口绑定，
 * 放进 ViewPager 或者被收起的面板里会留下"预览黑屏但相机还开着"的状态。
 *
 * 识别到内容后**立刻关闭**并回传——扫码是一次性动作，多停留一秒就多一次误扫。
 */
class ScanActivity : AppCompatActivity() {

    companion object {
        /** 回传的原始二维码文本，由调用方解析：字段格式属于连接流程。 */
        const val EXTRA_RESULT = "scan_result"
        private const val REQUEST_CAMERA = 1001
    }

    private val scanner: BarcodeScanner = BarcodeScanning.getClient()
    private val executor = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var handled = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildContentView())

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
            != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA)
            return
        }
        startCamera()
    }

    private fun buildContentView(): FrameLayout {
        val root = FrameLayout(this).apply { setBackgroundColor(0xFF000000.toInt()) }

        val preview = PreviewView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            id = android.R.id.content + 1
        }
        root.addView(preview)
        viewPreview = preview

        val hint = TextView(this).apply {
            text = getString(R.string.scan_hint)
            setTextColor(0xFFFFFFFF.toInt())
            textSize = 14f
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
            ).apply { gravity = android.view.Gravity.BOTTOM or android.view.Gravity.CENTER_HORIZONTAL
                bottomMargin = 160 }
        }
        root.addView(hint)
        return root
    }

    private var viewPreview: PreviewView? = null

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_CAMERA) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            startCamera()
        } else {
            // 没有相机就用不了扫码；回到表单手动填，不把用户留在黑屏上。
            setResult(RESULT_CANCELED)
            finish()
        }
    }

    private fun startCamera() {
        val previewView = viewPreview ?: return
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            try {
                val provider = future.get()
                val preview = Preview.Builder().build().also {
                    it.setSurfaceProvider(previewView.surfaceProvider)
                }
                val analysis = ImageAnalysis.Builder()
                    // 只保留最新帧：排队等分析只会让识别延迟越积越大。
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .build()
                analysis.setAnalyzer(executor) { image -> analyze(image) }
                provider.unbindAll()
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
            } catch (e: Exception) {
                setResult(RESULT_CANCELED)
                finish()
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun analyze(image: ImageProxy) {
        if (handled) {
            image.close()
            return
        }
        val mediaImage = image.image ?: run { image.close(); return }
        val input = InputImage.fromMediaImage(mediaImage, image.imageInfo.rotationDegrees)
        scanner.process(input)
            .addOnSuccessListener { barcodes ->
                val text = barcodes.firstOrNull { it.valueType == Barcode.TYPE_TEXT || it.rawValue != null }
                    ?.rawValue
                if (!text.isNullOrBlank()) {
                    handled = true
                    main.post { deliver(text) }
                }
            }
            .addOnCompleteListener { image.close() }
    }

    private fun deliver(text: String) {
        setResult(RESULT_OK, intent().putExtra(EXTRA_RESULT, text))
        finish()
    }

    /** Intent 只在 finish 时用一次，单独构造以免复用到启动参数。 */
    private fun intent() = android.content.Intent()

    override fun onDestroy() {
        scanner.close()
        executor.shutdown()
        super.onDestroy()
    }
}
