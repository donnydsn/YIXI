package com.yixi.breath;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

/**
 * 一息 · 呼吸计时：离线 Android 壳。
 * - 页面资源全部打包在 assets/www，通过 https://appassets.androidplatform.net 本地拦截加载；
 * - 不申请 INTERNET 权限，不依赖服务器、公网或云端；
 * - 通过 AndroidBreath 桥接提供原生震动与屏幕常亮。
 */
public class MainActivity extends Activity {
    private static final String START_URL = "https://appassets.androidplatform.net/index.html";
    private static final String ASSET_HOST = "appassets.androidplatform.net";

    private WebView webView;
    private Handler mainHandler;
    private Vibrator vibrator;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        mainHandler = new Handler(Looper.getMainLooper());

        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setStatusBarColor(Color.parseColor("#22252B"));
        window.setNavigationBarColor(Color.parseColor("#22252B"));

        vibrator = resolveVibrator();

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#22252B"));
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setTextZoom(100);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        // 片段标记让网页跳过 Service Worker 注册（APK 内置资源已离线可用）
        settings.setUserAgentString(settings.getUserAgentString() + " YixiAndroid/1.0");

        webView.setWebViewClient(new LocalAssetClient());
        webView.addJavascriptInterface(new BreathBridge(), "AndroidBreath");
        setContentView(webView);
        webView.loadUrl(START_URL);
    }

    private Vibrator resolveVibrator() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager manager =
                    (VibratorManager) getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            if (manager != null) return manager.getDefaultVibrator();
        }
        return (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
    }

    @SuppressWarnings("deprecation")
    private void vibrateOneShot(long durationMs) {
        if (vibrator == null || !vibrator.hasVibrator()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator.vibrate(
                    VibrationEffect.createOneShot(durationMs, VibrationEffect.DEFAULT_AMPLITUDE));
        } else {
            vibrator.vibrate(durationMs);
        }
    }

    @SuppressWarnings("deprecation")
    private void vibrateWaveform(long[] timings) {
        if (vibrator == null || !vibrator.hasVibrator()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator.vibrate(VibrationEffect.createWaveform(timings, -1));
        } else {
            vibrator.vibrate(timings, -1);
        }
    }

    private void cancelVibration() {
        if (vibrator == null) return;
        try {
            vibrator.cancel();
        } catch (Exception ignored) {
            // 忽略
        }
    }

    /** 注入到网页的 window.AndroidBreath */
    private class BreathBridge {
        @JavascriptInterface
        public void haptic(final String kind) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if ("inhale".equals(kind)) {
                        // 吸气：一次长震 320ms，与呼气三下短震总时长一致
                        vibrateOneShot(320);
                    } else if ("exhale".equals(kind)) {
                        // 呼气：三下短震，0ms 延迟后 40ms 震、100ms 停、40ms 震、100ms 停、40ms 震，共 320ms
                        vibrateWaveform(new long[] {0, 40, 100, 40, 100, 40});
                    } else {
                        // 按钮操作：极短提示 18ms
                        vibrateOneShot(18);
                    }
                }
            });
        }

        @JavascriptInterface
        public void stopHaptic() {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    cancelVibration();
                }
            });
        }

        @JavascriptInterface
        public void keepScreenOn(final boolean on) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    Window window = getWindow();
                    if (on) {
                        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    } else {
                        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    }
                }
            });
        }
    }

    /** 把合成域名下的请求映射到 APK 内置 assets/www */
    private class LocalAssetClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            if (request == null || request.getUrl() == null) return null;
            if (!ASSET_HOST.equals(request.getUrl().getHost())) return null;

            String path = request.getUrl().getPath();
            if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
            if (path.contains("..")) return notFound();

            try {
                InputStream stream = getAssets().open("www" + path);
                String mime = mimeType(path);
                String encoding = "utf-8";
                if (mime.startsWith("font/") || mime.startsWith("image/")) encoding = null;
                WebResourceResponse response = new WebResourceResponse(mime, encoding, stream);
                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-cache");
                response.setResponseHeaders(headers);
                return response;
            } catch (IOException e) {
                return notFound();
            }
        }

        private WebResourceResponse notFound() {
            return new WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    404,
                    "Not Found",
                    null,
                    new ByteArrayInputStream(new byte[0]));
        }

        private String mimeType(String path) {
            if (path.endsWith(".html")) return "text/html";
            if (path.endsWith(".css")) return "text/css";
            if (path.endsWith(".js")) return "application/javascript";
            if (path.endsWith(".json") || path.endsWith(".webmanifest")) return "application/json";
            if (path.endsWith(".woff2")) return "font/woff2";
            if (path.endsWith(".png")) return "image/png";
            if (path.endsWith(".svg")) return "image/svg+xml";
            return "application/octet-stream";
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        // 统计面板打开时，网页会 pushState；返回键先交给网页关闭面板
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.evaluateJavascript(
                    "window.__yixiAutoPause && window.__yixiAutoPause()", null);
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            webView.evaluateJavascript(
                    "window.__yixiResumeForeground && window.__yixiResumeForeground()", null);
        }
    }

    @Override
    protected void onDestroy() {
        cancelVibration();
        if (webView != null) {
            webView.removeJavascriptInterface("AndroidBreath");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
