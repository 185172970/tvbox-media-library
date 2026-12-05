package io.github.u185172970.medialibrary;

import androidx.test.platform.app.InstrumentationRegistry;
import junit.framework.TestCase;
import org.json.JSONObject;
import java.io.InterruptedIOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

public final class DynamicLiveDeviceTest extends TestCase {
    public void testNativeTransportOnDevice() throws Exception {
        byte[] data = LiveMetadataTransport.request("10.0.2.2", 4001, "catalog", null, UUID.randomUUID().toString(), 18000);
        JSONObject result = new JSONObject(new String(data, StandardCharsets.UTF_8));
        assertEquals("android-native", result.getString("proof"));
        assertEquals(400000, result.getString("padding").length());
    }
    public void testCancelledRequestStopsOnDevice() throws Exception {
        final AtomicBoolean cancelled = new AtomicBoolean();
        Thread worker = new Thread(() -> {
            try { LiveMetadataTransport.request("10.0.2.2", 4001, "resolve", "cancel", UUID.randomUUID().toString(), 18000); }
            catch (InterruptedIOException expected) { cancelled.set(true); }
            catch (Exception ignored) { }
        });
        worker.start(); Thread.sleep(250); worker.interrupt(); worker.join(3000);
        assertFalse("cancelled request kept running", worker.isAlive());
        assertTrue(cancelled.get());
    }
    public void testDirectoryAndLegacyAddressRecognition() {
        assertTrue(DynamicLiveProvider.isCatalog(DynamicLiveProvider.CATALOG));
        assertEquals("n88aa83", DynamicLiveProvider.channelId("https://live-provider.invalid/play?channelId=n88aa83"));
        assertEquals("/huya/10383963", DynamicLiveProvider.channelId("https://live-provider.invalid/play?channelId=%2Fhuya%2F10383963"));
        assertEquals("n5ca63a3a", DynamicLiveProvider.channelId("http://4gtv.cnlive.club/channel/n5ca63a3a/index.m3u8?q=expired"));
        assertNull(DynamicLiveProvider.channelId("https://cnlive.club.evil.invalid/channel/x/index.m3u8"));
        assertNotNull(DynamicLiveProvider.get(InstrumentationRegistry.getInstrumentation().getTargetContext()));
    }
}
