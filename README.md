# DeepSeek 小鲸娘桌面宠物插件 · `dsh-whale-pet`

<p align="center">
  <img src="./assets/pets-preview.png" alt="DeepSeek Moe Whale-Girl Sprites" width="680" />
</p>

<p align="center">
  <b>为 DeepSeek Harness 打造的原生 Cordis 插件 + 极致轻量级跨平台萌化小鲸娘桌面宠物</b><br/>
  纯 ESM 零依赖 Cordis 插件 · macOS Apple Silicon 原生 Swift 6（~2.5 MB）· Windows 10/11 原生 Tauri v2（~5–8 MB，复用系统 WebView2）· <b>免编译、免辅助功能权限，装完即用</b>
</p>

---

## 系统要求与支持平台

| 平台 | 架构 / 系统要求 | 运行外壳 | 支持状态 |
| :--- | :--- | :--- | :--- |
| **macOS** | **macOS 14.0 (Sonoma)+ · Apple Silicon（M1 / M2 / M3 / M4）** | 原生 Swift 6（`WhalePet.app`，~2.5 MB，Hardened Runtime） | ✅ 支持 |
| **macOS (Intel)** | `darwin/x64` | — | ❌ **不支持 Intel Mac**（启用时自动提前退出并输出提示） |
| **Windows** | **Windows 10 / 11 · x64（原生）/ ARM64（兼容）** | Tauri v2（复用系统 WebView2，~5–8 MB） | ✅ 支持（ARM64 优先拉取原生包，未发布时自动回退 x64 走 Prism 兼容运行） |
| **Linux** | — | — | ❌ **不支持 Linux**（当前仅维护 macOS Apple Silicon 与 Windows 10/11） |

- **宿主软件**：DeepSeek Harness Desktop
- **运行时提示**：Windows 10/11 通常已预装 Microsoft Edge WebView2 Runtime。

---

## 一键安装（推荐，免编译）

### 方式 1：在 DeepSeek Harness 内直接粘贴 GitHub 仓库地址安装

1. 打开 **DeepSeek Harness** → 左侧栏进入 **插件** → 点击 **添加插件**
2. 在输入框中粘贴本仓库地址：
   ```text
   https://github.com/jucide/dsh-whale-pet
   ```
3. 安装完成后，**务必点击「立即启用」**（或在左侧「插件」列表中手动打开 `dsh-whale-pet` 的启用开关）——DeepSeek Harness 对通过 URL 手动安装的插件默认处于**未启用**状态。启用后桌面会自动弹出萌化小鲸娘（无需安装 Xcode / Swift / Rust，也无需任何系统辅助功能授权）。

> **提示**：首次在 Windows 上启用时，DeepSeek Harness 顶部会显示轻量状态浮条提示下载/校验进度；若网络受限，可直接在浮条中点击 **「重试」**。

#### Windows 首次启动自动下载与校验说明

- **macOS Apple Silicon**：仓库内已内置编译签名好的 `WhalePet.app`，安装并启用后直接启动。
- **Windows 10/11**：首次启用时，插件会自动从官方 GitHub Releases 拉取 Windows 轻量原生二进制（约 **5–8 MB**），并执行严格的 **SHA-256 哈希校验** 后缓存至：
  - `%USERPROFILE%\.dsh\whale-pet\bin\v<version>\`
- **国内网络自动代理与镜像回退**：插件会自动遵循系统代理及 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 环境变量；当直连 GitHub Releases 超时或受阻时，会自动回退至内置 HTTPS 镜像源下载，同时**始终保持严格的包内固定 SHA-256 哈希校验**（任何被篡改的文件都会被立即拒绝）。
- **校验信任根**：若插件包内 `lib/release-checksums.json` 已固定当前版本的 SHA-256，则强制以包内哈希为唯一信任根；否则仅从官方 GitHub Release 下载 `SHA256SUMS.txt` 进行核验。每次从缓存启动时都会重新校验文件完整性。
- **本地端口自动回退**：默认使用 `127.0.0.1:47829`（桥接）与 `127.0.0.1:47830`（推送）；若遇到 Windows Hyper-V / WSL2 / WinNAT 保留端口段冲突（`EACCES` / `EADDRINUSE`），插件会自动回退到系统分配的可用回环端口，无需手动配置。
- **网络代理与环境变量**：
  - 自动遵循标准 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 环境变量；
  - `DSH_WHALE_PET_RELEASE_BASE_URL`：自定义下载基址（必须使用 **HTTPS 且指向公网 IP**，拒绝明文 HTTP 或 RFC1918 等私网/局域网地址）。默认仍只信任包内固定哈希或官方 Release 的 `SHA256SUMS.txt`；若需在完全隔离的内网部署，请改用下方离线缓存目录（`DSH_WHALE_PET_CACHE_DIR` / `%USERPROFILE%\.dsh\whale-pet\bin\v1.1.2\`）；
  - `DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS=1`：仅在公网自定义 HTTPS 镜像无法访问 GitHub 时显式开启，用于信任镜像站提供的 `SHA256SUMS.txt`；
  - 其他常用可选环境变量：`DSH_WHALE_PET_CACHE_DIR`（自定义二进制缓存根目录）、`DSH_WHALE_PET_PORT`（插件桥接端口，默认 `47829`）、`DSH_WHALE_PET_PUSH_PORT`（本地推送端口，默认 `47830`）、`DSH_WHALE_PET_NO_GUI=1`（无头模式，仅启动桥接不拉起桌面宠物窗口）。

### 方式 2：通过 GitHub Releases 离线安装（适合无代理 / 离线环境）

1. 前往本仓库右侧 [Releases](https://github.com/jucide/dsh-whale-pet/releases) 下载对应版本的 `Source code (tar.gz)`（或 `zip`）并解压到任意本地目录。
2. **仅 Windows 离线环境需额外步骤**：从同一 Release 页面下载对应二进制资产（若当前版本的哈希尚未内置于 `lib/release-checksums.json`，还需一并下载 `SHA256SUMS.txt` 或 `<assetName>.sha256`）：
   - Windows x64：`whale-pet-win32-x64.exe`
   - Windows ARM64：`whale-pet-win32-arm64.exe`（若无则下载 `whale-pet-win32-x64.exe`）
   将 **二进制文件**（以及可选的 `SHA256SUMS.txt` / `<assetName>.sha256`）放入离线缓存目录 `%USERPROFILE%\.dsh\whale-pet\bin\v1.1.2\`（如已设置 `DSH_WHALE_PET_CACHE_DIR` 则为该目录下的 `v1.1.2\`）。启动时插件会核对 SHA-256 并直接复用本地缓存，无需联网。
3. 打开 **DeepSeek Harness** → **插件** → **添加插件** → 填入解压后的本地目录绝对路径 → 点击 **安装**。

### 更新插件

DeepSeek Harness 的第三方插件不会自动覆盖升级；后续更新新版时，请先在插件列表里 **卸载旧版**，再重新粘贴仓库地址安装即可（你的皮肤、位置、自定义图集保存在 `~/.dsh/whale-pet/`，Windows 对应 `%USERPROFILE%\.dsh\whale-pet\`，卸载重装不会丢失配置）。

---

## 核心特性与跨平台 1:1 功能对比

- **真正的 DeepSeek Harness Cordis 插件形态**：标准 `dsh.bundle` 插件包（含 `cordis.patch.yml` 与 `assets/logo.svg`），支持侧边栏一键开关与热卸载；绑定宿主生命周期（macOS `kqueue` / Windows `WaitForSingleObject`），退出零残留。
- **免授权原生会话跳转**：内置前端插件（`lib/client.js`）+ 本地同源 SSE 通道直连 `uiWorkspace.openSession(sessionId)`，点击任务卡片精准跳转会话，**0 系统权限弹窗**。
- **4 款原创 V3 萌化小鲸娘皮肤 + 自定义图集**：内置 **深海小鲸娘**、**樱花小鲸娘**、**星海小鲸娘**、**白鲸小团子** 及 **纯迷你模式**，支持 V1 / V2 / V3 精灵图集一键导入（内置文件头尺寸校验、防解压炸弹与符号链接防护）。
- **实时任务状态与插件级权限审核**：实时监听 `session/created`、`agent/status`、`agent/error`、`session/event`、`approval/request`，自动过滤子代理，主窗口与小鲸娘同步弹出「允许本次 / 拒绝」审核卡片。

| 功能项 | macOS (Apple Silicon) | Windows 10/11 |
| :--- | :---: | :---: |
| 4 款 V3 精灵皮肤 / 纯迷你 / 自定义 V1–V3 图集 | ✅ | ✅ |
| 透明无框悬浮窗 + 空白区域精准点击穿透 | ✅ | ✅ |
| 16 方向实时眼神追踪鼠标 | ✅ | ✅ |
| 柔和漂浮 / 悬停跳跃 / 8 方向拖拽奔跑 | ✅ | ✅ |
| 抛掷惯性 / 突破底栏 / 左右边缘吸附收起 / 象限自动翻转 | ✅ | ✅ |
| 实时任务卡片 + 同源 SSE 零授权跳转会话 | ✅ | ✅ |
| 插件级权限审核卡片（双通道同步） | ✅ | ✅ |
| 全局快捷对话热键 | `⌥⇧Space` | `Alt+Shift+Space` |
| 拖放文件附带发送 + 一键区域截屏（Appshot） | ✅ | ✅ |
| 系统托盘菜单（皮肤/迷你/显隐/召回）与设置窗口 | ✅ | ✅ |
| 音效提示与首次欢迎引导 | ✅ | ✅ |

---

## 常见问题

### 1. Windows 首次运行弹出 SmartScreen“Windows 已保护你的电脑”提示怎么办？
`dsh-whale-pet` 为开源项目，Windows 可执行文件由公开透明的 **GitHub Actions** 工作流自动编译并发布，暂未购买付费 EV/OV 代码签名证书，因此首次运行可能触发 Windows SmartScreen 的未知发布者提示。
插件在下载与启动时已强制校验 **SHA-256 哈希**（比对包内固定校验表或官方 Release 的 `SHA256SUMS.txt`）。你也可以自行用 PowerShell 核对文件哈希与 Release 中的 `SHA256SUMS.txt` 是否一致：
```powershell
Get-FileHash "$env:USERPROFILE\.dsh\whale-pet\bin\v1.1.2\whale-pet-win32-x64.exe" -Algorithm SHA256
```
确认一致后，在提示框中点击 **「更多信息」→「仍要运行」** 即可。

### 2. Windows 启用插件后未弹出小鲸娘？如何排查诊断日志
请按以下顺序快速排查：
1. **确认已启用插件**：通过 GitHub URL 安装的插件默认关闭，请在 DeepSeek Harness 左侧「插件」列表中确认已点击 **「立即启用」**（开关处于开启状态）。
2. **查看 DSH 顶部状态提示条**：若下载失败、校验异常或进程启动出错，DeepSeek Harness 界面顶部会弹出提示条并附带日志路径与 **「重试」** 按钮（首次失败也会在 30 秒后自动重试一次）。
3. **查看诊断日志**（自动脱敏，不记录认证令牌与对话内容，单文件满 256 KiB 自动轮转）：
   - 宿主插件日志（生命周期、端口回退、代理/镜像下载与拉起记录）：`%USERPROFILE%\.dsh\whale-pet\plugin.log`（macOS 为 `~/.dsh/whale-pet/plugin.log`）
   - Windows 桌面宠物运行日志（窗口/WebView2/托盘运行信息）：`%USERPROFILE%\.dsh\whale-pet\desktop.log`
4. **网络受限时改用离线缓存**：若所在环境完全无法访问 GitHub 与镜像站，可参考上方「方式 2：通过 GitHub Releases 离线安装」将 `.exe` 放入 `%USERPROFILE%\.dsh\whale-pet\bin\v1.1.2\` 后点击 **「重试」** 即可。

### 3. 通过浏览器手动下载压缩包后 macOS 提示“无法验证开发者 / 已损坏”？
直接通过 DeepSeek Harness「添加插件」拉取通常不会触发隔离。如果你是从浏览器下载了 `.zip` / `.tgz` 解压安装并被系统拦截，在终端对解压目录执行一次解除隔离属性即可：
```bash
xattr -dr com.apple.quarantine /你的插件目录路径
```

### 4. 自定义精灵图集规格要求
支持直接导入单张透明 PNG / WebP 或含 `manifest.json` 的文件夹（每个格子 `192×208`，8 列）：
- **V1**：`1536 × 1872`（9 行基础状态）
- **V2**：`1536 × 2288`（11 行，含 16 方向眼神）
- **V3**：`1536 × 3536`（17 行，含 16 方向眼神 + 8 方向拖拽奔跑）

### 5. 开发者从源码编译与测试

#### macOS（Apple Silicon，macOS 14+，Swift 6）
```bash
# 重新生成精灵图并编译签名原生 macOS 小鲸娘
npm run build

# 命令行本地安装到 DeepSeek Harness Desktop Profile
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add "$(pwd)"
```

#### Windows（Rust stable + Tauri v2）
确保已安装 Rust stable MSVC 工具链与 Python 3，同步精灵图与图标、运行 Rust 单测并构建发布二进制（`Cargo.toml` 默认开启 `custom-protocol`，会自动内嵌 `desktop/ui/` 静态资源）：
```powershell
python scripts/sync_desktop_assets.py

cargo test --manifest-path desktop/src-tauri/Cargo.toml
cargo build --release --manifest-path desktop/src-tauri/Cargo.toml
```

#### 自动化测试与静态一致性校验
```bash
# 运行全部本地校验（pretest 会自动执行 sync:desktop 同步精灵图与图标，随后运行桌面核心逻辑 + 下载器安全 + Cordis 插件 + Tauri 跨文件静态校验）
npm test

# 或分别执行（首次拉取仓库后先同步桌面资源）：
npm run sync:desktop
node scripts/test_desktop_core.mjs
node scripts/test_downloader.mjs
node scripts/test_suite.mjs
python3 scripts/verify_tauri_static.py
```

---

## License

[MIT](./LICENSE)
