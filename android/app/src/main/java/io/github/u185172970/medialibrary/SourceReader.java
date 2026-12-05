package io.github.u185172970.medialibrary;

import android.os.Build;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Socket;
import java.net.MalformedURLException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.Charset;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/** Reads configuration, catalog, live playlists, and EPG text over HTTP or HTTPS. */
final class SourceReader {
    static final String DEFAULT_USER_AGENT =
            "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
    private static final int MAX_BYTES = 12 * 1024 * 1024;
    private static final int MAX_REDIRECTS = 6;
    private static final Pattern CHARSET = Pattern.compile("(?i)(?:^|;)\\s*charset\\s*=\\s*\"?([^;\\s\"]+)");
    private static boolean legacyTlsEnabled;

    static synchronized void enableLegacyTls() {
        if (Build.VERSION.SDK_INT < 20 && !legacyTlsEnabled) {
            HttpsURLConnection.setDefaultSSLSocketFactory(new Tls12SocketFactory(HttpsURLConnection.getDefaultSSLSocketFactory()));
            legacyTlsEnabled = true;
        }
    }

    static final class Result {
        final String text;
        final String url;

        Result(String text, String url) {
            this.text = text;
            this.url = url;
        }
    }

    static final class HttpFailure extends IOException {
        private static final long serialVersionUID = 1L;
        final int status;

        HttpFailure(int status) {
            this.status = status;
        }
    }

    static final class InvalidResponse extends IOException {
        private static final long serialVersionUID = 1L;

        InvalidResponse(String message) {
            super(message);
        }
    }

    static boolean isHttpProtocol(String protocol) {
        return "http".equalsIgnoreCase(protocol) || "https".equalsIgnoreCase(protocol);
    }

    static boolean isPlayableProtocol(String protocol) {
        if (protocol == null) return false;
        String lower = protocol.toLowerCase(Locale.ROOT);
        return "http".equals(lower) || "https".equals(lower) || "rtsp".equals(lower)
                || "rtmp".equals(lower) || "android.resource".equals(lower);
    }

    static Result read(String address) throws IOException {
        return read(address, null, 15_000);
    }

    static Result read(String address, Map<String, String> headers) throws IOException {
        return read(address, headers, 15_000);
    }

    static Result read(String address, Map<String, String> headers, int timeoutMs) throws IOException {
        int clampedMs = Math.max(3000, Math.min(25_000, timeoutMs));
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(clampedMs);
        URL url = validate(new URL(address == null ? "" : address.trim()));
        boolean sendHeaders = true;
        for (int redirects = 0; ; redirects++) {
            HttpURLConnection connection = openHttp(url);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(Math.min(Math.min(6000, clampedMs), remainingMillis(deadline)));
            connection.setReadTimeout(Math.min(clampedMs, remainingMillis(deadline)));
            connection.setUseCaches(false);
            connection.setRequestProperty("User-Agent", DEFAULT_USER_AGENT);
            connection.setRequestProperty("Accept", "application/json, application/vnd.apple.mpegurl, application/xml, text/plain, */*");
            connection.setRequestProperty("Accept-Encoding", "gzip");
            if (sendHeaders && headers != null) {
                for (Map.Entry<String, String> entry : headers.entrySet()) {
                    if (entry.getKey() != null && entry.getValue() != null) {
                        connection.setRequestProperty(entry.getKey(), entry.getValue());
                    }
                }
            }
            try {
                int status = connection.getResponseCode();
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    String location = connection.getHeaderField("Location");
                    if (redirects == MAX_REDIRECTS || location == null || location.trim().isEmpty()) {
                        throw new InvalidResponse("播放源的重定向无效或次数过多。");
                    }
                    URL next = validate(new URL(url, location.trim()));
                    if ("https".equalsIgnoreCase(url.getProtocol()) && "http".equalsIgnoreCase(next.getProtocol())) {
                        throw new InvalidResponse("HTTPS 播放源不能重定向到 HTTP。");
                    }
                    sendHeaders &= sameOrigin(url, next);
                    url = next;
                    continue;
                }
                if (status < 200 || status >= 300) throw new HttpFailure(status);
                return new Result(readBody(connection, deadline), url.toExternalForm());
            } finally {
                connection.disconnect();
            }
        }
    }

    static boolean sameOrigin(URL a, URL b) {
        return a.getProtocol().equalsIgnoreCase(b.getProtocol())
                && a.getHost().equalsIgnoreCase(b.getHost())
                && (a.getPort() == -1 ? a.getDefaultPort() : a.getPort())
                == (b.getPort() == -1 ? b.getDefaultPort() : b.getPort());
    }

    static HttpURLConnection openHttp(URL url) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) validate(url).openConnection();
        if (Build.VERSION.SDK_INT < 20 && connection instanceof HttpsURLConnection) {
            HttpsURLConnection https = (HttpsURLConnection) connection;
            https.setSSLSocketFactory(new Tls12SocketFactory(https.getSSLSocketFactory()));
        }
        return connection;
    }

    private static final class Tls12SocketFactory extends SSLSocketFactory {
        private final SSLSocketFactory delegate;

        Tls12SocketFactory(SSLSocketFactory delegate) { this.delegate = delegate; }

        private Socket enableTls12(Socket socket) {
            ((SSLSocket) socket).setEnabledProtocols(new String[] {"TLSv1.2"});
            return socket;
        }

        @Override public String[] getDefaultCipherSuites() { return delegate.getDefaultCipherSuites(); }
        @Override public String[] getSupportedCipherSuites() { return delegate.getSupportedCipherSuites(); }
        @Override public Socket createSocket() throws IOException {
            return enableTls12(delegate.createSocket());
        }
        @Override public Socket createSocket(Socket socket, String host, int port, boolean autoClose) throws IOException {
            return enableTls12(delegate.createSocket(socket, host, port, autoClose));
        }
        @Override public Socket createSocket(String host, int port) throws IOException {
            return enableTls12(delegate.createSocket(host, port));
        }
        @Override public Socket createSocket(String host, int port, InetAddress local, int localPort) throws IOException {
            return enableTls12(delegate.createSocket(host, port, local, localPort));
        }
        @Override public Socket createSocket(InetAddress host, int port) throws IOException {
            return enableTls12(delegate.createSocket(host, port));
        }
        @Override public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort) throws IOException {
            return enableTls12(delegate.createSocket(host, port, local, localPort));
        }
    }

    private static URL validate(URL url) throws MalformedURLException {
        if (!isHttpProtocol(url.getProtocol()) || url.getHost().isEmpty()) {
            throw new MalformedURLException("Expected an HTTP or HTTPS URL");
        }
        return url;
    }

    private static int remainingMillis(long deadline) throws SocketTimeoutException {
        long remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
        if (remaining <= 0) throw new SocketTimeoutException();
        return (int) remaining;
    }

    private static String readBody(HttpURLConnection connection, long deadline) throws IOException {
        int length = connection.getContentLength();
        if (length > MAX_BYTES) throw new InvalidResponse("播放源文件超过 12 MB。");
        InputStream raw = connection.getInputStream();
        String encoding = connection.getContentEncoding();
        boolean gzip = encoding != null && encoding.toLowerCase(Locale.ROOT).contains("gzip");
        try (InputStream stream = gzip ? new GZIPInputStream(raw) : raw) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream(length > 0 && !gzip ? length : 8192);
            byte[] buffer = new byte[8192];
            for (int count; (count = stream.read(buffer)) != -1; ) {
                remainingMillis(deadline);
                if (bytes.size() + count > MAX_BYTES) throw new InvalidResponse("播放源文件超过 12 MB。");
                bytes.write(buffer, 0, count);
            }
            return decodeBytes(bytes.toByteArray(), connection.getContentType());
        }
    }

    private static String decodeBytes(byte[] data, String contentType) {
        Charset declared = charset(contentType);
        if (declared != null) {
            return new String(data, declared);
        }
        try {
            return StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(data))
                    .toString();
        } catch (CharacterCodingException notUtf8) {
            try {
                return new String(data, Charset.forName("GB18030"));
            } catch (IllegalArgumentException ignored) {
                return new String(data, StandardCharsets.UTF_8);
            }
        }
    }

    private static Charset charset(String contentType) {
        if (contentType != null) {
            Matcher matcher = CHARSET.matcher(contentType);
            if (matcher.find()) {
                try {
                    return Charset.forName(matcher.group(1));
                } catch (IllegalArgumentException ignored) {
                    // Unknown charset labels fall back to auto-detection.
                }
            }
        }
        return null;
    }
}
