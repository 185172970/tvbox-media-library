package io.github.u185172970.medialibrary;

import android.content.Context;
import android.view.SurfaceView;
import androidx.test.platform.app.InstrumentationRegistry;
import junit.framework.TestCase;
import java.util.Collections;

public final class LegacyLiveDeviceTest extends TestCase {
    public void testApi19StreamingEngineInitializesAndReleases() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
            Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
            LegacyLivePlayer player = new LegacyLivePlayer(context, new SurfaceView(context).getHolder(),
                    new DynamicLiveProvider.Resolved("http://127.0.0.1:9/fixture.m3u8", "application/x-mpegURL"),
                    Collections.<String, String>emptyMap(), new LegacyLivePlayer.Listener() {
                        public void ready() { }
                        public void size(int width, int height) { }
                        public void failed() { }
                    });
            player.release();
        });
    }
}
