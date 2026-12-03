package io.github.u185172970.medialibrary;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Fetches, parses, and caches TVBox JSON EPG and XMLTV program schedules (API 19+ compatible). */
final class EpgRepository {
    interface Callback {
        void onResult(List<Program> programs);
    }
    static final class Program {
        final String title;
        final String start;
        final String end;
        final long startMs;
        final long endMs;

        Program(String title, String start, String end, long startMs, long endMs) {
            this.title = title;
            this.start = start;
            this.end = end;
            this.startMs = startMs;
            this.endMs = endMs;
        }

        boolean isLiveAt(long nowMs) {
            return startMs > 0 && endMs > 0 && nowMs >= startMs && nowMs < endMs;
        }
    }

    static final class CurrentState {
        final Program current;
        final Program next;
        final int index;
        final float progress;

        CurrentState(Program current, Program next, int index, float progress) {
            this.current = current;
            this.next = next;
            this.index = index;
            this.progress = progress;
        }
    }

    private static final class XmltvIndex {
        final String date;
        final Map<String, String> nameToId = new HashMap<>();
        final Map<String, List<Program>> byChannelId = new HashMap<>();

        XmltvIndex(String date) {
            this.date = date;
        }
    }

    private static final Pattern CLOCK = Pattern.compile("^(\\d{1,2}):(\\d{2})(?::(\\d{2}))?$");
    private static final Pattern XML_CHANNEL = Pattern.compile("<channel\\s+[^>]*id=\"([^\"]+)\"[^>]*>([\\s\\S]*?)</channel>", Pattern.CASE_INSENSITIVE);
    private static final Pattern XML_DISPLAY = Pattern.compile("<display-name[^>]*>([\\s\\S]*?)</display-name>", Pattern.CASE_INSENSITIVE);
    private static final Pattern XML_PROGRAMME = Pattern.compile("<programme\\s+([^>]+)>([\\s\\S]*?)</programme>", Pattern.CASE_INSENSITIVE);
    private static final Pattern XML_START = Pattern.compile("start=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern XML_STOP = Pattern.compile("stop=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern XML_CH = Pattern.compile("channel=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern XML_TITLE = Pattern.compile("<title[^>]*>([\\s\\S]*?)</title>", Pattern.CASE_INSENSITIVE);
    private static final Pattern XML_TIME = Pattern.compile("^(\\d{4})(\\d{2})(\\d{2})(\\d{2})(\\d{2})(\\d{2})?(?:\\s*([+-]\\d{2})(\\d{2}))?");
    private static final Pattern NOISE = Pattern.compile("(高清|超清|标清|蓝光|频道|综合|HD|FHD|UHD|4K|8K|HEVC|H265|IPV6|IPV4)", Pattern.CASE_INSENSITIVE);

    private final List<String> epgUrls;
    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private final Map<String, List<Program>> cache = new ConcurrentHashMap<>();
    private final Map<String, XmltvIndex> xmlCache = new ConcurrentHashMap<>();

    EpgRepository(List<String> epgUrls) {
        this.epgUrls = epgUrls == null ? Collections.emptyList() : new ArrayList<>(epgUrls);
    }

    boolean hasSources() {
        return !epgUrls.isEmpty();
    }

    void load(String channelName, String tvgId, String tvgName, Callback callback) {
        if (epgUrls.isEmpty()) {
            callback.onResult(Collections.<Program>emptyList());
            return;
        }
        String date = today();
        String cacheKey = date + "::" + normalizeName(tvgName != null && !tvgName.isEmpty() ? tvgName : channelName);
        List<Program> cached = cache.get(cacheKey);
        if (cached != null) {
            callback.onResult(cached);
            return;
        }
        executor.execute(() -> {
            List<Program> found = fetchPrograms(channelName, tvgId, tvgName, date);
            cache.put(cacheKey, found);
            callback.onResult(found);
        });
    }

    void shutdown() {
        executor.shutdownNow();
    }

    static CurrentState findCurrent(List<Program> programs, long nowMs) {
        if (programs == null || programs.isEmpty()) {
            return new CurrentState(null, null, -1, 0f);
        }
        for (int i = 0; i < programs.size(); i++) {
            Program p = programs.get(i);
            if (p.isLiveAt(nowMs)) {
                long span = Math.max(1L, p.endMs - p.startMs);
                float progress = Math.max(0f, Math.min(1f, (float) (nowMs - p.startMs) / (float) span));
                Program next = i + 1 < programs.size() ? programs.get(i + 1) : null;
                return new CurrentState(p, next, i, progress);
            }
        }
        for (int i = 0; i < programs.size(); i++) {
            if (programs.get(i).startMs > nowMs) {
                return new CurrentState(null, programs.get(i), i, 0f);
            }
        }
        return new CurrentState(null, null, -1, 0f);
    }

    private List<Program> fetchPrograms(String channelName, String tvgId, String tvgName, String date) {
        List<String> nameCandidates = buildCandidates(channelName, tvgName);
        for (String template : epgUrls) {
            if (template == null || template.trim().isEmpty()) continue;
            String trimmed = template.trim();
            if (isXmltvUrl(trimmed)) {
                try {
                    XmltvIndex index = loadXmltv(trimmed, date);
                    List<Program> hit = lookupXmltv(index, channelName, tvgId, tvgName);
                    if (!hit.isEmpty()) return hit;
                } catch (Exception ignored) {
                    // Try next EPG source.
                }
            } else {
                for (String candidate : nameCandidates) {
                    try {
                        String url = buildJsonUrl(trimmed, candidate, date);
                        SourceReader.Result res = SourceReader.read(url);
                        List<Program> parsed = parseJsonEpg(res.text, date);
                        if (!parsed.isEmpty()) return parsed;
                    } catch (Exception ignored) {
                        // Try next candidate or EPG source.
                    }
                }
            }
        }
        return Collections.emptyList();
    }

    private static boolean isXmltvUrl(String url) {
        String lower = url.toLowerCase(Locale.ROOT);
        return lower.contains(".xml") && !lower.contains("{name}") && !lower.contains("{ch}");
    }

    private static List<String> buildCandidates(String channelName, String tvgName) {
        List<String> list = new ArrayList<>();
        addUnique(list, tvgName);
        addUnique(list, channelName);
        String stripped = stripQuality(channelName);
        addUnique(list, stripped);
        String compact = normalizeUpper(stripped);
        addUnique(list, compact);
        return list;
    }

    private static void addUnique(List<String> list, String value) {
        if (value == null) return;
        String trimmed = value.trim();
        if (!trimmed.isEmpty() && !list.contains(trimmed)) list.add(trimmed);
    }

    private static String stripQuality(String raw) {
        if (raw == null) return "";
        String s = raw.replaceAll("\\[[^\\]]*\\]|\\([^)]*\\)|（[^）]*）", "");
        s = NOISE.matcher(s).replaceAll("");
        return s.replaceAll("\\s+", " ").trim();
    }

    private static String normalizeUpper(String raw) {
        return raw == null ? "" : raw.replaceAll("[\\s\\-_+·•.:：/]+", "").toUpperCase(Locale.ROOT);
    }

    static String normalizeName(String raw) {
        if (raw == null) return "";
        String nfkc = Normalizer.normalize(raw, Normalizer.Form.NFKC);
        String s = nfkc.replaceAll("\\[[^\\]]*\\]|\\([^)]*\\)|（[^）]*）", "");
        s = NOISE.matcher(s).replaceAll("");
        return s.replaceAll("[\\s\\-_+·•.:：/]+", "").toLowerCase(Locale.ROOT).trim();
    }

    private static String urlEncode(String value) {
        try {
            return URLEncoder.encode(value, StandardCharsets.UTF_8.name());
        } catch (Exception ignored) {
            return value;
        }
    }

    private static String buildJsonUrl(String template, String channel, String date) {
        String encodedName = urlEncode(channel);
        String encodedDate = urlEncode(date);
        if (template.contains("{name}") || template.contains("{ch}") || template.contains("{date}")) {
            return template
                    .replace("{name}", encodedName)
                    .replace("{ch}", encodedName)
                    .replace("{date}", encodedDate);
        }
        String sep = template.contains("?") ? (template.endsWith("?") || template.endsWith("&") ? "" : "&") : "?";
        return template + sep + "ch=" + encodedName + "&date=" + encodedDate;
    }

    private static List<Program> parseJsonEpg(String text, String fallbackDate) throws Exception {
        String cleaned = text == null ? "" : text.trim();
        int startBrace = cleaned.indexOf('{');
        if (startBrace > 0) cleaned = cleaned.substring(startBrace);
        JSONObject root = new JSONObject(cleaned);
        String date = root.optString("date", fallbackDate);
        if (!date.matches("\\d{4}-\\d{2}-\\d{2}")) date = fallbackDate;
        JSONArray array = root.optJSONArray("epg_data");
        if (array == null) array = root.optJSONArray("programs");
        if (array == null) array = root.optJSONArray("data");
        if (array == null) array = root.optJSONArray("list");
        if (array == null) return Collections.emptyList();

        List<Program> out = new ArrayList<>();
        for (int i = 0; i < array.length(); i++) {
            JSONObject obj = array.optJSONObject(i);
            if (obj == null) continue;
            String title = firstNonEmpty(obj, "title", "name", "program");
            String start = firstNonEmpty(obj, "start", "start_time", "starttime");
            String end = firstNonEmpty(obj, "end", "end_time", "endtime");
            if (title.isEmpty() || start.isEmpty()) continue;
            long startMs = parseClockMs(date, start);
            long endMs = end.isEmpty() ? 0L : parseClockMs(date, end);
            if (startMs > 0 && endMs > 0 && endMs <= startMs) endMs += 24L * 60 * 60 * 1000;
            out.add(new Program(title, shortClock(start), shortClock(end), startMs, endMs));
        }
        for (int i = 0; i < out.size(); i++) {
            Program cur = out.get(i);
            if (cur.endMs == 0L && i + 1 < out.size() && out.get(i + 1).startMs > 0) {
                Program next = out.get(i + 1);
                out.set(i, new Program(cur.title, cur.start, cur.end.isEmpty() ? next.start : cur.end, cur.startMs, next.startMs));
            }
        }
        return out;
    }

    private XmltvIndex loadXmltv(String url, String date) throws Exception {
        String key = date + "::" + url;
        XmltvIndex cached = xmlCache.get(key);
        if (cached != null) return cached;
        synchronized (xmlCache) {
            cached = xmlCache.get(key);
            if (cached != null) return cached;
            SourceReader.Result res = SourceReader.read(url);
            XmltvIndex parsed = parseXmltv(res.text, date);
            xmlCache.put(key, parsed);
            return parsed;
        }
    }

    private static XmltvIndex parseXmltv(String xml, String date) {
        XmltvIndex index = new XmltvIndex(date);
        if (xml == null || xml.isEmpty()) return index;

        Matcher cm = XML_CHANNEL.matcher(xml);
        while (cm.find()) {
            String id = decodeXml(cm.group(1)).trim();
            String body = cm.group(2);
            if (!id.isEmpty()) index.nameToId.put(normalizeName(id), id);
            Matcher dm = XML_DISPLAY.matcher(body);
            while (dm.find()) {
                String norm = normalizeName(decodeXml(dm.group(1)));
                if (!norm.isEmpty()) index.nameToId.put(norm, id);
            }
        }

        long dayStart = parseClockMs(date, "00:00");
        long dayEnd = dayStart + 24L * 60 * 60 * 1000;
        SimpleDateFormat hhmm = new SimpleDateFormat("HH:mm", Locale.ROOT);

        Matcher pm = XML_PROGRAMME.matcher(xml);
        while (pm.find()) {
            String attrs = pm.group(1);
            String body = pm.group(2);
            String startRaw = extractAttr(XML_START, attrs);
            String stopRaw = extractAttr(XML_STOP, attrs);
            String chId = decodeXml(extractAttr(XML_CH, attrs)).trim();
            if (startRaw.isEmpty() || chId.isEmpty()) continue;
            long startMs = parseXmlTime(startRaw);
            long endMs = stopRaw.isEmpty() ? startMs + 30L * 60 * 1000 : parseXmlTime(stopRaw);
            if (startMs <= 0 || endMs <= dayStart || startMs >= dayEnd) continue;
            Matcher tm = XML_TITLE.matcher(body);
            if (!tm.find()) continue;
            String title = decodeXml(tm.group(1)).trim();
            if (title.isEmpty()) continue;
            List<Program> list = index.byChannelId.get(chId);
            if (list == null) {
                list = new ArrayList<>();
                index.byChannelId.put(chId, list);
            }
            list.add(new Program(title, hhmm.format(new Date(startMs)), hhmm.format(new Date(endMs)), startMs, endMs));
        }

        for (List<Program> list : index.byChannelId.values()) {
            Collections.sort(list, new Comparator<Program>() {
                @Override
                public int compare(Program a, Program b) {
                    return Long.compare(a.startMs, b.startMs);
                }
            });
        }
        return index;
    }

    private static List<Program> lookupXmltv(XmltvIndex index, String channelName, String tvgId, String tvgName) {
        String[] candidates = {tvgId, tvgName, channelName};
        for (String c : candidates) {
            if (c == null || c.trim().isEmpty()) continue;
            List<Program> direct = index.byChannelId.get(c.trim());
            if (direct != null && !direct.isEmpty()) return direct;
            String id = index.nameToId.get(normalizeName(c));
            if (id != null) {
                List<Program> mapped = index.byChannelId.get(id);
                if (mapped != null && !mapped.isEmpty()) return mapped;
            }
        }
        return Collections.emptyList();
    }

    private static String extractAttr(Pattern pattern, String attrs) {
        Matcher m = pattern.matcher(attrs);
        return m.find() ? m.group(1) : "";
    }

    private static String firstNonEmpty(JSONObject obj, String... keys) {
        for (String key : keys) {
            String v = obj.optString(key, "").trim();
            if (!v.isEmpty()) return v;
        }
        return "";
    }

    private static String shortClock(String value) {
        return value.length() >= 5 ? value.substring(0, 5) : value;
    }

    private static String today() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date());
    }

    private static long parseClockMs(String dateStr, String hhmm) {
        Matcher m = CLOCK.matcher(hhmm.trim());
        if (!m.matches()) return 0L;
        String[] parts = dateStr.split("-");
        if (parts.length != 3) return 0L;
        try {
            Calendar cal = Calendar.getInstance();
            cal.set(Calendar.YEAR, Integer.parseInt(parts[0]));
            cal.set(Calendar.MONTH, Integer.parseInt(parts[1]) - 1);
            cal.set(Calendar.DAY_OF_MONTH, Integer.parseInt(parts[2]));
            cal.set(Calendar.HOUR_OF_DAY, Integer.parseInt(m.group(1)));
            cal.set(Calendar.MINUTE, Integer.parseInt(m.group(2)));
            cal.set(Calendar.SECOND, m.group(3) != null ? Integer.parseInt(m.group(3)) : 0);
            cal.set(Calendar.MILLISECOND, 0);
            return cal.getTimeInMillis();
        } catch (NumberFormatException ignored) {
            return 0L;
        }
    }

    private static long parseXmlTime(String raw) {
        Matcher m = XML_TIME.matcher(raw.trim());
        if (!m.find()) return 0L;
        try {
            int year = Integer.parseInt(m.group(1));
            int month = Integer.parseInt(m.group(2)) - 1;
            int day = Integer.parseInt(m.group(3));
            int hour = Integer.parseInt(m.group(4));
            int minute = Integer.parseInt(m.group(5));
            int second = m.group(6) != null ? Integer.parseInt(m.group(6)) : 0;
            if (m.group(7) != null) {
                Calendar utc = Calendar.getInstance(TimeZone.getTimeZone("UTC"));
                utc.set(year, month, day, hour, minute, second);
                utc.set(Calendar.MILLISECOND, 0);
                int sign = m.group(7).startsWith("-") ? -1 : 1;
                int offHours = Math.abs(Integer.parseInt(m.group(7)));
                int offMinutes = Integer.parseInt(m.group(8));
                long offsetMs = sign * (offHours * 60L + offMinutes) * 60_000L;
                return utc.getTimeInMillis() - offsetMs;
            }
            Calendar local = Calendar.getInstance();
            local.set(year, month, day, hour, minute, second);
            local.set(Calendar.MILLISECOND, 0);
            return local.getTimeInMillis();
        } catch (NumberFormatException ignored) {
            return 0L;
        }
    }

    private static String decodeXml(String raw) {
        return raw.replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&apos;", "'")
                .replace("&amp;", "&");
    }
}
