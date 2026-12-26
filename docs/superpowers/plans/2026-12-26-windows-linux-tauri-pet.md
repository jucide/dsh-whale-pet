# Windows & Linux 1:1 Tauri v2 Desktop Pet Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a 1:1 macOS-parity Windows (10/11) and Linux (X11/XWayland + Wayland fallback) desktop overlay for `dsh-whale-pet` using Tauri v2 (Rust + zero-bundler ESM Canvas/CSS), zero-config SHA-256-verified Release binary downloading in `lib/index.js`, and GitHub Actions CI/Release automation — while leaving macOS Apple Silicon Swift 6 intact and keeping Intel Mac unsupported.

**Architecture:** Keep `native/` (macOS Swift 6) and `lib/client.js` (zero-permission SSE session jump) untouched. Add `lib/runtime-downloader.js` + `lib/release-checksums.json` for secure Windows/Linux binary caching & SHA-256 verification, `desktop/ui/` for zero-bundler ESM Canvas/CSS UI (split into pure Node-testable logic modules + Tauri DOM controllers), `desktop/src-tauri/` for the Rust Tauri v2 native shell (pure-std loopback HTTP bridge, sprite header validator, physical-pixel cursor tracker, tray, global shortcut, Win32/Linux platform helpers), and `.github/workflows/build-desktop-pet.yml` for automated multi-OS builds & Release uploads.

**Tech Stack:** Node.js ESM (zero npm dependencies), Python 3 (asset sync & static verifier), HTML5 Canvas / CSS3 / Web Audio API (zero bundler), Rust (edition 2021) + Tauri v2 (`custom-protocol`, `tray-icon`, `image-png`, `tauri-plugin-global-shortcut`, `tauri-plugin-dialog`, `fs2`, `dirs`, `windows-sys`, `libc`), GitHub Actions.

**Spec:** [2026-12-26-windows-linux-tauri-pet-design.md](../specs/2026-12-26-windows-linux-tauri-pet-design.md)

## Global Constraints

- macOS Apple Silicon (`darwin/arm64`) must continue using `native/dist/WhalePet.app/Contents/MacOS/WhalePet` with zero regressions; all 34 existing tests in `scripts/test_suite.mjs` must keep passing.
- Intel Mac (`darwin/x64`) must remain explicitly unsupported (`lib/index.js` returns early with a clear Chinese log and starts neither bridge nor GUI).
- Zero third-party npm dependencies in `package.json`; `desktop/ui/` must remain pure zero-bundler ES modules directly runnable in WebView2/WebKitGTK and importable in Node.js v25.
- Default visual effects stay ON: `gazeTrackingEnabled: true`, `gentleFloatEnabled: true`, `hoverJumpEnabled: true`, `throwPhysicsEnabled: true`, `edgeStashEnabled: true`, `soundEffectsEnabled: true`, `glassTintOpacity: 0.24`, `mascotWidthPx: 112`.
- Never enable OS-wide window Acrylic/Blur on the transparent `400×580` overlay window.
- All virtual-desktop geometry (cursor, window position, monitor rects, drag, physics, edge stash, bounds) must use physical pixels, multiplying local logical constants by the active monitor's `scale_factor`.
- Y-down screen coordinate negation is mandatory for BOTH 16-direction gaze (`atan2(dx, -dy)`) and 8-direction drag heading (`atan2(vx, -vy)`), and asymmetric quadrant hysteresis must match `expandsUpward ? (workMidY - 40*scale) : (workMidY + 20*scale)` with `shouldExpandUp = centerY > threshold`.
- `desktop/src-tauri/Cargo.toml` must enable `default = ["custom-protocol"]` (`custom-protocol = ["tauri/custom-protocol"]`) and `tauri` features `["tray-icon", "image-png"]`; `main.rs` must include `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`.
- `bridge.rs` (:47830) must fail closed (401) if `DSH_WHALE_PET_TOKEN` is missing/empty, reject `Origin`/`Sec-Fetch-Site` (403), non-loopback/duplicate `Host` (400/403), `Transfer-Encoding`/duplicate `Content-Length` (400), headers >65536 (431), body >512000 (413), and enforce a 5s read timeout.
- Never push to GitHub during plan execution (local worktree commits only).

## Review Focus

1. **Y-down drag & gaze direction inversion**: Passing screen-space Y-down velocities or gaze deltas directly into `atan2(dx, dy)` swaps Up↔Down (`row 11` ↔ `row 14` and gaze rows 9–10). Pinned by explicit north/south/east/west/diagonal assertions in Task 2 (`scripts/test_desktop_core.mjs`).
2. **Mixed-DPI multi-monitor teleportation & asymmetric quadrant oscillation**: Converting monitor positions by a single `scale_factor` or forgetting asymmetric `(-40/+20)` hysteresis makes the pet jump across screens or jitter near mid-screen. Pinned by mixed-DPI (1.0 + 1.5) physical-coordinate clamp, edge-stash, and quadrant hysteresis tests in Task 2.
3. **Malicious mirror / tampered cache / HTTPS→HTTP downgrade / symlink escape in `runtime-downloader.js`**: Trusting a mirror's `SHA256SUMS.txt` or a writable local `.sha256` sidecar, hanging on trickle responses, or following a symlink in `~/.dsh/whale-pet/bin/` enables local/remote code execution. Pinned by security tests in Task 3 (`scripts/test_downloader.mjs`).
4. **Plugin teardown race during async binary download**: If DeepSeek Harness disables or unloads `dsh-whale-pet` while `ensureDesktopPetBinary()` is still downloading, spawning the binary afterwards leaks an orphan process. Pinned by async teardown abort test in Task 3.
5. **Frontend-Backend Tauri v2 IPC drift & missing `custom-protocol` / Windows subsystem / Linux apt deps**: Because local macOS lacks `rustc`, a single typo between JS `invoke('...')` / `listen('whale://...')` and Rust `generate_handler![]` / `emit(...)` or `tauri.conf.json` / `capabilities/default.json` would break CI or runtime silently. Pinned by automated cross-file static verification in Task 6 (`scripts/verify_tauri_static.py`) plus multi-agent Rust/Tauri audit.

---

### Task 1: Asset Sync & Icon Generator (`scripts/sync_desktop_assets.py`) + `.gitignore`

**Files:**
- Create: `scripts/sync_desktop_assets.py`
- Modify: `.gitignore`
- Generated (committed tiny icons): `desktop/src-tauri/icons/{32x32.png,128x128.png,128x128@2x.png,icon.png,icon.ico}`
- Generated (gitignored sprite copies): `desktop/ui/sprites/{whale-chan,sakura-whale,starlight-whale,snow-beluga}-spritesheet-v3.png`

**Interfaces:**
- Consumes: `native/dist/WhalePet.app/Contents/Resources/Sprites/*-spritesheet-v3.png` (4 RGBA 1536×3536 PNGs).
- Produces: Identical copies in `desktop/ui/sprites/` + crisp nearest-neighbor square RGBA PNGs (`32x32`, `128x128`, `256x256` as `128x128@2x.png` & `icon.png`) and multi-size Windows `icon.ico` (`32`, `48`, `128`, `256`) in `desktop/src-tauri/icons/`.

- [ ] **Step 1: Update `.gitignore`** to ignore `desktop/ui/sprites/`, `desktop/src-tauri/target/`, `desktop/dist/`, `.worktrees/`, `.superpowers/` (keeping `desktop/src-tauri/icons/` tracked).
- [ ] **Step 2: Write `scripts/sync_desktop_assets.py`** using Python stdlib only (`struct`, `zlib`, `shutil`, `pathlib`, zero PIL dependency!): copies the 4 V3 spritesheets from `native/dist/WhalePet.app/Contents/Resources/Sprites/` (falling back to `native/Resources/Sprites/` if present) into `desktop/ui/sprites/`, verifies exact `1536×3536` 8-bit RGBA headers, extracts cell `(0, 0)` (`192×208`) from `whale-chan-spritesheet-v3.png`, renders crisp nearest-neighbor centered square PNGs (`32`, `48`, `128`, `256`), and writes valid `icon.ico` (PNG-in-ICO entries for 32/48/128/256).
- [ ] **Step 3: Run `python3 scripts/sync_desktop_assets.py`** and verify exit 0 + all 4 sprites in `desktop/ui/sprites/` + valid PNG/ICO headers in `desktop/src-tauri/icons/`.
- [ ] **Step 4: Commit** `.gitignore`, `scripts/sync_desktop_assets.py`, and `desktop/src-tauri/icons/*`.

---

### Task 2: Frontend Pure Logic Core + Full Desktop UI (`desktop/ui/` + `scripts/test_desktop_core.mjs`)

**Files:**
- Create: `desktop/ui/js/constants.js`
- Create: `desktop/ui/js/sprite-timing.js`
- Create: `desktop/ui/js/physics.js`
- Create: `desktop/ui/js/sound-synth.js`
- Create: `desktop/ui/js/sprite-renderer.js`
- Create: `desktop/ui/js/overlay-app.js`
- Create: `desktop/ui/js/settings-app.js`
- Create: `desktop/ui/styles/overlay.css`
- Create: `desktop/ui/styles/settings.css`
- Create: `desktop/ui/index.html`
- Create: `desktop/ui/settings.html`
- Test: `scripts/test_desktop_core.mjs`

**Interfaces:**
- Consumes: Tauri v2 global `window.__TAURI__.core.invoke` and `window.__TAURI__.event.listen` (exact 26 commands and 9 `whale://*` events from Spec §4.2–§5).
- Produces:
  - `constants.js`: `CANVAS_WIDTH=400`, `CANVAS_HEIGHT=580`, `CELL_WIDTH=192`, `CELL_HEIGHT=208`, `COLUMNS=8`, `SPRITE_VERSIONS`, `BUILT_IN_PETS`, `STATUS_META`, `DEFAULT_SETTINGS`, `normalizeSettings(raw)`, `mascotHeightPx(widthPx)`, `relativeTimeText(updatedAtSec, nowSec)`
  - `sprite-timing.js`: `detectSpriteVersion(w, h)`, `framesForState(state, version)`, `directionalFrames(headingDegrees, version)`, `gazeCellYDown(mascotCenterPhys, targetPhys, scaleFactor, version)`, `headingFromVelocityYDown(vx, vy)`, `aggregatePetState(sessions, pendingApprovals)`, `unreadOrActiveCount(sessions, pendingApprovals)`
  - `physics.js`: `mascotRectInCanvas(settings, expandsUpward)`, `pillBottomInCanvas(settings, expandsUpward)`, `panelBoundsPhysical(monitor, settings, expandsUpward)`, `computeQuadrantFlip(winYPhys, monitor, settings, expandsUpward)`, `computeDragVelocity(samples, nowSec, scaleFactor)`, `stepThrowPhysics(state, dt, monitor, settings, expandsUpward)`, `checkEdgeStashPhysical(winPosPhys, monitor, settings, expandsUpward)`, `unstashTargetPhysical(winPosPhys, edge, monitor, settings, expandsUpward)`, `defaultSpawnOriginPhysical(monitor, settings)`, `clampOriginPhysical(winPosPhys, monitor, settings, expandsUpward)`
  - Complete 1:1 macOS-parity `index.html` + `overlay.css` + `overlay-app.js` and `settings.html` + `settings.css` + `settings-app.js`.

- [ ] **Step 1: Write failing TDD test suite `scripts/test_desktop_core.mjs`** asserting every parity constant, V1/V2/V3 detection, all 9 state frame tables, 16-direction Y-down gaze (N/E/S/W/NE/SE/SW/NW + `<24` V3/V2 + `>620` + NaN), 8-direction Y-down drag heading (`vy<0` Up=`row 11`, `vy>0` Down=`row 14`, diagonals, V1/V2 fallback), mixed-DPI physical bounds (1.0 & 1.5 scale), asymmetric quadrant hysteresis (`-40`/`+20` + compensation), throw decay `pow(0.0022, dt)` & `0.42` wall bounce, edge stash left/right & unstash, default settings & clamping, and aggregate state priority.
- [ ] **Step 2: Run `node scripts/test_desktop_core.mjs`** to confirm RED failure.
- [ ] **Step 3: Implement `constants.js`, `sprite-timing.js`, `physics.js`, `sound-synth.js`, `sprite-renderer.js`** and re-run `node scripts/test_desktop_core.mjs` until 100% GREEN.
- [ ] **Step 4: Implement `overlay.css`, `index.html`, `overlay-app.js`, `settings.css`, `settings.html`, `settings-app.js`** matching every macOS UI component, interaction, drag/throw/edge-stash, hover jump, gentle float, file drop, quick chat, approval card, activity stack, context menu, and settings gallery.
- [ ] **Step 5: Verify syntax of all UI JS files (`node --check`) & re-run `node scripts/test_desktop_core.mjs`**.
- [ ] **Step 6: Commit** `desktop/ui/` and `scripts/test_desktop_core.mjs`.

---

### Task 3: Cross-Platform Binary Downloader, Checksums & Cordis Plugin Launcher (`lib/runtime-downloader.js`, `lib/release-checksums.json`, `lib/index.js`, `package.json`)

**Files:**
- Create: `lib/release-checksums.json`
- Create: `lib/runtime-downloader.js`
- Modify: `lib/index.js`
- Modify: `package.json`
- Test: `scripts/test_downloader.mjs`
- Modify Test: `scripts/test_suite.mjs`

**Interfaces:**
- Produces in `lib/runtime-downloader.js`:
  - `resolveTargetAssetSpec(platform, arch)` -> `{ assetName, fallbackAssetNames, isWindows } | null`
  - `parseSha256Sums(text)` -> `Map<string, string>` (rejects malformed/duplicate entries, max 64 KB)
  - `verifyFileSha256(filePath, expectedHex)` -> `Promise<boolean>` (rejects symlinks via `lstat`)
  - `resolvePinnedSha256(version, assetName, checksumsMap?)` -> `string | null`
  - `ensureDesktopPetBinary(options)` -> `Promise<{ ok: boolean, executablePath?: string, source?: 'local' | 'cache' | 'download', error?: string }>` (supports AbortSignal for teardown cancellation, HTTPS-only + redirect stripping + proxy CONNECT tunnel + total wall-clock timeout + symlink rejection + atomic rename with Windows retry + in-process concurrency deduplication).
- Updates `lib/index.js`:
  - Early return with clear Chinese log on `darwin + x64` (Intel Mac).
  - Keep `darwin + arm64` exact Swift launcher untouched.
  - On `win32` / `linux`, call `ensureDesktopPetBinary` with an `AbortController` tied to `ctx.effect` teardown; never spawn if `disposed` is true; cross-platform `POST /api/focus` safe `dsh://open` only when scheme registered (with `windowsHide: true` on Windows).

- [ ] **Step 1: Write failing TDD test suite `scripts/test_downloader.mjs`** covering: target asset mapping (`win32/x64`, `win32/arm64` fallback, `linux/x64`, `linux/arm64`, `darwin/x64` null), `SHA256SUMS.txt` strict parser (CRLF, `*`, duplicates, invalid hex, >64KB), fresh download + pinned SHA-256 verification against local mock HTTP server (`DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK=1`), tampered binary rejection + temp file cleanup, HTTPS→HTTP redirect downgrade rejection, cache hit re-verification & tampered cache re-download, symlink rejection in cache dir, concurrent download deduplication, and AbortSignal teardown cancellation.
- [ ] **Step 2: Run `node scripts/test_downloader.mjs`** to confirm RED failure.
- [ ] **Step 3: Implement `lib/release-checksums.json`, `lib/runtime-downloader.js`, and update `lib/index.js` + `package.json`**.
- [ ] **Step 4: Extend `scripts/test_suite.mjs`** to verify `package.json` cross-platform fields (`os`, `cpu`, `version`), `lib/runtime-downloader.js` presence, and `darwin/x64` early-return guard.
- [ ] **Step 5: Run `node scripts/test_downloader.mjs` and `node scripts/test_suite.mjs`** (expect 100% PASS).
- [ ] **Step 6: Commit** `lib/`, `package.json`, `scripts/test_downloader.mjs`, `scripts/test_suite.mjs`.

---

### Task 4: Tauri v2 Rust Backend (`desktop/src-tauri/`)

**Files:**
- Create: `desktop/src-tauri/Cargo.toml`
- Create: `desktop/src-tauri/build.rs`
- Create: `desktop/src-tauri/tauri.conf.json`
- Create: `desktop/src-tauri/capabilities/default.json`
- Create: `desktop/src-tauri/src/main.rs`
- Create: `desktop/src-tauri/src/models.rs`
- Create: `desktop/src-tauri/src/platform.rs`
- Create: `desktop/src-tauri/src/sprites.rs`
- Create: `desktop/src-tauri/src/bridge.rs`
- Create: `desktop/src-tauri/src/cursor_tracker.rs`
- Create: `desktop/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: Exact HTTP bridge protocol on `127.0.0.1:47829` / `:47830` with `X-Whale-Token` (`lib/index.js`), `~/.dsh/whale-pet/` layout, and 26 IPC commands + 9 `whale://*` events expected by `desktop/ui/js/{overlay-app,settings-app}.js`.
- Produces: Complete self-contained Tauri v2 Rust crate compiling cleanly with `cargo test` and `cargo build --release` on both Windows MSVC and Linux GNU targets, including comprehensive Rust `#[cfg(test)]` unit tests in `models.rs`, `sprites.rs`, `bridge.rs`, and `cursor_tracker.rs`!

- [ ] **Step 1: Create Tauri project config** (`Cargo.toml`, `build.rs`, `tauri.conf.json`, `capabilities/default.json`) matching Spec §4.1.
- [ ] **Step 2: Implement `models.rs` and `platform.rs`**:
  - `models.rs`: `PetSettings` (1:1 camelCase serde + defaults + clamp + `0600`/`0700` atomic save), `SessionActivity`, `PendingApprovalRequest`, `DshBridgeSnapshot`, `PetDescriptor`, `LocalPetManifest`, `BootstrapPayload`, `InteractiveRect`, `MonitorsPayload`, plus Rust unit tests.
  - `platform.rs`: Single-instance lock (`fs2`), Win32 `OpenProcess`/`WaitForSingleObject` & Linux `kill(pid,0)` parent watchdog, Wayland/XWayland detection, safe `dsh://open` scheme detection + `ShellExecuteW`/`xdg-open`, OS clipboard write (Win32 `CF_UNICODETEXT` / Linux `wl-copy`/`xclip`/`xsel`), OS Appshot (`slurp` regex-validated + `grim` / X11 fallbacks / Windows PowerShell WinForms region capture + 24h prune), `open_folder`.
- [ ] **Step 3: Implement `sprites.rs` and `bridge.rs`**:
  - `sprites.rs`: Built-in 4 V3 descriptors + custom V1/V2/V3 loader/importer/deleter with header-only PNG `IHDR` & WebP `VP8`/`VP8L`/`VP8X` parser (blocks bombs!), 16 MB cap, 64 KB `manifest.json` cap, 500-entry symlink escape check, slug sanitizer, `read_pet_sprite` binary bytes, plus Rust unit tests for header parser, slug sanitization, and traversal blocking.
  - `bridge.rs`: Pure `std::net` loopback `:47830` HTTP push server (fail-closed `X-Whale-Token` constant-time check, Origin/Sec-Fetch-Site 403, Host validation 400/403, Transfer-Encoding/dup Content-Length 400, 64KB header 431, 512KB body 413, 5s timeout) + pure `std::net` loopback `:47829` HTTP/1.1 client (`/api/state`, `/api/quick-chat`, `/api/approval`, `/api/focus`) + adaptive poll thread + `sessions_cache_v2.json` debounced persistence + demo/welcome/mute helpers + Rust unit tests for HTTP parser, constant-time compare, and loopback host validation.
- [ ] **Step 4: Implement `cursor_tracker.rs`, `lib.rs`, and `main.rs`**:
  - `cursor_tracker.rs`: Hybrid burst-sleep thread reading `app.cursor_position()` in physical pixels, converting interactive rects via active monitor `scale_factor`, state-transition-only `set_ignore_cursor_events`, Win32 `GetAsyncKeyState` high-bit outside-click detection, Wayland fallback, zero work when paused/hidden.
  - `lib.rs`: Full `tauri::Builder` wiring (`global-shortcut`, `dialog`, dynamic TrayIcon with all 8 menu items + skin submenu, lazy `settings` window via `WebviewWindowBuilder`, `DragDropEvent` Enter/Over/Drop/Leave forwarding, `WindowEvent::Focused(false)` outside-click guard, all 26 `#[tauri::command]` handlers).
  - `main.rs`: `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`, Linux `WEBKIT_DISABLE_DMABUF_RENDERER=1` & `GDK_BACKEND=x11` (when `DISPLAY` present & not opted out), CLI arg parser (`--bridge-port`, `--push-port`, `--parent-pid`).
- [ ] **Step 5: Commit** `desktop/src-tauri/`.

---

### Task 5: GitHub Actions CI/Release Workflow & Documentation (`.github/workflows/build-desktop-pet.yml`, `README.md`)

**Files:**
- Create: `.github/workflows/build-desktop-pet.yml`
- Modify: `README.md`

**Interfaces:**
- Consumes: `scripts/sync_desktop_assets.py`, `scripts/test_*.mjs`, `scripts/verify_tauri_static.py`, `desktop/src-tauri/Cargo.toml`.
- Produces: Multi-OS CI pipeline building `whale-pet-win32-x64.exe`, `whale-pet-win32-arm64.exe`, `whale-pet-linux-x64`, `whale-pet-linux-arm64`, generating `SHA256SUMS.txt`, and publishing to GitHub Releases on `v*` tags; updated cross-platform `README.md` (macOS Apple Silicon + Windows 10/11 + Linux X11/Wayland + offline install + SmartScreen & Wayland notes).

- [ ] **Step 1: Write `.github/workflows/build-desktop-pet.yml`** with `test-node`, `build-desktop` matrix (proper Ubuntu 22.04 `libayatana-appindicator3-dev` etc. deps, `cargo test`, `cargo build --release`), and `publish-release` job on `refs/tags/v*` generating `SHA256SUMS.txt`.
- [ ] **Step 2: Update `README.md`** cleanly documenting macOS Apple Silicon + Windows 10/11 + Linux support, Intel Mac non-support, 1-click install, proxy/offline mirror guidance, Windows SmartScreen note, Linux runtime deps & Wayland note.
- [ ] **Step 3: Commit** `.github/workflows/build-desktop-pet.yml` and `README.md`.

---

### Task 6: Automated Cross-File Static Verifier (`scripts/verify_tauri_static.py`) & Full Local Verification Suite

**Files:**
- Create: `scripts/verify_tauri_static.py`
- Modify: `package.json` (`test` script runs all local verification suites)

**Interfaces:**
- Verifies across the entire repository:
  1. Every `invoke('cmd_name')` in `desktop/ui/js/*.js` exists in `tauri::generate_handler![...]` AND has a matching `#[tauri::command] fn cmd_name` in `desktop/src-tauri/src/`.
  2. Every `listen('whale://...')` in `desktop/ui/js/*.js` is emitted via `emit("whale://...")` in `desktop/src-tauri/src/`.
  3. `Cargo.toml` has `default = ["custom-protocol"]`, `tauri` features `tray-icon` + `image-png`; `main.rs` has `windows_subsystem = "windows"`; `tauri.conf.json` has `app.withGlobalTauri: true`, `transparent: true`, `decorations: false`, `shadow: false`, `alwaysOnTop: true`, valid icon paths, and NO static `settings` window; `capabilities/default.json` lists `["main", "settings"]`.
  4. All JS modules pass `node --check`; YAML workflow parses cleanly; zero forbidden patterns (unbounded shell interpolation in Rust, empty-token bypass in `bridge.rs`, `libappindicator3-dev` typo).
  5. Rust brace/paren/bracket balance & module import sanity across all `.rs` files.

- [ ] **Step 1: Write `scripts/verify_tauri_static.py`** and wire `npm test` to run `test_desktop_core.mjs`, `test_downloader.mjs`, `test_suite.mjs`, and `verify_tauri_static.py`.
- [ ] **Step 2: Run ALL verification commands fresh** and confirm 0 failures.
- [ ] **Step 3: Commit** `scripts/verify_tauri_static.py` and `package.json`.
