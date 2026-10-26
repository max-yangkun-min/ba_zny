package cn.com.bladeai.agent;

import android.annotation.SuppressLint;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Bundle;
import android.content.Intent;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import com.getcapacitor.BridgeWebViewClient;
import cn.com.bladeai.mobile.BrowserLogin;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import androidx.coordinatorlayout.widget.CoordinatorLayout;
import android.widget.TextView;

import com.getcapacitor.BridgeActivity;

/**
 * 手机壳负责环境切换、客户端更新与浏览器登录回传。环境切换保留两种入口：
 *
 * 1. 摇一摇回到本地引导页，用于切换后端环境。
 * 2. 登录页右下角浮出「切换服务器」入口，点一下同样回到引导页。
 *
 * 两者都刻意保持最小，且不与远程页面约定任何 JS 协议——远程页面加载失败时也要能切回来，
 * 而那正是最需要切换环境的时刻。
 *
 * 悬浮入口只在登录页显示：判断依据是当前 URL 是否为 oauth 授权页。各环境 OAuth 都走
 * `/oauth/authorize`，因此用子串判断即可覆盖 day/beta/preview 与自定义地址。
 */
public class MainActivity extends BridgeActivity implements SensorEventListener {
    private static final float SHAKE_THRESHOLD_G = 2.7f;

    private static final long SHAKE_COOLDOWN_MS = 1500;

    /** debug 包直接打开本地聊天页；release 包仍由引导页进入正式环境。 */
    private static final String LOCAL_DEBUG_CHAT_URL = "http://192.168.130.248:8020/chat";

    /** OAuth 登录页 URL 特征。自定义环境的 OAuth 也走同一套路由。 */
    private static final String LOGIN_URL_MARK = "/oauth/authorize";

    /** 部分环境登录页可能直接落在本地的 Blade Auth 页面。 */
    private static final String LOGIN_URL_MARK_2 = "/login";

    private SensorManager sensorManager;
    private long lastShakeAt = 0;

    private TextView switchServerButton;
    private boolean updateBusy;
    private BrowserLogin browserLogin;
    private String loginServer;
    private boolean pickingServer = true;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        sensorManager = (SensorManager) getSystemService(SENSOR_SERVICE);
        browserLogin = new BrowserLogin(this, "ba", origin -> getBridge().getWebView().loadUrl(origin + "/"));
        loginServer = getPreferences(MODE_PRIVATE).getString("login-server", null);
        getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                super.onPageStarted(view, url, icon);
                try {
                    String origin = BrowserLogin.origin(Uri.parse(url));
                    if (origin.equals(BrowserLogin.origin(Uri.parse(getBridge().getLocalUrl())))) pickingServer = true;
                    else if (pickingServer) {
                        loginServer = origin; pickingServer = false;
                        getPreferences(MODE_PRIVATE).edit().putString("login-server", origin).apply();
                    }
                } catch (IllegalArgumentException ignored) { }
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request.isForMainFrame() && beginBrowserLogin(request.getUrl(), request.hasGesture())) return true;
                return super.shouldOverrideUrlLoading(view, request);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                // Allow retries on WebViews without the gesture-aware callback.
                return beginBrowserLogin(Uri.parse(url), true) || super.shouldOverrideUrlLoading(view, url);
            }
        });
        browserLogin.handle(getIntent());
        installServerSwitchButton();
        installUpdateButton();
        openLocalDebugEnvironment();
    }

    private boolean beginBrowserLogin(Uri url, boolean gesture) {
        try {
            if (!"/api/auth/login".equals(url.getPath()) || !BrowserLogin.origin(url).equals(loginServer)) return false;
            if (!browserLogin.hasPending() || gesture) {
                Uri authorize = Uri.parse(loginServer + "/api/auth/sdk/authorize").buildUpon()
                        .appendQueryParameter("client_origin", loginServer).appendQueryParameter("state", BrowserLogin.random()).build();
                browserLogin.begin(authorize, loginServer + "/api/auth/sdk/android-session");
            }
            return true;
        } catch (IllegalArgumentException error) { return false; }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (browserLogin != null) browserLogin.handle(intent);
    }

    private void installUpdateButton() {
        WebView webView = getBridge().getWebView();
        CoordinatorLayout.LayoutParams webParams = (CoordinatorLayout.LayoutParams) webView.getLayoutParams();
        webParams.topMargin = dp(48);
        webView.setLayoutParams(webParams);
        TextView button = new TextView(this);
        button.setText("Blade AI · " + BuildConfig.VERSION_NAME + "  检查更新");
        button.setGravity(Gravity.CENTER_VERTICAL | Gravity.END);
        button.setTextSize(14);
        button.setTextColor(Color.WHITE);
        button.setBackgroundColor(Color.parseColor("#263C66"));
        button.setPadding(dp(12), dp(10), dp(12), dp(10));
        button.setContentDescription("检查 Blade Android 客户端更新，当前版本 " + BuildConfig.VERSION_NAME);
        CoordinatorLayout.LayoutParams params = new CoordinatorLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48));
        params.gravity = Gravity.TOP;
        button.setOnClickListener(v -> checkUpdate());
        ((ViewGroup) getBridge().getWebView().getParent()).addView(button, params);
    }

    private void checkUpdate() {
        if (updateBusy) return;
        updateBusy = true;
        new Thread(() -> {
            String title;
            String message;
            java.net.HttpURLConnection connection = null;
            try {
                connection = (java.net.HttpURLConnection) new java.net.URL(
                        "https://dl.bladeai.com.cn/api/ba/android/latest.json").openConnection();
                connection.setConnectTimeout(10000);
                connection.setReadTimeout(15000);
                connection.setInstanceFollowRedirects(false);
                if (connection.getResponseCode() != 200) throw new java.io.IOException("No release");
                StringBuilder body = new StringBuilder();
                try (java.io.Reader reader = new java.io.InputStreamReader(connection.getInputStream(), java.nio.charset.StandardCharsets.UTF_8)) {
                    char[] buffer = new char[4096];
                    int count;
                    while ((count = reader.read(buffer)) != -1) {
                        body.append(buffer, 0, count);
                        if (body.length() > 100000) throw new java.io.IOException("Response too large");
                    }
                }
                org.json.JSONObject release = new org.json.JSONObject(body.toString());
                if (!"ba".equals(release.getString("product")) || !"android".equals(release.getString("platform"))) {
                    throw new java.io.IOException("Wrong application");
                }
                title = release.getLong("versionCode") > BuildConfig.VERSION_CODE
                        ? "发现新版本 " + release.getString("versionName") : "当前已是最新版本";
                message = "已安装：" + BuildConfig.VERSION_NAME + "\n\n" + release.getString("notes");
            } catch (Exception error) {
                title = "检查更新未完成";
                message = "暂时无法读取官方版本，请检查网络后重试。";
            } finally {
                if (connection != null) connection.disconnect();
            }
            final String resultTitle = title;
            final String resultMessage = message;
            runOnUiThread(() -> {
                updateBusy = false;
                if (isFinishing() || isDestroyed()) return;
                new android.app.AlertDialog.Builder(this).setTitle(resultTitle).setMessage(resultMessage)
                        .setPositiveButton("官方下载", (dialog, which) -> startActivity(new android.content.Intent(
                                android.content.Intent.ACTION_VIEW, android.net.Uri.parse("https://dl.bladeai.com.cn/#ba-android"))))
                        .setNegativeButton("关闭", null).show();
            });
        }, "blade-update").start();
    }

    private void openLocalDebugEnvironment() {
        if (!BuildConfig.DEBUG || getBridge() == null || getBridge().getWebView() == null) {
            return;
        }
        getBridge().getWebView().loadUrl(LOCAL_DEBUG_CHAT_URL);
    }

    /**
     * 把「切换服务器」按钮叠在 WebView 之上。
     *
     * 用纯原生 TextView 而不是注入 JS：注入脚本会在 OAuth 跳转、页面重载时被清掉，
     * 而切换环境入口恰恰要在登录环节可用。
     */
    private void installServerSwitchButton() {
        WebView webView = getBridge().getWebView();
        ViewGroup parent = (ViewGroup) webView.getParent();
        if (parent == null) {
            return;
        }

        // 与登录页「登录」按钮保持一致的样式：通栏蓝色、圆角 8dp、高度 48dp。
        CoordinatorLayout.LayoutParams params = new CoordinatorLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(48));
        params.gravity = Gravity.BOTTOM;
        int margin = dp(24);
        params.setMargins(margin, 0, margin, dp(48));

        TextView button = new TextView(this);
        button.setText("切换服务器");
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        button.setTextColor(Color.WHITE);
        button.setTypeface(Typeface.DEFAULT, Typeface.NORMAL);
        button.setGravity(Gravity.CENTER);
        button.setElevation(dp(2));

        GradientDrawable background = new GradientDrawable();
        background.setColor(Color.parseColor("#2F6BFF"));
        background.setCornerRadius(dp(8));
        button.setBackground(background);

        button.setOnClickListener(v -> openEnvironmentPicker());

        // 默认隐藏，等页面真正切到登录页时再显示。
        button.setVisibility(View.GONE);

        parent.addView(button, params);
        switchServerButton = button;

        // 不替换 Capacitor 自己的 WebViewClient，避免影响 JS 桥接。
        // 改为轮询当前 URL：OAuth 跳转会整页导航，轮询间隔足够短，用户感知不到延迟。
        scheduleUrlWatch();
    }

    /**
     * 每 500ms 读取一次当前 URL，据此决定悬浮入口是否显示。
     *
     * 之所以轮询而不是拦截导航：Capacitor 的 WebViewClient 承担着 JS 桥接，替换它会
     * 影响远程页面与原生插件的通信；而这里只需要一个 URL 字符串。
     */
    private void scheduleUrlWatch() {
        final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
        Runnable tick = new Runnable() {
            @Override
            public void run() {
                WebView webView = getBridge() == null ? null : getBridge().getWebView();
                if (webView != null) {
                    updateSwitchButtonVisibility(webView.getUrl());
                }
                if (!isFinishing() && !isDestroyed()) {
                    handler.postDelayed(this, 500);
                }
            }
        };
        handler.postDelayed(tick, 500);
    }

    @SuppressLint("SetTextI18n")
    private void updateSwitchButtonVisibility(String url) {
        if (switchServerButton == null) {
            return;
        }
        boolean isLoginPage = url != null
                && (url.contains(LOGIN_URL_MARK) || url.contains(LOGIN_URL_MARK_2));
        switchServerButton.setVisibility(isLoginPage ? View.VISIBLE : View.GONE);
    }

    private void openEnvironmentPicker() {
        browserLogin.cancel();
        pickingServer = true;
        String target = getBridge().getLocalUrl() + "/index.html?pick=1";
        getBridge().getWebView().loadUrl(target);
        if (switchServerButton != null) {
            switchServerButton.setVisibility(View.GONE);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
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

    /**
     * 把系统返回键交给 WebView 处理，保证 OAuth 跳转和对话页内的导航可以回退。
     * 只有已经没有网页历史时才退出 App。
     *
     * Capacitor 的默认实现会直接结束 Activity；远程页面因此会在用户登录时按一次
     * 返回键就退出，手机端的行为和普通浏览器不一致。
     */
    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        browserLogin.cancel();
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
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

        runOnUiThread(this::openEnvironmentPicker);
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
    }
}
