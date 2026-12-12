package io.github.u185172970.medialibrary;

import android.app.AlertDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.ProgressBar;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.URLDecoder;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.IntConsumer;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.SSLException;

@UnstableApi
final class PlaybackSession extends FrameLayout {
    static final class Entry {
        final String key;
        final String title;
        final String subtitle;
        final String group;
        final String tvgId;
        final String tvgName;
        final List<Uri> urls;
        final Map<String, String> headers;
        final boolean live;
        final boolean recordable;

        Entry(String key, String title, String subtitle, String group, String tvgId, String tvgName,
              List<Uri> urls, Map<String, String> headers, boolean live, boolean recordable) {
            this.key = key;
            this.title = title;
            this.subtitle = subtitle;
            this.group = group == null ? "" : group;
            this.tvgId = tvgId == null ? "" : tvgId;
            this.tvgName = tvgName == null ? "" : tvgName;
            this.urls = urls;
            this.headers = headers == null ? Collections.emptyMap() : headers;
            this.live = live;
            this.recordable = recordable;
        }

        static Entry fromJson(JSONObject object) {
            List<Uri> urls = new ArrayList<>();
            addUrl(urls, object.optString("url"));
            JSONArray alternatives = object.optJSONArray("alternatives");
            if (alternatives != null) {
                for (int index = 0; index < alternatives.length(); index++) {
                    addUrl(urls, alternatives.optString(index));
                }
            }
            Map<String, String> headers = new HashMap<>();
            JSONObject headerObj = object.optJSONObject("headers");
            if (headerObj != null) {
                Iterator<String> keys = headerObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    String v = headerObj.optString(k, "").trim();
                    if (!v.isEmpty()) headers.put(k, v);
                }
            }
            return new Entry(
                    object.optString("key"),
                    object.optString("title", "媒体"),
                    object.optString("subtitle"),
                    object.optString("group"),
                    object.optString("tvgId"),
                    object.optString("tvgName"),
                    urls,
                    headers,
                    object.optBoolean("live"),
                    true
            );
        }

        private static void addUrl(List<Uri> urls, String rawValue) {
            if (rawValue == null) return;
            String trimmed = rawValue.trim();
            if (trimmed.isEmpty()) return;
            int pipe = trimmed.indexOf('|');
            String clean = pipe > 0 ? trimmed.substring(0, pipe).trim() : trimmed;
            Uri parsed = Uri.parse(clean);
            if (SourceReader.isPlayableProtocol(parsed.getScheme())
                    && (parsed.getHost() != null && !parsed.getHost().isEmpty()
                        || "android.resource".equalsIgnoreCase(parsed.getScheme()))) {
                Uri keep = Uri.parse(trimmed);
                if (!urls.contains(keep)) urls.add(keep);
            }
        }

        JSONObject toJson() throws JSONException {
            JSONObject result = new JSONObject();
            result.put("key", key);
            result.put("title", title);
            result.put("subtitle", subtitle);
            if (!group.isEmpty()) result.put("group", group);
            result.put("url", urls.get(0).toString());
            result.put("live", live);
            JSONArray alternatives = new JSONArray();
            for (int i = 1; i < urls.size(); i++) alternatives.put(urls.get(i).toString());
            result.put("alternatives", alternatives);
            return result;
        }

        String label() {
            return subtitle.isEmpty() ? title : title + " · " + subtitle;
        }
    }

    static List<Entry> decodeQueue(String json) throws JSONException {
        JSONArray rows = new JSONArray(json);
        List<Entry> result = new ArrayList<>();
        for (int index = 0; index < rows.length(); index++) result.add(Entry.fromJson(rows.getJSONObject(index)));
        return result;
    }

    private static final float[] SPEEDS = {0.75f, 1f, 1.25f, 1.5f, 2f};
    private static final int[] RESIZE_MODES = {
            AspectRatioFrameLayout.RESIZE_MODE_FIT,
            AspectRatioFrameLayout.RESIZE_MODE_FILL,
            AspectRatioFrameLayout.RESIZE_MODE_ZOOM,
            AspectRatioFrameLayout.RESIZE_MODE_FIXED_WIDTH
    };
    private static final String[] RESIZE_LABELS = {"自适应", "铺满", "裁剪", "等宽"};

    private final List<Entry> queue;
    private final SharedPreferences positions;
    private final Runnable close;
    private final Consumer<Entry> onReady;
    private final EpgRepository epgRepository;

    private final FrameLayout stage;
    private final PlayerView playerView;
    private final ProgressBar bufferingSpinner;
    private final TextView statusNotice;

    // 底部控制面板
    private final LinearLayout panel;
    private final TextView title;
    private final TextView positionLabel;
    private final SeekBar timeline;
    private final Button previous;
    private final Button next;
    private final Button playPause;
    private final Button select;
    private final Button chooseLine;
    private final Button speedButton;
    private final Button aspectButton;

    // 直播切台 OSD 卡片（类似 TVBox 底部信息栏）
    private final LinearLayout osdBar;
    private final TextView osdNumber;
    private final TextView osdTitle;
    private final TextView osdMeta;
    private final TextView osdNow;
    private final TextView osdNext;
    private final ProgressBar osdProgress;

    // 右上角数字选台缓冲提示
    private final TextView digitBadge;
    private final StringBuilder digitBuffer = new StringBuilder();

    // TVBox 经典三栏直播抽屉：分组 | 频道 | 节目表(EPG)
    private final LinearLayout drawerOverlay;
    private final ListView groupListView;
    private final ListView channelListView;
    private final ListView epgListView;
    private final TextView epgHeader;
    private final TextView epgEmpty;
    private final List<String> groupNames = new ArrayList<>();
    private final Map<String, List<Integer>> groupIndices = new LinkedHashMap<>();
    private int selectedGroupPos = 0;
    private List<Integer> currentGroupChannels = new ArrayList<>();
    private List<EpgRepository.Program> drawerPrograms = new ArrayList<>();
    private int drawerProgramHighlight = -1;
    private String epgRequestedKey = "";

    private final GroupAdapter groupAdapter = new GroupAdapter();
    private final ChannelAdapter channelAdapter = new ChannelAdapter();
    private final EpgAdapter epgAdapter = new EpgAdapter();

    private final Runnable tick = this::updatePosition;
    private final Runnable hide = this::hideControls;
    private final Runnable hideOsd = this::hideLiveOsd;
    private final Runnable commitDigits = this::applyDigitChannel;

    private ExoPlayer player;
    private final ThreadPoolExecutor dynamicResolver = new ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>());
    private Future<?> resolving;
    private boolean released, dynamicRenewed, forceDynamicNext, reconnectOnResume;
    private AlertDialog dialog;
    private int entryIndex;
    private int lineIndex;
    private int lastPosition;
    private float speed = 1f;
    private int resizeIndex = 0;
    private boolean finished;
    private boolean forcedHlsAttempt;
    private boolean refererRetryAttempt;
    private int playbackSeq;
    private float touchStartX;
    private float touchStartY;

    PlaybackSession(Context context, List<Entry> queue, int startAt, List<String> epgUrls,
                    SharedPreferences positions, Runnable close, Consumer<Entry> onReady) {
        super(context);
        this.queue = queue;
        this.positions = positions;
        this.close = close;
        this.onReady = onReady;
        this.epgRepository = new EpgRepository(epgUrls);
        setBackgroundColor(Color.BLACK);
        setFocusable(true);
        setFocusableInTouchMode(true);

        buildGroupIndex();

        // 1. 视频画布层（Media3 PlayerView）
        stage = new FrameLayout(context);
        addView(stage, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        playerView = new PlayerView(context);
        playerView.setUseController(false);
        playerView.setKeepScreenOn(true);
        playerView.setResizeMode(RESIZE_MODES[resizeIndex]);
        playerView.setShutterBackgroundColor(Color.BLACK);
        stage.addView(playerView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        bufferingSpinner = new ProgressBar(context);
        LayoutParams spinLp = new LayoutParams(dp(44), dp(44), Gravity.CENTER);
        bufferingSpinner.setVisibility(GONE);
        stage.addView(bufferingSpinner, spinLp);

        statusNotice = new TextView(context);
        statusNotice.setTextColor(0xFFF2F6FA);
        statusNotice.setTextSize(15);
        statusNotice.setGravity(Gravity.CENTER);
        statusNotice.setPadding(dp(20), dp(12), dp(20), dp(12));
        statusNotice.setBackground(roundedBox(0xCC111A26, 0xFF31475C, dp(12)));
        statusNotice.setVisibility(GONE);
        LayoutParams noticeLp = new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        noticeLp.setMargins(dp(24), 0, dp(24), 0);
        stage.addView(statusNotice, noticeLp);

        // 2. 直播切台 OSD 信息栏
        osdBar = new LinearLayout(context);
        osdBar.setOrientation(LinearLayout.HORIZONTAL);
        osdBar.setGravity(Gravity.CENTER_VERTICAL);
        osdBar.setPadding(dp(18), dp(14), dp(18), dp(14));
        osdBar.setBackground(roundedBox(0xE0101A26, 0xFF2D4357, dp(14)));
        osdBar.setVisibility(GONE);

        osdNumber = new TextView(context);
        osdNumber.setTextColor(0xFFA3EDD6);
        osdNumber.setTextSize(28);
        osdNumber.setTypeface(Typeface.DEFAULT_BOLD);
        osdNumber.setPadding(0, 0, dp(16), 0);
        osdBar.addView(osdNumber);

        LinearLayout osdBody = new LinearLayout(context);
        osdBody.setOrientation(LinearLayout.VERTICAL);
        osdBar.addView(osdBody, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout osdTopRow = new LinearLayout(context);
        osdTopRow.setOrientation(LinearLayout.HORIZONTAL);
        osdTopRow.setGravity(Gravity.CENTER_VERTICAL);
        osdBody.addView(osdTopRow);

        osdTitle = label(18);
        osdTitle.setTypeface(Typeface.DEFAULT_BOLD);
        osdTitle.setSingleLine(true);
        osdTitle.setEllipsize(TextUtils.TruncateAt.END);
        osdTopRow.addView(osdTitle, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        osdMeta = label(13);
        osdMeta.setTextColor(0xFFA8B9C9);
        osdTopRow.addView(osdMeta);

        osdNow = label(14);
        osdNow.setTextColor(0xFFF2F6FA);
        osdNow.setSingleLine(true);
        osdNow.setEllipsize(TextUtils.TruncateAt.END);
        osdBody.addView(osdNow);

        osdProgress = new ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal);
        osdProgress.setMax(100);
        osdProgress.setVisibility(GONE);
        LinearLayout.LayoutParams progLp = new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(4));
        progLp.topMargin = dp(4);
        progLp.bottomMargin = dp(4);
        osdBody.addView(osdProgress, progLp);

        osdNext = label(12);
        osdNext.setTextColor(0xFFA8B9C9);
        osdNext.setSingleLine(true);
        osdNext.setEllipsize(TextUtils.TruncateAt.END);
        osdBody.addView(osdNext);

        LayoutParams osdLp = new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        osdLp.setMargins(dp(20), 0, dp(20), dp(22));
        addView(osdBar, osdLp);

        // 3. 右上角数字选台角标
        digitBadge = new TextView(context);
        digitBadge.setTextColor(0xFFA3EDD6);
        digitBadge.setTextSize(34);
        digitBadge.setTypeface(Typeface.DEFAULT_BOLD);
        digitBadge.setPadding(dp(18), dp(10), dp(18), dp(10));
        digitBadge.setBackground(roundedBox(0xE0101A26, 0xFFA3EDD6, dp(12)));
        digitBadge.setVisibility(GONE);
        LayoutParams digitLp = new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.END);
        digitLp.setMargins(0, dp(24), dp(24), 0);
        addView(digitBadge, digitLp);

        // 4. 底部控制面板（点播 & 直播设置栏）
        panel = new LinearLayout(context);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(16), dp(10), dp(16), dp(12));
        panel.setBackgroundColor(0xE6111923);
        addView(panel, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));

        title = label(18);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        positionLabel = label(13);
        positionLabel.setTextColor(0xFFA8B9C9);
        panel.addView(title);
        panel.addView(positionLabel);

        timeline = new SeekBar(context);
        timeline.setContentDescription("播放进度");
        timeline.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar view, int value, boolean fromUser) {
                if (fromUser && player != null) {
                    lastPosition = value;
                    player.seekTo(value);
                    refreshHideTimer();
                }
            }
            @Override public void onStartTrackingTouch(SeekBar view) { removeCallbacks(hide); }
            @Override public void onStopTrackingTouch(SeekBar view) { refreshHideTimer(); }
        });
        panel.addView(timeline, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        HorizontalScrollView scroll = new HorizontalScrollView(context);
        scroll.setHorizontalScrollBarEnabled(false);
        panel.addView(scroll);
        LinearLayout buttons = new LinearLayout(context);
        buttons.setGravity(Gravity.CENTER_VERTICAL);
        scroll.addView(buttons);
        addButton(buttons, "返回", close);
        previous = addButton(buttons, "上一个", () -> move(-1));
        playPause = addButton(buttons, "暂停", this::togglePlayback);
        next = addButton(buttons, "下一个", () -> move(1));
        select = addButton(buttons, "频道/节目表", this::openSelection);
        chooseLine = addButton(buttons, "线路", this::chooseLine);
        aspectButton = addButton(buttons, "画面:自适应", this::cycleResizeMode);
        speedButton = addButton(buttons, "1×", this::chooseSpeed);
        addButton(buttons, "重连", () -> start(entryIndex, lineIndex, lastPosition, false, false));

        // 5. TVBox 经典三栏直播抽屉（分组 | 频道 | 节目表）
        drawerOverlay = new LinearLayout(context);
        drawerOverlay.setOrientation(LinearLayout.HORIZONTAL);
        drawerOverlay.setBackgroundColor(0x99060B11);
        drawerOverlay.setVisibility(GONE);

        LinearLayout drawerSheet = new LinearLayout(context);
        drawerSheet.setOrientation(LinearLayout.HORIZONTAL);
        drawerSheet.setBackgroundColor(0xF0111A26);
        drawerSheet.setPadding(dp(8), dp(14), dp(8), dp(14));
        drawerOverlay.addView(drawerSheet, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.78f));

        View dismissArea = new View(context);
        dismissArea.setOnClickListener(v -> closeDrawer());
        drawerOverlay.addView(dismissArea, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.22f));

        // 第 1 列：分组
        LinearLayout colGroups = buildDrawerColumn("分组");
        groupListView = buildDrawerList();
        groupListView.setAdapter(groupAdapter);
        groupListView.setOnItemClickListener((parent, view, position, id) -> selectDrawerGroup(position, true));
        groupListView.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) {
                if (drawerOverlay.getVisibility() == VISIBLE && position != selectedGroupPos) {
                    selectDrawerGroup(position, false);
                }
            }
            @Override public void onNothingSelected(android.widget.AdapterView<?> parent) {}
        });
        colGroups.addView(groupListView, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));
        drawerSheet.addView(colGroups, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.26f));

        drawerSheet.addView(divider());

        // 第 2 列：频道
        LinearLayout colChannels = buildDrawerColumn("频道");
        channelListView = buildDrawerList();
        channelListView.setAdapter(channelAdapter);
        channelListView.setOnItemClickListener((parent, view, position, id) -> {
            if (position >= 0 && position < currentGroupChannels.size()) {
                int target = currentGroupChannels.get(position);
                closeDrawer();
                if (target != entryIndex) start(target, 0, -1, false, false);
                else showLiveOsd();
            }
        });
        channelListView.setOnItemSelectedListener(new android.widget.AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(android.widget.AdapterView<?> parent, View view, int position, long id) {
                if (drawerOverlay.getVisibility() == VISIBLE && position >= 0 && position < currentGroupChannels.size()) {
                    loadDrawerEpg(queue.get(currentGroupChannels.get(position)));
                }
            }
            @Override public void onNothingSelected(android.widget.AdapterView<?> parent) {}
        });
        colChannels.addView(channelListView, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));
        drawerSheet.addView(colChannels, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.36f));

        drawerSheet.addView(divider());

        // 第 3 列：节目表 (EPG)
        LinearLayout colEpg = new LinearLayout(context);
        colEpg.setOrientation(LinearLayout.VERTICAL);
        colEpg.setPadding(dp(8), 0, dp(8), 0);

        epgHeader = new TextView(context);
        epgHeader.setText("节目表");
        epgHeader.setTextColor(0xFFA3EDD6);
        epgHeader.setTextSize(15);
        epgHeader.setTypeface(Typeface.DEFAULT_BOLD);
        epgHeader.setPadding(dp(6), dp(4), dp(6), dp(8));
        colEpg.addView(epgHeader);

        epgEmpty = new TextView(context);
        epgEmpty.setTextColor(0xFFA8B9C9);
        epgEmpty.setTextSize(13);
        epgEmpty.setPadding(dp(6), dp(12), dp(6), dp(12));
        epgEmpty.setVisibility(GONE);
        colEpg.addView(epgEmpty);

        epgListView = buildDrawerList();
        epgListView.setAdapter(epgAdapter);
        colEpg.addView(epgListView, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));
        drawerSheet.addView(colEpg, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.38f));

        addView(drawerOverlay, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // 触屏手势：左半屏呼出直播抽屉、上下滑动切台、右半屏/点播呼出底栏
        stage.setOnTouchListener((v, event) -> handleStageTouch(event));

        start(startAt, 0, -1, false, false);
        post(tick);
    }

    private void buildGroupIndex() {
        groupNames.clear();
        groupIndices.clear();
        if (queue.isEmpty()) return;
        for (int i = 0; i < queue.size(); i++) {
            String g = queue.get(i).group;
            if (g.isEmpty()) g = "全部频道";
            groupIndices.computeIfAbsent(g, k -> new ArrayList<>()).add(i);
        }
        if (groupIndices.size() > 1) {
            List<Integer> all = new ArrayList<>();
            for (int i = 0; i < queue.size(); i++) all.add(i);
            groupNames.add("全部");
            groupIndices.put("全部", all);
            for (String key : new ArrayList<>(groupIndices.keySet())) {
                if (!"全部".equals(key)) groupNames.add(key);
            }
        } else {
            groupNames.addAll(groupIndices.keySet());
        }
    }

    private LinearLayout buildDrawerColumn(String heading) {
        LinearLayout col = new LinearLayout(getContext());
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(dp(6), 0, dp(6), 0);
        TextView head = new TextView(getContext());
        head.setText(heading);
        head.setTextColor(0xFFA3EDD6);
        head.setTextSize(15);
        head.setTypeface(Typeface.DEFAULT_BOLD);
        head.setPadding(dp(8), dp(4), dp(8), dp(8));
        col.addView(head);
        return col;
    }

    private ListView buildDrawerList() {
        ListView list = new ListView(getContext());
        list.setDivider(null);
        list.setDividerHeight(dp(4));
        list.setItemsCanFocus(false);
        list.setChoiceMode(ListView.CHOICE_MODE_SINGLE);
        return list;
    }

    private View divider() {
        View line = new View(getContext());
        line.setBackgroundColor(0xFF283A4C);
        line.setLayoutParams(new LinearLayout.LayoutParams(dp(1), LayoutParams.MATCH_PARENT));
        return line;
    }

    private GradientDrawable roundedBox(int fill, int stroke, int radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setStroke(dp(1), stroke);
        d.setCornerRadius(radius);
        return d;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private TextView label(int size) {
        TextView text = new TextView(getContext());
        text.setTextColor(Color.WHITE);
        text.setTextSize(size);
        text.setMaxLines(2);
        return text;
    }

    private Button addButton(LinearLayout row, String label, Runnable action) {
        Button button = new Button(getContext());
        button.setText(label);
        button.setAllCaps(false);
        button.setMinHeight(dp(44));
        button.setFocusable(true);
        button.setOnClickListener(view -> action.run());
        button.setOnFocusChangeListener((view, focused) -> {
            if (focused) refreshHideTimer();
        });
        row.addView(button, new LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));
        return button;
    }

    private Entry current() { return queue.get(entryIndex); }

    private boolean isPlaying() { return player != null && player.isPlaying(); }

    private void start(int index, int line, int resume, boolean forceHls, boolean addReferer) {
        if (released) return;
        if (resolving != null) { resolving.cancel(true); resolving = null; dynamicResolver.purge(); }
        if (index != entryIndex || line != lineIndex || !forceDynamicNext) dynamicRenewed = false;
        final boolean forceDynamic = forceDynamicNext;
        forceDynamicNext = false;
        removeCallbacks(hide);
        remember();
        releasePlayerOnly();
        playbackSeq++;
        int mySeq = playbackSeq;
        entryIndex = index;
        lineIndex = line;
        finished = false;
        forcedHlsAttempt = forceHls;
        refererRetryAttempt = addReferer;
        Entry entry = current();
        lastPosition = resume >= 0 ? resume : (entry.recordable && !entry.live ? positions.getInt(entry.key, 0) : 0);

        statusNotice.setVisibility(GONE);
        title.setText(entry.label());
        positionLabel.setText("正在加载…");
        previous.setText(entry.live ? "上一台" : "上一集");
        next.setText(entry.live ? "下一台" : "下一集");
        select.setText(entry.live ? "频道/节目表" : "选集");
        previous.setEnabled(entry.live ? queue.size() > 1 : entryIndex > 0);
        next.setEnabled(entry.live ? queue.size() > 1 : entryIndex + 1 < queue.size());
        select.setVisibility(queue.size() > 1 || entry.live ? VISIBLE : GONE);
        chooseLine.setVisibility(entry.urls.size() > 1 ? VISIBLE : GONE);
        chooseLine.setText("线路 " + (lineIndex + 1) + "/" + entry.urls.size());
        speedButton.setVisibility(entry.live ? GONE : VISIBLE);
        speedButton.setEnabled(false);
        timeline.setVisibility(entry.live ? GONE : VISIBLE);
        timeline.setEnabled(false);
        timeline.setProgress(0);
        timeline.setSecondaryProgress(0);
        playPause.setEnabled(false);
        playPause.setText("暂停");

        if (entry.live) {
            panel.setVisibility(GONE);
            showLiveOsd();
        } else {
            osdBar.setVisibility(GONE);
            panel.setVisibility(VISIBLE);
        }

        if (entry.urls.isEmpty()) {
            showSoftNotice(entry.live ? "当前频道暂无可用信号，请按上下键切换频道" : "暂无可用播放线路");
            return;
        }

        Uri rawUri = entry.urls.get(lineIndex);
        ParsedSource parsed = parseUrlAndHeaders(rawUri.toString(), entry.headers, addReferer);
        bufferingSpinner.setVisibility(VISIBLE);

        if (entry.live && DynamicLiveProvider.channelId(parsed.uri.toString()) != null) {
            positionLabel.setText("正在获取直播地址…");
            resolving = dynamicResolver.submit(() -> {
                try {
                    DynamicLiveProvider.Resolved result = DynamicLiveProvider.get(getContext()).resolve(parsed.uri.toString(), entry.title, forceDynamic);
                    post(() -> {
                        if (released || playbackSeq != mySeq) return;
                        prepareMedia(entry, new ParsedSource(Uri.parse(result.url), parsed.userAgent, parsed.headers), mySeq, false, result.mime);
                    });
                } catch (Exception error) {
                    post(() -> { if (!released && playbackSeq == mySeq) dynamicFailure(entry, error.getMessage()); });
                }
            });
            return;
        }
        prepareMedia(entry, parsed, mySeq, forceHls, null);
    }

    private void dynamicFailure(Entry entry, String message) {
        if (!dynamicRenewed) {
            dynamicRenewed = true; forceDynamicNext = true;
            start(entryIndex, lineIndex, lastPosition, false, false);
        } else if (lineIndex + 1 < entry.urls.size()) {
            start(entryIndex, lineIndex + 1, lastPosition, false, false);
        } else {
            showSoftNotice(message == null ? "动态直播暂时不可用，请重新取流或切换线路" : message);
        }
    }

    private void prepareMedia(Entry entry, ParsedSource parsed, int mySeq, boolean forceHls, String dynamicMime) {

        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
                .setUserAgent(parsed.userAgent)
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(15_000)
                .setReadTimeoutMs(20_000);
        if (!parsed.headers.isEmpty()) {
            httpFactory.setDefaultRequestProperties(parsed.headers);
        }
        DataSource.Factory upstreamFactory = new DefaultDataSource.Factory(getContext(), httpFactory);
        DataSource.Factory dataSourceFactory = upstreamFactory;
        if (!entry.live) {
            SimpleCache cache = getOrCreateMediaCache(getContext());
            if (cache != null) {
                dataSourceFactory = new CacheDataSource.Factory()
                        .setCache(cache)
                        .setUpstreamDataSourceFactory(upstreamFactory)
                        .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR);
            }
        }
        DefaultMediaSourceFactory mediaSourceFactory = new DefaultMediaSourceFactory(dataSourceFactory);

        ExoPlayer exo = new ExoPlayer.Builder(getContext())
                .setLoadControl(buildLoadControl(entry.live))
                .setMediaSourceFactory(mediaSourceFactory)
                .build();
        player = exo;
        playerView.setPlayer(exo);

        exo.addListener(new Player.Listener() {
            private boolean recorded;

            @Override
            public void onPlaybackStateChanged(int state) {
                if (playbackSeq != mySeq || player != exo) return;
                if (state == Player.STATE_BUFFERING) {
                    bufferingSpinner.setVisibility(VISIBLE);
                } else if (state == Player.STATE_READY) {
                    bufferingSpinner.setVisibility(GONE);
                    statusNotice.setVisibility(GONE);
                    playPause.setEnabled(true);
                    speedButton.setEnabled(!entry.live);
                    if (!entry.live && speed != 1f) {
                        exo.setPlaybackParameters(new PlaybackParameters(speed));
                    }
                    // 拖动和重新缓冲也会触发 READY，同一次播放只向 WebView 回传一次历史。
                    if (entry.recordable && !entry.live && !recorded) {
                        recorded = true;
                        onReady.accept(entry);
                    }
                    updateControls();
                    if (!entry.live) refreshHideTimer();
                } else if (state == Player.STATE_ENDED) {
                    bufferingSpinner.setVisibility(GONE);
                    finished = true;
                    if (entry.recordable && !entry.live) positions.edit().remove(entry.key).apply();
                    if (!entry.live && entryIndex + 1 < queue.size()) {
                        start(entryIndex + 1, 0, -1, false, false);
                    } else {
                        playPause.setText("重播");
                        updateControls();
                        reveal(true);
                    }
                }
            }

            @Override
            public void onIsPlayingChanged(boolean playing) {
                if (playbackSeq != mySeq || player != exo) return;
                updateControls();
                if (playing && panel.getVisibility() == VISIBLE) refreshHideTimer();
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                if (playbackSeq != mySeq || player != exo) return;
                bufferingSpinner.setVisibility(GONE);
                if (dynamicMime != null) { dynamicFailure(entry, "直播连接中断，重新取流后仍不可用，请切换线路"); return; }

                // 1) 若收到 401/403 且尚未自动补齐 Referer，重试一次
                int httpCode = extractHttpCode(error);
                if (!refererRetryAttempt && (httpCode == 403 || httpCode == 401)
                        && !parsed.headers.containsKey("Referer") && !parsed.headers.containsKey("referer")) {
                    start(entryIndex, lineIndex, lastPosition, forcedHlsAttempt, true);
                    return;
                }
                // 2) 若解析格式/容器失败或未知 IO 错误，尝试强制以 HLS 协议再试一次
                if (!hasTlsError(error) && !forcedHlsAttempt && isLikelyHlsFallback(error, parsed.uri)) {
                    start(entryIndex, lineIndex, lastPosition, true, refererRetryAttempt);
                    return;
                }
                // 3) 有下一条备用线路则静默自动切线
                if (lineIndex + 1 < entry.urls.size()) {
                    start(entryIndex, lineIndex + 1, lastPosition, false, false);
                    return;
                }
                String reason = hasTlsError(error) ? "HTTPS 证书验证或握手失败"
                        : httpCode > 0 ? "HTTP " + httpCode
                        : error.getErrorCodeName();
                showSoftNotice((entry.live ? "当前频道暂时无法播放" : "当前线路暂时无法播放")
                        + "（" + reason + "）");
            }
        });

        MediaItem.Builder itemBuilder = new MediaItem.Builder().setUri(parsed.uri);
        String guessedMime = dynamicMime != null ? dynamicMime : forceHls ? MimeTypes.APPLICATION_M3U8 : guessMimeType(parsed.uri);
        if (guessedMime != null) {
            itemBuilder.setMimeType(guessedMime);
        }
        exo.setMediaItem(itemBuilder.build());
        if (!entry.live && lastPosition > 0) {
            exo.seekTo(lastPosition);
        }
        exo.setPlayWhenReady(true);
        exo.prepare();
        requestFocus();
    }

    private static final class ParsedSource {
        final Uri uri;
        final String userAgent;
        final Map<String, String> headers;

        ParsedSource(Uri uri, String userAgent, Map<String, String> headers) {
            this.uri = uri;
            this.userAgent = userAgent;
            this.headers = headers;
        }
    }

    /** 解析 TVBox 常见的 `url|User-Agent=...&Referer=...` 附加请求头语法 */
    private static ParsedSource parseUrlAndHeaders(String raw, Map<String, String> baseHeaders, boolean addReferer) {
        String address = raw.trim();
        Map<String, String> headers = new HashMap<>(baseHeaders);
        int pipe = address.indexOf('|');
        if (pipe > 0) {
            String headerPart = address.substring(pipe + 1);
            address = address.substring(0, pipe).trim();
            for (String pair : headerPart.split("&")) {
                int eq = pair.indexOf('=');
                if (eq <= 0) continue;
                String key = urlDecode(pair.substring(0, eq)).trim();
                String value = urlDecode(pair.substring(eq + 1)).trim();
                if (!key.isEmpty() && !value.isEmpty()) headers.put(key, value);
            }
        }
        Uri uri = Uri.parse(address);
        String ua = SourceReader.DEFAULT_USER_AGENT;
        String uaKey = null;
        for (String key : headers.keySet()) {
            if ("user-agent".equalsIgnoreCase(key)) {
                ua = headers.get(key);
                uaKey = key;
                break;
            }
        }
        if (uaKey != null) headers.remove(uaKey);
        if (addReferer && uri.getScheme() != null && uri.getHost() != null) {
            String origin = uri.getScheme() + "://" + uri.getHost() + "/";
            headers.put("Referer", origin);
            headers.put("Origin", uri.getScheme() + "://" + uri.getHost());
        }
        return new ParsedSource(uri, ua, headers);
    }

    private static String urlDecode(String value) {
        try {
            return URLDecoder.decode(value, StandardCharsets.UTF_8.name());
        } catch (Exception ignored) {
            return value;
        }
    }

    private static String guessMimeType(Uri uri) {
        String full = uri.toString().toLowerCase(Locale.ROOT);
        String path = uri.getPath() == null ? "" : uri.getPath().toLowerCase(Locale.ROOT);
        if (path.endsWith(".m3u8") || path.endsWith(".m3u") || full.contains(".m3u8") || full.contains("type=m3u8")) {
            return MimeTypes.APPLICATION_M3U8;
        }
        if (path.endsWith(".mpd") || full.contains(".mpd")) {
            return MimeTypes.APPLICATION_MPD;
        }
        if (path.endsWith(".ism") || path.endsWith(".isml")) {
            return MimeTypes.APPLICATION_SS;
        }
        return null;
    }

    private static boolean isLikelyHlsFallback(PlaybackException error, Uri uri) {
        if ("android.resource".equalsIgnoreCase(uri.getScheme())) return false;
        if (MimeTypes.APPLICATION_M3U8.equals(guessMimeType(uri))) return false;
        int code = error.errorCode;
        return code == PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED
                || code == PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED
                || code == PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED
                || code == PlaybackException.ERROR_CODE_IO_UNSPECIFIED;
    }

    private static boolean hasTlsError(PlaybackException error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof SSLException || cause instanceof java.security.cert.CertificateException) return true;
        }
        return false;
    }

    private static int extractHttpCode(PlaybackException error) {
        Throwable cause = error.getCause();
        while (cause != null) {
            if (cause instanceof HttpDataSource.InvalidResponseCodeException http) {
                return http.responseCode;
            }
            cause = cause.getCause();
        }
        return -1;
    }

    private static final long VOD_DISK_CACHE_BYTES = 256L * 1024L * 1024L;
    private static final int VOD_TARGET_BUFFER_BYTES = 96 * 1024 * 1024;
    private static SimpleCache sharedMediaCache;

    private static synchronized SimpleCache getOrCreateMediaCache(Context context) {
        if (sharedMediaCache != null) return sharedMediaCache;
        try {
            Context app = context.getApplicationContext();
            File dir = new File(app.getCacheDir(), "media_cache");
            sharedMediaCache = new SimpleCache(
                    dir,
                    new LeastRecentlyUsedCacheEvictor(VOD_DISK_CACHE_BYTES),
                    new StandaloneDatabaseProvider(app)
            );
            return sharedMediaCache;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static DefaultLoadControl buildLoadControl(boolean live) {
        if (live) {
            return new DefaultLoadControl.Builder()
                    .setBufferDurationsMs(15_000, 45_000, 1_000, 5_000)
                    .setBackBuffer(5_000, false)
                    .build();
        }
        return new DefaultLoadControl.Builder()
                .setBufferDurationsMs(60_000, 180_000, 1_200, 4_500)
                .setTargetBufferBytes(VOD_TARGET_BUFFER_BYTES)
                .setPrioritizeTimeOverSizeThresholds(true)
                .setBackBuffer(30_000, true)
                .build();
    }

    private void releasePlayerOnly() {
        if (player == null) return;
        ExoPlayer old = player;
        player = null;
        playerView.setPlayer(null);
        old.stop();
        old.release();
    }

    private void showSoftNotice(String message) {
        if (current().recordable && !current().live && lastPosition > 0) {
            positions.edit().putInt(current().key, lastPosition).apply();
        }
        bufferingSpinner.setVisibility(GONE);
        playPause.setEnabled(false);
        timeline.setEnabled(false);
        speedButton.setEnabled(false);
        positionLabel.setText(message);
        statusNotice.setText(message);
        statusNotice.setVisibility(VISIBLE);
        if (!current().live) {
            panel.setVisibility(VISIBLE);
            removeCallbacks(hide);
        } else {
            showLiveOsd();
        }
    }

    private boolean move(int direction) {
        if (queue.size() <= 1) return false;
        int nextIndex;
        if (current().live) {
            nextIndex = (entryIndex + direction + queue.size()) % queue.size();
        } else {
            nextIndex = entryIndex + direction;
            if (nextIndex < 0 || nextIndex >= queue.size()) return false;
        }
        start(nextIndex, 0, -1, false, false);
        return true;
    }

    private boolean switchLineBy(int delta) {
        Entry entry = current();
        if (entry.urls.size() <= 1) return false;
        int nextLine = (lineIndex + delta + entry.urls.size()) % entry.urls.size();
        Toast.makeText(getContext(), "已切换到线路 " + (nextLine + 1) + "/" + entry.urls.size(), Toast.LENGTH_SHORT).show();
        start(entryIndex, nextLine, lastPosition, false, false);
        return true;
    }

    private void openSelection() {
        if (current().live) {
            openDrawer();
        } else {
            chooseEntry();
        }
    }

    private void openDrawer() {
        removeCallbacks(hide);
        removeCallbacks(hideOsd);
        panel.setVisibility(GONE);
        osdBar.setVisibility(GONE);

        // 定位到当前频道所属分组
        Entry cur = current();
        int targetGroup = 0;
        if (!cur.group.isEmpty()) {
            int idx = groupNames.indexOf(cur.group);
            if (idx >= 0) targetGroup = idx;
        }
        selectDrawerGroup(targetGroup, false);
        drawerOverlay.setVisibility(VISIBLE);
        int channelPos = currentGroupChannels.indexOf(entryIndex);
        if (channelPos >= 0) {
            channelListView.setSelection(channelPos);
        }
        loadDrawerEpg(cur);
        channelListView.requestFocus();
    }

    private void closeDrawer() {
        if (drawerOverlay.getVisibility() != VISIBLE) return;
        drawerOverlay.setVisibility(GONE);
        requestFocus();
    }

    private void selectDrawerGroup(int groupPosition, boolean focusChannels) {
        if (groupPosition < 0 || groupPosition >= groupNames.size()) return;
        selectedGroupPos = groupPosition;
        String name = groupNames.get(groupPosition);
        currentGroupChannels = groupIndices.getOrDefault(name, Collections.emptyList());
        groupAdapter.notifyDataSetChanged();
        channelAdapter.notifyDataSetChanged();
        if (!currentGroupChannels.isEmpty()) {
            int pos = currentGroupChannels.indexOf(entryIndex);
            int target = pos >= 0 ? pos : 0;
            channelListView.setSelection(target);
            loadDrawerEpg(queue.get(currentGroupChannels.get(target)));
        }
        if (focusChannels) channelListView.requestFocus();
    }

    private void loadDrawerEpg(Entry channel) {
        epgHeader.setText(channel.title + " · 节目表");
        if (!epgRepository.hasSources()) {
            drawerPrograms = Collections.emptyList();
            drawerProgramHighlight = -1;
            epgAdapter.notifyDataSetChanged();
            epgEmpty.setText("当前订阅未配置 EPG 节目表地址。\n可在配置 JSON 的 lives[].epg 或 M3U 的 x-tvg-url 中提供 EPG 接口。");
            epgEmpty.setVisibility(VISIBLE);
            return;
        }
        String reqKey = channel.key;
        epgRequestedKey = reqKey;
        epgEmpty.setText("正在加载今日节目表…");
        epgEmpty.setVisibility(VISIBLE);
        drawerPrograms = Collections.emptyList();
        drawerProgramHighlight = -1;
        epgAdapter.notifyDataSetChanged();
        epgRepository.load(channel.title, channel.tvgId, channel.tvgName, programs -> post(() -> {
            if (!reqKey.equals(epgRequestedKey)) return;
            drawerPrograms = programs;
            EpgRepository.CurrentState state = EpgRepository.findCurrent(programs, System.currentTimeMillis());
            drawerProgramHighlight = state.index;
            epgAdapter.notifyDataSetChanged();
            if (programs.isEmpty()) {
                epgEmpty.setText("暂无该频道的今日节目单。");
                epgEmpty.setVisibility(VISIBLE);
            } else {
                epgEmpty.setVisibility(GONE);
                if (drawerProgramHighlight >= 0) {
                    epgListView.setSelection(Math.max(0, drawerProgramHighlight - 2));
                }
            }
        }));
    }

    private void showLiveOsd() {
        Entry entry = current();
        if (!entry.live) return;
        removeCallbacks(hideOsd);
        osdNumber.setText(String.format(Locale.ROOT, "%02d", entryIndex + 1));
        osdTitle.setText(entry.title);
        String lineInfo = entry.urls.size() > 1 ? " · 线路 " + (lineIndex + 1) + "/" + entry.urls.size() : "";
        osdMeta.setText((entry.group.isEmpty() ? "直播" : entry.group) + lineInfo);
        osdNow.setText(epgRepository.hasSources() ? "正在获取当前节目…" : "按确定键打开频道/节目表 · 上下切台 · 左右换线");
        osdNext.setText("提示：遥控器上下切台，左右切换线路，OK 键看节目表");
        osdProgress.setVisibility(GONE);
        osdBar.setVisibility(VISIBLE);
        postDelayed(hideOsd, 4000);

        if (epgRepository.hasSources()) {
            String key = entry.key;
            epgRepository.load(entry.title, entry.tvgId, entry.tvgName, programs -> post(() -> {
                if (!current().key.equals(key)) return;
                EpgRepository.CurrentState state = EpgRepository.findCurrent(programs, System.currentTimeMillis());
                if (state.current != null) {
                    osdNow.setText("正在播出：" + state.current.start + "-" + state.current.end + " " + state.current.title);
                    osdProgress.setProgress(Math.round(state.progress * 100));
                    osdProgress.setVisibility(VISIBLE);
                } else {
                    osdNow.setText("暂无当前节目信息");
                    osdProgress.setVisibility(GONE);
                }
                if (state.next != null) {
                    osdNext.setText("即将播出：" + state.next.start + " " + state.next.title);
                } else {
                    osdNext.setText("按确定键查看完整节目表 · 上下切台 · 左右换线");
                }
            }));
        }
    }

    private void appendDigit(int digit) {
        if (!current().live || queue.size() <= 1) return;
        removeCallbacks(commitDigits);
        if (digitBuffer.length() >= 4) digitBuffer.setLength(0);
        digitBuffer.append(digit);
        digitBadge.setText(digitBuffer.toString());
        digitBadge.setVisibility(VISIBLE);
        postDelayed(commitDigits, 1200);
    }

    private void applyDigitChannel() {
        digitBadge.setVisibility(GONE);
        if (digitBuffer.length() == 0) return;
        try {
            int num = Integer.parseInt(digitBuffer.toString());
            digitBuffer.setLength(0);
            int target = num - 1;
            if (target >= 0 && target < queue.size()) {
                if (target != entryIndex) start(target, 0, -1, false, false);
                else showLiveOsd();
            } else {
                Toast.makeText(getContext(), "台号 " + num + " 超出范围（1-" + queue.size() + "）", Toast.LENGTH_SHORT).show();
            }
        } catch (NumberFormatException ignored) {
            digitBuffer.setLength(0);
        }
    }

    private void cycleResizeMode() {
        resizeIndex = (resizeIndex + 1) % RESIZE_MODES.length;
        playerView.setResizeMode(RESIZE_MODES[resizeIndex]);
        aspectButton.setText("画面:" + RESIZE_LABELS[resizeIndex]);
        Toast.makeText(getContext(), "画面比例：" + RESIZE_LABELS[resizeIndex], Toast.LENGTH_SHORT).show();
        refreshHideTimer();
    }

    private void chooseEntry() {
        String[] labels = queue.stream().map(Entry::label).toArray(String[]::new);
        showChoices(current().live ? "选择频道" : "选择剧集", labels, entryIndex,
                selected -> { if (selected != entryIndex) start(selected, 0, -1, false, false); });
    }

    private void chooseLine() {
        String[] labels = new String[current().urls.size()];
        for (int index = 0; index < labels.length; index++) {
            Uri u = current().urls.get(index);
            String host = u.getHost();
            labels[index] = "线路 " + (index + 1) + (host != null && !host.isEmpty() ? " (" + host + ")" : "");
        }
        showChoices("选择线路", labels, lineIndex,
                selected -> { if (selected != lineIndex) start(entryIndex, selected, lastPosition, false, false); });
    }

    private void chooseSpeed() {
        String[] labels = new String[SPEEDS.length];
        int active = 0;
        for (int index = 0; index < labels.length; index++) {
            labels[index] = SPEEDS[index] + "×";
            if (SPEEDS[index] == speed) active = index;
        }
        showChoices("播放倍速", labels, active, selected -> applySpeed(SPEEDS[selected]));
    }

    private void showChoices(String heading, String[] labels, int selection, IntConsumer choose) {
        removeCallbacks(hide);
        dialog = new AlertDialog.Builder(getContext())
                .setTitle(heading)
                .setSingleChoiceItems(labels, selection, (popup, index) -> {
                    popup.dismiss();
                    choose.accept(index);
                })
                .setNegativeButton("取消", null)
                .create();
        dialog.setOnDismissListener(popup -> refreshHideTimer());
        dialog.show();
    }

    private void applySpeed(float value) {
        if (player == null) return;
        speed = value;
        player.setPlaybackParameters(new PlaybackParameters(value));
        speedButton.setText(speed == 1f ? "1×" : speed + "×");
    }

    private void togglePlayback() {
        if (player == null) return;
        if (finished) {
            start(entryIndex, lineIndex, 0, false, false);
            return;
        }
        if (isPlaying()) player.pause();
        else player.play();
        updateControls();
        reveal(false);
    }

    private int position() {
        return player == null ? 0 : (int) Math.max(0L, player.getCurrentPosition());
    }

    private int duration() {
        if (player == null) return 0;
        long d = player.getDuration();
        return d == C.TIME_UNSET || d <= 0 ? 0 : (int) d;
    }

    private void seekBy(int delta) {
        int dur = duration();
        if (player != null && !current().live && dur > 0) {
            lastPosition = Math.max(0, Math.min(dur, position() + delta));
            player.seekTo(lastPosition);
        }
    }

    private void updatePosition() {
        updateControls();
        postDelayed(tick, 500);
    }

    private void updateControls() {
        if (player == null || statusNotice.getVisibility() == VISIBLE) return;
        if (player.getPlaybackState() == Player.STATE_BUFFERING && !playPause.isEnabled()) {
            positionLabel.setText("正在缓冲 · 线路 " + (lineIndex + 1) + "/" + current().urls.size());
            return;
        }
        playPause.setText(finished ? "重播" : isPlaying() ? "暂停" : "播放");
        int dur = duration();
        int pos = position();
        if (!finished && pos > 0) lastPosition = pos;
        if (current().live) {
            positionLabel.setText(isPlaying() ? "直播中 · 线路 " + (lineIndex + 1) + "/" + current().urls.size() : "直播已暂停");
        } else if (dur > 0) {
            int buffered = (int) Math.max(pos, Math.min(dur, player.getBufferedPosition()));
            timeline.setEnabled(true);
            timeline.setMax(dur);
            timeline.setKeyProgressIncrement(10_000);
            timeline.setProgress(pos);
            timeline.setSecondaryProgress(buffered);
            int aheadSec = Math.max(0, (buffered - pos) / 1000);
            String bufInfo = aheadSec > 0 ? " · 已缓冲 " + aheadSec + "s" : "";
            positionLabel.setText(time(pos) + " / " + time(dur) + bufInfo);
        } else {
            positionLabel.setText(time(pos));
        }
    }

    private static String time(int ms) {
        int seconds = ms / 1000;
        return seconds >= 3600
                ? String.format(Locale.ROOT, "%d:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60)
                : String.format(Locale.ROOT, "%02d:%02d", seconds / 60, seconds % 60);
    }

    private void hideLiveOsd() {
        osdBar.setVisibility(GONE);
    }

    private void hideControls() {
        if (isPlaying()) {
            panel.setVisibility(GONE);
            requestFocus();
        }
    }

    private void refreshHideTimer() {
        removeCallbacks(hide);
        if (isPlaying() && (dialog == null || !dialog.isShowing())) postDelayed(hide, 6000);
    }

    private void reveal(boolean focus) {
        osdBar.setVisibility(GONE);
        panel.setVisibility(VISIBLE);
        if (focus && playPause.isEnabled()) playPause.requestFocus();
        refreshHideTimer();
    }

    private boolean handleStageTouch(MotionEvent event) {
        if (drawerOverlay.getVisibility() == VISIBLE) return false;
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                touchStartX = event.getX();
                touchStartY = event.getY();
                return true;
            case MotionEvent.ACTION_UP:
                float dx = event.getX() - touchStartX;
                float dy = event.getY() - touchStartY;
                if (current().live && Math.abs(dy) > dp(56) && Math.abs(dy) > Math.abs(dx) * 1.3f) {
                    // 上滑下一台，下滑上一台
                    move(dy < 0 ? 1 : -1);
                    return true;
                }
                if (Math.abs(dx) < dp(20) && Math.abs(dy) < dp(20)) {
                    if (current().live && event.getX() < stage.getWidth() * 0.45f) {
                        openDrawer();
                    } else if (panel.getVisibility() == VISIBLE) {
                        hideControls();
                    } else {
                        reveal(false);
                    }
                    return true;
                }
                return false;
            default:
                return false;
        }
    }

    boolean handleBack() {
        if (drawerOverlay.getVisibility() == VISIBLE) {
            closeDrawer();
            return true;
        }
        if (panel.getVisibility() == VISIBLE && isPlaying()) {
            hideControls();
            return true;
        }
        return false;
    }

    boolean handleKey(KeyEvent event) {
        if (event.getAction() != KeyEvent.ACTION_DOWN) return false;
        int key = event.getKeyCode();

        // 抽屉打开时：左右切换分组/频道/节目表三栏，返回关闭
        if (drawerOverlay.getVisibility() == VISIBLE) {
            if (key == KeyEvent.KEYCODE_BACK || key == KeyEvent.KEYCODE_ESCAPE) {
                closeDrawer();
                return true;
            }
            if (key == KeyEvent.KEYCODE_DPAD_RIGHT) {
                if (groupListView.hasFocus()) {
                    channelListView.requestFocus();
                    return true;
                }
                if (channelListView.hasFocus()) {
                    epgListView.requestFocus();
                    return true;
                }
            } else if (key == KeyEvent.KEYCODE_DPAD_LEFT) {
                if (epgListView.hasFocus()) {
                    channelListView.requestFocus();
                    return true;
                }
                if (channelListView.hasFocus()) {
                    groupListView.requestFocus();
                    return true;
                }
            }
            return false;
        }

        // 数字键快速选台（直播模式）
        if (key >= KeyEvent.KEYCODE_0 && key <= KeyEvent.KEYCODE_9 && current().live) {
            appendDigit(key - KeyEvent.KEYCODE_0);
            return true;
        }

        switch (key) {
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                togglePlayback();
                return true;
            case KeyEvent.KEYCODE_MEDIA_PLAY:
            case KeyEvent.KEYCODE_MEDIA_PAUSE:
                if ((key == KeyEvent.KEYCODE_MEDIA_PLAY) != isPlaying()) togglePlayback();
                return true;
            case KeyEvent.KEYCODE_MEDIA_NEXT:
            case KeyEvent.KEYCODE_CHANNEL_UP:
                return move(1);
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
            case KeyEvent.KEYCODE_CHANNEL_DOWN:
                return move(-1);
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
            case KeyEvent.KEYCODE_MEDIA_REWIND:
                seekBy(key == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD ? 10_000 : -10_000);
                reveal(false);
                return true;
            case KeyEvent.KEYCODE_MENU:
                if (panel.getVisibility() == VISIBLE) hideControls();
                else reveal(true);
                return true;
            default:
                break;
        }

        if (panel.getVisibility() == VISIBLE) {
            refreshHideTimer();
            return false;
        }

        switch (key) {
            case KeyEvent.KEYCODE_DPAD_UP:
                if (current().live && move(-1)) return true;
                break;
            case KeyEvent.KEYCODE_DPAD_DOWN:
                if (current().live && move(1)) return true;
                break;
            case KeyEvent.KEYCODE_DPAD_LEFT:
                if (current().live) {
                    if (!switchLineBy(-1)) showLiveOsd();
                    return true;
                }
                seekBy(-10_000);
                break;
            case KeyEvent.KEYCODE_DPAD_RIGHT:
                if (current().live) {
                    if (!switchLineBy(1)) showLiveOsd();
                    return true;
                }
                seekBy(10_000);
                break;
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
                if (current().live) {
                    openDrawer();
                    return true;
                }
                break;
            default:
                return false;
        }
        reveal(true);
        return true;
    }

    private void remember() {
        if (player == null || finished || current().live || !current().recordable) return;
        int milliseconds = position();
        if (milliseconds > 0) lastPosition = milliseconds;
        positions.edit().putInt(current().key, lastPosition).apply();
    }

    void suspend() {
        if (player == null && resolving != null) {
            resolving.cancel(true); resolving = null; playbackSeq++; reconnectOnResume = true;
        }
        remember();
        if (player != null) player.pause();
        removeCallbacks(hide);
        updateControls();
        if (!current().live) reveal(false);
    }

    void release() {
        released = true;
        playbackSeq++;
        if (resolving != null) resolving.cancel(true);
        dynamicResolver.shutdownNow();
        remember();
        removeCallbacks(hide);
        removeCallbacks(hideOsd);
        removeCallbacks(tick);
        removeCallbacks(commitDigits);
        epgRepository.shutdown();
        if (dialog != null) {
            dialog.setOnDismissListener(null);
            dialog.dismiss();
        }
        releasePlayerOnly();
    }

    void resume() {
        if (!released && reconnectOnResume) {
            reconnectOnResume = false;
            start(entryIndex, lineIndex, lastPosition, false, false);
        }
    }

    // ---------- TVBox 三栏抽屉适配器 ----------

    private final class GroupAdapter extends BaseAdapter {
        @Override public int getCount() { return groupNames.size(); }
        @Override public Object getItem(int position) { return groupNames.get(position); }
        @Override public long getItemId(int position) { return position; }
        @Override
        public View getView(int position, View convertView, ViewGroup parent) {
            TextView tv = convertView instanceof TextView ? (TextView) convertView : new TextView(getContext());
            String name = groupNames.get(position);
            int count = groupIndices.getOrDefault(name, Collections.emptyList()).size();
            boolean selected = position == selectedGroupPos;
            tv.setText(name + " (" + count + ")");
            tv.setTextSize(14);
            tv.setPadding(dp(10), dp(10), dp(10), dp(10));
            tv.setSingleLine(true);
            tv.setEllipsize(TextUtils.TruncateAt.END);
            tv.setTextColor(selected ? 0xFF102C27 : Color.WHITE);
            tv.setBackground(roundedBox(selected ? 0xFFA3EDD6 : 0xFF1B2735, selected ? 0xFFA3EDD6 : 0xFF283A4C, dp(8)));
            return tv;
        }
    }

    private final class ChannelAdapter extends BaseAdapter {
        @Override public int getCount() { return currentGroupChannels.size(); }
        @Override public Object getItem(int position) { return currentGroupChannels.get(position); }
        @Override public long getItemId(int position) { return position; }
        @Override
        public View getView(int position, View convertView, ViewGroup parent) {
            LinearLayout row = convertView instanceof LinearLayout ? (LinearLayout) convertView : new LinearLayout(getContext());
            TextView main;
            TextView sub;
            if (row.getChildCount() == 0) {
                row.setOrientation(LinearLayout.VERTICAL);
                row.setPadding(dp(10), dp(8), dp(10), dp(8));
                main = new TextView(getContext());
                main.setTextSize(14);
                main.setSingleLine(true);
                main.setEllipsize(TextUtils.TruncateAt.END);
                sub = new TextView(getContext());
                sub.setTextSize(11);
                sub.setSingleLine(true);
                row.addView(main);
                row.addView(sub);
            } else {
                main = (TextView) row.getChildAt(0);
                sub = (TextView) row.getChildAt(1);
            }
            int globalIdx = currentGroupChannels.get(position);
            Entry ch = queue.get(globalIdx);
            boolean active = globalIdx == entryIndex;
            main.setText(String.format(Locale.ROOT, "%02d  %s", globalIdx + 1, ch.title));
            main.setTextColor(active ? 0xFF102C27 : Color.WHITE);
            main.setTypeface(active ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
            sub.setText((ch.group.isEmpty() ? "直播" : ch.group) + " · " + ch.urls.size() + " 条线路");
            sub.setTextColor(active ? 0xFF1A433B : 0xFFA8B9C9);
            row.setBackground(roundedBox(active ? 0xFFA3EDD6 : 0xFF1B2735, active ? 0xFFA3EDD6 : 0xFF283A4C, dp(8)));
            return row;
        }
    }

    private final class EpgAdapter extends BaseAdapter {
        @Override public int getCount() { return drawerPrograms.size(); }
        @Override public Object getItem(int position) { return drawerPrograms.get(position); }
        @Override public long getItemId(int position) { return position; }
        @Override
        public View getView(int position, View convertView, ViewGroup parent) {
            LinearLayout row = convertView instanceof LinearLayout ? (LinearLayout) convertView : new LinearLayout(getContext());
            TextView timeView;
            TextView titleView;
            if (row.getChildCount() == 0) {
                row.setOrientation(LinearLayout.VERTICAL);
                row.setPadding(dp(10), dp(7), dp(10), dp(7));
                timeView = new TextView(getContext());
                timeView.setTextSize(11);
                titleView = new TextView(getContext());
                titleView.setTextSize(13);
                titleView.setMaxLines(2);
                titleView.setEllipsize(TextUtils.TruncateAt.END);
                row.addView(timeView);
                row.addView(titleView);
            } else {
                timeView = (TextView) row.getChildAt(0);
                titleView = (TextView) row.getChildAt(1);
            }
            EpgRepository.Program p = drawerPrograms.get(position);
            boolean liveNow = position == drawerProgramHighlight && p.isLiveAt(System.currentTimeMillis());
            String range = p.end.isEmpty() ? p.start : p.start + " - " + p.end;
            timeView.setText(liveNow ? "直播中 · " + range : range);
            timeView.setTextColor(liveNow ? 0xFF102C27 : 0xFFA8B9C9);
            titleView.setText(p.title);
            titleView.setTextColor(liveNow ? 0xFF102C27 : Color.WHITE);
            titleView.setTypeface(liveNow ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
            row.setBackground(roundedBox(liveNow ? 0xFFA3EDD6 : 0xFF182330, liveNow ? 0xFFA3EDD6 : 0xFF253647, dp(7)));
            return row;
        }
    }
}
