# TVBox Media Library

> 本项目是开源媒体播放与配置管理工具。测试清单包含第三方地址，由用户确认后启用。请核实媒体的使用权限，仅使用自有或已获授权的内容。完整说明见 [免责声明与合规使用协议（DISCLAIMER.md）](DISCLAIMER.md)。

面向 **Windows 与 macOS 桌面、手机网页（PWA）、Android 手机、Android TV 大屏与 Android 4.4 老旧电视盒子** 的全平台开源媒体库播放器。
可导入 TVBox JSON 配置，使用跨站分类、多维筛选、聚合搜索、选集续播和电视直播。Web / Android 还支持直接导入 M3U 或 TXT；桌面端请使用 TVBox JSON 的 `lives` 引用直播列表。

本项目由 `185172970` 维护，基于 [MIT 许可证](LICENSE) 开源。

---

## 全平台客户端一览（v0.1.12）

| 平台 / 版本 | 包名 / 形态 | 系统要求 | 核心技术 | 特点与适用场景 |
| --- | --- | --- | --- | --- |
| **Windows 桌面端** | Tauri 2 NSIS 安装包 / 免安装 ZIP（**~5–10 MB**） | Windows 10 / 11（内置 WebView2） | Rust + Tauri 2 + React 19 + ArtPlayer + hls.js（支持外部播放器） | Cinema Atelier 曜石影院/温润画廊双主题、焦点幕布首页、本机流式代理与并发分片预加载、画质体积探测、双阶段筛选、后台保活 |
| **macOS 桌面端** | Apple Silicon `macos-arm64.dmg` / Intel `macos-x64.dmg` | macOS 11 或更新版本 | Rust + Tauri 2 + 系统 WKWebView | 配置和缓存保存在 `~/Library/Application Support/io.github.u185172970.medialibrary.desktop/` |
| **手机网页端（PWA）** | 静态站点 `dist-web/` | iOS Safari / 现代浏览器 | HTML5 Video + hls.js | 响应式移动端/TV 布局，iOS 可「添加到主屏幕」作 Web App |
| **Android 手机通用版** | `io.github.u185172970.medialibrary` | Android 8.0+ (API 26) | **AndroidX Media3 ExoPlayer 1.5** | 手机自适应界面，支持切换电视模式、局域网扫码推送、HTTP/HTTPS 全协议 |
| **Android TV 专用版** | `io.github.u185172970.medialibrary.tv` | Android 8.0+ (API 26) | **AndroidX Media3 ExoPlayer 1.5** | 强制横屏 10-foot 大屏 UI、五大金刚键首页、实时时钟、扫码配源与遥控器深度适配 |
| **Android TV 安卓 4 兼容版** | `io.github.u185172970.medialibrary.tv.legacy` | **Android 4.4+ (API 19)** | 原生 `SurfaceView + MediaPlayer`，动态频道使用 ExoPlayer 2（HLS / FLV） | 不依赖高版本 WebView，支持原生动态取流、EPG 和遥控器操作，适用于老旧电视与盒子 |

---

## 核心特性

### 1. 超轻量桌面端（Tauri 2 + Rust 流式媒体代理）
- **轻量桌面应用**：采用系统原生 WebView（Windows WebView2 / macOS WKWebView）和 Rust 后端，Windows 安装包约 **5–10 MB**。
- **本机流式代理**：启动后自动在 `127.0.0.1` 监听随机空闲端口，自动为 `.m3u8` / `.ts` / `.mp4` 与防盗链海报注入 `User-Agent`、`Referer` 与站点 `headers` 规则，并支持 HTTP `Range` 拖拽定位。代理仅连接公网地址。系统 DNS 只返回 Fake-IP 时，代理优先通过阿里 DoH（失败时回退 Cloudflare DoH）查询并缓存公网地址。
- **Cinema Atelier 视觉体系**：默认「曜石影院」深色与「温润画廊」浅色双主题，内置 5 款影院强调色预设，首页聚焦焦点幕布与海报墙，详情页配备氛围模糊海报头图与多源画质对比。

### 2. 强大的播放与全协议兼容
- **协议支持**：订阅和接口使用 HTTP / HTTPS。视频协议取决于客户端和设备；现代 Android 播放器还支持 RTSP。桌面代理验证 HTTPS 证书，不会自动降级到 HTTP。
- **无打断播放体验**：多线路失败自动静默顺次切线；全部线路暂不可用时仅展示柔和非阻断状态提示，不打断观影与遥控器切台。

#### Windows / macOS 使用 Clash 时的点播分流

桌面端的订阅、分类、搜索和详情接口跟随系统代理；接口若明确返回地区限制拦截页（如“中国大陆网络 / 海外无法访问 / China Mainland Only”），无请求体的 GET 会在原超时时限内直连重试一次，不会误伤包含类似简介文本的正常 JSON 响应。播放页、解析接口、画质探测、动态直播校验和内置视频流默认绕过 HTTP 代理使用本机直连；若海外播放页或解析接口直连不通，解析链路会在单跳时限内回退一次系统代理。请在启动应用前开启 Clash 的系统代理；切换代理设置后重启应用。

推荐使用 Clash 的「规则」模式并关闭 TUN / 虚拟网卡，仅开启系统代理。若必须启用 **Clash TUN 模式**：
- 在 Clash 规则中将实际播放页与视频 CDN 域名设为 `DIRECT`，将必须经代理访问的片源接口域名设为代理策略，并放在兜底规则前；
- 若同时启用了 **Fake-IP**，建议把这些直连域名一并加入 Clash 的 `dns.fake-ip-filter`（或启用域名嗅探 `sniffer` / 改用 `redir-host`），确保直连请求按域名命中 `DIRECT`；
- 不要把整个播放器进程设为直连，否则需要代理的片源接口也会失效。应用内 `no_proxy` 不能越过操作系统的 TUN 路由；本地网络出口也需要位于源站允许的地区。外部播放器的网络行为由该播放器和 Clash 决定。

### 3. TVBox 风格直播、EPG 节目表与扫码配源
- **Web / Android 的 EPG**：支持 `lives[].epg`、M3U `x-tvg-url` / `url-tvg` 以及自定义 EPG 地址，兼容 **TVBox/DIYP JSON 模板** 与 **标准 XMLTV（`.xml`）**。
- **局域网手机扫码配源**：电视端内置局域网 HTTP 推送服务（端口 `9978~9988`）与离线二维码生成，手机扫码配对后可推送订阅、配置、EPG 地址或搜索词；配对有效期为 5 分钟，过期请刷新二维码。

---

## 内置测试源

- Windows / macOS 在「设置 → 配置源」选择「一键导入测试源」。
- Web、Android 手机和 Android TV 在「来源」或「扫码配源」选择「一键导入测试源」。
- Android 4.4 兼容版在首页选择「一键导入测试源」。可用「切回我的配置」退出测试模式，原有配置会保留。

[测试清单](samples/public-sources.json) 随应用打包，包含 16 个点播接口、6 个普通直播列表和 1 个桌面及安卓端动态直播入口。香港、澳门、台湾频道分别订阅 live.hacks.tools 的独立 M3U 列表，并提供 rivergod520 亚太扩展订阅。桌面与安卓端提供「动态直播·全部频道」，按服务端目录加载全部分组，桌面使用内置 Go 桥接组件、安卓使用兼容 API 19 的纯 Java 模块，在播放前申请签名地址；cnlive / live2 的旧频道链接也会匹配当前目录。播放失败会重新取流一次，仍失败时切换备用线路。无需第三方 App、模拟器或 Root；网络需要允许向源站发送 UDP 请求。Android 手机、TV 与 4.4 兼容版均支持动态取流；纯浏览器 PWA 暂不包含此组件。首次启动保持测试源关闭，已有自定义配置会保留。更新后重新选择「一键导入测试源」可载入最新内置清单。

## 开发与全平台构建

环境要求为 Node.js 22+，桌面端需要稳定版 Rust 和 Go 1.27+，macOS 打包另需 Xcode 工具链。Go 仅用于构建内置直播桥接程序，最终用户无需安装 Go。构建 Android APK 需要 JDK 17/21 与 Android SDK Platform 36（设置 `ANDROID_HOME`）。

```bash
# 1. 安装依赖
npm ci

# 2. 类型检查与单元测试
npm run typecheck
npm test

# 3. 构建各端产物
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
| `DISCLAIMER.md`、`LICENSE` | 免责声明与 MIT 开源许可证 |
