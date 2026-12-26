# DeepSeek 小鲸娘桌面宠物插件 · `dsh-whale-pet`

<p align="center">
  <img src="./assets/pets-preview.png" alt="DeepSeek Moe Whale-Girl Sprites" width="680" />
</p>

<p align="center">
  <b>为 DeepSeek Harness 打造的原生 Cordis 插件 + 极致轻量级 macOS 萌化小鲸娘桌面宠物</b><br/>
  纯 ESM 零依赖 Cordis 插件 · 原生 Swift 6 悬浮窗（~2.5 MB，Hardened Runtime）· <b>免编译、免辅助功能权限，装完即用</b>
</p>

---

## 系统要求

- **操作系统**：macOS 14.0 (Sonoma) 及以上
- **处理器架构**：**仅支持 Apple Silicon（M1 / M2 / M3 / M4 系列）**，暂不支持 Intel Mac / Windows / Linux
- **宿主软件**：DeepSeek Harness Desktop

---

## 一键安装（推荐，免编译）

### 方式 1：在 DeepSeek Harness 内直接粘贴 GitHub 仓库地址安装

1. 打开 **DeepSeek Harness** → 左侧栏进入 **插件** → 点击 **添加插件**
2. 在输入框中粘贴本仓库地址：
   ```text
   https://github.com/jucide/dsh-whale-pet
   ```
3. 点击 **安装** 并启用插件，桌面会自动弹出萌化小鲸娘（无需安装 Xcode / Swift，也无需任何系统辅助功能授权）。

### 方式 2：通过 GitHub Releases 离线压缩包安装（适合无代理环境）

1. 前往本仓库右侧 [Releases](https://github.com/jucide/dsh-whale-pet/releases) 下载最新版本的 `Source code (tar.gz)`（或 `zip`，已内置编译签名好的 `WhalePet.app`）
2. 解压到本地任意文件夹
3. 打开 **DeepSeek Harness** → **插件** → **添加插件** → 填入解压后的本地目录绝对路径 → 点击 **安装**

### 更新插件

DeepSeek Harness 的第三方插件不会自动覆盖升级；后续更新新版时，请先在插件列表里 **卸载旧版**，再重新粘贴仓库地址安装即可（你的皮肤、位置、自定义图集保存在 `~/.dsh/whale-pet/`，卸载重装不会丢失配置）。

---

## 核心特性

- **真正的 DeepSeek Harness Cordis 插件形态**：
  - 标准 `dsh.bundle` 插件包（含 `cordis.patch.yml` 与矢量小鲸娘图标 `assets/logo.svg`），可在侧边栏一键开关、热卸载；
  - 通过 Cordis `ctx.effect()` 与内核 `kqueue` 绑定生命周期：DeepSeek Harness 打开或启用插件时自动唤醒小鲸娘，关闭插件或退出宿主时自动退出，零残留进程。
- **免授权原生会话跳转**：
  - 通过内置前端插件（`lib/client.js`）+ 本地同源 SSE 通道直连 `uiWorkspace.openSession(sessionId)`，点击小鲸娘任务卡片即可精准切换到对应会话，**0 系统权限弹窗**。
- **4 款原创 V3 萌化小鲸娘皮肤 + 自定义图集**：
  - 内置 **深海小鲸娘**（DeepSeek 经典蓝）、**樱花小鲸娘**、**星海小鲸娘**、**白鲸小团子** 及 **纯迷你模式**；
  - 兼容 `192×208` 网格的 **V1 / V2 / V3** 透明 PNG / WebP 精灵图集一键导入（内置图集尺寸头校验、防解压炸弹与符号链接防护）。
- **极致轻量省电 + 丝滑桌面互动**：
  - 16 方向眼神实时注视鼠标（混合突发休眠机制，静止 0 唤醒）、GPU 柔和漂浮、液态毛玻璃胶囊与卡片、悬停跳跃、原生零延迟拖拽（8 方向奔跑动画 + 抛掷惯性 + 突破 Dock 拖至屏幕底端 + 左右边缘吸附收起）；
  - 实时监听 Cordis `session/created`、`agent/status`、`agent/error`、`session/event`（自动过滤子代理，父任务在子任务运行中绝不误判完成）；
  - **插件级实时权限审核**：通过 Cordis `approval/request` 瀑布流双通道竞速，主窗口与小鲸娘同步弹出审核卡片，任意一侧点「允许本次 / 拒绝」立即生效；
  - **全局快捷对话（`⌥⇧Space`）**：支持直接把 Finder 文件拖到小鲸娘身上附带发送、一键区域截屏（Appshot），直调 `sessionController` 创建真实会话。

---

## 常见问题

### 1. 通过浏览器手动下载压缩包后 macOS 提示“无法验证开发者 / 已损坏”？
直接通过 DeepSeek Harness「添加插件」拉取通常不会触发隔离。如果你是从浏览器下载了 `.zip` / `.tgz` 解压安装并被系统拦截，在终端对解压目录执行一次解除隔离属性即可：
```bash
xattr -dr com.apple.quarantine /你的插件目录路径
```

### 2. 自定义精灵图集规格要求
支持直接导入单张 PNG / WebP 或含 `manifest.json` 的文件夹（每个格子 `192×208`，8 列）：
- **V1**：`1536 × 1872`（9 行基础状态）
- **V2**：`1536 × 2288`（11 行，含 16 方向眼神）
- **V3**：`1536 × 3536`（17 行，含 16 方向眼神 + 8 方向拖拽奔跑）

---

## 开发者从源码编译与测试

```bash
# 1. 重新生成精灵图并编译签名原生 macOS 小鲸娘（Apple Silicon, macOS 14+）
npm run build

# 2. 运行端到端自动化测试套件（34 项）
npm test

# 3. 命令行本地安装到 DeepSeek Harness Desktop Profile
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add "$(pwd)"
```

## License

[MIT](./LICENSE)
