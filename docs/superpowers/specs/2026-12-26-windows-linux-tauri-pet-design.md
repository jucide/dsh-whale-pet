# DeepSeek 小鲸娘桌面宠物插件 (`dsh-whale-pet`) — Windows & Linux 1:1 跨平台 Tauri v2 设计规范

> **状态**: Approved & Refined (Post Builder-Check & Systems/Security Audit)  
> **日期**: 2026-12-26  
> **目标仓库**: `jucide/dsh-whale-pet`  
> **目标版本**: `v1.1.0`（向后完全兼容 macOS `v1.0.0` Apple Silicon 原生 Swift 6 版）

> **范围变更说明（2026-12-26）**：根据用户最新决策，发布与维护范围已收窄为仅支持 **Windows 10/11（x64 原生 & ARM64 兼容）+ macOS Apple Silicon（macOS 14+）**；已移除 Linux 构建矩阵、Linux 二进制资产与运行时维护（本文以下 Linux 章节仅作历史设计记录保留）。

---

## 1. 意图与目标（Intent & Why）

为 **Windows（10 / 11，x64 及 ARM64 Prism 兼容）** 与 **Linux（x64 / arm64，X11 & XWayland 完整体验 + 纯 Wayland 优雅降级）** 的 DeepSeek Harness 用户提供与现有 macOS Apple Silicon 原生 Swift 6 版本 **1:1 视觉与交互体验高度一致** 的萌化小鲸娘桌面宠物，同时保持：
- **macOS Apple Silicon 原生 Swift 6 版本零改动、零退化**（继续走 `native/dist/WhalePet.app`，~2.5 MB / 21 MB RAM / 0.0% CPU）；
- **继续不兼容 Intel Mac (`darwin/x64`)**：`lib/index.js` 在检测到 `darwin/x64` 时提前返回并输出友好提示，不启动桥接或悬浮窗；
- **开箱即用**：用户在 DeepSeek Harness 插件市场粘贴 GitHub 仓库地址即可安装，Windows / Linux 首次启用自动拉取经过 SHA-256 严格校验的官方 GitHub Release 原生二进制（支持 `HTTPS_PROXY`/`HTTP_PROXY` 代理与受控镜像/本地缓存）；
- **极致轻量与零权限烦恼**：无 Electron 臃肿运行时（复用系统 WebView2 / WebKitGTK，单二进制目标 ~5–8 MB），继续沿用 `lib/client.js` 同源 SSE 零授权精准跳转会话。

### 1.1 非目标（Non-Goals）
- 不替换或改动 macOS 原生 Swift 6 代码与构建产物（`native/` 保持稳定）。
- 不增加 Intel Mac (`darwin/x64`) 构建或支持。
- 不购买付费 Windows EV/OV 代码签名证书（`v1.1.0` 为开源 GitHub Actions 公开构建的无签名 `.exe`，在 README 透明说明 SmartScreen 与 SHA-256 校验）。
- 不重新引入语音功能。
- 不引入 React/Vue/Vite/Webpack 等前端打包链，保持 `desktop/ui/` 零打包纯 ES Modules，便于直接被 Tauri WebView2/WebKitGTK 加载及被 Node.js 测试套件直接导入做单元与集成测试。

### 1.2 反目标（Anti-Goals）
- **不能出现“整块 400×580 矩形半透明/毛玻璃底框”**：严禁对整个 400×580 透明叠加窗开启系统级 Acrylic/Blur。窗口本身 100% 透明且无窗口阴影（`transparent: true, decorations: false, shadow: false`），卡片与底部胶囊通过多层次半透明毛玻璃色调、高光渐变描边与阴影呈现液态玻璃质感。（注：WebView2/WebKitGTK 中 CSS `backdrop-filter` 仅模糊窗内元素，无法模糊窗口后方 OS 桌面；为不破坏全透明宠物边界，刻意不启用整窗 OS Acrylic。）
- **不能阻塞底层桌面点击**：Windows 与 Linux X11/XWayland 下透明空白区域必须精准穿透到底层应用；纯 Wayland（无 `DISPLAY`）明确降级提示。
- **不能出现高 CPU 空转或无休止写盘**：待机静止时无高频重绘、无多余轮询、无重复磁盘写入。
- **不能破坏现有 34 项 macOS / Cordis 插件测试**。
- **不能降低安全边界**：保持回环绑定、256-bit `X-Whale-Token` 常量时间 Fail-Closed 校验、反 CSRF/DNS 重绑定、图集头校验防解压炸弹/路径穿越/符号链接逃逸防护，以及下载二进制的强 SHA-256 信任根校验。

---

## 2. 方案对比与选型（Approaches）

1. **窗口内嵌 Web 宠物**：困于 DSH 窗口内，无法跨应用悬浮、贴边收起或全局拖放 → **淘汰**。
2. **保留 macOS Swift 6 原生 + 新增 Tauri v2（Rust + 纯 ESM HTML5 Canvas/CSS）负责 Windows & Linux（已选定）**：一套 Rust + 前端代码覆盖 Windows + Linux，完整复刻 4 套 V3 精灵、16 方向眼神、8 方向拖拽奔跑、抛掷惯性、贴边吸附、液态玻璃卡片、全局热键、文件拖放、系统托盘与实时审批；复用系统 WebView2/WebKitGTK，体积 ~5–8 MB，GitHub Actions 云端编译发布。
3. **Windows C#/WinUI + Linux GTK4 纯原生重写**：需长期维护 3 套完全不同的 GUI 与动画代码 → **淘汰**。
4. **Electron 悬浮窗**：120+ MB 过重或依赖宿主未公开内部 API → **淘汰**。

---

## 3. 1:1 macOS 功能与参数对齐契约（Parity Contract）

### 3.1 画布、多屏 DPI 与窗口规格
- **主叠加窗 (`main`)**：`400 × 580` 逻辑像素，在 `tauri.conf.json` 中静态声明，`transparent: true`、`decorations: false`、`shadow: false`、`alwaysOnTop: true`、`skipTaskbar: true`、`dragDropEnabled: true`、`resizable: false`。
- **设置窗 (`settings`)**：**按需惰性创建**（通过 `WebviewWindowBuilder`，切勿静态写入 `tauri.conf.json`，避免启动即白占 30–60 MB 内存），`580 × 640` 逻辑像素（最小 `550 × 580`），标题 `"DeepSeek 小鲸娘 · 设置"`，关闭时销毁窗口释放 WebView 与图集缓存。
- **混合 DPI 多屏物理像素法则（CRITICAL）**：
  - 所有虚拟桌面坐标（全局光标 `cursor_position`、窗口 `outer_position`、显示器 `position/size/work_area`、拖拽起止与位移、抛掷位置与速度、边缘吸附与边界钳位、`set_position`）**一律在物理像素坐标系下计算**。
  - 仅在把画布局部常数（`400`, `580`, `mascotWidthPx`, `mascotHeightPx`, `26`, `8`, `6`, `2`, `620`, `40`, `20`, `36`, `16`, `62`）或 DOM `interactiveRects` 映射到屏幕坐标时，乘以**当前所在显示器的 `scale_factor`**。
  - 显示器持久化键加 OS 前缀（如 `win-display-...` / `linux-display-...`），避免拷贝 macOS Y-up `settings.json` 时坐标错位。
- **配置文件路径（`~/.dsh/whale-pet/`）**：
  - `settings.json`（POSIX `0600`，目录 `0700`）
  - `sessions_cache_v2.json`（Unix Epoch 秒，避免与 macOS Swift 默认 2001 Epoch 的 `sessions_cache.json` 冲突！防抖 500ms 异步落盘，内容未变不写盘）
  - `whale.lock`（跨平台排他锁：POSIX `flock` + `O_NOFOLLOW` / Windows `LockFileEx` via `fs2`）
  - `pets/`（自定义 V1/V2/V3 精灵图集目录）
  - `appshots/`（区域截屏临时图，自动清理 >24h 旧 PNG）
  - `bin/v<version>/`（Windows / Linux 下载缓存二进制目录）

### 3.2 `PetSettings` JSON Schema（1:1 兼容）
```json
{
  "selectedPetId": "whale-chan",
  "pureMiniMode": false,
  "mascotWidthPx": 112.0,
  "glassTintOpacity": 0.24,
  "visibilityMode": "always",
  "autoHidePillWhenFar": false,
  "gazeTrackingEnabled": true,
  "gentleFloatEnabled": true,
  "hoverJumpEnabled": true,
  "throwPhysicsEnabled": true,
  "edgeStashEnabled": true,
  "soundEffectsEnabled": true,
  "showWelcomeOnFirstRun": true,
  "hasSeenWelcome": false,
  "stashedEdge": null,
  "positionsByDisplay": {}
}
```
- 缺失字段自动使用默认值，未知字段宽容忽略；`mascotWidthPx` 钳位 `[80, 224]`，`glassTintOpacity` 钳位 `[0.05, 0.65]`。
- `mascotHeightPx = Math.ceil(mascotWidthPx / (192 / 208))`。

### 3.3 精灵图集、动画、16 方向眼神与 8 方向奔跑（Y-Down 精确公式）
- 单元格 `192 × 208`，`8` 列；V1 `1536×1872` (9 行)、V2 `1536×2288` (11 行)、V3 `1536×3536` (17 行)。
- 4 套内置皮肤（从 `native/dist/WhalePet.app/Contents/Resources/Sprites/` 同步到 `desktop/ui/sprites/`）：
  - `whale-chan`（深海小鲸娘）、`sakura-whale`（樱花小鲸娘）、`starlight-whale`（星海小鲸娘）、`snow-beluga`（白鲸小团子）。
- 帧时长（毫秒）与行号 1:1 对齐 `SpriteTiming`：
  - `idle` (row 0): cols `0..5` → `[1800, 1200, 1800, 1400, 150, 1600]`
  - `running-right` (1) / `running-left` (2): cols `0..3`, `95ms`
  - `waving` (3): cols `0..5`, `120ms`
  - `jumping` (4): cols `0..5`, `90ms`
  - `failed` (5): cols `0..3`, `220ms`
  - `waiting` (6): cols `0..5`, `200ms`
  - `running` (7): cols `0..5`, `130ms`
  - `review` (8): cols `0..5`, `145ms`
- **16 方向眼神注视（Y-Down 屏幕坐标）**：
  - `dx = (targetX - mascotCenterX) / scale`，`dyUp = -(targetY - mascotCenterY) / scale`（转为逻辑距离与 Y-up！）
  - `dist = hypot(dx, dyUp)`；`dist < 24` → V3 返回 `(0, 6)` / V2 返回 `null`；`dist > 620` → `null`。
  - `deg = (atan2(dx, dyUp) * 180 / PI + 360) % 360`，`idx = floor((deg + 11.25) / 22.5) % 16`，返回 `(row: 9 + floor(idx / 8), col: idx % 8)`。
- **8 方向拖拽奔跑（Y-Down 屏幕速度 — 必须取反 `vy`！）**：
  - 逻辑速度 `(vx, vy)`，`hypot(vx, vy) > 55` 且距上次切换 `>= 55ms`：
  - `deg = (atan2(vx, -vy) * 180 / PI + 360) % 360`（0° = 上 `row 11`, 45° = 右上 `row 12`, 90° = 右 `row 1`, 135° = 右下 `row 13`, 180° = 下 `row 14`, 225° = 左下 `row 15`, 270° = 左 `row 2`, 315° = 左上 `row 16`；cols `0..3`, `85ms`）。非 V3 回退 `heading >= 180 ? 2 : 1`。
- **聚合状态与自动弹窗 / 庆祝限时**：
  - 优先级：`pendingApprovals 非空 → waiting` > `未读 failed → failed` > `waiting` > `running` > `未读 review → review` > `idle`。
  - 收到 `review` 或 `waiting` 状态升级，或新 `pendingApproval` 到达时：**自动展开 `isActivityStackOpen = true`**（贴边时先自动弹出），并播放提示音。
  - `review` / `failed` 动画连续播放 **15 秒** 后自动回落 `idle`（新升级事件重置计时）。
  - 柔和漂浮：可见、非纯迷你、未贴边、`gentleFloatEnabled == true`、未拖拽、无抛掷惯性且 `effectiveAnimationState == 'idle'` 时开启 CSS `translateY(-3px ↔ +3px, 2.1s ease-in-out infinite alternate)`。
- **前端精灵内存缓存**：按行批切独立 `192×208` 帧缓存（上限 128 帧），完整 `ImageBitmap` 空闲 `2.5s` 后自动 `.close()` 释放。

### 3.4 拖拽、抛掷、边界钳位、贴边与象限滞回翻转（Y-Down 精确公式）
- **画布内小鲸娘局部坐标（400×580, Y-Down）**：
  - `pureMiniMode == true`：`w = 104, h = 40, x = (400 - 104)/2 = 148`，`top = expandsUpward ? (580 - 40 - 16) : 16`。
  - 正常模式：`w = mascotWidthPx, h = mascotHeightPx, x = (400 - w)/2`，`top = expandsUpward ? (580 - h - 62) : 16`（下方留 6px 间距 + 40px 胶囊 + 16px 底边距 = 62px）。
  - `pillBottomLocal`（用于底部钳位）：`pureMiniMode ? (top + h) : (expandsUpward ? (580 - 16) : Math.min(580 - 16, top + h + 46))`。
- **屏幕边界钳位（物理像素，乘当前显示器 `scale`）**：
  - `minX = full.x - anchor.left * scale + 8 * scale`
  - `maxX = full.x + full.w - (anchor.left + anchor.w) * scale - 8 * scale`
  - `minY = work.y - anchor.top * scale + 6 * scale`（避开顶部栏）
  - `maxY = full.y + full.h - pillBottomLocal * scale - 2 * scale`（允许拖到任务栏/屏幕底端）
- **非对称象限滞回翻转（Y-Down，1:1 等价 macOS `PetOverlayController.swift:1207`）**：
  - `workMidY = work.y + work.h / 2`
  - `threshold = expandsUpward ? (workMidY - 40 * scale) : (workMidY + 20 * scale)`
  - `shouldExpandUp = mascotCenterY > threshold`
  - 翻转时保持小鲸娘不动：`deltaY = (oldTop - newTop) * scale`，`winY += deltaY`（拖拽中同步 `dragStartWinY += deltaY`）。
- **默认首次落点**：右下偏左 `mascotLeft = work.x + work.w - (mascotWidthPx + 180) * scale`，`mascotTop = work.y + work.h - (mascotHeightPx + 36) * scale`。
- **拖拽与抛掷**：
  - `hypot(dxLogical, dyLogical) > 3.5` 进入拖拽；保留近 90ms（最多 8 个）采样点计算释放速度（逻辑 px/s，限幅 `[-2000, 2000]`）；
  - `edgeStashEnabled && !pureMiniMode`：若 `mascotCenterX < full.x + 26 * scale` 吸附左边缘（`targetX = full.x - anchor.left * scale - anchor.w * 0.48 * scale`），若 `> full.x + full.w - 26 * scale` 吸附右边缘（`targetX = full.x + full.w - (anchor.left + anchor.w) * scale + anchor.w * 0.48 * scale`）；弹出时 `220ms ease-out` 移回边缘内侧 `24 * scale`；
  - `throwPhysicsEnabled && hypot(vx, vy) > 220`：每帧 `dt ∈ [0.004, 0.033]`，位置积分并撞边反弹 `v = -v * 0.42`，指数衰减 `Math.pow(0.0022, dt)`，降至 `< 30` 或超过 `3.5s` 停止并保存。

### 3.5 UI 组件、托盘、音效
- 与 macOS `OverlayRootView.swift`、`SettingsView.swift`、`AppEntry.swift` 1:1 一致（快捷键文案显示 `Alt+Shift+Space`；托盘菜单动态重建同步皮肤勾选、纯迷你勾选、隐藏/显示、从边缘召回）。
- 快捷对话离线回退时，由 **Rust 后端直接写入系统剪贴板**（Windows `Win32 OpenClipboard/SetClipboardData(CF_UNICODETEXT)`，Linux `wl-copy`/`xclip`/`xsel` 回退 + 前端 `navigator.clipboard` 兜底），解决未聚焦 WebView 写剪贴板报 `NotAllowedError` 问题。

---

## 4. Tauri v2 工程、安全与跨平台细节（Engineering & Security）

### 4.1 Cargo、Tauri v2 配置与 Capabilities
- `desktop/src-tauri/Cargo.toml`：
  - `edition = "2021"`（兼容 Rust 1.78+ 及 CI 稳定版）
  - `[features] default = ["custom-protocol"]; custom-protocol = ["tauri/custom-protocol"]`（**确保裸跑 `cargo build --release` 也直接内嵌 `frontendDist` 生产资源！**）
  - 依赖：`tauri = { version = "2", features = ["tray-icon", "image-png"] }`、`tauri-plugin-global-shortcut = "2"`、`tauri-plugin-dialog = "2"`、`serde = { version = "1", features = ["derive"] }`、`serde_json = "1"`、`fs2 = "0.4"`、`dirs = "5"`；Windows 目标加 `windows-sys = { version = "0.59", features = ["Win32_Foundation", "Win32_System_Threading", "Win32_UI_Input_KeyboardAndMouse", "Win32_UI_Shell", "Win32_System_DataExchange", "Win32_System_Memory", "Win32_System_Registry"] }`；Linux 目标加 `libc = "0.2"`。
  - `desktop/src-tauri/build.rs`：打印 `cargo:rerun-if-changed=../ui` 并调用 `tauri_build::build()`。
- `desktop/src-tauri/src/main.rs`：
  - 顶部加 `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`（消除 Windows 黑框控制台）；
  - Linux 启动最早期（任何线程前）：
    - 若 `WEBKIT_DISABLE_DMABUF_RENDERER` 未设置则设为 `"1"`（避免 NVIDIA/GTK 黑屏崩溃）；
    - 若 `XDG_SESSION_TYPE == "wayland"` 且 `DISPLAY` 存在且 `DSH_WHALE_PET_NATIVE_WAYLAND != "1"`，自动设置 `GDK_BACKEND=x11` 走 XWayland 以获得 **100% XShape 点击穿透 + 全屏眼神 + 抛掷贴边 + 全局快捷键**；纯 Wayland（无 `DISPLAY`）保持原生 Wayland 优雅降级不崩溃。
- `desktop/src-tauri/tauri.conf.json`：
  - 不配置 `devUrl`；`build.frontendDist = "../ui"`；
  - `app.withGlobalTauri = true`；
  - `app.security.csp = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src ipc: http://ipc.localhost; font-src 'self' data:"`；
  - 仅静态声明 `main` 窗口（`400×580`, `transparent: true`, `decorations: false`, `shadow: false`, `alwaysOnTop: true`, `skipTaskbar: true`, `dragDropEnabled: true`, `resizable: false`）。
- `desktop/src-tauri/capabilities/default.json`：
  - `"windows": ["main", "settings"]`
  - `"permissions": ["core:default", "core:event:default", "core:window:allow-start-dragging"]`（dialog / global-shortcut / ignore-cursor-events 全部控制在 Rust 侧命令里，最小化前端权限面！）。

### 4.2 安全边界（Fail-Closed）
1. **Loopback Push Server (`bridge.rs`, `:47830`)**：
   - 严格绑定 `127.0.0.1`；**Fail-Closed**：若 `DSH_WHALE_PET_TOKEN` 为空或未设置，一律返回 `401`（不放行无鉴权推送）；
   - 仅接受 `POST`（支持状态推送及 `POST /shutdown` 优雅退出指令）；拒绝 `Origin`/`Sec-Fetch-Site` (403)；拒绝缺失/重复/非 loopback `Host` (400/403)；拒绝 `Transfer-Encoding` 或重复/非法 `Content-Length` (400)；头部 `<= 65_536` (431)；Body `<= 512_000` (413)；读取超时 `5s`；常量时间比较 `X-Whale-Token` (401)。
2. **自定义图集校验 (`sprites.rs`)**：
   - 文件大小上限 `16 MB`；导入/读取前仅解析 PNG `IHDR` 或 WebP (`VP8 `/`VP8L`/`VP8X`) 文件头确认精确尺寸匹配 V1/V2/V3；`manifest.json` 必须为普通文件且 `<= 64 KB`；目录扫描上限 `500` 项并拒绝任何逃逸符号链接；`delete_custom_pet` 严格通过 `symlink_metadata` 拒绝符号链接并核验规范父目录严格等于 `~/.dsh/whale-pet/pets`。
3. **跨平台 `dsh://open` 安全唤起**：
   - 仅在检测到系统已注册 `dsh` 协议时（Windows 检查注册表 `HKCR\dsh` 或 `HKCU\Software\Classes\dsh`；Linux 检查 `xdg-mime query default x-scheme-handler/dsh` 非空）才调用常量 `"dsh://open"`（Windows 用 `ShellExecuteW` 且绝不拼接 `sessionId`，Linux 用 `xdg-open`；Node 侧 `spawn` 加 `windowsHide: true`）。未注册时静默依赖 SSE `open-session`，不弹“无关联应用”系统错误窗！
4. **下载与 SHA-256 信任根 (`lib/runtime-downloader.js`)**：
   - 新增 `lib/release-checksums.json` 作为包内不可变校验表（按版本号与资产名锁定 64 位小写十六进制 SHA-256）；
   - 校验优先级：
     1. 若 `lib/release-checksums.json` 中存在当前版本+资产的固定 SHA-256 → **强制以包内固定哈希为唯一信任根**（即使使用镜像下载，也无法被恶意镜像替换！）；
     2. 若尚未发布固定哈希（开发期/预发布），仅从官方 `https://github.com/jucide/dsh-whale-pet/releases/download/v<ver>/SHA256SUMS.txt` 拉取校验表（镜像仅下载二进制，**绝不从非官方镜像拉取 `SHA256SUMS.txt`**，除非用户显式设置 `DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS=1`）。
   - 解析 `SHA256SUMS.txt`：最大 `64 KB`，处理 `\r\n` 与可选 `*` 标记，精确匹配文件名，拒绝重复条目或非 64 位 hex。
   - HTTP/HTTPS 安全：仅允许 `https:`（测试显式设 `DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK=1` 时仅允许直连 `127.0.0.1`/`[::1]` 且仍禁止 `https→http` 降级）；最多 5 次重定向；跨源重定向剥离 `Authorization`/`Cookie`；拒绝 URL 凭据 `user:pass@` 及生产环境私网/回环目标；**强制总墙钟超时（60s）**（防慢速滴流挂死）；支持 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` 的零依赖 `HTTP CONNECT` 隧道代理；下载大小上限 `64 MB`。
   - 落盘与缓存防护：`lstat` 拒绝 `bin/`、`v<ver>/`、目标文件及临时路径上的任何符号链接；POSIX 强制 `0700` 目录与 `0755` 可执行权限；临时文件用 `O_CREAT | O_EXCL | O_NOFOLLOW` 创建，写完 `fsync + close` 后再做最终校验并原子 `rename`（Windows 遇瞬时 `EPERM/EBUSY/EACCES` 退避重试 3 次）；同资产并发下载通过进程内 Promise 锁串行化；命中缓存后每次启动均重新核对预期 SHA-256。
5. **Win32 & Linux 平台实现要点 (`platform.rs`)**：
   - Windows Parent-PID watchdog：`parent_pid > 4`，`OpenProcess(PROCESS_SYNCHRONIZE, 0, pid)` 检查 `!handle.is_null()`，失败时仅当 `GetLastError() == ERROR_INVALID_PARAMETER` 才退出（遇 `ERROR_ACCESS_DENIED` 不误杀），`WaitForSingleObject(handle, INFINITE)` 后 `CloseHandle` 并退出。
   - Windows 外部点击检测：`GetAsyncKeyState(VK_LBUTTON/VK_RBUTTON)` 检查**高位符号位** (`state < 0`) 边沿触发，配合 `WindowEvent::Focused(false)` 双重保障。
   - Linux Appshot：严格直接 `Command::new("slurp")` → 校验输出匹配 `^\d+,\d+ \d+x\d+$` → `Command::new("grim").args(["-g", &geom, &out])`（零 shell 拼接！）；X11 依次探测 `gnome-screenshot` / `spectacle` / `xfce4-screenshooter` / `scrot` / `import`。
   - Windows Appshot：调用 PowerShell WinForms 轻量选区截屏脚本（`-NoProfile -NonInteractive -STA`，无外部依赖）直接截取屏幕区域保存至 `~/.dsh/whale-pet/appshots/appshot-<uuid>.png`，取消或失败返回 `None`。

### 4.3 发布目标矩阵与 `package.json` / GitHub Actions
- **`package.json`**：
  - `"version": "1.1.0"`
  - `"os": ["darwin", "win32", "linux"]`、`"cpu": ["arm64", "x64"]`（`lib/index.js` 在 `darwin + x64` Intel Mac 时提前 return 并打印清晰中文提示）。
- **资产命名与架构回退**：
  - `win32 + x64` → `whale-pet-win32-x64.exe`
  - `win32 + arm64` → 优先 `whale-pet-win32-arm64.exe`，若未发布则自动回退 `whale-pet-win32-x64.exe`（Windows 11 Prism 原生兼容运行，永不 404！）
  - `linux + x64` → `whale-pet-linux-x64`（`ubuntu-22.04` 构建，glibc 2.35 兼容主流发行版）
  - `linux + arm64` → `whale-pet-linux-arm64`（`ubuntu-24.04-arm` 构建，文档标注 `glibc >= 2.39`）
- **GitHub Actions (`.github/workflows/build-desktop-pet.yml`)**：
  - Job 1 `test-node` (`ubuntu-latest`)：运行 `test_desktop_core.mjs`、`test_downloader.mjs`、`test_suite.mjs`、`verify_tauri_static.py`。
  - Job 2 `build-desktop` 矩阵：
    - `windows-latest` (`x86_64-pc-windows-msvc` → `whale-pet-win32-x64.exe`)
    - `windows-11-arm` (`aarch64-pc-windows-msvc` → `whale-pet-win32-arm64.exe`，`continue-on-error: true` 保底不阻塞 x64 发布)
    - `ubuntu-22.04` (`x86_64-unknown-linux-gnu` → `whale-pet-linux-x64`)
    - `ubuntu-24.04-arm` (`aarch64-unknown-linux-gnu` → `whale-pet-linux-arm64`，`continue-on-error: true` 保底)
    - Linux 运行时依赖：`libwebkit2gtk-4.1-0 libayatana-appindicator3-1 libxdo3`；构建安装：`libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libgtk-3-dev libxdo-dev libxtst-dev libssl-dev patchelf pkg-config build-essential file`。
    - 执行 `python3 scripts/sync_desktop_assets.py` → `cargo test --manifest-path desktop/src-tauri/Cargo.toml` → `cargo build --release --manifest-path desktop/src-tauri/Cargo.toml`（已默认开启 `custom-protocol`）。
  - Job 3 `publish-release`（仅 `refs/tags/v*`）：收集全部产物、生成标准 `SHA256SUMS.txt` 并上传至对应 GitHub Release。

---

## 5. IPC 契约与静态一致性校验

完整 27 个 Rust Commands 与 9 个 `whale://*` Events 按上述架构严格命名，并由 `scripts/verify_tauri_static.py` 在本地与 CI 自动逐一交叉核验（每个前端 `invoke('...')` 均在 `tauri::generate_handler![...]` 注册，参数键与 Rust 非注入参数名对齐，每个 `listen('whale://...')` 均有对应 `emit(...)`，无拼写分叉、无漏配权限）。
