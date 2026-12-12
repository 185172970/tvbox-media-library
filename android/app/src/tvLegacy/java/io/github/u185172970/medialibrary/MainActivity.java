package io.github.u185172970.medialibrary;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.Base64;
import android.util.JsonReader;
import android.util.JsonToken;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.AdapterView;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.StringReader;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Dedicated Android 4.4 (API 19+) Native TVBox Client.
 * Runs completely natively without requiring modern Chromium WebView, keeping memory low (<25MB)
 * for legacy Android 4 TV boxes while supporting LAN QR push, VOD search/browse, live TV + EPG.
 */
public class MainActivity extends Activity {
    private static final String PREF_NAME = "tvbox_legacy";
    private static final String KEY_CONFIG_JSON = "config_json";
    private static final String KEY_CUSTOM_EPG = "custom_epg";
    private static final String KEY_USER_CONFIG_IMPORTED = "user_config_imported";
    private static final String KEY_TEST_SOURCE_ENABLED = "test_source_enabled";
    private volatile int configRevision;

    private static final class SiteDef {
        final String key;
        final String name;
        final String api;
        SiteDef(String key, String name, String api) {
            this.key = key;
            this.name = name;
            this.api = api;
        }
    }

    private static final class LiveDef {
        final String name;
        final String url;
        final String epg;
        LiveDef(String name, String url, String epg) {
            this.name = name;
            this.url = url;
            this.epg = epg;
        }
    }

    private static final class VodItem {
        final String id;
        final String name;
        final String note;
        final String year;
        final String area;
        final SiteDef site;
        VodItem(String id, String name, String note, String year, String area, SiteDef site) {
            this.id = id;
            this.name = name;
            this.note = note;
            this.year = year;
            this.area = area;
            this.site = site;
        }
    }

    private static final int SEARCH_WORKERS = 4;
    private final ThreadPoolExecutor io = new ThreadPoolExecutor(SEARCH_WORKERS, SEARCH_WORKERS,
            0, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>());
    private final ThreadPoolExecutor configIo = new ThreadPoolExecutor(1, 1,
            0, TimeUnit.MILLISECONDS, new ArrayBlockingQueue<>(1), new ThreadPoolExecutor.DiscardOldestPolicy());
    private final List<Future<?>> searchTasks = new ArrayList<>();
    private volatile int searchGeneration;

    private static final class ParsedSources {
        final List<SiteDef> sites = new ArrayList<>();
        final List<LiveDef> lives = new ArrayList<>();
        final List<String> epgUrls = new ArrayList<>();
        final Map<String, Map<String, String>> headerRules = new LinkedHashMap<>();
        List<LegacyPlaybackSession.Entry> channels = new ArrayList<>();

        boolean isEmpty() { return sites.isEmpty() && lives.isEmpty() && channels.isEmpty(); }
    }

    private List<SiteDef> sites = Collections.emptyList();
    private List<LiveDef> lives = Collections.emptyList();
    private List<String> epgUrls = new ArrayList<>();
    private Map<String, Map<String, String>> headerRules = Collections.emptyMap();

    private SharedPreferences prefs;
    private LanPushServer lanPushServer;
    private FrameLayout root;
    private LinearLayout mainShell;
    private FrameLayout contentHost;
    private TextView clockView;
    private TextView statusBanner;
    private LegacyPlaybackSession playback;

    private List<LegacyPlaybackSession.Entry> liveQueue = new ArrayList<>();
    private String activeKeyword = "";
    private boolean usingTestSource;
    private String currentTab = "home";
    private int activeSiteIndex = 0;

    private final Runnable clockTick = new Runnable() {
        @Override public void run() {
            if (clockView != null) {
                clockView.setText(new SimpleDateFormat("HH:mm", Locale.ROOT).format(new Date()));
            }
            if (root != null) root.postDelayed(this, 15_000);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        prefs = getSharedPreferences(PREF_NAME, MODE_PRIVATE);

        root = new FrameLayout(this);
        root.setBackgroundColor(0xFF111923);
        setContentView(root);

        mainShell = new LinearLayout(this);
        mainShell.setOrientation(LinearLayout.VERTICAL);
        root.addView(mainShell, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        buildTopBar();

        statusBanner = new TextView(this);
        statusBanner.setTextColor(0xFFC3F4E5);
        statusBanner.setBackgroundColor(0xFF193D37);
        statusBanner.setPadding(dp(16), dp(8), dp(16), dp(8));
        statusBanner.setVisibility(View.GONE);
        mainShell.addView(statusBanner, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        contentHost = new FrameLayout(this);
        contentHost.setPadding(dp(18), dp(12), dp(18), dp(14));
        mainShell.addView(contentHost, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        lanPushServer = new LanPushServer(new LanPushServer.PushListener() {
            @Override public void onPush(final JSONObject payload) {
                handleLanPush(payload);
            }
        });
        showHome();
        configIo.execute(() -> publishConfig(readInitialConfig(), ""));
    }

    private void buildTopBar() {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(0xFF141F29);
        bar.setPadding(dp(18), dp(10), dp(18), dp(10));

        TextView brand = new TextView(this);
        brand.setText("我的媒体库 TV · 安卓4兼容版");
        brand.setTextColor(0xFFA3EDD6);
        brand.setTextSize(18);
        brand.setTypeface(Typeface.DEFAULT_BOLD);
        bar.addView(brand);

        LinearLayout nav = new LinearLayout(this);
        nav.setOrientation(LinearLayout.HORIZONTAL);
        nav.setPadding(dp(20), 0, 0, 0);
        addNavBtn(nav, "首页", new Runnable() { @Override public void run() { showHome(); } });
        addNavBtn(nav, "点播", new Runnable() { @Override public void run() { showVod(""); } });
        addNavBtn(nav, "直播", new Runnable() { @Override public void run() { showLive(); } });
        addNavBtn(nav, "扫码配源", new Runnable() { @Override public void run() { showQrConfig(); } });
        bar.addView(nav, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        clockView = new TextView(this);
        clockView.setTextColor(0xFFA3EDD6);
        clockView.setTextSize(18);
        clockView.setTypeface(Typeface.DEFAULT_BOLD);
        bar.addView(clockView);

        mainShell.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
    }

    private void addNavBtn(LinearLayout parent, String label, final Runnable action) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setBackground(rounded(0xFF1D2D3D, 0xFF344658, dp(8)));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(42));
        lp.rightMargin = dp(8);
        b.setPadding(dp(14), 0, dp(14), 0);
        b.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { action.run(); } });
        parent.addView(b, lp);
    }

    private ParsedSources readInitialConfig() {
        if (prefs.getBoolean(KEY_TEST_SOURCE_ENABLED, false)) {
            return parseConfigText(readBundledAsset("bundled-sources.json"));
        }
        String saved = prefs.getString(KEY_CONFIG_JSON, "");
        if (saved != null && !prefs.getBoolean(KEY_USER_CONFIG_IMPORTED, false) && isOldBundledConfig(saved)) {
            return new ParsedSources();
        }
        return parseConfigText(saved);
    }

    private void publishConfig(ParsedSources config, String message) {
        boolean testing = prefs.getBoolean(KEY_TEST_SOURCE_ENABLED, false);
        String customEpg = prefs.getString(KEY_CUSTOM_EPG, "");
        if (customEpg != null && !customEpg.isEmpty() && !config.epgUrls.contains(customEpg)) {
            config.epgUrls.add(0, customEpg);
        }
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing()) return;
            configRevision++;
            sites = config.sites;
            lives = config.lives;
            liveQueue = config.channels;
            headerRules = config.headerRules;
            epgUrls = config.epgUrls;
            usingTestSource = testing;
            activeSiteIndex = Math.min(activeSiteIndex, Math.max(0, sites.size() - 1));
            if ("home".equals(currentTab)) showHome();
            if ("live".equals(currentTab)) showLive();
            if ("vod".equals(currentTab)) showVod(activeKeyword);
            if (!message.isEmpty()) showBanner(message);
        });
    }

    private void postBanner(String message) {
        runOnUiThread(() -> {
            if (!isDestroyed() && !isFinishing()) showBanner(message);
        });
    }

    private static boolean isOldBundledConfig(String saved) {
        try {
            // 旧版将出厂预置配置写入用户配置槽，只匹配该文件的完整内容。
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(saved.trim().getBytes(StandardCharsets.UTF_8));
            return "F7MOMdcxve2dt3jEmA4GQJIEFJD5+Y2RQncGaLkaN3U=".equals(Base64.encodeToString(digest, Base64.NO_WRAP));
        } catch (NoSuchAlgorithmException unavailable) {
            return false;
        }
    }

    private String readBundledAsset(String filename) {
        try (InputStream in = getAssets().open(filename)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int count;
            while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception unreadable) {
            return "";
        }
    }

    private void setUserConfig(String content, String message) {
        ParsedSources config = parseConfigText(content);
        if (config.isEmpty()) {
            postBanner("没有识别到可用的配置，已保留原有配置。");
            return;
        }
        if (!prefs.edit().putString(KEY_CONFIG_JSON, content)
                .putBoolean(KEY_USER_CONFIG_IMPORTED, true).putBoolean(KEY_TEST_SOURCE_ENABLED, false).commit()) {
            postBanner("保存配置失败，请检查存储空间。");
            return;
        }
        publishConfig(config, message + "（" + config.sites.size() + " 点播源 · "
                + (config.lives.size() + (config.channels.isEmpty() ? 0 : 1)) + " 直播）");
    }

    private void toggleBundledTestSource() {
        if (usingTestSource) {
            configIo.execute(() -> {
                if (prefs.edit().putBoolean(KEY_TEST_SOURCE_ENABLED, false).commit()) {
                    publishConfig(readInitialConfig(), "已退出测试配置，已恢复原有配置。");
                } else {
                    postBanner("保存配置失败，请检查存储空间。");
                }
            });
            return;
        }
        new AlertDialog.Builder(this)
                .setTitle("一键导入测试源")
                .setMessage("测试配置含第三方点播、直播和节目表地址。启用后，使用相关功能时会访问这些地址。"
                        + "请先核实内容使用权限，仅在确认有权使用时继续。原有配置会保留，可随时切回。")
                .setNegativeButton("取消", null)
                .setPositiveButton("确认导入并启用", (dialog, which) -> configIo.execute(() -> {
                    ParsedSources config = parseConfigText(readBundledAsset("bundled-sources.json"));
                    if (config.isEmpty()) {
                        postBanner("读取内置测试配置失败。");
                    } else if (prefs.edit().putBoolean(KEY_TEST_SOURCE_ENABLED, true).commit()) {
                        publishConfig(config, "已启用测试配置。可在首页切回我的配置。");
                    } else {
                        postBanner("保存配置失败，请检查存储空间。");
                    }
                })).show();
    }

    private static JSONObject parseJsonObject(String text) throws Exception {
        // JSONTokener uses recursion on API 19; validate nesting with the streaming reader first.
        try (JsonReader reader = new JsonReader(new StringReader(text))) {
            reader.setLenient(true);
            int depth = 0;
            for (JsonToken token = reader.peek(); token != JsonToken.END_DOCUMENT; token = reader.peek()) {
                switch (token) {
                    case BEGIN_ARRAY:
                    case BEGIN_OBJECT:
                        if (++depth > 64) throw new org.json.JSONException("JSON 内容嵌套过深");
                        if (token == JsonToken.BEGIN_ARRAY) reader.beginArray();
                        else reader.beginObject();
                        break;
                    case END_ARRAY: reader.endArray(); depth--; break;
                    case END_OBJECT: reader.endObject(); depth--; break;
                    case NAME: reader.nextName(); break;
                    default: reader.skipValue();
                }
            }
        }
        return new JSONObject(text);
    }

    private ParsedSources parseConfigText(String text) {
        ParsedSources config = new ParsedSources();
        if (text == null) return config;
        String trimmed = text.replace("\uFEFF", "").trim();
        if (trimmed.isEmpty()) return config;
        if (!trimmed.startsWith("{")) {
            config.channels = parseLiveChannels(trimmed, config.epgUrls);
            return config;
        }
        try {
            JSONObject obj = parseJsonObject(trimmed);
            JSONArray sArr = obj.optJSONArray("sites");
            if (sArr != null) {
                for (int i = 0; i < sArr.length(); i++) {
                    JSONObject s = sArr.optJSONObject(i);
                    if (s == null) continue;
                    String api = s.optString("api", "").trim();
                    if (!api.startsWith("http://") && !api.startsWith("https://")) continue;
                    if (api.endsWith(".js") || api.endsWith(".py")) continue;
                    String name = s.optString("name", "片源" + (i + 1));
                    String key = s.optString("key", "s" + i);
                    config.sites.add(new SiteDef(key, name, api));
                }
            }
            JSONArray lArr = obj.optJSONArray("lives");
            if (lArr != null) {
                for (int i = 0; i < lArr.length(); i++) {
                    JSONObject l = lArr.optJSONObject(i);
                    if (l == null) continue;
                    String url = l.optString("url", "").trim();
                    if (!url.startsWith("http://") && !url.startsWith("https://")) continue;
                    String epg = l.optString("epg", "").trim();
                    if (!epg.isEmpty() && !config.epgUrls.contains(epg)) config.epgUrls.add(epg);
                    config.lives.add(new LiveDef(l.optString("name", "直播源"), url, epg));
                }
            }
            JSONArray hArr = obj.optJSONArray("headers");
            if (hArr != null) {
                for (int i = 0; i < hArr.length(); i++) {
                    JSONObject h = hArr.optJSONObject(i);
                    if (h == null) continue;
                    String host = h.optString("host", "").trim();
                    JSONObject mapObj = h.optJSONObject("header");
                    if (host.isEmpty() || mapObj == null) continue;
                    Map<String, String> m = new HashMap<>();
                    Iterator<String> it = mapObj.keys();
                    while (it.hasNext()) {
                        String k = it.next();
                        m.put(k, mapObj.optString(k, ""));
                    }
                    config.headerRules.put(host, m);
                }
            }
        } catch (Exception ignored) {
            return new ParsedSources();
        }
        return config;
    }

    private void showBanner(String msg) {
        statusBanner.setText(msg);
        statusBanner.setVisibility(View.VISIBLE);
    }

    private void showHome() {
        cancelVodSearch();
        currentTab = "home";
        contentHost.removeAllViews();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);

        TextView intro = new TextView(this);
        intro.setText("电视大屏轻量原生模式（兼容 Android 4.4+）· 已就绪 " + sites.size() + " 个点播源 / " + lives.size() + " 个直播订阅");
        intro.setTextColor(0xFFA8B9C9);
        intro.setTextSize(15);
        intro.setPadding(0, 0, 0, dp(14));
        box.addView(intro);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        addBigTile(row, "看电视直播", "上下切台 · 节目表", 0xFF193A38, new Runnable() { @Override public void run() { showLive(); } });
        addBigTile(row, "点播浏览", sites.size() + " 个点播源", 0xFF1D3147, new Runnable() { @Override public void run() { showVod(""); } });
        addBigTile(row, "手机扫码配源", "推链接 / JSON / 搜片", 0xFF2B2745, new Runnable() { @Override public void run() { showQrConfig(); } });
        addBigTile(row, usingTestSource ? "切回我的配置" : "一键导入测试源",
                usingTestSource ? "当前已启用测试配置" : "第三方地址，确认后启用", 0xFF1B2735,
                this::toggleBundledTestSource);
        box.addView(row);

        TextView note = new TextView(this);
        note.setText("免责声明：本应用仅为本地媒体播放与配置管理工具，不托管任何内容；请仅使用自有或已获合法授权的媒体源。");
        note.setTextColor(0xFF7D92A6);
        note.setTextSize(12);
        note.setPadding(0, dp(24), 0, 0);
        box.addView(note);

        contentHost.addView(box);
    }

    private void addBigTile(LinearLayout row, String title, String sub, int bg, final Runnable action) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setFocusable(true);
        card.setClickable(true);
        card.setPadding(dp(16), dp(20), dp(16), dp(20));
        card.setBackground(rounded(bg, 0xFF3A5268, dp(12)));
        TextView t = new TextView(this);
        t.setText(title);
        t.setTextColor(Color.WHITE);
        t.setTextSize(18);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        TextView s = new TextView(this);
        s.setText(sub);
        s.setTextColor(0xFFA8B9C9);
        s.setTextSize(13);
        s.setPadding(0, dp(6), 0, 0);
        card.addView(t);
        card.addView(s);
        card.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { action.run(); } });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(120), 1f);
        lp.rightMargin = dp(10);
        row.addView(card, lp);
    }

    private void cancelVodSearch() {
        searchGeneration++;
        for (Future<?> request : searchTasks) request.cancel(true);
        searchTasks.clear();
        io.purge();
    }

    private void showVod(final String keyword) {
        cancelVodSearch();
        final int generation = searchGeneration;
        currentTab = "vod";
        activeKeyword = keyword;
        contentHost.removeAllViews();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        final EditText searchInput = new EditText(this);
        searchInput.setHint("输入片名搜索（也可用手机扫码远程推送搜片）");
        searchInput.setText(keyword);
        searchInput.setTextColor(Color.WHITE);
        searchInput.setHintTextColor(0xFF7D92A6);
        searchInput.setSingleLine(true);
        top.addView(searchInput, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button goSearch = new Button(this);
        goSearch.setText("搜片");
        goSearch.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                showVod(searchInput.getText().toString().trim());
            }
        });
        top.addView(goSearch);

        Button switchSite = new Button(this);
        switchSite.setText(sites.isEmpty() ? "无源" : "片源: " + sites.get(Math.min(activeSiteIndex, sites.size() - 1)).name);
        switchSite.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                if (sites.isEmpty()) return;
                String[] names = new String[sites.size()];
                for (int i = 0; i < sites.size(); i++) names[i] = sites.get(i).name;
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("选择点播片源")
                        .setSingleChoiceItems(names, activeSiteIndex, new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface d, int which) {
                                d.dismiss();
                                activeSiteIndex = which;
                                showVod("");
                            }
                        }).show();
            }
        });
        top.addView(switchSite);
        box.addView(top);

        final TextView stateText = new TextView(this);
        stateText.setTextColor(0xFFA8B9C9);
        stateText.setPadding(0, dp(8), 0, dp(8));
        stateText.setText(keyword.isEmpty() ? "正在加载最新片单…" : "正在并发搜索「" + keyword + "」…");
        box.addView(stateText);

        final ListView listView = new ListView(this);
        listView.setDividerHeight(dp(4));
        final List<VodItem> vodItems = new ArrayList<>();
        final BaseAdapter adapter = new BaseAdapter() {
            @Override public int getCount() { return vodItems.size(); }
            @Override public Object getItem(int p) { return vodItems.get(p); }
            @Override public long getItemId(int p) { return p; }
            @Override public View getView(int pos, View cv, ViewGroup parent) {
                TextView tv = cv instanceof TextView ? (TextView) cv : new TextView(MainActivity.this);
                VodItem item = vodItems.get(pos);
                tv.setText(item.name + "  [" + item.site.name + (item.note.isEmpty() ? "" : " · " + item.note) + "]");
                tv.setTextColor(Color.WHITE);
                tv.setTextSize(15);
                tv.setPadding(dp(12), dp(12), dp(12), dp(12));
                tv.setBackground(rounded(0xFF192531, 0xFF2D4154, dp(8)));
                return tv;
            }
        };
        listView.setAdapter(adapter);
        listView.setOnItemClickListener(new AdapterView.OnItemClickListener() {
            @Override public void onItemClick(AdapterView<?> p, View v, int pos, long id) {
                if (pos >= 0 && pos < vodItems.size()) openVodDetail(vodItems.get(pos));
            }
        });
        box.addView(listView, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        contentHost.addView(box);

        if (sites.isEmpty()) {
            stateText.setText("当前没有点播源，请先到「扫码配源」添加配置。");
            return;
        }

        final List<SiteDef> targets = keyword.isEmpty()
                ? Collections.singletonList(sites.get(Math.min(activeSiteIndex, sites.size() - 1)))
                : new ArrayList<>(sites);

        final int workerCount = Math.min(SEARCH_WORKERS, targets.size());
        final int[] completed = {0};
        for (int worker = 0; worker < workerCount; worker++) {
            final int first = worker;
            searchTasks.add(io.submit(() -> {
                for (int i = first; i < targets.size(); i += workerCount) {
                    if (generation != searchGeneration || Thread.currentThread().isInterrupted()) return;
                    List<VodItem> batch = searchSite(targets.get(i), keyword);
                    runOnUiThread(() -> {
                        if (generation != searchGeneration || isDestroyed()) return;
                        completed[0]++;
                        vodItems.addAll(batch);
                        adapter.notifyDataSetChanged();
                        if (!vodItems.isEmpty()) stateText.setText("已加载 " + vodItems.size() + " 部影片");
                        else if (completed[0] == targets.size()) stateText.setText("未找到可用影片，请更换关键词或片源。");
                    });
                }
            }));
        }
    }

    private List<VodItem> searchSite(SiteDef site, String keyword) {
        List<VodItem> batch = new ArrayList<>();
        try {
            String sep = site.api.contains("?") ? "&" : "?";
            String url = site.api + sep + "ac=detail&pg=1";
            if (!keyword.isEmpty()) url += "&wd=" + URLEncoder.encode(keyword, "UTF-8");
            SourceReader.Result result = SourceReader.read(url, null, 8000);
            JSONArray items = parseJsonObject(result.text.trim().replace("\uFEFF", "")).optJSONArray("list");
            if (items == null) return batch;
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item == null) continue;
                String id = item.optString("vod_id", "").trim();
                String name = item.optString("vod_name", "").trim();
                if (!id.isEmpty() && !name.isEmpty()) {
                    batch.add(new VodItem(id, name, item.optString("vod_remarks", ""),
                            item.optString("vod_year", ""), item.optString("vod_area", ""), site));
                }
            }
        } catch (Exception ignored) {
        }
        return batch;
    }

    private void openVodDetail(final VodItem item) {
        final int generation = searchGeneration;
        final Map<String, Map<String, String>> rules = headerRules;
        Toast.makeText(this, "正在获取「" + item.name + "」选集…", Toast.LENGTH_SHORT).show();
        io.execute(new Runnable() {
            @Override public void run() {
                try {
                    String sep = item.site.api.contains("?") ? "&" : "?";
                    SourceReader.Result res = SourceReader.read(item.site.api + sep + "ac=detail&ids=" + URLEncoder.encode(item.id, "UTF-8"), null, 9000);
                    JSONObject json = parseJsonObject(res.text.trim().replace("\uFEFF", ""));
                    JSONArray list = json.optJSONArray("list");
                    if (list == null || list.length() == 0) return;
                    JSONObject info = list.getJSONObject(0);
                    String playUrl = info.optString("vod_play_url", "");
                    final List<LegacyPlaybackSession.Entry> eps = parseEpisodes(item, playUrl, rules);
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            if (generation != searchGeneration || isDestroyed()) return;
                            if (eps.isEmpty()) {
                                Toast.makeText(MainActivity.this, "该片暂无可播线路", Toast.LENGTH_SHORT).show();
                                return;
                            }
                            if (eps.size() == 1) {
                                openPlayer(eps, 0);
                                return;
                            }
                            String[] names = new String[eps.size()];
                            for (int i = 0; i < eps.size(); i++) names[i] = eps.get(i).subtitle;
                            new AlertDialog.Builder(MainActivity.this)
                                    .setTitle(item.name)
                                    .setItems(names, new DialogInterface.OnClickListener() {
                                        @Override public void onClick(DialogInterface d, int which) {
                                            if (generation == searchGeneration) openPlayer(eps, which);
                                        }
                                    }).show();
                        }
                    });
                } catch (Exception ignored) {
                }
            }
        });
    }

    private List<LegacyPlaybackSession.Entry> parseEpisodes(VodItem item, String vodPlayUrl,
            Map<String, Map<String, String>> rules) {
        List<LegacyPlaybackSession.Entry> out = new ArrayList<>();
        if (vodPlayUrl == null || vodPlayUrl.trim().isEmpty()) return out;
        String[] groups = vodPlayUrl.split("\\$\\$\\$");
        String bestGroup = groups[0];
        for (String g : groups) {
            if (g.toLowerCase(Locale.ROOT).contains(".m3u8")) { bestGroup = g; break; }
        }
        String[] segs = bestGroup.split("#");
        for (int i = 0; i < segs.length; i++) {
            String seg = segs[i].trim();
            if (seg.isEmpty()) continue;
            int idx = seg.indexOf('$');
            String epName = idx >= 0 ? seg.substring(0, idx).trim() : ("第" + (i + 1) + "集");
            String url = idx >= 0 ? seg.substring(idx + 1).trim() : seg;
            if (!url.startsWith("http://") && !url.startsWith("https://")) continue;
            if (url.endsWith(".html") || url.endsWith(".htm")) continue;
            Map<String, String> h = matchHeaders(url, rules);
            out.add(new LegacyPlaybackSession.Entry(item.site.key + ":" + item.id + ":" + i,
                    item.name, epName, "", "", "", Collections.singletonList(url), h, false));
        }
        return out;
    }

    private static Map<String, String> matchHeaders(String url, Map<String, Map<String, String>> rules) {
        Map<String, String> out = new HashMap<>();
        try {
            java.net.URL target = new java.net.URL(url);
            String host = target.getHost().toLowerCase(Locale.ROOT);
            int port = target.getPort();
            String authority = port == -1 || port == target.getDefaultPort() ? host : host + ":" + port;
            for (Map.Entry<String, Map<String, String>> rule : rules.entrySet()) {
                String pattern = rule.getKey().toLowerCase(Locale.ROOT);
                if (pattern.length() <= 1024 && matchesHost(pattern.contains(":") ? authority : host, pattern)) {
                    out.putAll(rule.getValue());
                }
            }
        } catch (java.net.MalformedURLException ignored) {
        }
        return out;
    }

    private static boolean matchesHost(String host, String pattern) {
        String[] parts = pattern.split("\\*", -1);
        if (parts.length == 1) return host.equals(pattern);
        String prefix = parts[0];
        String suffix = parts[parts.length - 1];
        if (!host.startsWith(prefix) || !host.endsWith(suffix)) return false;
        int offset = prefix.length();
        int end = host.length() - suffix.length();
        for (int i = 1; i < parts.length - 1; i++) {
            if (parts[i].isEmpty()) continue;
            int index = host.indexOf(parts[i], offset);
            if (index < 0 || index + parts[i].length() > end) return false;
            offset = index + parts[i].length();
        }
        return offset <= end;
    }

    private void showLive() {
        cancelVodSearch();
        currentTab = "live";
        contentHost.removeAllViews();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);

        final TextView state = new TextView(this);
        state.setTextColor(0xFFA8B9C9);
        state.setPadding(0, 0, 0, dp(8));
        box.addView(state);

        final ListView listView = new ListView(this);
        listView.setDividerHeight(dp(4));
        final List<LegacyPlaybackSession.Entry> channels = liveQueue;
        final BaseAdapter adapter = new BaseAdapter() {
            @Override public int getCount() { return channels.size(); }
            @Override public Object getItem(int p) { return channels.get(p); }
            @Override public long getItemId(int p) { return p; }
            @Override public View getView(int pos, View cv, ViewGroup parent) {
                TextView tv = cv instanceof TextView ? (TextView) cv : new TextView(MainActivity.this);
                LegacyPlaybackSession.Entry ch = channels.get(pos);
                tv.setText(String.format(Locale.ROOT, "%02d  %s  [%s · %d 线]", pos + 1, ch.title, ch.group, ch.urls.size()));
                tv.setTextColor(Color.WHITE);
                tv.setTextSize(15);
                tv.setPadding(dp(12), dp(12), dp(12), dp(12));
                tv.setBackground(rounded(0xFF192531, 0xFF2D4154, dp(8)));
                return tv;
            }
        };
        listView.setAdapter(adapter);
        listView.setOnItemClickListener(new AdapterView.OnItemClickListener() {
            @Override public void onItemClick(AdapterView<?> p, View v, int pos, long id) {
                if (pos >= 0 && pos < channels.size()) openPlayer(channels, pos);
            }
        });
        box.addView(listView, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        contentHost.addView(box);

        if (!channels.isEmpty()) {
            state.setText("已就绪 " + channels.size() + " 个频道（遥控器上下切台 · 左右换线 · OK 看节目表）");
            return;
        }
        if (lives.isEmpty()) {
            state.setText("暂无直播订阅，请到「扫码配源」添加。");
            return;
        }
        state.setText("正在读取直播频道列表…");
        final int requestedRevision = configRevision;
        final List<LiveDef> requestedSources = new ArrayList<>(lives);
        io.execute(new Runnable() {
            @Override public void run() {
                final Map<String, LegacyPlaybackSession.Entry> merged = new LinkedHashMap<>();
                final List<String> playlistEpgUrls = new ArrayList<>();
                for (LiveDef live : requestedSources) {
                    if (requestedRevision != configRevision) return;
                    try {
                        List<LegacyPlaybackSession.Entry> parsed;
                        if (DynamicLiveProvider.isCatalog(live.url)) {
                            parsed = new ArrayList<>();
                            for (DynamicLiveProvider.Channel channel : DynamicLiveProvider.get(MainActivity.this).catalog()) {
                                List<String> urls = new ArrayList<>(); urls.add(channel.url);
                                parsed.add(new LegacyPlaybackSession.Entry("dynamic:" + channel.id, channel.name, "", channel.group,
                                        "", "", urls, Collections.<String, String>emptyMap(), true));
                            }
                        } else if (prefs.getBoolean(KEY_TEST_SOURCE_ENABLED, false)
                                && live.url.equals("https://raw.githubusercontent.com/185172970/tvbox-media-library/main/samples/verified-live.m3u")) {
                            parsed = parseLiveChannels(readBundledAsset("verified-live.m3u"), playlistEpgUrls);
                        } else {
                            SourceReader.Result res = SourceReader.read(live.url, null, 10_000);
                            parsed = parseLiveChannels(res.text, playlistEpgUrls);
                        }
                        for (LegacyPlaybackSession.Entry ch : parsed) {
                            LegacyPlaybackSession.Entry ex = merged.get(ch.key);
                            if (ex == null) {
                                merged.put(ch.key, ch);
                            } else {
                                for (String u : ch.urls) if (!ex.urls.contains(u)) ex.urls.add(u);
                            }
                        }
                    } catch (Exception ignored) {
                    }
                }
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (requestedRevision != configRevision || box.getParent() != contentHost || isDestroyed()) return;
                        for (String url : playlistEpgUrls) if (!epgUrls.contains(url)) epgUrls.add(url);
                        channels.clear();
                        channels.addAll(merged.values());
                        adapter.notifyDataSetChanged();
                        state.setText(channels.isEmpty()
                                ? "直播列表暂不可达，请检查网络或通过扫码更换直播源。"
                                : "已加载 " + channels.size() + " 个频道（点击进入全屏播放，上下键切台）");
                    }
                });
            }
        });
    }

    private List<LegacyPlaybackSession.Entry> parseLiveChannels(String text, List<String> playlistEpgUrls) {
        Map<String, LegacyPlaybackSession.Entry> map = new LinkedHashMap<>();
        if (text == null) return Collections.emptyList();
        boolean isM3u = text.contains("#EXTINF");
        String group = "直播";
        String pendingName = null;
        String pendingTvgId = "";
        String pendingTvgName = "";
        Pattern attrRe = Pattern.compile("([a-zA-Z0-9_-]+)=\"([^\"]*)\"");

        for (String rawLine : text.split("\\r?\\n")) {
            String line = rawLine.trim();
            if (line.isEmpty()) continue;
            if (isM3u) {
                if (line.startsWith("#EXTM3U")) {
                    Matcher m = attrRe.matcher(line);
                    while (m.find()) {
                        String k = m.group(1).toLowerCase(Locale.ROOT);
                        if (k.equals("x-tvg-url") || k.equals("url-tvg")) {
                            for (String u : m.group(2).split("[,;\\s]+")) {
                                if (u.startsWith("http") && !playlistEpgUrls.contains(u)) playlistEpgUrls.add(u);
                            }
                        }
                    }
                    continue;
                }
                if (line.startsWith("#EXTINF")) {
                    int comma = line.lastIndexOf(',');
                    pendingName = comma >= 0 ? line.substring(comma + 1).trim() : "";
                    pendingTvgId = "";
                    pendingTvgName = "";
                    group = "直播";
                    Matcher m = attrRe.matcher(comma >= 0 ? line.substring(0, comma) : line);
                    while (m.find()) {
                        String k = m.group(1).toLowerCase(Locale.ROOT);
                        String v = m.group(2).trim();
                        if (k.equals("group-title") && !v.isEmpty()) group = v;
                        else if (k.equals("tvg-id")) pendingTvgId = v;
                        else if (k.equals("tvg-name")) pendingTvgName = v;
                    }
                    if (pendingName.isEmpty()) pendingName = pendingTvgName;
                    continue;
                }
                if (line.startsWith("#")) continue;
                if (pendingName != null && !pendingName.isEmpty() && (line.startsWith("http://") || line.startsWith("https://") || line.startsWith("rtsp://"))) {
                    addChannel(map, group, pendingName, pendingTvgId, pendingTvgName, line);
                    pendingName = null;
                }
            } else {
                if (line.contains("#genre#")) {
                    group = line.split(",")[0].trim();
                    if (group.isEmpty()) group = "直播";
                    continue;
                }
                if (line.startsWith("#") || line.startsWith("//")) continue;
                int comma = line.indexOf(',');
                if (comma <= 0) continue;
                String name = line.substring(0, comma).trim();
                String rest = line.substring(comma + 1).trim();
                for (String u : rest.split("#")) {
                    String addr = u.trim();
                    if (addr.startsWith("http://") || addr.startsWith("https://") || addr.startsWith("rtsp://")) {
                        addChannel(map, group, name, "", "", addr);
                    }
                }
            }
        }
        return new ArrayList<>(map.values());
    }

    private void addChannel(Map<String, LegacyPlaybackSession.Entry> map, String group, String name, String tvgId, String tvgName, String url) {
        String key = group + "::" + name;
        LegacyPlaybackSession.Entry ex = map.get(key);
        if (ex == null) {
            List<String> urls = new ArrayList<>();
            urls.add(url);
            map.put(key, new LegacyPlaybackSession.Entry(key, name, "", group, tvgId, tvgName, urls, Collections.<String, String>emptyMap(), true));
        } else if (!ex.urls.contains(url)) {
            ex.urls.add(url);
        }
    }

    private void showQrConfig() {
        cancelVodSearch();
        currentTab = "qr";
        contentHost.removeAllViews();
        JSONObject info = lanPushServer.getStatusJson();
        String url = info.optString("url", "");
        String qrData = info.optString("qr", "");

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackground(rounded(0xFF182534, 0xFF355068, dp(14)));
        row.setPadding(dp(22), dp(22), dp(22), dp(22));

        ImageView qrImg = new ImageView(this);
        qrImg.setBackgroundColor(Color.WHITE);
        qrImg.setPadding(dp(10), dp(10), dp(10), dp(10));
        if (qrData.startsWith("data:image/png;base64,")) {
            byte[] bytes = Base64.decode(qrData.substring("data:image/png;base64,".length()), Base64.DEFAULT);
            Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            if (bmp != null) qrImg.setImageBitmap(bmp);
        }
        LinearLayout.LayoutParams qrLp = new LinearLayout.LayoutParams(dp(220), dp(220));
        qrLp.rightMargin = dp(24);
        row.addView(qrImg, qrLp);

        LinearLayout right = new LinearLayout(this);
        right.setOrientation(LinearLayout.VERTICAL);

        TextView h = new TextView(this);
        h.setText("手机扫码配置 / 维护源（局域网离线推送）");
        h.setTextColor(0xFFA3EDD6);
        h.setTextSize(20);
        h.setTypeface(Typeface.DEFAULT_BOLD);
        right.addView(h);

        TextView desc = new TextView(this);
        desc.setText("1. 手机与电视连接同一 Wi-Fi / 路由器\n2. 手机微信或浏览器扫描左侧二维码\n3. 直接推送订阅链接、粘贴 JSON/M3U、上传文件、设置 EPG 或远程搜片");
        desc.setTextColor(0xFFD2E0EC);
        desc.setTextSize(14);
        desc.setPadding(0, dp(10), 0, dp(12));
        right.addView(desc);

        TextView addr = new TextView(this);
        addr.setText(url.isEmpty() ? "未检测到局域网 IP，请先连接网络" : "推送地址：" + url);
        addr.setTextColor(0xFFA3EDD6);
        addr.setTextSize(17);
        addr.setTypeface(Typeface.DEFAULT_BOLD);
        right.addView(addr);

        Button refresh = new Button(this);
        refresh.setText("刷新二维码 / IP");
        refresh.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { showQrConfig(); } });
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rLp.topMargin = dp(12);
        right.addView(refresh, rLp);

        row.addView(right, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        contentHost.addView(row);
    }

    private void handleLanPush(final JSONObject payload) {
        String action = payload.optString("action", "");
        if ("search".equals(action)) {
            String keyword = payload.optString("keyword").trim();
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing()) return;
                closePlayer();
                showBanner("收到手机远程搜片：「" + keyword + "」");
                showVod(keyword);
            });
        } else if ("epg".equals(action)) {
            String url = payload.optString("url").trim();
            configIo.execute(() -> {
                if (!prefs.edit().putString(KEY_CUSTOM_EPG, url).commit()) {
                    postBanner("保存 EPG 地址失败，请检查存储空间。");
                    return;
                }
                runOnUiThread(() -> {
                    if (isDestroyed() || isFinishing()) return;
                    if (!epgUrls.contains(url)) epgUrls.add(0, url);
                    showBanner("已更新 EPG 节目表地址：" + url);
                });
            });
        } else if ("text".equals(action)) {
            String content = payload.optString("content").trim();
            configIo.execute(() -> setUserConfig(content, "手机推送配置已生效"));
        } else if ("url".equals(action)) {
            String url = payload.optString("url").trim();
            configIo.execute(() -> {
                try {
                    setUserConfig(SourceReader.read(url, null, 15_000).text, "已拉取手机推送的订阅");
                } catch (Exception error) {
                    postBanner("拉取手机推送地址失败，请检查地址是否可访问");
                }
            });
        }
    }

    private void openPlayer(List<LegacyPlaybackSession.Entry> queue, int selected) {
        closePlayer();
        mainShell.setVisibility(View.GONE);
        playback = new LegacyPlaybackSession(this, queue, selected, epgUrls, prefs, new Runnable() {
            @Override public void run() { closePlayer(); }
        });
        root.addView(playback, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        playback.requestFocus();
    }

    private void closePlayer() {
        if (playback == null) return;
        playback.release();
        root.removeView(playback);
        playback = null;
        mainShell.setVisibility(View.VISIBLE);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        return (playback != null && playback.handleKey(event)) || super.dispatchKeyEvent(event);
    }

    @Override
    public void onBackPressed() {
        if (playback != null) {
            if (!playback.handleBack()) closePlayer();
            return;
        }
        if (!"home".equals(currentTab)) {
            showHome();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onStart() {
        super.onStart();
        root.post(clockTick);
    }

    @Override
    protected void onStop() {
        root.removeCallbacks(clockTick);
        super.onStop();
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
        root.removeCallbacks(clockTick);
        closePlayer();
        cancelVodSearch();
        if (lanPushServer != null) lanPushServer.stop();
        io.shutdownNow();
        configIo.shutdownNow();
        super.onDestroy();
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private GradientDrawable rounded(int fill, int stroke, int radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setStroke(dp(1), stroke);
        d.setCornerRadius(radius);
        return d;
    }
}
