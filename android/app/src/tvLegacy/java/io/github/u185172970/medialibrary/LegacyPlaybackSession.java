package io.github.u185172970.medialibrary;

import android.app.AlertDialog;
import android.content.Context;
import android.content.DialogInterface;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.widget.AdapterView;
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

import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Android 4.4 (API 19+) compatible TVBox playback session using native SurfaceView + MediaPlayer,
 * with HTTP/HTTPS redirect resolution, custom headers, TVBox 3-column EPG drawer, and non-intrusive status tips.
 */
final class LegacyPlaybackSession extends FrameLayout implements SurfaceHolder.Callback {
    static final class Entry {
        final String key;
        final String title;
        final String subtitle;
        final String group;
        final String tvgId;
        final String tvgName;
        final List<String> urls;
        final Map<String, String> headers;
        final boolean live;

        Entry(String key, String title, String subtitle, String group, String tvgId, String tvgName,
              List<String> urls, Map<String, String> headers, boolean live) {
            this.key = key;
            this.title = title;
            this.subtitle = subtitle == null ? "" : subtitle;
            this.group = group == null ? "" : group;
            this.tvgId = tvgId == null ? "" : tvgId;
            this.tvgName = tvgName == null ? "" : tvgName;
            this.urls = urls;
            this.headers = headers == null ? Collections.<String, String>emptyMap() : headers;
            this.live = live;
        }

        String label() {
            return subtitle.isEmpty() ? title : title + " · " + subtitle;
        }
    }

    private final List<Entry> queue;
    private final SharedPreferences positions;
    private final Runnable close;
    private final EpgRepository epgRepository;
    private final ThreadPoolExecutor resolver = new ThreadPoolExecutor(1, 1,
            0, TimeUnit.MILLISECONDS, new LinkedBlockingQueue<>());
    private final Handler ui = new Handler(Looper.getMainLooper());
    private LegacyLivePlayer dynamicPlayer;
    private boolean dynamicRenewed;
    private boolean reconnectOnResume;
    private Future<?> preparing;

    private final FrameLayout stage;
    private final SurfaceView surfaceView;
    private final ProgressBar spinner;
    private final TextView statusNotice;

    private final LinearLayout panel;
    private final TextView titleView;
    private final TextView posView;
    private final SeekBar timeline;
    private final Button playPause;
    private final Button chooseLine;

    private final LinearLayout osdBar;
    private final TextView osdNumber;
    private final TextView osdTitle;
    private final TextView osdMeta;
    private final TextView osdNow;
    private final TextView osdNext;
    private final ProgressBar osdProgress;

    private final TextView digitBadge;
    private final StringBuilder digitBuffer = new StringBuilder();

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

    private MediaPlayer mediaPlayer;
    private SurfaceHolder surfaceHolder;
    private boolean surfaceReady;
    private boolean prepared;
    private boolean finished;
    private int entryIndex;
    private int lineIndex;
    private int lastPosition;
    private int playSeq;
    private boolean released;
    private AlertDialog choiceDialog;
    private float touchStartX;
    private float touchStartY;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            updateControls();
            postDelayed(this, 600);
        }
    };
    private final Runnable hidePanel = new Runnable() {
        @Override public void run() {
            if (isPlaying()) {
                panel.setVisibility(GONE);
                requestFocus();
            }
        }
    };
    private final Runnable hideOsd = new Runnable() {
        @Override public void run() {
            osdBar.setVisibility(GONE);
        }
    };
    private final Runnable commitDigits = new Runnable() {
        @Override public void run() {
            applyDigitChannel();
        }
    };

    LegacyPlaybackSession(Context context, List<Entry> queue, int startAt, List<String> epgUrls,
                          SharedPreferences positions, Runnable close) {
        super(context);
        this.queue = queue;
        this.positions = positions;
        this.close = close;
        this.epgRepository = new EpgRepository(epgUrls);
        this.entryIndex = Math.max(0, Math.min(queue.size() - 1, startAt));
        setBackgroundColor(Color.BLACK);
        setFocusable(true);
        setFocusableInTouchMode(true);

        buildGroupIndex();

        stage = new FrameLayout(context);
        addView(stage, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        surfaceView = new SurfaceView(context);
        surfaceView.setKeepScreenOn(true);
        surfaceHolder = surfaceView.getHolder();
        surfaceHolder.addCallback(this);
        stage.addView(surfaceView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT, Gravity.CENTER));

        spinner = new ProgressBar(context);
        spinner.setVisibility(GONE);
        stage.addView(spinner, new LayoutParams(dp(44), dp(44), Gravity.CENTER));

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

        // 切台 OSD
        osdBar = new LinearLayout(context);
        osdBar.setOrientation(LinearLayout.HORIZONTAL);
        osdBar.setGravity(Gravity.CENTER_VERTICAL);
        osdBar.setPadding(dp(18), dp(12), dp(18), dp(12));
        osdBar.setBackground(roundedBox(0xE0101A26, 0xFF2D4357, dp(14)));
        osdBar.setVisibility(GONE);

        osdNumber = new TextView(context);
        osdNumber.setTextColor(0xFFA3EDD6);
        osdNumber.setTextSize(26);
        osdNumber.setTypeface(Typeface.DEFAULT_BOLD);
        osdNumber.setPadding(0, 0, dp(16), 0);
        osdBar.addView(osdNumber);

        LinearLayout osdBody = new LinearLayout(context);
        osdBody.setOrientation(LinearLayout.VERTICAL);
        osdBar.addView(osdBody, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout osdTop = new LinearLayout(context);
        osdTop.setOrientation(LinearLayout.HORIZONTAL);
        osdBody.addView(osdTop);

        osdTitle = makeLabel(17, Color.WHITE);
        osdTitle.setTypeface(Typeface.DEFAULT_BOLD);
        osdTitle.setSingleLine(true);
        osdTitle.setEllipsize(TextUtils.TruncateAt.END);
        osdTop.addView(osdTitle, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        osdMeta = makeLabel(13, 0xFFA8B9C9);
        osdTop.addView(osdMeta);

        osdNow = makeLabel(14, 0xFFF2F6FA);
        osdNow.setSingleLine(true);
        osdNow.setEllipsize(TextUtils.TruncateAt.END);
        osdBody.addView(osdNow);

        osdProgress = new ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal);
        osdProgress.setMax(100);
        osdProgress.setVisibility(GONE);
        osdBody.addView(osdProgress, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(4)));

        osdNext = makeLabel(12, 0xFFA8B9C9);
        osdNext.setSingleLine(true);
        osdNext.setEllipsize(TextUtils.TruncateAt.END);
        osdBody.addView(osdNext);

        LayoutParams osdLp = new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        osdLp.setMargins(dp(18), 0, dp(18), dp(20));
        addView(osdBar, osdLp);

        // 数字选台角标
        digitBadge = new TextView(context);
        digitBadge.setTextColor(0xFFA3EDD6);
        digitBadge.setTextSize(32);
        digitBadge.setTypeface(Typeface.DEFAULT_BOLD);
        digitBadge.setPadding(dp(16), dp(8), dp(16), dp(8));
        digitBadge.setBackground(roundedBox(0xE0101A26, 0xFFA3EDD6, dp(12)));
        digitBadge.setVisibility(GONE);
        LayoutParams digitLp = new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.RIGHT);
        digitLp.setMargins(0, dp(22), dp(22), 0);
        addView(digitBadge, digitLp);

        // 底部控制面板
        panel = new LinearLayout(context);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(16), dp(10), dp(16), dp(12));
        panel.setBackgroundColor(0xE6111923);
        addView(panel, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));

        titleView = makeLabel(17, Color.WHITE);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        posView = makeLabel(13, 0xFFA8B9C9);
        panel.addView(titleView);
        panel.addView(posView);

        timeline = new SeekBar(context);
        timeline.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int value, boolean fromUser) {
                if (fromUser && prepared && mediaPlayer != null) {
                    lastPosition = value;
                    mediaPlayer.seekTo(value);
                }
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { removeCallbacks(hidePanel); }
            @Override public void onStopTrackingTouch(SeekBar bar) { refreshHide(); }
        });
        panel.addView(timeline, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        HorizontalScrollView scroll = new HorizontalScrollView(context);
        scroll.setHorizontalScrollBarEnabled(false);
        panel.addView(scroll);
        LinearLayout row = new LinearLayout(context);
        scroll.addView(row);
        addBtn(row, "返回", close);
        addBtn(row, "上一个", new Runnable() { @Override public void run() { move(-1); } });
        playPause = addBtn(row, "暂停", new Runnable() { @Override public void run() { togglePlay(); } });
        addBtn(row, "下一个", new Runnable() { @Override public void run() { move(1); } });
        addBtn(row, "频道/选集", new Runnable() { @Override public void run() { openSelection(); } });
        chooseLine = addBtn(row, "线路", new Runnable() { @Override public void run() { pickLine(); } });
        addBtn(row, "重连", new Runnable() { @Override public void run() { start(entryIndex, lineIndex, lastPosition); } });

        // 三栏抽屉（分组 | 频道 | 节目表）
        drawerOverlay = new LinearLayout(context);
        drawerOverlay.setOrientation(LinearLayout.HORIZONTAL);
        drawerOverlay.setBackgroundColor(0x99060B11);
        drawerOverlay.setVisibility(GONE);

        LinearLayout sheet = new LinearLayout(context);
        sheet.setOrientation(LinearLayout.HORIZONTAL);
        sheet.setBackgroundColor(0xF0111A26);
        sheet.setPadding(dp(8), dp(12), dp(8), dp(12));
        drawerOverlay.addView(sheet, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.78f));

        View dismiss = new View(context);
        dismiss.setOnClickListener(new OnClickListener() { @Override public void onClick(View v) { closeDrawer(); } });
        drawerOverlay.addView(dismiss, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.22f));

        LinearLayout colG = makeCol("分组");
        groupListView = makeList();
        groupListView.setAdapter(groupAdapter);
        groupListView.setOnItemClickListener(new AdapterView.OnItemClickListener() {
            @Override public void onItemClick(AdapterView<?> p, View v, int pos, long id) { selectDrawerGroup(pos, true); }
        });
        groupListView.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(AdapterView<?> p, View v, int pos, long id) {
                if (drawerOverlay.getVisibility() == VISIBLE && pos != selectedGroupPos) selectDrawerGroup(pos, false);
            }
            @Override public void onNothingSelected(AdapterView<?> p) {}
        });
        colG.addView(groupListView, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));
        sheet.addView(colG, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.26f));

        sheet.addView(makeDivider());

        LinearLayout colC = makeCol("频道");
        channelListView = makeList();
        channelListView.setAdapter(channelAdapter);
        channelListView.setOnItemClickListener(new AdapterView.OnItemClickListener() {
            @Override public void onItemClick(AdapterView<?> p, View v, int pos, long id) {
                if (pos >= 0 && pos < currentGroupChannels.size()) {
                    int target = currentGroupChannels.get(pos);
                    closeDrawer();
                    if (target != entryIndex) start(target, 0, -1);
                    else showLiveOsd();
                }
            }
        });
        channelListView.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override public void onItemSelected(AdapterView<?> p, View v, int pos, long id) {
                if (drawerOverlay.getVisibility() == VISIBLE && pos >= 0 && pos < currentGroupChannels.size()) {
                    loadDrawerEpg(queue.get(currentGroupChannels.get(pos)));
                }
            }
            @Override public void onNothingSelected(AdapterView<?> p) {}
        });
        colC.addView(channelListView, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));
        sheet.addView(colC, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.36f));

        sheet.addView(makeDivider());

        LinearLayout colE = new LinearLayout(context);
        colE.setOrientation(LinearLayout.VERTICAL);
        colE.setPadding(dp(8), 0, dp(8), 0);
        epgHeader = makeLabel(15, 0xFFA3EDD6);
        epgHeader.setTypeface(Typeface.DEFAULT_BOLD);
        epgHeader.setText("节目表");
        epgHeader.setPadding(dp(6), dp(4), dp(6), dp(8));
        colE.addView(epgHeader);
        epgEmpty = makeLabel(13, 0xFFA8B9C9);
        epgEmpty.setPadding(dp(6), dp(10), dp(6), dp(10));
        epgEmpty.setVisibility(GONE);
        colE.addView(epgEmpty);
        epgListView = makeList();
        epgListView.setAdapter(epgAdapter);
        colE.addView(epgListView, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));
        sheet.addView(colE, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 0.38f));

        addView(drawerOverlay, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        stage.setOnTouchListener(new OnTouchListener() {
            @Override public boolean onTouch(View v, MotionEvent ev) {
                return handleStageTouch(ev);
            }
        });

        post(tick);
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        if (released) return;
        surfaceReady = true;
        start(entryIndex, lineIndex, -1);
    }

    @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {}

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        surfaceReady = false;
        remember();
        playSeq++;
        cancelPreparation();
        releasePlayer();
    }

    private void buildGroupIndex() {
        groupNames.clear();
        groupIndices.clear();
        for (int i = 0; i < queue.size(); i++) {
            String g = queue.get(i).group;
            if (g.isEmpty()) g = "全部频道";
            List<Integer> list = groupIndices.get(g);
            if (list == null) {
                list = new ArrayList<>();
                groupIndices.put(g, list);
            }
            list.add(i);
        }
        if (groupIndices.size() > 1) {
            List<Integer> all = new ArrayList<>();
            for (int i = 0; i < queue.size(); i++) all.add(i);
            groupNames.add("全部");
            groupIndices.put("全部", all);
            for (String k : new ArrayList<>(groupIndices.keySet())) {
                if (!"全部".equals(k)) groupNames.add(k);
            }
        } else {
            groupNames.addAll(groupIndices.keySet());
        }
    }

    private Entry current() { return queue.get(entryIndex); }

    private boolean isPlaying() {
        if (dynamicPlayer != null) return prepared && dynamicPlayer.isPlaying();
        try { return prepared && mediaPlayer != null && mediaPlayer.isPlaying(); }
        catch (IllegalStateException ignored) { return false; }
    }

    private void start(int index, int line, int resume) {
        start(index, line, resume, false);
    }

    private void start(int index, int line, int resume, final boolean renew) {
        if (released) return;
        if (!renew || index != entryIndex || line != lineIndex) dynamicRenewed = false;
        cancelPreparation();
        removeCallbacks(hidePanel);
        remember();
        releasePlayer();
        playSeq++;
        final int mySeq = playSeq;
        entryIndex = index;
        lineIndex = line;
        final Entry entry = current();
        finished = false;
        lastPosition = resume >= 0 ? resume : (!entry.live ? positions.getInt(entry.key, 0) : 0);

        statusNotice.setVisibility(GONE);
        titleView.setText(entry.label());
        posView.setText("正在加载…");
        chooseLine.setVisibility(entry.urls.size() > 1 ? VISIBLE : GONE);
        chooseLine.setText("线路 " + (lineIndex + 1) + "/" + entry.urls.size());
        timeline.setVisibility(entry.live ? GONE : VISIBLE);
        timeline.setEnabled(false);
        timeline.setProgress(0);
        playPause.setEnabled(false);

        if (entry.live) {
            panel.setVisibility(GONE);
            showLiveOsd();
        } else {
            osdBar.setVisibility(GONE);
            panel.setVisibility(VISIBLE);
        }

        if (entry.urls.isEmpty()) {
            showSoftNotice(entry.live ? "当前频道暂无可用信号，请上下切换频道" : "暂无可用播放线路");
            return;
        }
        if (!surfaceReady) return;

        spinner.setVisibility(VISIBLE);
        final String rawUrl = entry.urls.get(lineIndex);
        preparing = resolver.submit(() -> {
            Map<String, String> headers = new HashMap<>(entry.headers);
            String cleanUrl = parsePipeHeaders(rawUrl, headers);
            if (!headers.containsKey("User-Agent") && !headers.containsKey("user-agent")) {
                headers.put("User-Agent", SourceReader.DEFAULT_USER_AGENT);
            }
            if (entry.live && DynamicLiveProvider.channelId(cleanUrl) != null) {
                try {
                    final DynamicLiveProvider.Resolved stream = DynamicLiveProvider.get(getContext()).resolve(cleanUrl, entry.title, renew);
                    ui.post(() -> {
                        if (released || playSeq != mySeq || !surfaceReady) return;
                        try {
                        dynamicPlayer = new LegacyLivePlayer(getContext(), surfaceHolder, stream, headers, new LegacyLivePlayer.Listener() {
                            @Override public void ready() {
                                if (released || playSeq != mySeq) return;
                                prepared = true; spinner.setVisibility(GONE); statusNotice.setVisibility(GONE);
                                playPause.setEnabled(true); updateControls();
                            }
                            @Override public void size(int width, int height) { if (playSeq == mySeq) fitVideoAspect(width, height); }
                            @Override public void failed() { if (!released && playSeq == mySeq) handlePlaybackFailure(entry); }
                        });
                        } catch (RuntimeException failure) { handlePlaybackFailure(entry); }
                    });
                } catch (Exception error) {
                    ui.post(() -> { if (!released && playSeq == mySeq) handlePlaybackFailure(entry); });
                }
                return;
            }
            MediaPlayer candidate = null;
            try {
                String finalUrl = resolveRedirect(cleanUrl, headers);
                if (Thread.currentThread().isInterrupted()) return;
                candidate = new MediaPlayer();
                candidate.setAudioStreamType(AudioManager.STREAM_MUSIC);
                candidate.setDataSource(getContext(), Uri.parse(finalUrl), headers);
            } catch (Exception err) {
                if (candidate != null) candidate.release();
                candidate = null;
            }
            final MediaPlayer configured = candidate;
            ui.post(() -> {
                if (playSeq != mySeq || !surfaceReady || released) {
                    if (configured != null) configured.release();
                } else if (configured != null) {
                    prepareMediaPlayer(entry, configured, mySeq);
                } else {
                    handlePlaybackFailure(entry);
                }
            });
        });
    }

    private void cancelPreparation() {
        if (preparing == null) return;
        preparing.cancel(true);
        preparing = null;
        resolver.purge();
    }

    private void prepareMediaPlayer(final Entry entry, final MediaPlayer mp, final int mySeq) {
        mediaPlayer = mp;
        try {
            mp.setDisplay(surfaceHolder);
            mp.setScreenOnWhilePlaying(true);
            mp.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
                @Override public void onPrepared(MediaPlayer player) {
                    if (playSeq != mySeq || mediaPlayer != mp) return;
                    prepared = true;
                    spinner.setVisibility(GONE);
                    statusNotice.setVisibility(GONE);
                    fitVideoAspect(player.getVideoWidth(), player.getVideoHeight());
                    if (!entry.live && lastPosition > 0 && player.getDuration() > 0 && lastPosition < player.getDuration() - 2000) {
                        player.seekTo(lastPosition);
                    }
                    player.start();
                    playPause.setEnabled(true);
                    updateControls();
                    if (!entry.live) refreshHide();
                }
            });
            mp.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override public void onCompletion(MediaPlayer player) {
                    if (playSeq != mySeq || mediaPlayer != mp) return;
                    if (entry.live) return;
                    finished = true;
                    lastPosition = 0;
                    positions.edit().remove(entry.key).apply();
                    if (entryIndex + 1 < queue.size()) start(entryIndex + 1, 0, -1);
                    else {
                        panel.setVisibility(VISIBLE);
                        updateControls();
                    }
                }
            });
            mp.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override public boolean onError(MediaPlayer player, int what, int extra) {
                    if (playSeq != mySeq || mediaPlayer != mp) return true;
                    handlePlaybackFailure(entry);
                    return true;
                }
            });
            mp.prepareAsync();
        } catch (Exception err) {
            handlePlaybackFailure(entry);
        }
    }

    private void handlePlaybackFailure(Entry entry) {
        releasePlayer();
        spinner.setVisibility(GONE);
        String address = entry.urls.get(lineIndex).split("\\|", 2)[0];
        if (entry.live && DynamicLiveProvider.channelId(address) != null && !dynamicRenewed) {
            dynamicRenewed = true;
            start(entryIndex, lineIndex, lastPosition, true);
        } else if (lineIndex + 1 < entry.urls.size()) {
            start(entryIndex, lineIndex + 1, lastPosition);
        } else {
            showSoftNotice(entry.live
                    ? "当前频道暂时无法播放，请按上下键切换频道或按确定键选台"
                    : "当前线路暂时无法播放，请切换其他线路");
        }
    }

    private void fitVideoAspect(int vw, int vh) {
        if (vw <= 0 || vh <= 0 || stage.getWidth() <= 0 || stage.getHeight() <= 0) return;
        float videoRatio = (float) vw / (float) vh;
        float stageRatio = (float) stage.getWidth() / (float) stage.getHeight();
        int targetW = stage.getWidth();
        int targetH = stage.getHeight();
        if (videoRatio > stageRatio) {
            targetH = Math.round(targetW / videoRatio);
        } else {
            targetW = Math.round(targetH * videoRatio);
        }
        LayoutParams lp = new LayoutParams(targetW, targetH, Gravity.CENTER);
        surfaceView.setLayoutParams(lp);
    }

    private static String parsePipeHeaders(String raw, Map<String, String> out) {
        int pipe = raw.indexOf('|');
        if (pipe <= 0) return raw.trim();
        String addr = raw.substring(0, pipe).trim();
        String part = raw.substring(pipe + 1);
        for (String pair : part.split("&")) {
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            try {
                String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8").trim();
                String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8").trim();
                if (!k.isEmpty() && !v.isEmpty()) out.put(k, v);
            } catch (Exception ignored) {}
        }
        return addr;
    }

    /** 预跟踪 301/302/307 跨协议跳转，提升 Android 4.4 原生 MediaPlayer 播放成功率 */
    private static String resolveRedirect(String url, Map<String, String> headers) throws java.io.IOException {
        if (url == null || (!url.startsWith("http://") && !url.startsWith("https://"))) return url;
        String current = url;
        for (int i = 0; i < 4; i++) {
            if (Thread.currentThread().isInterrupted()) break;
            HttpURLConnection conn = null;
            try {
                URL from = new URL(current);
                conn = SourceReader.openHttp(from);
                conn.setRequestMethod("HEAD");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(4000);
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    if (loc == null || loc.trim().isEmpty()) break;
                    URL next = new URL(from, loc.trim());
                    if (!SourceReader.isHttpProtocol(next.getProtocol())
                            || ("https".equalsIgnoreCase(from.getProtocol()) && !"https".equalsIgnoreCase(next.getProtocol()))) {
                        throw new SourceReader.InvalidResponse("无效或不安全的播放重定向");
                    }
                    if (!SourceReader.sameOrigin(from, next)) {
                        headers.clear();
                        headers.put("User-Agent", SourceReader.DEFAULT_USER_AGENT);
                    }
                    current = next.toExternalForm();
                    continue;
                }
                break;
            } catch (SourceReader.InvalidResponse rejected) {
                throw rejected;
            } catch (Exception ignored) {
                break;
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        return current;
    }

    private void showSoftNotice(String message) {
        spinner.setVisibility(GONE);
        statusNotice.setText(message);
        statusNotice.setVisibility(VISIBLE);
        posView.setText(message);
        if (!current().live) panel.setVisibility(VISIBLE);
        else showLiveOsd();
    }

    private void releasePlayer() {
        prepared = false;
        if (dynamicPlayer != null) { dynamicPlayer.release(); dynamicPlayer = null; }
        if (mediaPlayer == null) return;
        MediaPlayer old = mediaPlayer;
        mediaPlayer = null;
        try { old.stop(); } catch (Exception ignored) {}
        try { old.release(); } catch (Exception ignored) {}
    }

    private boolean move(int delta) {
        if (queue.size() <= 1) return false;
        int next = current().live
                ? (entryIndex + delta + queue.size()) % queue.size()
                : entryIndex + delta;
        if (next < 0 || next >= queue.size()) return false;
        start(next, 0, -1);
        return true;
    }

    private boolean switchLine(int delta) {
        Entry e = current();
        if (e.urls.size() <= 1) return false;
        int next = (lineIndex + delta + e.urls.size()) % e.urls.size();
        Toast.makeText(getContext(), "线路 " + (next + 1) + "/" + e.urls.size(), Toast.LENGTH_SHORT).show();
        start(entryIndex, next, lastPosition);
        return true;
    }

    private void openSelection() {
        if (current().live) {
            openDrawer();
            return;
        }
        final String[] names = new String[queue.size()];
        for (int i = 0; i < queue.size(); i++) names[i] = queue.get(i).label();
        choiceDialog = new AlertDialog.Builder(getContext())
                .setTitle("选择剧集")
                .setSingleChoiceItems(names, entryIndex, new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int which) {
                        d.dismiss();
                        if (which != entryIndex) start(which, 0, -1);
                    }
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void pickLine() {
        Entry e = current();
        String[] labels = new String[e.urls.size()];
        for (int i = 0; i < labels.length; i++) labels[i] = "线路 " + (i + 1);
        choiceDialog = new AlertDialog.Builder(getContext())
                .setTitle("选择线路")
                .setSingleChoiceItems(labels, lineIndex, new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int which) {
                        d.dismiss();
                        if (which != lineIndex) start(entryIndex, which, lastPosition);
                    }
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void openDrawer() {
        removeCallbacks(hidePanel);
        removeCallbacks(hideOsd);
        panel.setVisibility(GONE);
        osdBar.setVisibility(GONE);
        int gPos = 0;
        if (!current().group.isEmpty()) {
            int idx = groupNames.indexOf(current().group);
            if (idx >= 0) gPos = idx;
        }
        selectDrawerGroup(gPos, false);
        drawerOverlay.setVisibility(VISIBLE);
        int cPos = currentGroupChannels.indexOf(entryIndex);
        if (cPos >= 0) channelListView.setSelection(cPos);
        loadDrawerEpg(current());
        channelListView.requestFocus();
    }

    private void closeDrawer() {
        if (drawerOverlay.getVisibility() != VISIBLE) return;
        drawerOverlay.setVisibility(GONE);
        requestFocus();
    }

    private void selectDrawerGroup(int pos, boolean focusChannels) {
        if (pos < 0 || pos >= groupNames.size()) return;
        selectedGroupPos = pos;
        List<Integer> list = groupIndices.get(groupNames.get(pos));
        currentGroupChannels = list == null ? Collections.<Integer>emptyList() : list;
        groupAdapter.notifyDataSetChanged();
        channelAdapter.notifyDataSetChanged();
        if (!currentGroupChannels.isEmpty()) {
            int cPos = currentGroupChannels.indexOf(entryIndex);
            int target = cPos >= 0 ? cPos : 0;
            channelListView.setSelection(target);
            loadDrawerEpg(queue.get(currentGroupChannels.get(target)));
        }
        if (focusChannels) channelListView.requestFocus();
    }

    private void loadDrawerEpg(final Entry ch) {
        epgHeader.setText(ch.title + " · 节目表");
        if (!epgRepository.hasSources()) {
            drawerPrograms = Collections.emptyList();
            drawerProgramHighlight = -1;
            epgAdapter.notifyDataSetChanged();
            epgEmpty.setText("未配置 EPG 节目表，可通过手机扫码推送 EPG 地址。");
            epgEmpty.setVisibility(VISIBLE);
            return;
        }
        final String reqKey = ch.key;
        epgRequestedKey = reqKey;
        epgEmpty.setText("正在加载今日节目表…");
        epgEmpty.setVisibility(VISIBLE);
        drawerPrograms = Collections.emptyList();
        epgAdapter.notifyDataSetChanged();
        epgRepository.load(ch.title, ch.tvgId, ch.tvgName, new EpgRepository.Callback() {
            @Override public void onResult(final List<EpgRepository.Program> programs) {
                post(new Runnable() {
                    @Override public void run() {
                        if (!reqKey.equals(epgRequestedKey)) return;
                        drawerPrograms = programs;
                        EpgRepository.CurrentState state = EpgRepository.findCurrent(programs, System.currentTimeMillis());
                        drawerProgramHighlight = state.index;
                        epgAdapter.notifyDataSetChanged();
                        if (programs.isEmpty()) {
                            epgEmpty.setText("暂无该频道今日节目单。");
                            epgEmpty.setVisibility(VISIBLE);
                        } else {
                            epgEmpty.setVisibility(GONE);
                            if (drawerProgramHighlight >= 0) epgListView.setSelection(Math.max(0, drawerProgramHighlight - 2));
                        }
                    }
                });
            }
        });
    }

    private void showLiveOsd() {
        final Entry entry = current();
        if (!entry.live) return;
        removeCallbacks(hideOsd);
        osdNumber.setText(String.format(Locale.ROOT, "%02d", entryIndex + 1));
        osdTitle.setText(entry.title);
        String lineInfo = entry.urls.size() > 1 ? " · 线路 " + (lineIndex + 1) + "/" + entry.urls.size() : "";
        osdMeta.setText((entry.group.isEmpty() ? "直播" : entry.group) + lineInfo);
        osdNow.setText(epgRepository.hasSources() ? "正在获取节目表…" : "按确定键选台 · 上下切台 · 左右换线");
        osdNext.setText("遥控器上下切台 · 左右换线 · 确定键看节目表");
        osdProgress.setVisibility(GONE);
        osdBar.setVisibility(VISIBLE);
        postDelayed(hideOsd, 4000);
        if (epgRepository.hasSources()) {
            final String key = entry.key;
            epgRepository.load(entry.title, entry.tvgId, entry.tvgName, new EpgRepository.Callback() {
                @Override public void onResult(final List<EpgRepository.Program> programs) {
                    post(new Runnable() {
                        @Override public void run() {
                            if (!current().key.equals(key)) return;
                            EpgRepository.CurrentState st = EpgRepository.findCurrent(programs, System.currentTimeMillis());
                            if (st.current != null) {
                                osdNow.setText("正在播出：" + st.current.start + "-" + st.current.end + " " + st.current.title);
                                osdProgress.setProgress(Math.round(st.progress * 100));
                                osdProgress.setVisibility(VISIBLE);
                            } else {
                                osdNow.setText("暂无当前节目信息");
                                osdProgress.setVisibility(GONE);
                            }
                            if (st.next != null) osdNext.setText("即将播出：" + st.next.start + " " + st.next.title);
                        }
                    });
                }
            });
        }
    }

    private void appendDigit(int d) {
        if (!current().live || queue.size() <= 1) return;
        removeCallbacks(commitDigits);
        if (digitBuffer.length() >= 4) digitBuffer.setLength(0);
        digitBuffer.append(d);
        digitBadge.setText(digitBuffer.toString());
        digitBadge.setVisibility(VISIBLE);
        postDelayed(commitDigits, 1200);
    }

    private void applyDigitChannel() {
        digitBadge.setVisibility(GONE);
        if (digitBuffer.length() == 0) return;
        try {
            int target = Integer.parseInt(digitBuffer.toString()) - 1;
            digitBuffer.setLength(0);
            if (target >= 0 && target < queue.size() && target != entryIndex) start(target, 0, -1);
        } catch (NumberFormatException ignored) {
            digitBuffer.setLength(0);
        }
    }

    private void togglePlay() {
        if (prepared && dynamicPlayer != null) {
            if (dynamicPlayer.isPlaying()) dynamicPlayer.pause(); else dynamicPlayer.play();
            updateControls(); refreshHide(); return;
        }
        if (!prepared || mediaPlayer == null) return;
        if (isPlaying()) mediaPlayer.pause();
        else {
            finished = false;
            mediaPlayer.start();
        }
        updateControls();
        refreshHide();
    }

    private void seekBy(int delta) {
        if (!prepared || mediaPlayer == null || current().live) return;
        int dur = mediaPlayer.getDuration();
        if (dur > 0) {
            lastPosition = Math.max(0, Math.min(dur, mediaPlayer.getCurrentPosition() + delta));
            mediaPlayer.seekTo(lastPosition);
        }
    }

    private void updateControls() {
        if (prepared && dynamicPlayer != null) {
            playPause.setText(isPlaying() ? "暂停" : "播放");
            posView.setText("直播中 · 线路 " + (lineIndex + 1) + "/" + current().urls.size());
            return;
        }
        if (!prepared || mediaPlayer == null) return;
        playPause.setText(finished ? "重播" : isPlaying() ? "暂停" : "播放");
        int dur = mediaPlayer.getDuration();
        int pos = mediaPlayer.getCurrentPosition();
        if (!finished && pos > 0) lastPosition = pos;
        if (current().live) {
            posView.setText("直播中 · 线路 " + (lineIndex + 1) + "/" + current().urls.size());
        } else if (dur > 0) {
            timeline.setEnabled(true);
            timeline.setMax(dur);
            timeline.setProgress(pos);
            posView.setText(fmt(pos) + " / " + fmt(dur));
        }
    }

    private static String fmt(int ms) {
        int s = Math.max(0, ms / 1000);
        return s >= 3600
                ? String.format(Locale.ROOT, "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
                : String.format(Locale.ROOT, "%02d:%02d", s / 60, s % 60);
    }

    private void refreshHide() {
        removeCallbacks(hidePanel);
        if (isPlaying()) postDelayed(hidePanel, 5500);
    }

    private boolean handleStageTouch(MotionEvent ev) {
        if (drawerOverlay.getVisibility() == VISIBLE) return false;
        if (ev.getActionMasked() == MotionEvent.ACTION_DOWN) {
            touchStartX = ev.getX();
            touchStartY = ev.getY();
            return true;
        }
        if (ev.getActionMasked() == MotionEvent.ACTION_UP) {
            float dx = ev.getX() - touchStartX;
            float dy = ev.getY() - touchStartY;
            if (current().live && Math.abs(dy) > dp(56) && Math.abs(dy) > Math.abs(dx) * 1.3f) {
                move(dy < 0 ? 1 : -1);
                return true;
            }
            if (Math.abs(dx) < dp(20) && Math.abs(dy) < dp(20)) {
                if (current().live && ev.getX() < stage.getWidth() * 0.45f) openDrawer();
                else if (panel.getVisibility() == VISIBLE) panel.setVisibility(GONE);
                else { panel.setVisibility(VISIBLE); refreshHide(); }
                return true;
            }
        }
        return false;
    }

    boolean handleBack() {
        if (drawerOverlay.getVisibility() == VISIBLE) {
            closeDrawer();
            return true;
        }
        if (panel.getVisibility() == VISIBLE && isPlaying()) {
            panel.setVisibility(GONE);
            return true;
        }
        return false;
    }

    boolean handleKey(KeyEvent ev) {
        if (ev.getAction() != KeyEvent.ACTION_DOWN) return false;
        int key = ev.getKeyCode();
        if (drawerOverlay.getVisibility() == VISIBLE) {
            if (key == KeyEvent.KEYCODE_BACK || key == KeyEvent.KEYCODE_ESCAPE) { closeDrawer(); return true; }
            if (key == KeyEvent.KEYCODE_DPAD_RIGHT) {
                if (groupListView.hasFocus()) { channelListView.requestFocus(); return true; }
                if (channelListView.hasFocus()) { epgListView.requestFocus(); return true; }
            } else if (key == KeyEvent.KEYCODE_DPAD_LEFT) {
                if (epgListView.hasFocus()) { channelListView.requestFocus(); return true; }
                if (channelListView.hasFocus()) { groupListView.requestFocus(); return true; }
            }
            return false;
        }
        if (key >= KeyEvent.KEYCODE_0 && key <= KeyEvent.KEYCODE_9 && current().live) {
            appendDigit(key - KeyEvent.KEYCODE_0);
            return true;
        }
        if (key == KeyEvent.KEYCODE_CHANNEL_UP || key == KeyEvent.KEYCODE_MEDIA_NEXT) return move(1);
        if (key == KeyEvent.KEYCODE_CHANNEL_DOWN || key == KeyEvent.KEYCODE_MEDIA_PREVIOUS) return move(-1);
        if (key == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE) { togglePlay(); return true; }
        if (key == KeyEvent.KEYCODE_MENU) {
            panel.setVisibility(panel.getVisibility() == VISIBLE ? GONE : VISIBLE);
            refreshHide();
            return true;
        }
        if (panel.getVisibility() == VISIBLE) {
            refreshHide();
            return false;
        }
        if (key == KeyEvent.KEYCODE_DPAD_UP && current().live) return move(-1);
        if (key == KeyEvent.KEYCODE_DPAD_DOWN && current().live) return move(1);
        if (key == KeyEvent.KEYCODE_DPAD_LEFT) {
            if (current().live) { if (!switchLine(-1)) showLiveOsd(); return true; }
            seekBy(-10_000);
            panel.setVisibility(VISIBLE);
            refreshHide();
            return true;
        }
        if (key == KeyEvent.KEYCODE_DPAD_RIGHT) {
            if (current().live) { if (!switchLine(1)) showLiveOsd(); return true; }
            seekBy(10_000);
            panel.setVisibility(VISIBLE);
            refreshHide();
            return true;
        }
        if (key == KeyEvent.KEYCODE_DPAD_CENTER || key == KeyEvent.KEYCODE_ENTER) {
            if (current().live) { openDrawer(); return true; }
            panel.setVisibility(VISIBLE);
            playPause.requestFocus();
            refreshHide();
            return true;
        }
        return false;
    }

    private void remember() {
        if (finished || !prepared || mediaPlayer == null || current().live) return;
        int pos = mediaPlayer.getCurrentPosition();
        if (pos > 0) positions.edit().putInt(current().key, pos).apply();
    }

    void suspend() {
        if (preparing != null && mediaPlayer == null && dynamicPlayer == null && !current().urls.isEmpty()
                && DynamicLiveProvider.channelId(current().urls.get(lineIndex).split("\\|", 2)[0]) != null) {
            cancelPreparation(); playSeq++; reconnectOnResume = true;
        }
        remember();
        if (dynamicPlayer != null) dynamicPlayer.pause();
        else if (isPlaying()) mediaPlayer.pause();
    }

    void release() {
        released = true;
        cancelPreparation();
        remember();
        removeCallbacks(tick);
        removeCallbacks(hidePanel);
        removeCallbacks(hideOsd);
        removeCallbacks(commitDigits);
        epgRepository.shutdown();
        resolver.shutdownNow();
        if (choiceDialog != null && choiceDialog.isShowing()) choiceDialog.dismiss();
        releasePlayer();
    }

    void resume() {
        if (!released && reconnectOnResume) {
            reconnectOnResume = false;
            start(entryIndex, lineIndex, lastPosition);
        }
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private TextView makeLabel(int size, int color) {
        TextView tv = new TextView(getContext());
        tv.setTextSize(size);
        tv.setTextColor(color);
        return tv;
    }

    private Button addBtn(LinearLayout row, String text, final Runnable action) {
        Button b = new Button(getContext());
        b.setText(text);
        b.setAllCaps(false);
        b.setOnClickListener(new OnClickListener() { @Override public void onClick(View v) { action.run(); } });
        row.addView(b);
        return b;
    }

    private LinearLayout makeCol(String heading) {
        LinearLayout col = new LinearLayout(getContext());
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(dp(6), 0, dp(6), 0);
        TextView h = makeLabel(15, 0xFFA3EDD6);
        h.setText(heading);
        h.setTypeface(Typeface.DEFAULT_BOLD);
        h.setPadding(dp(8), dp(4), dp(8), dp(8));
        col.addView(h);
        return col;
    }

    private ListView makeList() {
        ListView lv = new ListView(getContext());
        lv.setDivider(null);
        lv.setDividerHeight(dp(4));
        return lv;
    }

    private View makeDivider() {
        View v = new View(getContext());
        v.setBackgroundColor(0xFF283A4C);
        v.setLayoutParams(new LinearLayout.LayoutParams(dp(1), LayoutParams.MATCH_PARENT));
        return v;
    }

    private GradientDrawable roundedBox(int fill, int stroke, int radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setStroke(dp(1), stroke);
        d.setCornerRadius(radius);
        return d;
    }

    private final class GroupAdapter extends BaseAdapter {
        @Override public int getCount() { return groupNames.size(); }
        @Override public Object getItem(int p) { return groupNames.get(p); }
        @Override public long getItemId(int p) { return p; }
        @Override public View getView(int pos, View cv, ViewGroup parent) {
            TextView tv = cv instanceof TextView ? (TextView) cv : new TextView(getContext());
            String name = groupNames.get(pos);
            List<Integer> list = groupIndices.get(name);
            int count = list == null ? 0 : list.size();
            boolean active = pos == selectedGroupPos;
            tv.setText(name + " (" + count + ")");
            tv.setTextSize(14);
            tv.setPadding(dp(10), dp(10), dp(10), dp(10));
            tv.setSingleLine(true);
            tv.setTextColor(active ? 0xFF102C27 : Color.WHITE);
            tv.setBackground(roundedBox(active ? 0xFFA3EDD6 : 0xFF1B2735, active ? 0xFFA3EDD6 : 0xFF283A4C, dp(8)));
            return tv;
        }
    }

    private final class ChannelAdapter extends BaseAdapter {
        @Override public int getCount() { return currentGroupChannels.size(); }
        @Override public Object getItem(int p) { return currentGroupChannels.get(p); }
        @Override public long getItemId(int p) { return p; }
        @Override public View getView(int pos, View cv, ViewGroup parent) {
            TextView tv = cv instanceof TextView ? (TextView) cv : new TextView(getContext());
            int gIdx = currentGroupChannels.get(pos);
            Entry ch = queue.get(gIdx);
            boolean active = gIdx == entryIndex;
            tv.setText(String.format(Locale.ROOT, "%02d  %s (%d线)", gIdx + 1, ch.title, ch.urls.size()));
            tv.setTextSize(14);
            tv.setPadding(dp(10), dp(10), dp(10), dp(10));
            tv.setSingleLine(true);
            tv.setEllipsize(TextUtils.TruncateAt.END);
            tv.setTextColor(active ? 0xFF102C27 : Color.WHITE);
            tv.setBackground(roundedBox(active ? 0xFFA3EDD6 : 0xFF1B2735, active ? 0xFFA3EDD6 : 0xFF283A4C, dp(8)));
            return tv;
        }
    }

    private final class EpgAdapter extends BaseAdapter {
        @Override public int getCount() { return drawerPrograms.size(); }
        @Override public Object getItem(int p) { return drawerPrograms.get(p); }
        @Override public long getItemId(int p) { return p; }
        @Override public View getView(int pos, View cv, ViewGroup parent) {
            TextView tv = cv instanceof TextView ? (TextView) cv : new TextView(getContext());
            EpgRepository.Program p = drawerPrograms.get(pos);
            boolean live = pos == drawerProgramHighlight && p.isLiveAt(System.currentTimeMillis());
            tv.setText((live ? "● " : "") + p.start + " " + p.title);
            tv.setTextSize(13);
            tv.setPadding(dp(8), dp(8), dp(8), dp(8));
            tv.setMaxLines(2);
            tv.setTextColor(live ? 0xFF102C27 : Color.WHITE);
            tv.setBackground(roundedBox(live ? 0xFFA3EDD6 : 0xFF182330, live ? 0xFFA3EDD6 : 0xFF253647, dp(6)));
            return tv;
        }
    }
}
