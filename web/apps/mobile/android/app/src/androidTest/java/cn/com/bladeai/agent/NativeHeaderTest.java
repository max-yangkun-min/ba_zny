package cn.com.bladeai.agent;

import static org.junit.Assert.*;

import android.app.Activity;
import android.content.Intent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.TextView;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class NativeHeaderTest {
    @Test
    public void updateHeaderDoesNotCoverWebContent() {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        Intent intent = new Intent(instrumentation.getTargetContext(), MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Activity activity = instrumentation.startActivitySync(intent);
        try {
            instrumentation.waitForIdleSync();
            instrumentation.runOnMainSync(() -> {
                WebView web = ((MainActivity) activity).getBridge().getWebView();
                ViewGroup parent = (ViewGroup) web.getParent();
                TextView header = null;
                for (int i = 0; i < parent.getChildCount(); i++) {
                    View child = parent.getChildAt(i);
                    if (child instanceof TextView && ((TextView) child).getText().toString().contains("检查更新")) header = (TextView) child;
                }
                assertNotNull("Native update entry must be visible", header);
                assertTrue("Header must have been laid out", header.getHeight() > 0);
                assertTrue("Update entry must not cover chat actions", web.getTop() >= header.getBottom());
            });
        } finally { instrumentation.runOnMainSync(activity::finish); }
    }
    @Test
    public void loginRedirectStartsBrowserAuthorizationBoundToTheSelectedServer() {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        var opened = new java.util.concurrent.atomic.AtomicReference<Intent>();
        var monitor = new android.app.Instrumentation.ActivityMonitor() {
            @Override public android.app.Instrumentation.ActivityResult onStartActivity(Intent intent) {
                if (Intent.ACTION_VIEW.equals(intent.getAction())) {
                    opened.set(intent);
                    return new android.app.Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null);
                }
                return null;
            }
        };
        instrumentation.addMonitor(monitor);
        Activity activity = instrumentation.startActivitySync(new Intent(instrumentation.getTargetContext(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            instrumentation.runOnMainSync(() -> {
                var bridge = ((MainActivity) activity).getBridge();
                bridge.getWebView().stopLoading();
                instrumentation.getTargetContext().getSharedPreferences("browser-login", Activity.MODE_PRIVATE).edit().clear().commit();
                String origin = "http://127.0.0.1";
                bridge.getWebViewClient().onPageStarted(bridge.getWebView(), bridge.getLocalUrl(), null);
                bridge.getWebViewClient().onPageStarted(bridge.getWebView(), origin + "/login", null);
                assertTrue(bridge.getWebViewClient().shouldOverrideUrlLoading(bridge.getWebView(), origin + "/api/auth/login"));
                assertNotNull(opened.get());
                assertEquals("/api/auth/sdk/authorize", opened.get().getData().getPath());
                assertEquals(origin, opened.get().getData().getQueryParameter("client_origin"));
                assertEquals("ba", opened.get().getData().getQueryParameter("android_app"));
                assertNotNull(opened.get().getData().getQueryParameter("code_challenge"));
            });
        } finally {
            instrumentation.removeMonitor(monitor);
            instrumentation.getTargetContext().getSharedPreferences("browser-login", Activity.MODE_PRIVATE).edit().clear().commit();
            instrumentation.runOnMainSync(activity::finish);
        }
    }

}
