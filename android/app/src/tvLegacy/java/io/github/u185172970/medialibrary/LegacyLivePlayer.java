package io.github.u185172970.medialibrary;

import android.content.Context;
import android.view.SurfaceHolder;
import com.google.android.exoplayer2.DefaultLoadControl;
import com.google.android.exoplayer2.ExoPlayer;
import com.google.android.exoplayer2.MediaItem;
import com.google.android.exoplayer2.PlaybackException;
import com.google.android.exoplayer2.Player;
import com.google.android.exoplayer2.source.DefaultMediaSourceFactory;
import com.google.android.exoplayer2.upstream.DefaultDataSource;
import com.google.android.exoplayer2.upstream.DefaultHttpDataSource;
import com.google.android.exoplayer2.video.VideoSize;
import java.util.Map;

/** API 19 HLS/FLV engine for dynamic live channels; regular legacy playback keeps its existing engine. */
@SuppressWarnings("deprecation")
final class LegacyLivePlayer {
    interface Listener {
        void ready();
        void size(int width, int height);
        void failed();
    }
    private final ExoPlayer player;
    private boolean released;

    LegacyLivePlayer(Context context, SurfaceHolder surface, DynamicLiveProvider.Resolved stream,
                     Map<String, String> headers, final Listener listener) {
        SourceReader.enableLegacyTls();
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setUserAgent(SourceReader.DEFAULT_USER_AGENT).setDefaultRequestProperties(headers)
                .setAllowCrossProtocolRedirects(true).setConnectTimeoutMs(12000).setReadTimeoutMs(15000);
        player = new ExoPlayer.Builder(context)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(new DefaultDataSource.Factory(context, http)))
                .setLoadControl(new DefaultLoadControl.Builder().setBufferDurationsMs(10000, 30000, 1000, 2000).build())
                .build();
        player.setVideoSurfaceHolder(surface);
        player.addListener(new Player.Listener() {
            @Override public void onPlaybackStateChanged(int state) {
                if (!released && state == Player.STATE_READY) listener.ready();
                else if (!released && state == Player.STATE_ENDED) listener.failed();
            }
            @Override public void onVideoSizeChanged(VideoSize size) { if (!released) listener.size(size.width, size.height); }
            @Override public void onPlayerError(PlaybackException error) { if (!released) listener.failed(); }
        });
        player.setMediaItem(new MediaItem.Builder().setUri(stream.url).setMimeType(stream.mime).build());
        player.setPlayWhenReady(true);
        player.prepare();
    }
    boolean isPlaying() { return !released && player.isPlaying(); }
    void play() { if (!released) player.play(); }
    void pause() { if (!released) player.pause(); }
    void release() { if (!released) { released = true; player.release(); } }
}
