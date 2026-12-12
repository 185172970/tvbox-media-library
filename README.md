# TVBox Media Library · 开源 TVBox 播放器与 IPTV 直播媒体库

[下载最新版](https://github.com/185172970/tvbox-media-library/releases/latest) · [全部版本](https://github.com/185172970/tvbox-media-library/releases) · [更新日志](CHANGELOG.md) · [English](README.en.md) · [桌面截图](docs/images/desktop.png) · [手机截图](docs/images/mobile.png)

把自己的 **TVBox JSON 配置、M3U 直播列表和 EPG 节目表**整理在一起。在 Windows 或 macOS 上跨站搜片，在 Android 手机、安卓电视盒子或手机网页上选集续播、按频道号看直播。支持苹果 CMS（MacCMS）点播接口、HLS（M3U8）和 MP4 播放，也为 Android 4.4 老电视提供独立 APK。

![TVBox Media Library 网页版首页，可添加媒体源或试播内置短片](docs/images/web.png)

> 截图和操作说明对应当前源码。已发布安装包的功能请对照[版本记录](CHANGELOG.md)。首次启动默认关闭第三方测试源，请仅使用自有或已获授权的内容。阅读[免责声明与合规使用协议](DISCLAIMER.md)。

## 下载安装 · 电脑、安卓手机、电视盒子和网页

进入 [GitHub Releases](https://github.com/185172970/tvbox-media-library/releases/latest)，展开 **Assets**，按照文件名末尾选择。版本号在文件名前半部分。

| 设备 | 下载文件后缀 | 如何选择 |
| --- | --- | --- |
| Windows 10 / 11 x64 | `win-x64-setup.exe` 或 `win-x64-portable.zip` | 常规安装选 EXE，免安装版解压 ZIP 后运行，需 WebView2 |
| Mac，macOS 11+ | `macos-arm64.dmg` 或 `macos-x64.dmg` | Apple 芯片选 arm64，Intel 选 x64 |
| Android 8.0+ 手机 / 平板 | `android-mobile.apk` | 触屏布局，可切换电视模式 |
| Android TV 8.0+ / 安卓电视盒子 | `android-tv.apk` | 横屏大字界面，支持遥控器和手机扫码配源 |
| Android 4.4+ 老电视 / 低版本盒子 | `android-tv-android4.apk` | 原生兼容版，无需新版 WebView，界面和功能与现代版有区别 |
| iPhone、iPad、手机或电脑浏览器 | `web-pwa.zip` | 将解压内容部署到 HTTPS 静态站点，用浏览器访问。iOS Safari 可添加到主屏幕 |

macOS 构建使用临时签名，尚未经过 Apple 公证。首次打开时系统可能要求在「隐私与安全性」中确认。Android 签名冲突时，先备份可导出的配置，卸载应用会清除本地数据。

## 第一次使用

1. **试播**。桌面端或网页版首次打开可点「试播短片」，先检查设备能否播放随应用提供的 MP4。
2. **导入配置**。电脑端打开「设置 → 配置源」，输入订阅地址或选择本地 TVBox JSON。网页和 Android 现代版打开「来源」，也可直接导入 M3U 或 TXT 直播列表。
3. **看点播**。输入片名进行聚合搜索，或按分类、年份、地区和语言筛选。打开详情，选择片源、线路和剧集。观看进度保存在当前设备，回到首页可继续播放。
4. **看直播**。进入「直播」选择分组和频道。在网页端可输入频道名称或编号，按回车播放。节目表需要订阅提供 EPG，或在「节目表 EPG」里单独设置。

电视上输入长地址时，可让手机和 Android 电视连接同一局域网，打开「扫码配源」，扫码配对后发送订阅、EPG 地址或搜索词。配对码 5 分钟内有效。若手机连不上，请检查设备是否处于同一网络，以及局域网是否允许访问电视显示的端口（9978–9988）。

### 如何配置 TVBox JSON 和苹果 CMS 点播源？

以下示例展示一个点播站点和一组 IPTV 直播订阅。把 `example.org` 下的占位地址替换为自己的接口，保存为 UTF-8 编码的 `tvbox.json` 再导入。只看直播时可以省略 `sites`，没有节目表时可以省略 `epg`。

```json
{
  "sites": [
    {
      "key": "my-cms",
      "name": "我的点播库",
      "type": 3,
      "api": "https://example.org/api.php/provide/vod/",
      "searchable": 1
    }
  ],
  "lives": [
    {
      "name": "家庭频道",
      "type": 0,
      "url": "https://example.org/channels.m3u",
      "epg": "https://example.org/guide.xml"
    }
  ]
}
```

项目支持常见的 HTTP(S) CMS 接口。依赖特定爬虫、JAR 或自定义规则的 TVBox 配置可能无法直接运行。可先用一个站点测试分类、搜索与播放，再逐步添加其他来源。

### M3U、TXT、M3U8 有什么区别？

M3U 和 TXT 在这里用作频道清单，M3U8 通常是单个频道或视频的 HLS 播放地址。桌面端把频道清单地址写进上例的 `lives[].url`。网页版和现代 Android 可直接导入以下格式的文件。

**M3U 频道列表**可用 `x-tvg-url` 或 `url-tvg` 指定 XMLTV 节目表。

```m3u
#EXTM3U x-tvg-url="https://example.org/guide.xml"
#EXTINF:-1 tvg-id="demo" group-title="家庭",示例频道
https://example.org/live/index.m3u8
```

**TXT 频道列表**用 `#genre#` 划分分组。

```text
家庭,#genre#
示例频道,https://example.org/live/index.m3u8
```

### 如何导入港澳台 IPTV 直播测试源？

- Windows / macOS 在「设置 → 配置源」选择「一键导入测试源」。
- Web、Android 手机和 Android TV 在「来源」或「扫码配源」操作。Android 4.4 兼容版从首页操作，可用「切回我的配置」退出。
- 只想看直播时，可将[分区 M3U 清单](samples/verified-live.m3u)保存为文件，在 Web 或新版 Android 上直接导入。完整的[测试配置](samples/public-sources.json)还包含点播站点，确认后才启用。

香港、澳门、台湾和大陆频道按地区分组。内置清单随安装包提供，打开频道列表无需等待远端订阅，播放仍需联网。升级时更新已导入的测试清单，保留自定义订阅和停用状态。动态直播目录已从测试清单移除，客户端仍支持手动配置。

频道可能受地区、节目时段和运营商影响。可查看[直播源实测记录与本地复测方法](docs/live-check.md)，在目标网络用 `npm run check:live` 检查 HLS 分片能否解码和持续更新。

## 播放体验与快捷键

- **电脑端**使用 Tauri 2、React、ArtPlayer 和本机 Rust 流式代理。支持 HTTP Range 拖动定位、HLS 分片并发预取、缓存与跨源切换。可选深浅主题、影院模式、外部播放器和本地 SRT / VTT 字幕。
- **网页端**优先使用浏览器原生 HLS，在支持的环境按需加载 hls.js。支持倍速、预加载档位、选集倒序、长剧集搜索和播放失败重试。浏览器原生播放的缓冲策略由系统决定。
- **Android 手机和 TV**使用 Media3 ExoPlayer，另支持 RTSP。Android 4.4 兼容版使用原生 MediaPlayer，动态频道使用 ExoPlayer 2。实际解码能力取决于设备。

| 场景 | 操作 |
| --- | --- |
| 桌面点播 | 空格播放 / 暂停，← → 快退 / 快进 10 秒，↑ ↓ 调节音量 |
| 桌面播放页 | `F` 全屏，`T` 影院模式，`N` 下一集 |
| 网页首页、点播或直播列表 | `Ctrl + K`、`⌘ + K` 或 `/` 聚焦当前页面的搜索框 |
| 网页点播 | 播放区域获得焦点后，空格播放 / 暂停，← → 跳转 10 秒 |
| 网页直播 / 电视模式 | ↑ ↓ 切台，← → 换线，数字选台，确认键打开频道和节目表 |
| 网页播放器 | `Esc` 先收起选集或节目表，再返回详情或列表 |

## 常见问题

### M3U8 加载慢、卡顿或黑屏怎么办？

先用内置短片检查本地解码，再试同一内容的其他线路。网络波动时可提高点播预加载档位，内存有限的设备可降低档位。桌面端还可尝试外部播放器。续播时 hls.js 会优先请求进度所在的分片，实际起播速度仍受源站响应、分片长度和设备性能影响。

### 为什么浏览器打不开电脑端能用的订阅？

网页受浏览器跨域策略（CORS）和 HTTPS 混合内容限制。请检查配置、播放清单、密钥和分片是否都能从网页所在域访问。PWA 的离线缓存用于应用界面，在线观看仍需网络。桌面端通过本机代理请求公网媒体，支持站点请求头，代理会验证 HTTPS 证书。

### Windows / macOS 使用 Clash 时，为什么能搜索却无法播放？

桌面端的订阅、分类、搜索与详情请求跟随系统代理。遇到明确的地区限制拦截页时，无请求体的 GET 可在原超时内直连重试一次。播放页、解析接口、画质探测、直播体检和内置媒体流默认直连。若海外播放页或解析接口直连失败，解析链路会在本次请求时限内尝试一次系统代理。

建议先开启 Clash 系统代理并选用规则模式，再启动应用。更改代理设置后请重启应用。使用 TUN 虚拟网卡时，应用的 `no_proxy` 仍受系统路由影响。

- 将需要直连的播放页和视频 CDN 域名设为 `DIRECT`，将依赖代理的片源接口域名分到相应策略，规则放在兜底规则之前。避免把整个播放器进程设为直连。
- 采用 Fake-IP 时，可按实际网络需要将直连域名加入 `dns.fake-ip-filter`，或检查 `sniffer` 和 `redir-host` 设置。本地流式代理只访问公网地址，遇到系统 DNS 仅返回 Fake-IP 时，优先查询阿里 DoH，失败后回退到 Cloudflare DoH，并短时缓存结果。
- 本地出口仍需符合源站的访问要求。外部播放器使用自身的网络设置和系统路由。

### 频道能播，为什么没有 EPG 节目表？

Web / Android 支持 `lives[].epg`、M3U 表头、XMLTV 和 TVBox / DIYP JSON 模板。确认节目表含当天数据，再核对频道名称、`tvg-id` 和时区。模板可使用 `https://example.org/epg?ch={name}&date={date}`。

### 为什么 PWA 看不到动态直播？

动态频道在播放前通过桌面 Go 桥接程序或 Android 原生 Java 模块取流，需要网络允许 UDP 请求。三个 Android 版本和桌面客户端支持该功能。纯浏览器版可使用普通直播列表。

## 开发与全平台构建

环境要求为 Node.js 22+，桌面端需要稳定版 Rust 和 Go 1.27+，macOS 打包另需 Xcode 工具链。Go 仅用于构建内置直播桥接程序，最终用户无需安装 Go。构建 Android APK 需要 JDK 17/21 与 Android SDK Platform 36（设置 `ANDROID_HOME`）。

```bash
# 1. 安装依赖
npm ci

# 2. 类型检查与单元测试
npm run typecheck
npm test

# 3. 选择要启动或构建的目标
npm run dev:web                # 启动 Web / PWA 开发服务器
npm run build                  # 只构建桌面前端（dist-pc/）
npm run dev:tauri              # 启动 Tauri 2 桌面端开发模式
npm run build:tauri            # 打包当前平台的桌面版（Windows NSIS / macOS DMG）
npm run build:web              # 构建手机/TV 网页版静态资源（dist-web/）
npm run build:android          # 同时构建全部 3 个 Android APK（mobile / tv / tv-legacy）
```

在 Mac 上可显式构建两个架构的 DMG。产物位于 `src-tauri/target/<target>/release/bundle/dmg/`。

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run build:tauri -- --target aarch64-apple-darwin
npm run build:tauri -- --target x86_64-apple-darwin
```

推送 `main` 后，GitHub Actions 会构建并发布两个 macOS DMG、Windows 安装包和便携 ZIP、Web PWA 以及三个 Android APK。新版本号会生成正式 Release。同一版本号的后续提交发布为带提交哈希的预发布版本。推送 `v*` 标签和手动触发也受支持。

正式 Android APK 必须用固定的发布证书签名，签名缺失或指纹不符时流水线不会发布。维护者在 GitHub Actions 中设置三个 secrets（`ANDROID_SIGNING_KEYSTORE_B64`、`ANDROID_SIGNING_STORE_PASSWORD`、`ANDROID_SIGNING_KEY_PASSWORD`）和两个 variables（`ANDROID_SIGNING_KEY_ALIAS`、`ANDROID_SIGNING_CERT_SHA256`），并在仓库外备份签名密钥。不要将密钥或密码提交到仓库。旧 Debug 发布包可能无法直接覆盖安装；若系统提示签名冲突，先备份可导出的配置，再重新安装，卸载会清除本地数据。

macOS DMG 使用临时签名（ad-hoc），尚未经过 Apple 公证。首次打开时，系统可能要求在「隐私与安全性」中确认。

---

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `src/shared/` | 跨端共享核心：TVBox 配置解析、CMS 协议、跨站分类树归并、多维筛选归一化、直播列表与 EPG 节目表解析、宽松 JSON 容错 |
| `src/renderer/` | Windows / macOS 桌面端 React 19 + Cinema Atelier 双主题界面 |
| `src/desktop/`、`src/main/services/` | 桌面端核心业务引擎（聚合搜索、分类浏览、解析引擎、画质探测）与 Tauri 原生桥接层 |
| `src-tauri/` | Rust 后端：无 CORS 网络请求、Windows 便携 `data/` 与 macOS 应用数据目录、`127.0.0.1` 流式媒体代理、本机外部播放器探测与拉起 |
| `web/` | 手机网页、PWA 与 Android 8+ 手机/TV 共用前端界面 |
| `android/` | Android 三风味客户端（`mobile` / `tv` / `tvLegacy`） |
| `.github/workflows/release.yml` | 全平台自动化构建与 GitHub Release 发布流水线 |
| [`DISCLAIMER.md`](DISCLAIMER.md)、[`LICENSE`](LICENSE) | 免责声明与 MIT 开源许可证 |

由 [185172970](https://github.com/185172970) 维护，采用 MIT 许可证。
