package io.github.u185172970.medialibrary;

import android.app.Activity;
import android.app.UiModeManager;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.MalformedURLException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.SSLException;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String APP_ROOT = "/assets/";
    private static final String SOURCE_ROUTE = "/api/source";
    private static final int PICK_FILE = 81;
    private static final int SAVE_FILE = 82;
    private static final String PAGE = "https://" + APP_HOST + APP_ROOT + "index.html";
    private static final String CONTENT_SECURITY_POLICY =
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
            "img-src 'self' http: https: data:; connect-src 'self' http: https:; " +
            "media-src 'self' blob: http: https:; worker-src 'self' blob:; " +
            "manifest-src 'self'; base-uri 'none'; form-action 'self'";

    private FrameLayout root;
    private WebView web;
    private PlaybackSession playback;
    private LanPushServer lanPushServer;
    private final ExecutorService documents = Executors.newSingleThreadExecutor();
    private byte[] pendingExport;
    private ValueCallback<Uri[]> files;
    private SharedPreferences positions;
    private boolean television;
    private int barLeft, barTop, barRight, barBottom;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        UiModeManager mode = getSystemService(UiModeManager.class);
        television = BuildConfig.TV_DEDICATED
                || (mode != null && mode.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION);
        positions = getSharedPreferences("playback", MODE_PRIVATE);
        lanPushServer = new LanPushServer(this::dispatchLanPush);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(17, 25, 35));
        if (Build.VERSION.SDK_INT >= 30 && !television) {
            root.setOnApplyWindowInsetsListener((view, windowInsets) -> {
                Insets bars = windowInsets.getInsets(WindowInsets.Type.systemBars());
                barLeft = bars.left;
                barTop = bars.top;
                barRight = bars.right;
                barBottom = bars.bottom;
                applyRootPadding();
                return windowInsets;
            });
        }
        setContentView(root);

        web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        web.addJavascriptInterface(new NativePlayer(), "TVBoxNative");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !request.isForMainFrame() || !isAppPage(request.getUrl());
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (request.isForMainFrame() && !isAppPage(uri)) return missingAsset();
                if (!isAppOrigin(uri)) return null;
                if (SOURCE_ROUTE.equals(uri.getPath())) {
                    if (!"GET".equals(request.getMethod())) return missingAsset();
                    int timeout = 15_000;
                    String rawTimeout = uri.getQueryParameter("timeout");
                    if (rawTimeout != null && !rawTimeout.isEmpty()) {
                        try { timeout = Integer.parseInt(rawTimeout); } catch (NumberFormatException ignored) {}
                    }
                    return readSource(uri.getQueryParameter("url"), timeout);
                }
                return openAsset(uri);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (files != null) files.onReceiveValue(null);
                files = callback;
                try {
                    Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    picker.addCategory(Intent.CATEGORY_OPENABLE);
                    picker.setType("*/*");
                    startActivityForResult(picker, PICK_FILE);
                    return true;
                } catch (ActivityNotFoundException e) {
                    files = null;
                    callback.onReceiveValue(null);
                    Toast.makeText(MainActivity.this, R.string.select_file_error, Toast.LENGTH_LONG).show();
                    return true;
                }
            }
        });
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.loadUrl(PAGE);
    }

    private void applyRootPadding() {
        if (playback != null) {
            root.setPadding(0, 0, 0, 0);
        } else if (!television) {
            root.setPadding(barLeft, barTop, barRight, barBottom);
        }
    }

    private void setPlayerFullscreen(boolean immersive) {
        if (immersive) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                if (immersive) {
                    controller.hide(WindowInsets.Type.systemBars());
                    controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                } else {
                    controller.show(WindowInsets.Type.systemBars());
                }
            }
        }
        applyRootPadding();
    }

    private boolean isAppOrigin(Uri uri) {
        return "https".equals(uri.getScheme()) && APP_HOST.equals(uri.getHost())
                && (uri.getPort() == -1 || uri.getPort() == 443) && uri.getUserInfo() == null;
    }

    private boolean isAppPage(Uri uri) {
        return isAppOrigin(uri) && (APP_ROOT + "index.html").equals(uri.getPath());
    }

    private WebResourceResponse readSource(String address, int timeoutMs) {
        try {
            if (DynamicLiveProvider.isCatalog(address)) {
                return sourceJson(new JSONObject().put("text", DynamicLiveProvider.get(this).catalogDocument())
                        .put("url", DynamicLiveProvider.CATALOG));
            }
            SourceReader.Result source = SourceReader.read(address, null, timeoutMs);
            return sourceJson(new JSONObject().put("text", source.text).put("url", source.url));
        } catch (SourceReader.HttpFailure error) {
            return sourceError("服务器返回 HTTP " + error.status + "。");
        } catch (SocketTimeoutException error) {
            return sourceError("读取超时，请检查服务器和网络。");
        } catch (UnknownHostException error) {
            return sourceError("无法解析播放源域名，请检查地址和网络。");
        } catch (ConnectException error) {
            return sourceError("无法连接播放源服务器。");
        } catch (SSLException error) {
            return sourceError("HTTPS 连接失败，请检查设备时间、证书或改用 HTTP 地址。");
        } catch (MalformedURLException error) {
            return sourceError("请输入有效的 HTTP 或 HTTPS 播放源地址。");
        } catch (SourceReader.InvalidResponse error) {
            return sourceError(error.getMessage());
        } catch (IOException error) {
            return sourceError("读取播放源失败，请检查地址和服务是否可用。");
        } catch (JSONException error) {
            return sourceError("无法读取播放源响应。");
        }
    }

    private WebResourceResponse sourceError(String message) {
        byte[] bytes = ("{\"error\":" + JSONObject.quote(message) + "}").getBytes(StandardCharsets.UTF_8);
        return sourceResponse(bytes);
    }

    private WebResourceResponse sourceJson(JSONObject result) {
        return sourceResponse(result.toString().getBytes(StandardCharsets.UTF_8));
    }

    private WebResourceResponse sourceResponse(byte[] bytes) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                new ByteArrayInputStream(bytes));
    }

    private WebResourceResponse openAsset(Uri uri) {
        String path = uri.getPath();
        if (!"https".equals(uri.getScheme()) || path == null || !path.startsWith(APP_ROOT)) return missingAsset();
        String file = path.substring(APP_ROOT.length());
        if (file.isEmpty() || file.contains("..") || !file.matches("[a-zA-Z0-9_./+@-]+")) return missingAsset();
        try {
            InputStream data = getAssets().open("web/" + file);
            String type = mime(file);
            String encoding = type.startsWith("image/") ? null : "UTF-8";
            Map<String, String> headers = new HashMap<>();
            headers.put("Content-Security-Policy", CONTENT_SECURITY_POLICY);
            headers.put("X-Content-Type-Options", "nosniff");
            headers.put("Referrer-Policy", "no-referrer");
            return new WebResourceResponse(type, encoding, 200, "OK", headers, data);
        } catch (IOException e) {
            return missingAsset();
        }
    }

    private static String mime(String file) {
        if (file.endsWith(".html")) return "text/html";
        if (file.endsWith(".js")) return "application/javascript";
        if (file.endsWith(".css")) return "text/css";
        if (file.endsWith(".svg")) return "image/svg+xml";
        if (file.endsWith(".png")) return "image/png";
        if (file.endsWith(".webmanifest")) return "application/manifest+json";
        return "text/plain";
    }

    private static WebResourceResponse missingAsset() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                Collections.singletonMap("X-Content-Type-Options", "nosniff"), new ByteArrayInputStream(new byte[0]));
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == PICK_FILE && files != null) {
            files.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            files = null;
        } else if (code == SAVE_FILE) {
            byte[] content = pendingExport;
            pendingExport = null;
            if (result == RESULT_OK && data != null && data.getData() != null && content != null) {
                Uri destination = data.getData();
                documents.execute(() -> writeExport(destination, content));
            }
        }
    }

    private void writeExport(Uri destination, byte[] content) {
        try (OutputStream output = getContentResolver().openOutputStream(destination, "wt")) {
            if (output == null) throw new IOException("Couldn't open document");
            output.write(content);
            runOnUiThread(() -> notifyIfOpen(R.string.source_saved));
        } catch (IOException | SecurityException error) {
            runOnUiThread(() -> notifyIfOpen(R.string.source_save_error));
        }
    }

    private void notifyIfOpen(int message) {
        if (!isDestroyed() && !isFinishing()) Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }

    private class NativePlayer {
        @JavascriptInterface
        public boolean supportsDynamicLive() { return true; }
        @JavascriptInterface
        public boolean isTelevision() {
            return television;
        }

        @JavascriptInterface
        public boolean isTvDedicated() {
            return BuildConfig.TV_DEDICATED;
        }

        @JavascriptInterface
        public String getLanPushInfo() {
            return lanPushServer.getStatusJson().toString();
        }

        @JavascriptInterface
        public boolean usesNativeSourceReader() {
            return true;
        }

        @JavascriptInterface
        public boolean supportsHttpSources() {
            return true;
        }

        @JavascriptInterface
        public void play(String key, String address, String title, boolean live) {
            try {
                String json = new JSONArray().put(new JSONObject()
                        .put("key", key).put("url", address).put("title", title).put("live", live)).toString();
                playQueueWithEpg(json, 0, "[]");
            } catch (JSONException invalid) {
                runOnUiThread(() -> notifyIfOpen(R.string.playback_queue_error));
            }
        }

        @JavascriptInterface
        public void playQueue(String json, int selected) {
            playQueueWithEpg(json, selected, "[]");
        }

        @JavascriptInterface
        public void playQueueWithEpg(String json, int selected, String epgJson) {
            try {
                List<PlaybackSession.Entry> items = PlaybackSession.decodeQueue(json);
                if (selected < 0 || selected >= items.size()) return;
                PlaybackSession.Entry chosen = items.get(selected);
                List<PlaybackSession.Entry> playable = new ArrayList<>();
                for (PlaybackSession.Entry item : items) {
                    if (!item.urls.isEmpty()) playable.add(item);
                }
                int start = playable.indexOf(chosen);
                List<String> epgUrls = decodeStringArray(epgJson);
                if (start < 0) runOnUiThread(() -> notifyIfOpen(R.string.secure_address_required));
                else runOnUiThread(() -> showPlayer(playable, start, epgUrls));
            } catch (JSONException invalid) {
                runOnUiThread(() -> notifyIfOpen(R.string.playback_queue_error));
            }
        }

        @JavascriptInterface
        public void playDemo() {
            Uri url = Uri.parse("android.resource://" + getPackageName() + "/" + R.raw.playback_demo);
            PlaybackSession.Entry demo = new PlaybackSession.Entry("demo", "离线播放测试", "", "", "", "",
                    Collections.singletonList(url), Collections.emptyMap(), false, false);
            runOnUiThread(() -> showPlayer(Collections.singletonList(demo), 0, Collections.emptyList()));
        }

        @JavascriptInterface
        public void saveFile(String name, String mime, String content) {
            runOnUiThread(() -> {
                if (isDestroyed() || pendingExport != null) return;
                if (!"application/json".equals(mime) && !"audio/x-mpegurl".equals(mime)) return;
                pendingExport = content.getBytes(StandardCharsets.UTF_8);
                Intent picker = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                picker.addCategory(Intent.CATEGORY_OPENABLE);
                picker.setType(mime);
                picker.putExtra(Intent.EXTRA_TITLE, name);
                try {
                    startActivityForResult(picker, SAVE_FILE);
                } catch (ActivityNotFoundException error) {
                    pendingExport = null;
                    notifyIfOpen(R.string.source_save_error);
                }
            });
        }
    }

    private static List<String> decodeStringArray(String json) {
        List<String> result = new ArrayList<>();
        if (json == null || json.trim().isEmpty()) return result;
        try {
            JSONArray array = new JSONArray(json);
            for (int i = 0; i < array.length(); i++) {
                String value = array.optString(i, "").trim();
                if (!value.isEmpty() && !result.contains(value)) result.add(value);
            }
        } catch (JSONException ignored) {
            // Ignore malformed EPG list.
        }
        return result;
    }

    private void showPlayer(List<PlaybackSession.Entry> queue, int selected, List<String> epgUrls) {
        if (isFinishing() || isDestroyed()) return;
        if (queue.get(selected).urls.isEmpty()) {
            notifyIfOpen(R.string.secure_address_required);
            return;
        }
        closePlayer();
        web.setVisibility(View.GONE);
        playback = new PlaybackSession(this, queue, selected, epgUrls, positions, this::closePlayer, this::recordPlayback);
        root.addView(playback, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setPlayerFullscreen(true);
        playback.requestFocus();
    }

    private void dispatchLanPush(JSONObject payload) {
        String encoded = payload.toString();
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing()) return;
            if (playback != null && "search".equals(payload.optString("action"))) {
                closePlayer();
            }
            web.evaluateJavascript("window.onTVBoxLanPush?.(" + encoded + ")", null);
        });
    }

    private void recordPlayback(PlaybackSession.Entry entry) {
        try {
            web.evaluateJavascript("window.onTVBoxPlayback?.(" + entry.toJson() + ")", null);
        } catch (JSONException ignored) {
            // 播放可继续，单次记录无法序列化时跳过。
        }
    }

    private void closePlayer() {
        if (playback == null) return;
        playback.release();
        root.removeView(playback);
        playback = null;
        setPlayerFullscreen(false);
        web.setVisibility(View.VISIBLE);
        web.requestFocus();
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        return (playback != null && playback.handleKey(event)) || super.dispatchKeyEvent(event);
    }

    @Override
    public void onBackPressed() {
        if (playback != null) {
            if (!playback.handleBack()) {
                closePlayer();
            }
        } else {
            web.evaluateJavascript("Boolean(window.onTVBoxBack?.())", handled -> {
                if (!"true".equals(handled)) finish();
            });
        }
    }

    @Override
    protected void onPause() {
        if (playback != null) playback.suspend();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (playback != null) playback.resume();
    }

    @Override
    protected void onDestroy() {
        closePlayer();
        if (lanPushServer != null) lanPushServer.stop();
        if (files != null) files.onReceiveValue(null);
        documents.shutdown();
        root.removeView(web);
        web.destroy();
        super.onDestroy();
    }
}
