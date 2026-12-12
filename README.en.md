# TVBox Media Library · Open-source TVBox and IPTV player

[简体中文](README.md) · [Download the latest release](https://github.com/185172970/tvbox-media-library/releases/latest) · [Release history](CHANGELOG.md) · [Desktop preview](docs/images/desktop.png) · [Mobile preview](docs/images/mobile.png)

Organize video on demand and live TV in one library. Import a **TVBox JSON** configuration, search across MacCMS catalogs, select an episode and resume playback on the same device. Browse IPTV playlists with channel groups, alternate streams and an XMLTV program guide. The player supports HLS (M3U8) and MP4, subject to device and codec support.

![TVBox Media Library web player with source import and a bundled playback demo](docs/images/web.png)

This guide describes the current source tree. Features may differ between releases. Use media you own or have permission to play. Third-party test sources are optional and disabled by default. See the [usage agreement](DISCLAIMER.md) and [MIT license](LICENSE).

## Download for Windows, macOS, Android TV or mobile

Open **Assets** on the [release page](https://github.com/185172970/tvbox-media-library/releases) and match the filename suffix to your device.

| Device | Package |
| --- | --- |
| Windows 10 or 11, x64 with WebView2 | `win-x64-setup.exe` installer or `win-x64-portable.zip` portable build |
| macOS 11 or later | `macos-arm64.dmg` for Apple silicon or `macos-x64.dmg` for Intel. Builds use ad hoc signing and have no Apple notarization. |
| Android 8+ phone or tablet | `android-mobile.apk` with optional TV mode |
| Android TV 8+ or TV box | `android-tv.apk` with landscape layout and remote control navigation |
| Older Android TV boxes running 4.4+ | `android-tv-android4.apk` with a native UI and a smaller feature set |
| iOS Safari or a modern browser | Extract `web-pwa.zip` to an HTTPS static host, then open the site. Safari users can add it to the Home Screen. |

## Import a TVBox configuration or M3U playlist

1. On desktop or web, play the bundled clip on the welcome screen to check local MP4 playback.
2. Open **设置 → 配置源** on desktop or **来源** on web and modern Android. Paste an HTTP(S) configuration URL or import a local file. On Android TV, you can also scan the pairing QR code with a phone on the same LAN.
3. Replace the example URLs below with your own endpoints and save as `tvbox.json`. Omit `sites` for live TV only. Desktop reads playlist URLs from `lives`. Web and modern Android also accept M3U and TXT playlists directly.
4. Search for a title, choose a provider and episode, or open **直播** to browse live channels.

```json
{
  "sites": [
    { "key": "library", "name": "My library", "type": 3, "api": "https://example.org/api.php/provide/vod/" }
  ],
  "lives": [
    { "name": "Live TV", "type": 0, "url": "https://example.org/tv.m3u", "epg": "https://example.org/guide.xml" }
  ]
}
```

### Optional IPTV test playlist

The [M3U playlist](samples/verified-live.m3u) groups channels by Hong Kong, Macao, Taiwan and mainland China. Web and modern Android users can import the file directly. The app reads its bundled copy locally after you opt in. Streaming still requires a network connection. Availability varies by region, provider and broadcast schedule.

Run `npm run check:live` with curl and FFmpeg on the target network. The [verification notes](docs/live-check.md) describe the two rounds of decoding and the 80% minimum for each region.

## Playback and troubleshooting

- **Missing guide data**. Web and Android can read XMLTV or a TVBox / DIYP JSON guide. Check the channel name, `tvg-id`, guide date and M3U header (`x-tvg-url` or `url-tvg`).
- **A stream works on desktop but fails in the browser**. Check CORS and HTTPS for each playlist, key and segment. The PWA uses native HLS where available and loads hls.js on demand. Dynamic live channels require the desktop or Android app.
- **Slow startup or buffering**. Try another stream for the same episode. Adjust the on-demand buffer to suit available memory and network conditions. The desktop app also supports an external player.
- **Desktop shortcuts**. Use Space to play or pause, left and right to seek ten seconds, up and down to change volume, F for fullscreen, T for theater mode and N for the next episode.
- **Web live TV**. Use up and down to change channels, left and right to switch streams, number keys to tune directly and Enter to open the guide. Escape closes the guide before leaving playback.

## Build from source

Use Node.js 22+ for the frontend. Desktop builds require Rust and Go 1.27+. Android builds require JDK 17 or 21 and Android SDK Platform 36.

```sh
npm ci
npm run typecheck
npm test
npm run dev:web
```

Run `npm run build:web` to generate the static site in `dist-web/`. Use `npm run build:tauri` for the desktop app or `npm run build:android` for all three APK variants. See the [Chinese development guide](README.md#开发与全平台构建) and [release workflow](.github/workflows/release.yml) for packaging and signing.
