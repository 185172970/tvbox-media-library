package io.github.u185172970.medialibrary;

import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.SystemClock;
import android.util.Base64;
import android.util.JsonReader;
import android.util.JsonToken;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.EncodeHintType;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Lightweight local HTTP server for TVBox-style phone QR scan configuration push.
 * Phones on the same LAN scan the QR code to push subscription URLs, JSON/M3U text,
 * local config files, EPG URLs, or remote search keywords straight to the TV.
 */
final class LanPushServer {
    interface PushListener {
        void onPush(JSONObject payload);
    }

    private static final int PORT_START = 9978;
    private static final int PORT_END = 9988;
    private static final int MAX_BODY_BYTES = 4 * 1024 * 1024;
    private static final int MAX_HEADER_BYTES = 16 * 1024;
    private static final long PAIRING_WINDOW_MS = 5 * 60 * 1000L;

    private final PushListener onPush;
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(
            2, 2, 15, TimeUnit.SECONDS, new SynchronousQueue<>());
    private final Set<Socket> clients = Collections.newSetFromMap(new ConcurrentHashMap<Socket, Boolean>());
    private volatile ServerSocket serverSocket;
    private volatile boolean running;
    private volatile int boundPort = -1;
    private final SecureRandom random = new SecureRandom();
    private String pairingToken;
    private long pairingExpiresAt;
    private long nextPushAt;

    private synchronized String newPairingToken() {
        byte[] bytes = new byte[24];
        random.nextBytes(bytes);
        pairingToken = Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
        pairingExpiresAt = SystemClock.elapsedRealtime() + PAIRING_WINDOW_MS;
        nextPushAt = 0;
        return pairingToken;
    }

    private synchronized boolean isPaired(String supplied) {
        return supplied != null && pairingToken != null
                && SystemClock.elapsedRealtime() < pairingExpiresAt
                && MessageDigest.isEqual(pairingToken.getBytes(StandardCharsets.UTF_8),
                                         supplied.getBytes(StandardCharsets.UTF_8));
    }

    private synchronized boolean canPushNow() {
        long now = SystemClock.elapsedRealtime();
        if (now < nextPushAt) return false;
        nextPushAt = now + 750;
        return true;
    }

    LanPushServer(PushListener onPush) {
        this.onPush = onPush;
        workers.allowCoreThreadTimeOut(true);
    }

    private synchronized boolean ensureStarted() {
        if (workers.isShutdown()) return false;
        if (running && serverSocket != null && !serverSocket.isClosed()) return true;
        for (int port = PORT_START; port <= PORT_END; port++) {
            try {
                ServerSocket socket = new ServerSocket(port);
                serverSocket = socket;
                boundPort = port;
                running = true;
                new Thread(() -> acceptLoop(socket), "lan-push-listener").start();
                return true;
            } catch (IOException ignored) {
                // Try next port.
            }
        }
        return false;
    }

    synchronized void stop() {
        running = false;
        pairingToken = null;
        boundPort = -1;
        ServerSocket socket = serverSocket;
        serverSocket = null;
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
        for (Socket client : clients) closeClient(client);
        workers.shutdownNow();
    }

    JSONObject getStatusJson() {
        ensureStarted();
        List<String> ips = detectLanIps();
        String primaryUrl = (boundPort > 0 && !ips.isEmpty()) ? ("http://" + ips.get(0) + ":" + boundPort) : "";
        String fragment = primaryUrl.isEmpty() ? "" : "#pair=" + newPairingToken();
        JSONObject out = new JSONObject();
        try {
            out.put("running", running && boundPort > 0);
            out.put("port", boundPort);
            out.put("url", primaryUrl + fragment);
            JSONArray ipArr = new JSONArray();
            for (String ip : ips) ipArr.put("http://" + ip + ":" + boundPort + fragment);
            out.put("urls", ipArr);
            out.put("qr", primaryUrl.isEmpty() ? "" : buildQrDataUrl(primaryUrl + fragment));
        } catch (Exception ignored) {
        }
        return out;
    }

    private void acceptLoop(ServerSocket socket) {
        while (running && !socket.isClosed()) {
            try {
                Socket client = socket.accept();
                clients.add(client);
                try {
                    if (!running) {
                        closeClient(client);
                        continue;
                    }
                    workers.execute(() -> {
                        try {
                            handleClient(client);
                        } finally {
                            closeClient(client);
                        }
                    });
                } catch (RejectedExecutionException overloaded) {
                    closeClient(client);
                }
            } catch (IOException ignored) {
                if (!running) break;
            }
        }
    }

    private void closeClient(Socket client) {
        clients.remove(client);
        try {
            client.close();
        } catch (IOException ignored) {
        }
    }

    private void handleClient(Socket client) {
        try (Socket s = client) {
            s.setSoTimeout(5_000);
            long headerDeadline = SystemClock.elapsedRealtime() + 5_000;
            BufferedInputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = s.getOutputStream();

            String requestLine = readLine(in, 4096, headerDeadline);
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.ROOT);
            String path = parts[1];
            int qIdx = path.indexOf('?');
            if (qIdx >= 0) path = path.substring(0, qIdx);

            Map<String, String> headers = new HashMap<>();
            int remaining = MAX_HEADER_BYTES - requestLine.length();
            for (;;) {
                String line = readLine(in, remaining, headerDeadline);
                if (line == null) return;
                if (line.isEmpty()) break;
                remaining -= line.length() + 2;
                int colon = line.indexOf(':');
                if (colon <= 0) return;
                String key = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String value = line.substring(colon + 1).trim();
                if (headers.put(key, value) != null || remaining <= 0) return;
            }

            String localAddress = s.getLocalAddress().getHostAddress();
            String expectedHost = (localAddress.indexOf(':') < 0 ? localAddress : "[" + localAddress + "]")
                    + ":" + s.getLocalPort();
            String origin = headers.get("origin");
            if (!expectedHost.equals(headers.get("host"))
                    || (origin != null && !("http://" + expectedHost).equals(origin))) {
                writeJson(out, 403, "{\"ok\":false,\"error\":\"推送地址与配对二维码不一致。\"}");
                return;
            }

            if ("GET".equals(method) && ("/".equals(path) || "/index.html".equals(path))) {
                byte[] html = PHONE_PAGE_HTML.getBytes(StandardCharsets.UTF_8);
                writeResponse(out, 200, "OK", "text/html; charset=utf-8", html);
                return;
            }

            if ("GET".equals(method) && "/api/ping".equals(path)) {
                writeJson(out, 200, "{\"ok\":true}");
                return;
            }

            if ("POST".equals(method) && "/api/push".equals(path)) {
                String supplied = headers.get("x-tvbox-pairing");
                if (!isPaired(supplied)) {
                    writeJson(out, 403, "{\"ok\":false,\"error\":\"未配对或已过期，请在电视上刷新二维码再扫描。\"}");
                    return;
                }
                int contentLength = 0;
                try {
                    String cl = headers.get("content-length");
                    if (cl != null) contentLength = Integer.parseInt(cl);
                } catch (NumberFormatException ignored) {
                }
                String contentType = headers.get("content-type");
                if (contentLength <= 0 || contentLength > MAX_BODY_BYTES || headers.containsKey("transfer-encoding")
                        || contentType == null || !"application/json".equalsIgnoreCase(contentType.split(";", 2)[0].trim())) {
                    writeJson(out, 400, "{\"ok\":false,\"error\":\"需要 4 MB 以内的 JSON 请求。\"}");
                    return;
                }
                if (!canPushNow()) {
                    writeJson(out, 429, "{\"ok\":false,\"error\":\"推送过于频繁，请稍后重试。\"}");
                    return;
                }
                try {
                    s.setSoTimeout(10_000);
                    long bodyDeadline = SystemClock.elapsedRealtime() + 10_000;
                    LimitedBody body = new LimitedBody(in, contentLength, bodyDeadline);
                    JSONObject payload = readPayload(body);
                    if (!isPaired(supplied)) {
                        writeJson(out, 403, "{\"ok\":false,\"error\":\"配对已过期，请刷新后重试。\"}");
                        return;
                    }
                    onPush.onPush(payload);
                    writeJson(out, 200, "{\"ok\":true,\"message\":\"已推送到电视端，请查看电视屏幕\"}");
                } catch (Exception err) {
                    writeJson(out, 400, "{\"ok\":false,\"error\":\"推送内容不完整或格式无效。\"}");
                }
                return;
            }

            writeResponse(out, 404, "Not Found", "text/plain; charset=utf-8", "Not Found".getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
        }
    }

    private static String readLine(InputStream in, int limit, long deadline) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        for (int size = 0; size <= limit; size++) {
            if (SystemClock.elapsedRealtime() >= deadline) throw new SocketTimeoutException();
            int b = in.read();
            if (b == -1) return null;
            if (b == '\n') return new String(buf.toByteArray(), StandardCharsets.US_ASCII);
            if (b != '\r') buf.write(b);
        }
        throw new IOException("HTTP header too large");
    }

    private static final class LimitedBody extends InputStream {
        private final InputStream stream;
        private final long deadline;
        private int remaining;

        LimitedBody(InputStream stream, int length, long deadline) {
            this.stream = stream;
            this.remaining = length;
            this.deadline = deadline;
        }

        @Override public int read(byte[] buffer, int offset, int length) throws IOException {
            if (length == 0) return 0;
            if (remaining == 0) return -1;
            if (SystemClock.elapsedRealtime() >= deadline) throw new SocketTimeoutException();
            int count = stream.read(buffer, offset, Math.min(length, remaining));
            if (count < 0) throw new IOException("Incomplete request body");
            remaining -= count;
            return count;
        }

        @Override public int read() throws IOException {
            byte[] single = new byte[1];
            return read(single, 0, 1) == -1 ? -1 : single[0] & 0xff;
        }
    }

    private static JSONObject readPayload(InputStream body) throws Exception {
        JsonReader reader = new JsonReader(new InputStreamReader(body, StandardCharsets.UTF_8));
        JSONObject payload = new JSONObject();
        reader.beginObject();
        while (reader.hasNext()) {
            String key = reader.nextName();
            if (payload.has(key) || reader.peek() != JsonToken.STRING) throw new IOException("Invalid field");
            int limit;
            switch (key) {
                case "action": limit = 16; break;
                case "name": case "keyword": limit = 256; break;
                case "url": limit = 8192; break;
                case "content": limit = MAX_BODY_BYTES; break;
                default: throw new IOException("Unknown field");
            }
            String value = reader.nextString();
            if (value.length() > limit) throw new IOException("Field too large");
            payload.put(key, value);
        }
        reader.endObject();
        if (reader.peek() != JsonToken.END_DOCUMENT) throw new IOException("Trailing data");
        String action = payload.optString("action");
        if ("text".equals(action) && !payload.optString("content").trim().isEmpty()) return payload;
        if ("search".equals(action) && !payload.optString("keyword").trim().isEmpty()) return payload;
        if ("url".equals(action) || "epg".equals(action)) {
            URL url = new URL(payload.optString("url").trim());
            if (SourceReader.isHttpProtocol(url.getProtocol()) && !url.getHost().isEmpty()) return payload;
        }
        throw new IOException("Invalid push action");
    }

    private static void writeJson(OutputStream out, int code, String json) throws IOException {
        writeResponse(out, code, code == 200 ? "OK" : code == 403 ? "Forbidden" : code == 429 ? "Too Many Requests" : "Bad Request",
                "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
    }

    private static void writeResponse(OutputStream out, int status, String reason, String contentType, byte[] body) throws IOException {
        String header = "HTTP/1.1 " + status + " " + reason + "\r\n"
                + "Content-Type: " + contentType + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Referrer-Policy: no-referrer\r\n"
                + "X-Content-Type-Options: nosniff\r\n"
                + "X-Frame-Options: DENY\r\n"
                + "Cache-Control: no-store\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        if (body.length > 0) out.write(body);
        out.flush();
    }

    private static List<String> detectLanIps() {
        List<String> preferred = new ArrayList<>();
        List<String> others = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface nif = ifaces.nextElement();
                if (!nif.isUp() || nif.isLoopback() || nif.isVirtual()) continue;
                String name = nif.getName() == null ? "" : nif.getName().toLowerCase(Locale.ROOT);
                if (name.startsWith("tun") || name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("dummy")) {
                    continue;
                }
                Enumeration<InetAddress> addrs = nif.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && !addr.isLinkLocalAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip == null) continue;
                        if (name.startsWith("wlan") || name.startsWith("eth") || ip.startsWith("192.168.") || ip.startsWith("10.")) {
                            if (!preferred.contains(ip)) preferred.add(ip);
                        } else if (!others.contains(ip)) {
                            others.add(ip);
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
        preferred.addAll(others);
        return preferred;
    }

    private static String buildQrDataUrl(String text) {
        try {
            int size = 320;
            Map<EncodeHintType, Object> hints = new HashMap<>();
            hints.put(EncodeHintType.CHARACTER_SET, "UTF-8");
            hints.put(EncodeHintType.MARGIN, 1);
            BitMatrix matrix = new QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, size, size, hints);
            Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
            int[] pixels = new int[size * size];
            for (int y = 0; y < size; y++) {
                int offset = y * size;
                for (int x = 0; x < size; x++) {
                    pixels[offset + x] = matrix.get(x, y) ? Color.BLACK : Color.WHITE;
                }
            }
            bmp.setPixels(pixels, 0, size, 0, 0, size, size);
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            bmp.compress(Bitmap.CompressFormat.PNG, 100, baos);
            bmp.recycle();
            return "data:image/png;base64," + Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static final String PHONE_PAGE_HTML = """
            <!doctype html>
            <html lang="zh-CN">
            <head>
              <meta charset="utf-8" />
              <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
              <title>我的媒体库 · 手机扫码推送</title>
              <style>
                :root { color-scheme: dark; background:#0f1722; color:#f2f6fa; font-family: system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif; }
                * { box-sizing: border-box; }
                body { margin:0; padding:16px 14px 40px; max-width:640px; margin-inline:auto; }
                h1 { font-size:1.35rem; margin:0 0 6px; color:#a3edd6; }
                p.sub { margin:0 0 16px; color:#9eb2c6; font-size:.9rem; line-height:1.5; }
                .card { background:#182433; border:1px solid #2c4054; border-radius:14px; padding:14px; margin-bottom:14px; }
                .card h2 { font-size:1.05rem; margin:0 0 10px; }
                label { display:block; font-size:.86rem; color:#9eb2c6; margin:8px 0 4px; }
                input, textarea { width:100%; background:#101a26; color:#f2f6fa; border:1px solid #304559; border-radius:10px; padding:10px 12px; font:inherit; font-size:.95rem; }
                textarea { min-height:150px; font-family: ui-monospace,Consolas,monospace; font-size:.84rem; resize:vertical; }
                .row { display:flex; gap:8px; margin-top:10px; flex-wrap:wrap; }
                button { flex:1; min-height:44px; border-radius:10px; border:1px solid #334a60; background:#233547; color:#f2f6fa; font:inherit; font-weight:600; cursor:pointer; padding:0 14px; }
                button.primary { background:#a3edd6; color:#102c27; border-color:transparent; }
                button:disabled { opacity:.55; }
                .msg { margin-top:10px; padding:10px 12px; border-radius:10px; font-size:.9rem; display:none; }
                .msg.ok { display:block; background:#193d37; color:#c3f4e5; }
                .msg.err { display:block; background:#3c2831; color:#ffced4; }
              </style>
            </head>
            <body>
              <h1>我的媒体库 · 手机推送助手</h1>
              <p class="sub">在同一局域网下，把订阅链接、JSON/M3U 配置、本地文件、EPG 或片名直接推送到电视端。</p>

              <section class="card">
                <h2>1. 推送订阅地址（URL）</h2>
                <label for="u-name">配置名称（可选）</label>
                <input id="u-name" placeholder="例如：家庭常用源" />
                <label for="u-url">订阅链接（支持 HTTP / HTTPS 的 JSON / M3U / TXT）</label>
                <input id="u-url" type="url" placeholder="http:// 或 https://..." />
                <div class="row">
                  <button class="primary" onclick="pushUrl()">推送地址到电视</button>
                </div>
                <div id="m-url" class="msg"></div>
              </section>

              <section class="card">
                <h2>2. 粘贴 JSON / M3U / TXT 或上传本地文件</h2>
                <label for="t-name">配置名称</label>
                <input id="t-name" placeholder="例如：自维护配置" />
                <label for="t-file">从手机选择文件（.json / .m3u / .txt）</label>
                <input id="t-file" type="file" accept=".json,.m3u,.m3u8,.txt,application/json,text/plain" onchange="pickFile(this)" />
                <label for="t-body">或直接粘贴/编辑配置内容</label>
                <textarea id="t-body" placeholder='粘贴 TVBox JSON 配置或 M3U/TXT 直播列表...'></textarea>
                <div class="row">
                  <button class="primary" onclick="pushText()">推送配置内容到电视</button>
                </div>
                <div id="m-text" class="msg"></div>
              </section>

              <section class="card">
                <h2>3. 推送 EPG 节目表 / 远程搜片</h2>
                <label for="e-url">自定义 EPG 地址（JSON 模板或 XMLTV）</label>
                <input id="e-url" type="url" placeholder="https://epg.112114.xyz/?ch={name}&date={date}" />
                <div class="row">
                  <button onclick="pushEpg()">推送 EPG 到电视</button>
                </div>
                <label for="s-kw" style="margin-top:14px">远程搜片（免去电视遥控器打字）</label>
                <input id="s-kw" placeholder="输入片名、演员或关键词…" />
                <div class="row">
                  <button class="primary" onclick="pushSearch()">发送到电视搜索</button>
                </div>
                <div id="m-extra" class="msg"></div>
              </section>

              <script>
                const pairing = new URLSearchParams(location.hash.slice(1)).get('pair');
                function show(id, ok, text) {
                  const el = document.getElementById(id);
                  el.className = 'msg ' + (ok ? 'ok' : 'err');
                  el.textContent = text;
                }
                async function send(payload, msgId) {
                  if (!pairing) return show(msgId, false, '请在电视上刷新并扫描配对二维码。');
                  show(msgId, true, '正在推送到电视端…');
                  try {
                    const res = await fetch('/api/push', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json', 'X-TVBox-Pairing': pairing },
                      body: JSON.stringify(payload)
                    });
                    const data = await res.json();
                    if (data.ok) show(msgId, true, data.message || '推送成功');
                    else show(msgId, false, data.error || '推送失败');
                  } catch (e) {
                    show(msgId, false, '连接电视失败，请确认手机与电视在同一 Wi-Fi 且电视应用处于前台。');
                  }
                }
                function pushUrl() {
                  const url = document.getElementById('u-url').value.trim();
                  const name = document.getElementById('u-name').value.trim();
                  if (!/^https?:\\/\\//i.test(url)) return show('m-url', false, '请输入有效的 http:// 或 https:// 地址');
                  send({ action: 'url', url, name }, 'm-url');
                }
                async function pickFile(input) {
                  const file = input.files && input.files[0];
                  if (!file) return;
                  if (file.size > 4 * 1024 * 1024) return show('m-text', false, '请选择 4 MB 以内的文件。');
                  if (!document.getElementById('t-name').value.trim()) {
                    document.getElementById('t-name').value = file.name.replace(/\\.[^.]+$/, '');
                  }
                  document.getElementById('t-body').value = await file.text();
                  show('m-text', true, '已读取文件「' + file.name + '」，点击下方按钮推送到电视');
                }
                function pushText() {
                  const content = document.getElementById('t-body').value.trim();
                  const name = document.getElementById('t-name').value.trim() || '手机推送配置';
                  if (!content) return show('m-text', false, '请先选择文件或粘贴配置内容');
                  send({ action: 'text', name, content }, 'm-text');
                }
                function pushEpg() {
                  const url = document.getElementById('e-url').value.trim();
                  if (!/^https?:\\/\\//i.test(url)) return show('m-extra', false, '请输入有效的 EPG 地址');
                  send({ action: 'epg', url }, 'm-extra');
                }
                function pushSearch() {
                  const keyword = document.getElementById('s-kw').value.trim();
                  if (!keyword) return show('m-extra', false, '请输入要搜索的片名');
                  send({ action: 'search', keyword }, 'm-extra');
                }
              </script>
            </body>
            </html>
            """;
}
