package io.github.u185172970.medialibrary;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetSocketAddress;
import java.net.SocketTimeoutException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.zip.CRC32;
import java.util.zip.GZIPInputStream;

/** Bounded, interruptible KCP/SMUX v2 metadata RPC; uses only Android API 19 Java APIs.
 * Media bytes are never tunneled here. KCP retransmission handles loss; optional FEC parity is ignored.
 */
final class LiveMetadataTransport {
    static final int MAX_BODY = 4 * 1024 * 1024;
    private static final SecureRandom RANDOM = new SecureRandom();

    static byte[] request(String host, int port, String operation, String channelId, String userId, int timeoutMs) throws IOException {
        if (userId == null || !userId.matches("[a-fA-F0-9-]{36}")) throw new IOException("无效的直播客户端标识");
        String path;
        if ("catalog".equals(operation)) path = "/m3u";
        else if ("resolve".equals(operation) && validId(channelId)) path = "/checkout?channelId=" + URLEncoder.encode(channelId, "UTF-8");
        else throw new IOException("无效的直播取流请求");
        String timestamp = Long.toString(System.currentTimeMillis() / 1000);
        String product = product();
        String token;
        try {
            byte[] digest = MessageDigest.getInstance("MD5").digest((product + "_app_secret_" + timestamp).getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(32);
            for (byte b : digest) hex.append(String.format(Locale.US, "%02x", b & 255));
            token = hex.toString();
        } catch (Exception error) { throw new IOException("无法生成直播请求标识", error); }
        String http = "GET " + path + " HTTP/1.1\r\nHost: 127.0.0.1:48881\r\n"
                + "User-Agent: com." + product + "/1.3.2 (1)\r\nx-app-version: 1.3.2\r\n"
                + "x-user-id: " + userId + "\r\nx-timestamp: " + timestamp + "\r\nx-app-token: " + token
                + "\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n";
        try (KcpStream kcp = new KcpStream(host, port, Math.max(1000, Math.min(25000, timeoutMs)))) {
            kcp.writeFrame(0, new byte[0]);
            kcp.writeFrame(2, http.getBytes(StandardCharsets.UTF_8));
            try {
                return readHttp(new BufferedInputStream(new MultiplexedStream(kcp), 8192));
            } finally {
                if (!Thread.currentThread().isInterrupted()) {
                    try { kcp.writeFrame(1, new byte[0]); } catch (IOException ignored) {}
                }
            }
        }
    }

    static boolean validId(String value) {
        return value != null && value.matches("(?:[a-zA-Z0-9_-]{1,128}|/(?:douyu|yy|huya)/[a-zA-Z0-9_-]{1,64})");
    }

    private static String product() {
        byte[] value = {41, 59, 51, 54, 63, 51, 46, 44};
        for (int i = 0; i < value.length; i++) value[i] ^= 0x5a;
        return new String(value, StandardCharsets.US_ASCII);
    }

    private static byte[] readHttp(InputStream input) throws IOException {
        String first = line(input);
        String[] status = first.split(" ", 3);
        if (status.length < 2 || !"200".equals(status[1])) throw new IOException("直播取流服务返回无效响应");
        Map<String, String> headers = new HashMap<>();
        int headerBytes = first.length();
        for (;;) {
            String row = line(input); headerBytes += row.length();
            if (headerBytes > 32768) throw new IOException("直播响应头过大");
            if (row.isEmpty()) break;
            int colon = row.indexOf(':');
            if (colon > 0) headers.put(row.substring(0, colon).trim().toLowerCase(Locale.US), row.substring(colon + 1).trim());
        }
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        if ("chunked".equalsIgnoreCase(headers.get("transfer-encoding"))) {
            for (;;) {
                String size = line(input).split(";", 2)[0].trim();
                long count;
                try { count = Long.parseLong(size, 16); } catch (NumberFormatException error) { throw new IOException("直播分块响应无效"); }
                if (count < 0 || count > MAX_BODY - body.size()) throw new IOException("直播响应超过限制");
                if (count == 0) break;
                copy(input, body, (int) count);
                if (!line(input).isEmpty()) throw new IOException("直播分块响应无效");
            }
        } else if (headers.containsKey("content-length")) {
            long size;
            try { size = Long.parseLong(headers.get("content-length")); } catch (NumberFormatException error) { throw new IOException("直播响应长度无效"); }
            if (size < 0 || size > MAX_BODY) throw new IOException("直播响应超过限制");
            copy(input, body, (int) size);
        } else {
            byte[] buffer = new byte[8192]; int count;
            while ((count = input.read(buffer)) != -1) {
                if (body.size() + count > MAX_BODY) throw new IOException("直播响应超过限制");
                body.write(buffer, 0, count);
            }
        }
        byte[] data = body.toByteArray();
        if ("gzip".equalsIgnoreCase(headers.get("content-encoding"))) {
            ByteArrayOutputStream decoded = new ByteArrayOutputStream();
            try (GZIPInputStream gzip = new GZIPInputStream(new java.io.ByteArrayInputStream(data))) {
                byte[] buffer = new byte[8192]; int count;
                while ((count = gzip.read(buffer)) != -1) {
                    if (decoded.size() + count > MAX_BODY) throw new IOException("直播响应超过限制");
                    decoded.write(buffer, 0, count);
                }
            }
            data = decoded.toByteArray();
        }
        return data;
    }

    private static String line(InputStream input) throws IOException {
        ByteArrayOutputStream value = new ByteArrayOutputStream();
        for (;;) {
            int b = input.read();
            if (b == -1) throw new EOFException("直播响应意外中断");
            if (b == '\n') return new String(value.toByteArray(), StandardCharsets.US_ASCII).trim();
            if (value.size() >= 16384) throw new IOException("直播响应行过长");
            value.write(b);
        }
    }

    private static void copy(InputStream input, ByteArrayOutputStream output, int count) throws IOException {
        byte[] buffer = new byte[Math.min(8192, Math.max(1, count))];
        while (count > 0) {
            int read = input.read(buffer, 0, Math.min(count, buffer.length));
            if (read == -1) throw new EOFException("直播响应意外中断");
            output.write(buffer, 0, read); count -= read;
        }
    }

    private static int u16(byte[] value, int offset) { return (value[offset] & 255) | ((value[offset + 1] & 255) << 8); }
    private static int i32(byte[] value, int offset) { return u16(value, offset) | (u16(value, offset + 2) << 16); }
    private static void put16(byte[] value, int offset, int data) { value[offset] = (byte) data; value[offset + 1] = (byte) (data >>> 8); }
    private static void put32(byte[] value, int offset, int data) { put16(value, offset, data); put16(value, offset + 2, data >>> 16); }

    private static final class Pending {
        final byte[] payload;
        long sentAt;
        int attempts;
        Pending(byte[] payload) { this.payload = payload; }
    }

    private static final class KcpStream extends InputStream implements Closeable {
        final DatagramSocket socket;
        final int conversation = RANDOM.nextInt();
        final long deadline;
        final TreeMap<Integer, byte[]> reordered = new TreeMap<>();
        final TreeMap<Integer, Pending> pending = new TreeMap<>();
        final ArrayDeque<byte[]> ready = new ArrayDeque<>();
        final byte[] datagram = new byte[65507];
        int receiveNext, sendNext, fecSequence, offset;
        byte[] current;

        KcpStream(String host, int port, int timeoutMs) throws IOException {
            deadline = System.nanoTime() + timeoutMs * 1_000_000L;
            socket = new DatagramSocket();
            try {
                socket.connect(new InetSocketAddress(host, port));
                socket.setSoTimeout(100);
            } catch (Exception error) { socket.close(); throw new IOException("无法连接动态直播服务", error); }
        }

        void check() throws IOException {
            if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException("直播取流已取消");
            if (System.nanoTime() >= deadline) throw new SocketTimeoutException("动态直播取流超时，请检查 UDP 网络");
        }

        void writeFrame(int command, byte[] data) throws IOException {
            check();
            byte[] frame = new byte[8 + data.length];
            frame[0] = 2; frame[1] = (byte) command;
            put16(frame, 2, data.length); put32(frame, 4, 3);
            System.arraycopy(data, 0, frame, 8, data.length);
            for (int at = 0; at < frame.length; at += 1200) {
                if (pending.size() >= 128) throw new IOException("动态直播发送窗口已满");
                Pending item = new Pending(Arrays.copyOfRange(frame, at, Math.min(frame.length, at + 1200)));
                int sequence = sendNext++;
                pending.put(sequence, item);
                transmit(sequence, item);
            }
        }

        void transmit(int sequence, Pending item) throws IOException {
            item.sentAt = System.nanoTime(); item.attempts++;
            packet(81, sequence, (int) (item.sentAt / 1_000_000L), item.payload);
        }

        void packet(int command, int sequence, int timestamp, byte[] payload) throws IOException {
            byte[] data = new byte[52 + payload.length];
            byte[] nonce = new byte[16]; RANDOM.nextBytes(nonce);
            System.arraycopy(nonce, 0, data, 0, nonce.length);
            put32(data, 20, fecSequence++);
            if (fecSequence % 12 == 10) fecSequence += 2;
            put16(data, 24, 0xf1); put16(data, 26, data.length - 26);
            put32(data, 28, conversation); data[32] = (byte) command;
            put16(data, 34, Math.max(0, 1024 - reordered.size()));
            put32(data, 36, timestamp); put32(data, 40, sequence);
            put32(data, 44, receiveNext); put32(data, 48, payload.length);
            System.arraycopy(payload, 0, data, 52, payload.length);
            CRC32 crc = new CRC32(); crc.update(data, 20, data.length - 20);
            put32(data, 16, (int) crc.getValue());
            socket.send(new DatagramPacket(data, data.length));
        }

        void receive() throws IOException {
            check();
            long now = System.nanoTime();
            for (Map.Entry<Integer, Pending> entry : pending.entrySet()) {
                Pending p = entry.getValue();
                if (now - p.sentAt >= Math.min(1200, 200 * p.attempts) * 1_000_000L) transmit(entry.getKey(), p);
            }
            DatagramPacket incoming = new DatagramPacket(datagram, datagram.length);
            try { socket.receive(incoming); } catch (SocketTimeoutException wait) { return; }
            int length = incoming.getLength();
            if (length < 52) return;
            CRC32 crc = new CRC32(); crc.update(datagram, 20, length - 20);
            if ((int) crc.getValue() != i32(datagram, 16) || u16(datagram, 24) != 0xf1) return;
            int end = 26 + u16(datagram, 26);
            if (end > length || end < 52) return;
            for (int at = 28; at + 24 <= end; ) {
                int size = i32(datagram, at + 20);
                if (size < 0 || size > end - at - 24 || i32(datagram, at) != conversation) return;
                int command = datagram[at + 4] & 255;
                int timestamp = i32(datagram, at + 8), sequence = i32(datagram, at + 12), una = i32(datagram, at + 16);
                if (una >= 0 && una <= sendNext) {
                    Iterator<Integer> keys = pending.keySet().iterator();
                    while (keys.hasNext()) { if (keys.next() < una) keys.remove(); else break; }
                }
                if (command == 82) pending.remove(sequence);
                else if (command == 81 && sequence >= 0 && sequence < receiveNext + 1024) {
                    if (sequence >= receiveNext && !reordered.containsKey(sequence)) {
                        reordered.put(sequence, Arrays.copyOfRange(datagram, at + 24, at + 24 + size));
                    }
                    while (reordered.containsKey(receiveNext)) ready.add(reordered.remove(receiveNext++));
                    packet(82, sequence, timestamp, new byte[0]);
                } else if (command == 83) packet(84, 0, 0, new byte[0]);
                at += 24 + size;
            }
        }

        @Override public int read() throws IOException {
            byte[] one = new byte[1]; return read(one, 0, 1) < 0 ? -1 : one[0] & 255;
        }
        @Override public int read(byte[] bytes, int at, int length) throws IOException {
            if (length == 0) return 0;
            while (current == null || offset == current.length) {
                check(); current = ready.poll(); offset = 0;
                if (current == null) receive();
            }
            int count = Math.min(length, current.length - offset);
            System.arraycopy(current, offset, bytes, at, count); offset += count;
            return count;
        }
        @Override public void close() { socket.close(); }
    }

    private static final class MultiplexedStream extends InputStream {
        final KcpStream transport;
        byte[] frame = new byte[0];
        int offset, consumed, nextUpdate = 1;
        boolean ended;
        MultiplexedStream(KcpStream transport) { this.transport = transport; }

        @Override public int read() throws IOException {
            byte[] one = new byte[1]; return read(one, 0, 1) < 0 ? -1 : one[0] & 255;
        }
        @Override public int read(byte[] value, int at, int length) throws IOException {
            if (length == 0) return 0;
            while (offset == frame.length) {
                if (ended) return -1;
                byte[] header = exact(8);
                if (header[0] != 2) throw new IOException("直播会话版本不兼容");
                int command = header[1] & 255, size = u16(header, 2), stream = i32(header, 4);
                byte[] data = exact(size);
                if (stream == 3 && command == 1) { ended = true; return -1; }
                if (stream != 3 || command != 2 || size == 0) continue;
                frame = data; offset = 0;
            }
            int count = Math.min(length, frame.length - offset);
            System.arraycopy(frame, offset, value, at, count); offset += count; consumed += count;
            if (consumed >= nextUpdate) {
                byte[] update = new byte[8]; put32(update, 0, consumed); put32(update, 4, 262144);
                transport.writeFrame(4, update); nextUpdate = consumed + 32768;
            }
            return count;
        }
        private byte[] exact(int length) throws IOException {
            byte[] data = new byte[length]; int offset = 0;
            while (offset < length) {
                int count = transport.read(data, offset, length - offset);
                if (count < 0) throw new EOFException("直播会话意外中断");
                offset += count;
            }
            return data;
        }
    }
}
