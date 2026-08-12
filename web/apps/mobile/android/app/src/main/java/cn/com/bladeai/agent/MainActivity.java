package cn.com.bladeai.agent;

import android.app.DownloadManager;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.webkit.URLUtil;
import android.widget.Toast;

import com.getcapacitor.BridgeActivity;

/**
 * 摇一摇回到本地引导页，用于切换后端环境。
 *
 * 这段只能待在原生层：明文 HTTP 不是 secure context，远程页面里的 DeviceMotionEvent
 * 用不了（@capacitor/motion 也只是包了同一个 Web API）。
 *
 * 逻辑刻意保持最小，且不与 JS 约定任何协议——远程页面加载失败时也要能摇回来，
 * 而那正是最需要切换环境的时刻。
 */
public class MainActivity extends BridgeActivity implements SensorEventListener {
    /** 合加速度阈值，单位 g。1g 是静止状态，日常走动约 1.3g。 */
    private static final float SHAKE_THRESHOLD_G = 2.7f;

    /** 一次摇动会连续触发多帧，冷却期内只认第一次。 */
    private static final long SHAKE_COOLDOWN_MS = 1500;

    private SensorManager sensorManager;
    private long lastShakeAt = 0;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        sensorManager = (SensorManager) getSystemService(SENSOR_SERVICE);
        setupDownloadListener();
    }

    /**
     * 把 WebView 里的下载请求转交系统下载管理器。
     *
     * WebView 默认不处理下载，点安装包链接毫无反应。转交之后由系统负责下载与通知，
     * 用户在通知栏点一下就能安装——而且发起安装的是下载管理器这个系统组件，不是本应用，
     * 所以不需要申请 REQUEST_INSTALL_PACKAGES 这个敏感权限。
     *
     * 注意 blob: URL 到不了这里（WebView 不会为它回调），文件下载的限制见 spec。
     */
    private void setupDownloadListener() {
        getBridge()
            .getWebView()
            .setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
                try {
                    String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
                    DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                    request.setTitle(fileName);
                    // mimeType 决定通知栏点击后能否直接拉起安装器，不能省
                    request.setMimeType(mimeType);
                    request.setNotificationVisibility(
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                    );
                    request.setDestinationInExternalPublicDir(
                        Environment.DIRECTORY_DOWNLOADS, fileName
                    );

                    DownloadManager manager =
                        (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                    if (manager == null) {
                        return;
                    }
                    manager.enqueue(request);
                    Toast.makeText(this, "开始下载 " + fileName, Toast.LENGTH_SHORT).show();
                } catch (Exception error) {
                    Toast.makeText(this, "下载失败：" + error.getMessage(), Toast.LENGTH_LONG).show();
                }
            });
    }

    @Override
    public void onResume() {
        super.onResume();
        if (sensorManager == null) {
            return;
        }
        Sensor accelerometer = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        if (accelerometer != null) {
            // 只在前台监听，避免后台白耗电
            sensorManager.registerListener(this, accelerometer, SensorManager.SENSOR_DELAY_UI);
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        if (sensorManager != null) {
            sensorManager.unregisterListener(this);
        }
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        float x = event.values[0] / SensorManager.GRAVITY_EARTH;
        float y = event.values[1] / SensorManager.GRAVITY_EARTH;
        float z = event.values[2] / SensorManager.GRAVITY_EARTH;
        double force = Math.sqrt(x * x + y * y + z * z);
        if (force < SHAKE_THRESHOLD_G) {
            return;
        }

        long now = System.currentTimeMillis();
        if (now - lastShakeAt < SHAKE_COOLDOWN_MS) {
            return;
        }
        lastShakeAt = now;

        runOnUiThread(() -> {
            // pick=1 让引导页停下等用户选，而不是倒计时后跳回原来那个环境
            String target = getBridge().getLocalUrl() + "/index.html?pick=1";
            getBridge().getWebView().loadUrl(target);
        });
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
        // 精度变化与摇动判定无关
    }
}
