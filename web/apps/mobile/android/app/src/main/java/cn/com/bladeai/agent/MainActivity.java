package cn.com.bladeai.agent;

import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Bundle;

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
    private static final float SHAKE_THRESHOLD_G = 2.7f;

    private static final long SHAKE_COOLDOWN_MS = 1500;

    private SensorManager sensorManager;
    private long lastShakeAt = 0;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        sensorManager = (SensorManager) getSystemService(SENSOR_SERVICE);
    }

    @Override
    public void onResume() {
        super.onResume();
        if (sensorManager == null) {
            return;
        }
        Sensor accelerometer = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        if (accelerometer != null) {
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
            String target = getBridge().getLocalUrl() + "/index.html?pick=1";
            getBridge().getWebView().loadUrl(target);
        });
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
    }
}
