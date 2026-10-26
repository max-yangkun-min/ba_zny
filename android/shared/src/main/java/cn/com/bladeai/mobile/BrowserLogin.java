package cn.com.bladeai.mobile;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;
import android.webkit.CookieManager;
import android.widget.Toast;
import org.json.JSONObject;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.List;
import java.util.Map;


/** A single short-lived browser login, shared by the two Android hosts. */
public final class BrowserLogin {
    public interface Listener { void authenticated(String origin); }
    private final Activity activity;
    private final String product;
    private final SharedPreferences preferences;
    private final Listener authenticated;
    private boolean finishing;

    public BrowserLogin(Activity activity, String product, Listener authenticated) {
        if (!product.equals("ba") && !product.equals("pa")) throw new IllegalArgumentException("Unknown product");
        this.activity = activity;
        this.product = product;
        this.authenticated = authenticated;
        this.preferences = activity.getSharedPreferences("browser-login", Activity.MODE_PRIVATE);
    }

    public static String origin(Uri uri) {
        String scheme = uri.getScheme() == null ? null : uri.getScheme().toLowerCase(java.util.Locale.ROOT);
        if ((!"http".equals(scheme) && !"https".equals(scheme)) || uri.getHost() == null || uri.getUserInfo() != null) {
            throw new IllegalArgumentException("Invalid service address");
        }
        String host = uri.getHost().toLowerCase(java.util.Locale.ROOT);
        if (host.contains(":") && !host.startsWith("[")) host = "[" + host + "]";
        int port = uri.getPort();
        if (port > 65535) throw new IllegalArgumentException("Invalid service port");
        String suffix = port == -1 || port == ("https".equals(scheme) ? 443 : 80) ? "" : ":" + port;
        return scheme + "://" + host + suffix;
    }

    public static String random() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    public static String challenge(String verifier) {
        try {
            byte[] bytes = MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII));
            return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        } catch (Exception error) { throw new IllegalStateException(error); }
    }

    private JSONObject pending() {
        try {
            JSONObject value = new JSONObject(preferences.getString("pending", "{}"));
            return value.getLong("expires") > System.currentTimeMillis() ? value : null;
        } catch (Exception error) { return null; }
    }

    public boolean hasPending() { return pending() != null; }
    public void cancel() { preferences.edit().remove("pending").commit(); }

    public void begin(Uri authorize, String completion) {
        if (finishing) { message("正在完成登录，请稍候"); return; }
        try {
            origin(authorize);
            String state = authorize.getQueryParameter("state");
            String clientOrigin = authorize.getQueryParameter("client_origin");
            if (!"/api/auth/sdk/authorize".equals(authorize.getPath()) || state == null || state.length() < 16 || state.length() > 512
                    || clientOrigin == null || !clientOrigin.equals(origin(Uri.parse(completion)))) {
                throw new IllegalArgumentException("Invalid authorization request");
            }
            String verifier = random();
            JSONObject value = new JSONObject().put("state", state).put("verifier", verifier)
                    .put("client_origin", clientOrigin).put("completion", completion)
                    .put("expires", System.currentTimeMillis() + 300000);
            // Persist before opening the browser: Android may reclaim this process.
            if (!preferences.edit().putString("pending", value.toString()).commit()) throw new IllegalStateException("Cannot save login");
            Uri url = authorize.buildUpon().appendQueryParameter("android_app", product)
                    .appendQueryParameter("code_challenge", challenge(verifier)).build();
            activity.startActivity(new Intent(Intent.ACTION_VIEW, url));
        } catch (Exception error) { cancel(); message("无法打开登录，请检查服务地址和浏览器后重试"); }
    }

    public boolean handle(Intent intent) {
        Uri uri = intent.getData();
        String appId = product.equals("ba") ? "cn.com.bladeai.agent" : "cn.com.bladeai.personalagent";
        if (uri == null || !("https".equals(uri.getScheme()) && "dl.bladeai.com.cn".equals(uri.getHost())
                && ("/auth/" + product + "/android").equals(uri.getPath())
                || appId.equals(uri.getScheme()) && "oauth".equals(uri.getHost()) && "/callback".equals(uri.getPath()))) return false;
        try {
            Uri values = Uri.parse("https://callback/?" + (uri.getEncodedFragment() == null ? uri.getEncodedQuery() : uri.getEncodedFragment()));
            JSONObject value = pending();
            if (value == null || !value.getString("state").equals(values.getQueryParameter("state"))) {
                message("登录请求已过期，请从 App 重新登录"); return true;
            }
            if (finishing) return true;
            if (!"success".equals(values.getQueryParameter("status"))) { cancel(); message("登录未完成，请重新登录"); return true; }
            String code = values.getQueryParameter("code");
            if (code == null || code.length() < 16 || code.length() > 512) { message("登录信息无效，请重新登录"); return true; }
            finishing = true;
            new Thread(() -> complete(value, code), "browser-login").start();
        } catch (Exception error) { message("登录信息无效，请重新登录"); }
        return true;
    }

    private void complete(JSONObject value, String code) {
        HttpURLConnection connection = null;
        try {
            String completion = value.getString("completion");
            connection = (HttpURLConnection) new URL(completion).openConnection();
            connection.setRequestMethod("POST"); connection.setDoOutput(true);
            connection.setConnectTimeout(10000); connection.setReadTimeout(15000); connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Origin", value.getString("client_origin"));
            if (product.equals("pa")) {
                String cookies = CookieManager.getInstance().getCookie(completion);
                if (cookies != null) connection.setRequestProperty("Cookie", cookies);
            }
            JSONObject body = new JSONObject().put("code", code).put("state", value.getString("state"))
                    .put("code_verifier", value.getString("verifier"));
            if (product.equals("ba")) body.put("android_app", product).put("client_origin", value.getString("client_origin"));
            try (var output = connection.getOutputStream()) { output.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
            if (connection.getResponseCode() != 200) throw new IllegalStateException("Login rejected");
            try (var input = connection.getInputStream()) {
                byte[] bytes = new byte[65537];
                int count = 0, read;
                while (count < bytes.length && (read = input.read(bytes, count, bytes.length - count)) != -1) count += read;
                if (count == bytes.length || !new JSONObject(new String(bytes, 0, count, StandardCharsets.UTF_8)).optBoolean("ok")) throw new IllegalStateException("Invalid login response");
            }
            Map<String, List<String>> headers = connection.getHeaderFields();
            boolean session = false;
            for (String key : headers.keySet()) if ("Set-Cookie".equalsIgnoreCase(key)) session = true;
            if (!session) throw new IllegalStateException("Missing session");
            activity.runOnUiThread(() -> {
                JSONObject current = pending();
                if (activity.isDestroyed() || current == null || !value.optString("state").equals(current.optString("state"))) { finishing = false; return; }
                try {
                    for (Map.Entry<String, List<String>> header : headers.entrySet()) {
                        if ("Set-Cookie".equalsIgnoreCase(header.getKey())) {
                            for (String cookie : header.getValue()) CookieManager.getInstance().setCookie(completion, cookie);
                        }
                    }
                    CookieManager.getInstance().flush();
                    cancel(); finishing = false;
                    authenticated.authenticated(value.optString("client_origin"));
                } catch (Exception error) { finishing = false; message("无法保存登录状态，请重新登录"); }
            });
        } catch (Exception error) {
            activity.runOnUiThread(() -> {
                finishing = false;
                JSONObject current = pending();
                if (current != null && value.optString("state").equals(current.optString("state"))) message("登录未完成或已过期，请从 App 重新登录");
            });
        } finally { if (connection != null) connection.disconnect(); }
    }

    private void message(String text) { Toast.makeText(activity, text, Toast.LENGTH_LONG).show(); }
}
