package io.github.u185172970.medialibrary;

import java.io.InterruptedIOException;
import java.security.MessageDigest;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/** JVM interoperability harness; deliberately independent of Android framework stubs. */
public final class TransportHarness {
    public static void main(String[] args) throws Exception {
        final int port = Integer.parseInt(args[0]);
        final String mode = args[1];
        if ("cancel".equals(mode)) {
            final AtomicBoolean cancelled = new AtomicBoolean();
            Thread worker = new Thread(() -> {
                try { call(port); }
                catch (InterruptedIOException expected) { cancelled.set(true); }
                catch (Exception unexpected) { throw new RuntimeException(unexpected); }
            });
            worker.start(); Thread.sleep(250); worker.interrupt(); worker.join(2500);
            if (worker.isAlive() || !cancelled.get()) throw new AssertionError("request did not cancel promptly");
            System.out.print("cancelled");
        } else if ("oversize".equals(mode)) {
            try { call(port); throw new AssertionError("oversized response accepted"); }
            catch (java.io.IOException expected) { System.out.print("rejected"); }
        } else {
            byte[] data = call(port);
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(data);
            StringBuilder text = new StringBuilder();
            for (byte b : hash) text.append(String.format(java.util.Locale.US, "%02x", b & 255));
            System.out.print(text);
        }
    }
    private static byte[] call(int port) throws Exception {
        return LiveMetadataTransport.request("127.0.0.1", port, "catalog", null, UUID.randomUUID().toString(), 18000);
    }
}
