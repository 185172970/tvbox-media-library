package io.github.u185172970.medialibrary;

import android.content.Context;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/** Shared Android dynamic directory, old-address mapping and in-memory stream renewal. */
final class DynamicLiveProvider {
    static final String CATALOG = "https://live-provider.invalid/catalog";
    private static final String LEGACY_HOST = stem() + ".dpdns.org";
    private static DynamicLiveProvider instance;
    private final String userId;
    private long catalogAt;
    private String catalogJson;
    private List<Channel> channels = new ArrayList<>();
    private final Map<String, Resolved> streams = new LinkedHashMap<>();

    static synchronized DynamicLiveProvider get(Context context) {
        if (instance == null) instance = new DynamicLiveProvider(context.getApplicationContext());
        return instance;
    }
    private DynamicLiveProvider(Context context) {
        android.content.SharedPreferences prefs = context.getSharedPreferences("dynamic-live", Context.MODE_PRIVATE);
        String saved = prefs.getString("client-id", "");
        if (saved == null || !saved.matches("[a-fA-F0-9-]{36}")) {
            saved = UUID.randomUUID().toString(); prefs.edit().putString("client-id", saved).apply();
        }
        userId = saved;
    }

    static final class Channel {
        final String id, name, group, url, logo;
        Channel(String id, String name, String group, String logo) throws IOException {
            this.id = id; this.name = name; this.group = group; this.logo = logo;
            this.url = "https://live-provider.invalid/play?channelId=" + URLEncoder.encode(id, "UTF-8")
                    + "&channelName=" + URLEncoder.encode(name, "UTF-8");
        }
    }
    static final class Resolved {
        final String url, mime;
        final long at = System.currentTimeMillis();
        Resolved(String url, String mime) { this.url = url; this.mime = mime; }
    }

    static boolean isCatalog(String address) {
        try {
            URI u = new URI(address);
            return "https".equalsIgnoreCase(u.getScheme()) && u.getUserInfo() == null
                    && (("live-provider.invalid".equalsIgnoreCase(u.getHost()) && "/catalog".equals(u.getPath()))
                    || (LEGACY_HOST.equalsIgnoreCase(u.getHost()) && u.getPath().matches("/api/m3u/?")));
        } catch (Exception ignored) { return false; }
    }

    static String channelId(String address) {
        try {
            URI u = new URI(address);
            if (!SourceReader.isHttpProtocol(u.getScheme()) || u.getUserInfo() != null || u.getHost() == null) return null;
            String host = u.getHost().toLowerCase(Locale.US), path = u.getPath();
            if ("https".equalsIgnoreCase(u.getScheme()) && ((host.equals("live-provider.invalid") && path.equals("/play"))
                    || (host.equals(LEGACY_HOST) && path.equals("/play.html")))) {
                String query = u.getRawQuery();
                if (query == null) return null;
                for (String pair : query.split("&")) {
                    if (!pair.startsWith("channelId=")) continue;
                    String id = URLDecoder.decode(pair.substring(10), "UTF-8");
                    return LiveMetadataTransport.validId(id) ? id : null;
                }
                return null;
            }
            if (!(host.equals("cnlive.club") || host.endsWith(".cnlive.club")
                    || host.equals("live2.dpdns.org") || host.endsWith(".live2.dpdns.org"))) return null;
            if (!path.matches("/channel/[a-zA-Z0-9_-]{1,128}/index\\.m3u8")) return null;
            return path.substring(9, path.length() - 11);
        } catch (Exception ignored) { return null; }
    }

    private byte[] request(String operation, String id) throws IOException {
        try { return LiveMetadataTransport.request("kcp3.openz.xyz", 4000, operation, id, userId, 18_000); }
        catch (java.io.InterruptedIOException error) { throw error; }
        catch (IOException error) { throw new IOException("动态直播服务连接失败，请检查网络后重试", error); }
    }

    synchronized String catalogDocument() throws IOException {
        if (catalogJson != null && System.currentTimeMillis() - catalogAt < 600_000) return catalogJson;
        try {
            String document = new String(request("catalog", null), StandardCharsets.UTF_8);
            JSONArray groups = new JSONArray(document);
            List<Channel> next = new ArrayList<>();
            for (int g = 0; g < Math.min(groups.length(), 100); g++) {
                JSONObject group = groups.optJSONObject(g); if (group == null) continue;
                JSONArray items = group.optJSONArray("items"); if (items == null) continue;
                for (int i = 0; i < Math.min(items.length(), 2000); i++) {
                    JSONObject item = items.optJSONObject(i); if (item == null) continue;
                    String id = item.optString("channelId"), name = item.optString("name").trim();
                    if (LiveMetadataTransport.validId(id) && !name.isEmpty()) {
                        next.add(new Channel(id, name, "动态直播·" + group.optString("title", "其它"), item.optString("icon_url", "")));
                    }
                }
            }
            if (next.isEmpty() || next.get(0).name.matches(".*请.*更新.*")) throw new IOException("动态直播目录不可用，请更新客户端后重试");
            channels = next; catalogJson = document; catalogAt = System.currentTimeMillis();
            return document;
        } catch (JSONException error) { throw new IOException("动态直播目录格式无效", error); }
    }

    synchronized List<Channel> catalog() throws IOException { catalogDocument(); return new ArrayList<>(channels); }

    Resolved resolve(String address, String name, boolean force) throws IOException {
        String original = channelId(address);
        if (original == null) return new Resolved(address, null);
        String id = original;
        List<Channel> directory = catalog();
        Channel matched = null;
        for (Channel ch : directory) if (ch.id.equals(original)) { matched = ch; break; }
        if (matched == null && name != null && !name.isEmpty()) {
            String key = nameKey(name);
            for (Channel ch : directory) if (nameKey(ch.name).equals(key)) { matched = ch; break; }
        }
        if (matched != null) id = matched.id;
        else if ("n5ca63a3a".equals(original)) id = "n88aa83";
        synchronized (streams) {
            if (force) streams.remove(id);
            Resolved cached = streams.get(id);
            if (cached != null && System.currentTimeMillis() - cached.at < 60_000) return cached;
        }
        try {
            JSONObject checkout = new JSONObject(new String(request("resolve", id), StandardCharsets.UTF_8));
            if (!checkout.optBoolean("success")) throw new IOException("当前频道暂未提供直播地址");
            Resolved resolved = inspect(checkout.optString("streamUrl"));
            synchronized (streams) {
                streams.put(id, resolved);
                if (streams.size() > 100) streams.remove(streams.keySet().iterator().next());
            }
            return resolved;
        } catch (JSONException error) { throw new IOException("动态直播取流结果无效", error); }
    }

    private static Resolved inspect(String address) throws IOException {
        URL url = new URL(address);
        for (int redirects = 0; redirects <= 6; redirects++) {
            if (!SourceReader.isHttpProtocol(url.getProtocol()) || url.getUserInfo() != null) throw new IOException("直播媒体协议无效");
            if (Thread.currentThread().isInterrupted()) throw new java.io.InterruptedIOException();
            HttpURLConnection connection = SourceReader.openHttp(url);
            connection.setInstanceFollowRedirects(false); connection.setConnectTimeout(8000); connection.setReadTimeout(8000);
            connection.setRequestProperty("User-Agent", SourceReader.DEFAULT_USER_AGENT);
            connection.setRequestProperty("Accept-Encoding", "identity");
            try {
                int status = connection.getResponseCode();
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    String location = connection.getHeaderField("Location");
                    if (location == null || redirects == 6) throw new IOException("直播媒体重定向无效");
                    url = new URL(url, location); continue;
                }
                if (status < 200 || status >= 300) throw new IOException("直播媒体返回 HTTP " + status);
                byte[] bytes;
                try (InputStream input = connection.getInputStream()) {
                    ByteArrayOutputStream output = new ByteArrayOutputStream();
                    byte[] buffer = new byte[1024]; int read;
                    // A signature is sufficient for FLV; read the bounded playlist prefix for HLS promotion detection.
                    while (output.size() < 4096 && (read = input.read(buffer, 0, Math.min(buffer.length, 4096 - output.size()))) != -1) {
                        output.write(buffer, 0, read);
                        byte[] prefix = output.toByteArray();
                        if (prefix.length >= 3 && prefix[0] == 70 && prefix[1] == 76 && prefix[2] == 86) break;
                    }
                    bytes = output.toByteArray();
                }
                if (bytes.length >= 3 && bytes[0] == 70 && bytes[1] == 76 && bytes[2] == 86) return new Resolved(url.toExternalForm(), "video/x-flv");
                String text = new String(bytes, StandardCharsets.UTF_8).replace("\uFEFF", "").trim();
                if (text.startsWith("#EXTM3U")) {
                    boolean found = false, promotion = true;
                    for (String row : text.split("\\r?\\n")) {
                        String line = row.trim(); if (line.isEmpty() || line.startsWith("#")) continue;
                        found = true;
                        URL part = new URL(url, line);
                        String host = part.getHost().toLowerCase(Locale.US);
                        promotion &= (host.equals("live2.dpdns.org") || host.endsWith(".live2.dpdns.org"))
                                && part.getPath().matches("/static/" + stem() + "\\.\\d+\\.ts");
                    }
                    if (found && promotion) throw new IOException("此线路返回源站推广片，请换一条线路");
                    return new Resolved(url.toExternalForm(), "application/x-mpegURL");
                }
                throw new IOException("此线路未返回有效直播媒体，请换一条线路");
            } finally { connection.disconnect(); }
        }
        throw new IOException("直播媒体重定向次数过多");
    }

    private static String stem() {
        char[] encoded = {41, 59, 51, 54, 63, 51};
        for (int i = 0; i < encoded.length; i++) encoded[i] ^= 0x5a;
        return new String(encoded);
    }
    private static String nameKey(String value) {
        String traditional = "東聞臺灣鳳資訊緯體電視龍華經綜藝兒無線衛頻馬蓮廣門亞國際財紀奧運愛爾戲劇寵親樂優";
        String simplified = "东闻台湾凤资讯纬体电视龙华经综艺儿无线卫频马莲广门亚国际财纪奥运爱尔戏剧宠亲乐优";
        StringBuilder out = new StringBuilder();
        for (char ch : value.toCharArray()) { int i = traditional.indexOf(ch); out.append(i < 0 ? ch : simplified.charAt(i)); }
        return out.toString().toLowerCase(Locale.US).replaceAll("\\([^)]*\\)|\\[[^]]*\\]", "")
                .replaceAll("高清|超清|频道|頻道|fhd|uhd|hd|4k|8k", "").replaceAll("[\\s·•._+\\-]", "").replaceAll("台$", "");
    }
}
