# 更新日志

## v0.1.3

- 修复桌面端未添加配置源时，打开分类浏览后反复加载目录，导致切换首页卡顿的问题。
- 分类目录返回空结果或加载失败时可手动重新加载。添加或启用影视源后，分类目录会按新的配置加载。

## v0.1.2

- 各端均可一键导入原有公开测试源。确认使用权限后启用，首次启动保持关闭。
- 旧版自动启用的测试配置需重新确认。Android 4.4 兼容版可在测试配置与自己的配置之间切换。

## v0.1.1

- 新增 Apple Silicon（`macos-arm64.dmg`）与 Intel（`macos-x64.dmg`）安装包，配置和缓存保存在 macOS 的 Application Support 目录。
- 推送 `main` 后自动构建并发布 macOS、Windows、Web 和 Android 产物。相同版本号的后续提交会发布为独立的预发布版本。

## v0.1.0

- **PC 端 Tauri 2 轻量化架构**：基于 **Tauri 2（Rust + Windows 原生 WebView2）+ React 19 + TypeScript + Vite** 打造桌面端，移除 Electron / Chromium 冗余运行时，安装包体积由 ~100MB 骤降至 **~5–10 MB**，内存占用大幅降低；内置本机 `127.0.0.1` 流式媒体代理，自动注入防盗链 `Referer` / `User-Agent` / 站点自定义请求头并支持 HLS `.m3u8` 重写与 `Range` 拖动。
- **PC 端 Cinema Atelier 双主题 UI**：提供「曜石影院（深色）」与「温润画廊（浅色）」双主题及 5 款预设影院强调色；首页采用影院焦点幕布 Spotlight Hero、玻璃质感「继续观看」卡片与悬浮评分海报墙；详情页配备氛围模糊头图、画质体积探测与多源对比优选；侧栏支持后台保活播放器快速返回。
- **全平台客户端矩阵**：
  - **Windows 桌面端**：NSIS 安装包与免安装便携 ZIP（便携 `data/` 目录），支持外部播放器探测拉起（PotPlayer / mpv / VLC）、跳过片头片尾、外挂字幕、AI 剧情总结与无打断自动换源续播；
  - **手机网页端（PWA）**：轻量静态站点 `dist-web/`，响应式适配手机与电视浏览器；
  - **Android 手机通用版（`mobile`）**：Android 8.0+，Media3 ExoPlayer 1.5 内核；
  - **Android TV 专用版（`tv`）**：强制横屏大屏 10-foot UI、五大金刚键首页、三栏直播 EPG 抽屉与局域网手机扫码配源；
  - **Android TV 安卓 4.4 兼容版（`tvLegacy`）**：纯原生轻量界面（API 19+，低内存），适配老旧电视与盒子。
- **跨端共享核心引擎**：支持 TVBox JSON / M3U / TXT 配置容错解析、跨站分类树归并、服务端/本地双阶段多维筛选、高并发流式聚合搜索、M3U/TXT 电视直播线路体检与 JSON/XMLTV EPG 节目表。
