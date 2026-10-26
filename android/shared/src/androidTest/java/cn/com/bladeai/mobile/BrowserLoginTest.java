package cn.com.bladeai.mobile;

import static org.junit.Assert.*;
import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.net.Uri;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebView;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

@RunWith(AndroidJUnit4.class)
public class BrowserLoginTest {
    @Test public void httpsReturnRestoresPendingRequestAndInstallsAppCookie() throws Exception { roundTrip(true); }
    @Test public void privateReturnAlsoRequiresTheOriginalRequest() throws Exception { roundTrip(false); }

    private void freeze(View view) {
        if (view instanceof WebView) {
            ((WebView) view).stopLoading();
            ((WebView) view).loadData("<p>Login fixture</p>", "text/html", "UTF-8");
        } else if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) freeze(group.getChildAt(i));
        }
    }

    private void roundTrip(boolean https) throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        var context = instrumentation.getTargetContext();
        String product = context.getPackageName().contains("personalagent") ? "pa" : "ba";
        String appId = product.equals("ba") ? "cn.com.bladeai.agent" : "cn.com.bladeai.personalagent";
        AtomicReference<Intent> opened = new AtomicReference<>();
        var monitor = new Instrumentation.ActivityMonitor() {
            @Override public Instrumentation.ActivityResult onStartActivity(Intent intent) {
                if (Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null
                        && "/api/auth/sdk/authorize".equals(intent.getData().getPath())) {
                    opened.set(intent);
                    return new Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null);
                }
                return null;
            }
        };
        instrumentation.addMonitor(monitor);
        Activity activity = instrumentation.startActivitySync(context.getPackageManager().getLaunchIntentForPackage(context.getPackageName()));
        AtomicReference<BrowserLogin> login = new AtomicReference<>();
        String origin = null;
        try (ServerSocket server = new ServerSocket(0)) {
            server.setSoTimeout(10000);
            origin = "http://127.0.0.1:" + server.getLocalPort();
            String target = origin;
            CompletableFuture<JSONObject> posted = CompletableFuture.supplyAsync(() -> {
                try (var socket = server.accept()) {
                    socket.setSoTimeout(10000);
                    var reader = new java.io.BufferedReader(new java.io.InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
                    int length = 0;
                    String line;
                    while (!(line = reader.readLine()).isEmpty()) {
                        if (line.toLowerCase().startsWith("content-length:")) length = Integer.parseInt(line.substring(15).trim());
                    }
                    char[] body = new char[length];
                    int count = 0, next;
                    while (count < length && (next = reader.read(body, count, length - count)) != -1) count += next;
                    socket.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: mobile_login_fixture=app-session; HttpOnly; Path=/\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}").getBytes(StandardCharsets.UTF_8));
                    return new JSONObject(new String(body));
                } catch (Exception error) { throw new RuntimeException(error); }
            });
            String state = BrowserLogin.random();
            CountDownLatch completed = new CountDownLatch(1);
            instrumentation.runOnMainSync(() -> {
                freeze(activity.getWindow().getDecorView());
                BrowserLogin initial = new BrowserLogin(activity, product, ignored -> fail("Old handler must not receive the return"));
                initial.cancel();
                initial.begin(Uri.parse(target + "/api/auth/sdk/authorize").buildUpon().appendQueryParameter("state", state).appendQueryParameter("client_origin", target).build(), target + "/complete");
                assertNotNull(opened.get());
                assertEquals(product, opened.get().getData().getQueryParameter("android_app"));
                login.set(new BrowserLogin(activity, product, value -> { assertEquals(target, value); completed.countDown(); }));
                assertTrue(login.get().hasPending());
                Uri base = Uri.parse(https ? "https://dl.bladeai.com.cn/auth/" + product + "/android" : appId + "://oauth/callback");
                assertTrue(login.get().handle(new Intent(Intent.ACTION_VIEW, base.buildUpon().encodedFragment("status=success&state=wrong&code=one-time-auth-code").build())));
                assertTrue(login.get().hasPending());
                assertFalse(login.get().handle(new Intent(Intent.ACTION_VIEW, Uri.parse("https://dl.bladeai.com.cn/auth/" + (product.equals("ba") ? "pa" : "ba") + "/android#status=success&state=" + state))));
                String payload = "status=success&state=" + state + "&code=one-time-auth-code";
                Intent returned;
                if (https) returned = new Intent(Intent.ACTION_VIEW, base.buildUpon().encodedFragment(payload).build());
                else {
                    try { returned = Intent.parseUri("intent://oauth/callback?" + payload + "#Intent;scheme=" + appId + ";package=" + appId + ";end", Intent.URI_INTENT_SCHEME); }
                    catch (java.net.URISyntaxException error) { throw new AssertionError(error); }
                    assertEquals(appId, returned.getPackage());
                }
                login.get().handle(returned);
            });
            assertTrue("Browser return did not establish the App session", completed.await(15, TimeUnit.SECONDS));
            JSONObject body = posted.get(1, TimeUnit.SECONDS);
            assertEquals(state, body.getString("state"));
            assertEquals("one-time-auth-code", body.getString("code"));
            assertEquals(opened.get().getData().getQueryParameter("code_challenge"), BrowserLogin.challenge(body.getString("code_verifier")));
            assertTrue(CookieManager.getInstance().getCookie(target).contains("mobile_login_fixture=app-session"));
            assertFalse(login.get().hasPending());
        } finally {
            if (origin != null) CookieManager.getInstance().setCookie(origin, "mobile_login_fixture=; Max-Age=0; Path=/");
            instrumentation.removeMonitor(monitor);
            instrumentation.runOnMainSync(() -> { if (login.get() != null) login.get().cancel(); activity.finish(); });
        }
    }
}
