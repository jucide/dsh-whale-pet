pub mod bridge;
pub mod cursor_tracker;
pub mod models;
pub mod platform;
pub mod sprites;

use bridge::BridgeService;
use cursor_tracker::CursorTracker;
use models::{
    BootstrapPayload, CapabilitiesPayload, DragStateSnapshot, DragStepResult, FileDropPayload,
    HotkeyPayload, InteractiveRect, MonitorInfo, MonitorsPayload, PetDescriptor, PetSettings,
    PetVisibilityMode, PhysicalRectPayload, PlatformInfo, PowerStatePayload, RuntimeConfig,
    TransientAnimationPayload, TrayActionPayload, CANVAS_HEIGHT, CANVAS_WIDTH,
};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::image::Image;
use tauri::ipc::Response;
use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, Monitor, PhysicalPosition, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const TRAY_ID: &str = "whale-pet-tray";
const MAX_WINDOW_COORD: f64 = 32_768.0;

pub struct AppState {
    settings: Arc<Mutex<PetSettings>>,
    settings_io_lock: Arc<Mutex<Option<PetSettings>>>,
    settings_disk_dirty: Arc<AtomicBool>,
    pets: Arc<Mutex<Vec<PetDescriptor>>>,
    pets_io_lock: Arc<Mutex<()>>,
    settings_window_lock: Arc<Mutex<()>>,
    tray_rebuild_pending: Arc<AtomicBool>,
    hotkey_registered: Arc<AtomicBool>,
    prev_foreground_hwnd: Arc<AtomicIsize>,
    parent_pid: u32,
    bridge: Arc<BridgeService>,
    tracker: Arc<CursorTracker>,
    overlay_visible: Arc<AtomicBool>,
    frontend_revealed: Arc<AtomicBool>,
    welcome_just_shown: AtomicBool,
    shutdown_done: Arc<AtomicBool>,
    platform_info: PlatformInfo,
    #[allow(dead_code)]
    instance_lock: platform::SingleInstanceLock,
}

fn sanitize_monitor_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "display".to_string()
    } else {
        trimmed.chars().take(24).collect()
    }
}

fn monitor_os_prefix() -> &'static str {
    if cfg!(windows) {
        "win"
    } else {
        "desktop"
    }
}

fn monitor_id_for(m: &Monitor, index: usize) -> String {
    let pos = m.position();
    let size = m.size();
    let name_part = m
        .name()
        .map(|n| sanitize_monitor_segment(n))
        .unwrap_or_else(|| format!("m{}", index));
    format!(
        "{}-{}-{}x{}-{}x{}",
        monitor_os_prefix(),
        name_part,
        size.width,
        size.height,
        pos.x,
        pos.y
    )
}

fn monitor_info_from(m: &Monitor, index: usize, primary_id: Option<&str>) -> MonitorInfo {
    let id = monitor_id_for(m, index);
    let pos = m.position();
    let size = m.size();
    let work = m.work_area();
    let name = m
        .name()
        .cloned()
        .unwrap_or_else(|| format!("Display {}", index + 1));
    let is_primary = primary_id.map(|p| p == id).unwrap_or(index == 0);

    MonitorInfo {
        id,
        name,
        scale_factor: m.scale_factor(),
        is_primary,
        full: PhysicalRectPayload {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        },
        work_area: PhysicalRectPayload {
            x: work.position.x,
            y: work.position.y,
            width: work.size.width,
            height: work.size.height,
        },
    }
}

fn collect_monitors_payload(app: &AppHandle, is_pure_wayland: bool) -> MonitorsPayload {
    let Some(main_win) = app.get_webview_window("main") else {
        return MonitorsPayload {
            monitors: Vec::new(),
            active_monitor_id: None,
            current_monitor_id: None,
            primary_monitor_id: None,
            win_x: 0,
            win_y: 0,
            scale_factor: 1.0,
            is_pure_wayland,
        };
    };

    let primary_mon = main_win.primary_monitor().ok().flatten();
    let available = main_win.available_monitors().unwrap_or_default();

    // Match primary monitor against `available` by geometry first so unnamed monitors
    // keep consistent indices and `is_primary` never misses.
    let primary_id = primary_mon
        .as_ref()
        .and_then(|pm| {
            available
                .iter()
                .enumerate()
                .find(|(_, m)| {
                    m.position().x == pm.position().x
                        && m.position().y == pm.position().y
                        && m.size().width == pm.size().width
                        && m.size().height == pm.size().height
                })
                .map(|(idx, m)| monitor_id_for(m, idx))
        })
        .or_else(|| primary_mon.as_ref().map(|m| monitor_id_for(m, 0)));

    let mut monitors: Vec<MonitorInfo> = available
        .iter()
        .enumerate()
        .map(|(idx, m)| monitor_info_from(m, idx, primary_id.as_deref()))
        .collect();

    if monitors.is_empty() {
        if let Some(ref p) = primary_mon {
            monitors.push(monitor_info_from(p, 0, primary_id.as_deref()));
        }
    }

    let current_mon = main_win.current_monitor().ok().flatten();
    let current_id = current_mon
        .as_ref()
        .map(|cm| {
            monitors
                .iter()
                .find(|info| {
                    info.full.x == cm.position().x
                        && info.full.y == cm.position().y
                        && info.full.width == cm.size().width
                        && info.full.height == cm.size().height
                })
                .map(|info| info.id.clone())
                .unwrap_or_else(|| monitor_id_for(cm, 0))
        })
        .or_else(|| monitors.first().map(|m| m.id.clone()));

    let win_pos = main_win
        .outer_position()
        .unwrap_or_else(|_| PhysicalPosition::new(0, 0));
    let scale = current_mon
        .as_ref()
        .map(|m| m.scale_factor())
        .or_else(|| main_win.scale_factor().ok())
        .unwrap_or(1.0);

    let primary_monitor_id = primary_id.or_else(|| monitors.first().map(|m| m.id.clone()));

    MonitorsPayload {
        monitors,
        active_monitor_id: current_id.clone(),
        current_monitor_id: current_id,
        primary_monitor_id,
        win_x: win_pos.x,
        win_y: win_pos.y,
        scale_factor: scale,
        is_pure_wayland,
    }
}

fn monitors_topology_signature(p: &MonitorsPayload) -> String {
    let mut sig = format!(
        "{:?}|{:.4}|",
        p.active_monitor_id, p.scale_factor
    );
    for m in &p.monitors {
        sig.push_str(&format!(
            "{}:{},{},{}x{}:{},{},{}x{}@{:.4};",
            m.id,
            m.full.x,
            m.full.y,
            m.full.width,
            m.full.height,
            m.work_area.x,
            m.work_area.y,
            m.work_area.width,
            m.work_area.height,
            m.scale_factor
        ));
    }
    sig
}

fn persist_latest_settings_with<F>(
    settings_arc: &Arc<Mutex<PetSettings>>,
    io_lock: &Arc<Mutex<Option<PetSettings>>>,
    disk_dirty: &Arc<AtomicBool>,
    mut save_fn: F,
) -> Result<(), String>
where
    F: FnMut(&PetSettings) -> Result<(), String>,
{
    let mut last_persisted = io_lock
        .lock()
        .map_err(|_| "设置写入锁异常".to_string())?;
    for _ in 0..4 {
        if !disk_dirty.load(Ordering::Acquire) {
            return Ok(());
        }
        let latest = {
            let guard = settings_arc
                .lock()
                .map_err(|_| "设置状态锁异常".to_string())?;
            if last_persisted.as_ref() == Some(&*guard) {
                disk_dirty.store(false, Ordering::Release);
                return Ok(());
            }
            guard.clone()
        };
        save_fn(&latest)?;
        let persisted_ref = last_persisted.insert(latest);
        let guard = settings_arc
            .lock()
            .map_err(|_| "设置状态锁异常".to_string())?;
        if *guard == *persisted_ref {
            disk_dirty.store(false, Ordering::Release);
            return Ok(());
        }
    }
    Ok(())
}

fn persist_latest_settings_blocking(
    settings_arc: &Arc<Mutex<PetSettings>>,
    io_lock: &Arc<Mutex<Option<PetSettings>>>,
    disk_dirty: &Arc<AtomicBool>,
) -> Result<(), String> {
    persist_latest_settings_with(settings_arc, io_lock, disk_dirty, |latest| latest.save())
}

fn spawn_persist_latest_settings(state: &AppState) {
    let settings_arc = Arc::clone(&state.settings);
    let io_lock = Arc::clone(&state.settings_io_lock);
    let disk_dirty = Arc::clone(&state.settings_disk_dirty);
    tauri::async_runtime::spawn_blocking(move || {
        let _ = persist_latest_settings_blocking(&settings_arc, &io_lock, &disk_dirty);
    });
}

fn sync_bridge_power_for_visibility(
    state: &AppState,
    visible: bool,
    mode: PetVisibilityMode,
) {
    let bridge_paused = !visible && mode == PetVisibilityMode::Hidden;
    let bridge_low_power = !visible && mode == PetVisibilityMode::OnDemand;
    state.bridge.set_power_state(bridge_paused, bridge_low_power);
}

fn apply_overlay_visibility(
    app: &AppHandle,
    state: &AppState,
    visible: bool,
    persist_hidden_mode: bool,
) {
    let prev = state.overlay_visible.swap(visible, Ordering::SeqCst);
    if !visible {
        state.tracker.set_overlay_visible(false);
    }

    let (effective_mode, updated_settings) = if let Ok(mut s) = state.settings.lock() {
        let mut dirty = false;
        // Only persist Hidden when user was in Always mode (preserve OnDemand!).
        if !visible && persist_hidden_mode && s.visibility_mode == PetVisibilityMode::Always {
            s.visibility_mode = PetVisibilityMode::Hidden;
            dirty = true;
        } else if visible && s.visibility_mode == PetVisibilityMode::Hidden {
            s.visibility_mode = PetVisibilityMode::Always;
            dirty = true;
        }
        if dirty {
            state.settings_disk_dirty.store(true, Ordering::Release);
        }
        let mode = s.visibility_mode;
        let updated = if dirty { Some(s.clone()) } else { None };
        (mode, updated)
    } else {
        (PetVisibilityMode::Always, None)
    };

    sync_bridge_power_for_visibility(state, visible, effective_mode);

    let app_for_ui = app.clone();
    let tracker_for_ui = Arc::clone(&state.tracker);
    let overlay_visible_for_ui = Arc::clone(&state.overlay_visible);
    let _ = app.run_on_main_thread(move || {
        let should_show = overlay_visible_for_ui.load(Ordering::SeqCst);
        let Some(main_win) = app_for_ui.get_webview_window("main") else {
            return;
        };
        if should_show {
            let was_hidden = !main_win.is_visible().unwrap_or(false);
            #[cfg(windows)]
            {
                let prev_fg = platform::get_foreground_window();
                if let Ok(hwnd) = main_win.hwnd() {
                    let hwnd_raw = hwnd.0 as *mut core::ffi::c_void;
                    let hwnd_isize = hwnd.0 as isize;
                    platform::configure_overlay_window_styles(hwnd_raw, true);
                    let _ = main_win.show();
                    platform::show_window_no_activate(hwnd_raw);
                    if prev_fg != 0
                        && prev_fg != hwnd_isize
                        && platform::get_foreground_window() == hwnd_isize
                    {
                        platform::restore_foreground_window(prev_fg);
                    }
                } else {
                    let _ = main_win.show();
                }
            }
            #[cfg(not(windows))]
            {
                let _ = main_win.show();
            }
            let valid_scale = main_win
                .scale_factor()
                .ok()
                .filter(|s| s.is_finite() && *s > 0.0);
            match (main_win.outer_position().ok(), valid_scale) {
                (Some(pos), Some(scale)) => {
                    tracker_for_ui.update_window_geometry(pos.x, pos.y, scale);
                }
                (Some(pos), None) => {
                    tracker_for_ui.update_window_position(pos.x, pos.y);
                }
                (None, Some(scale)) => {
                    tracker_for_ui.update_window_scale(scale);
                }
                (None, None) => {}
            }
            tracker_for_ui.set_overlay_visible(true);
            tracker_for_ui.sync_ignore_cursor_on_show(&main_win);
            if was_hidden {
                models::append_desktop_log("window shown");
            }
        } else {
            tracker_for_ui.set_overlay_visible(false);
            let _ = main_win.hide();
        }
    });

    if prev != visible {
        let _ = app.emit_to(
            "main",
            "whale://tray-action",
            TrayActionPayload {
                action: "set-visible".to_string(),
                pet_id: None,
                visible: Some(visible),
            },
        );
    }

    let had_settings_change = updated_settings.is_some();
    if let Some(s) = updated_settings {
        spawn_persist_latest_settings(state);
        let _ = app.emit("whale://settings-updated", s);
    }
    if prev != visible || had_settings_change {
        rebuild_tray_menu(app);
    }
}

fn open_or_focus_settings_window(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let _lock = state
        .settings_window_lock
        .lock()
        .map_err(|_| "设置窗口锁异常".to_string())?;

    if let Some(existing) = app.get_webview_window("settings") {
        let _ = existing.unminimize();
        existing
            .show()
            .map_err(|e| format!("无法显示设置窗口: {}", e))?;
        existing
            .set_focus()
            .map_err(|e| format!("无法聚焦设置窗口: {}", e))?;
        return Ok(());
    }

    let mut builder =
        WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
            .title("DeepSeek 小鲸娘 · 设置")
            .inner_size(580.0, 640.0)
            .min_inner_size(550.0, 580.0)
            .resizable(true)
            .center();
    #[cfg(target_os = "windows")]
    {
        builder = builder.additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required",
        );
    }
    let settings_win = builder
        .build()
        .map_err(|e| format!("无法打开设置窗口: {}", e))?;

    let settings_handle = settings_win.clone();
    settings_win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = settings_handle.hide();
        }
    });

    Ok(())
}

fn build_tray_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let state = app.state::<AppState>();
    let visible = state.overlay_visible.load(Ordering::SeqCst);
    let settings = state
        .settings
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let pets = state.pets.lock().map(|g| g.clone()).unwrap_or_default();

    let toggle_label = if visible {
        "隐藏迷你界面"
    } else {
        "显示迷你界面"
    };
    let toggle_item = MenuItemBuilder::with_id("toggle_mini", toggle_label).build(app)?;
    let quick_chat_label = if state.hotkey_registered.load(Ordering::SeqCst) {
        format!("快捷对话 ({})", state.platform_info.hotkey_label)
    } else {
        "快捷对话".to_string()
    };
    let quick_chat_item = MenuItemBuilder::with_id("quick_chat", quick_chat_label).build(app)?;

    let mut skin_builder = SubmenuBuilder::new(app, "切换小鲸娘皮肤");
    for pet in &pets {
        let checked = !settings.pure_mini_mode && settings.selected_pet_id == pet.id;
        let item = CheckMenuItemBuilder::with_id(format!("pet:{}", pet.id), &pet.display_name)
            .checked(checked)
            .build(app)?;
        skin_builder = skin_builder.item(&item);
    }
    skin_builder = skin_builder.separator();
    let mini_only = CheckMenuItemBuilder::with_id("pure_mini", "纯迷你模式（隐藏宠物）")
        .checked(settings.pure_mini_mode)
        .build(app)?;
    let skin_submenu = skin_builder.item(&mini_only).build()?;

    let open_dsh_item = MenuItemBuilder::with_id("open_dsh", "打开 DeepSeek Harness").build(app)?;
    let settings_item = MenuItemBuilder::with_id("open_settings", "设置…").build(app)?;
    let quit_item = MenuItemBuilder::with_id("quit", "退出小鲸娘").build(app)?;

    let mut menu_builder = MenuBuilder::new(app)
        .item(&toggle_item)
        .item(&quick_chat_item);

    if settings.stashed_edge.is_some() {
        let unstash_item =
            MenuItemBuilder::with_id("unstash", "从边缘召回小鲸娘").build(app)?;
        menu_builder = menu_builder.item(&unstash_item);
    }

    menu_builder
        .separator()
        .item(&skin_submenu)
        .item(&open_dsh_item)
        .separator()
        .item(&settings_item)
        .item(&quit_item)
        .build()
}

pub fn rebuild_tray_menu(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.tray_rebuild_pending.swap(true, Ordering::AcqRel) {
        return;
    }
    let app_clone = app.clone();
    let pending = Arc::clone(&state.tray_rebuild_pending);
    if app
        .run_on_main_thread(move || {
            pending.store(false, Ordering::Release);
            if let Some(tray) = app_clone.tray_by_id(TRAY_ID) {
                if let Ok(menu) = build_tray_menu(&app_clone) {
                    let _ = tray.set_menu(Some(menu));
                }
            }
        })
        .is_err()
    {
        state.tray_rebuild_pending.store(false, Ordering::Release);
    }
}

fn perform_shutdown(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.shutdown_done.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = app.global_shortcut().unregister_all();
    let _ = app.remove_tray_by_id(TRAY_ID);
    state.tracker.shutdown();
    state.bridge.shutdown();
    let _ = persist_latest_settings_blocking(
        &state.settings,
        &state.settings_io_lock,
        &state.settings_disk_dirty,
    );
    // Keep `instance_lock` held until process exit so a fast restart cannot race teardown.
}

fn handle_tray_menu_event(app: &AppHandle, id: &str) {
    let state = app.state::<AppState>();
    match id {
        "toggle_mini" => {
            let next_visible = !state.overlay_visible.load(Ordering::SeqCst);
            apply_overlay_visibility(app, &state, next_visible, !next_visible);
        }
        "quick_chat" => {
            apply_overlay_visibility(app, &state, true, false);
            let _ = app.emit_to(
                "main",
                "whale://tray-action",
                TrayActionPayload {
                    action: "quick-chat".to_string(),
                    pet_id: None,
                    visible: None,
                },
            );
        }
        "unstash" => {
            apply_overlay_visibility(app, &state, true, false);
            let _ = app.emit_to(
                "main",
                "whale://tray-action",
                TrayActionPayload {
                    action: "unstash".to_string(),
                    pet_id: None,
                    visible: None,
                },
            );
        }
        "pure_mini" => {
            let next = state.settings.lock().ok().map(|mut s| {
                s.pure_mini_mode = !s.pure_mini_mode;
                if s.pure_mini_mode {
                    s.stashed_edge = None;
                }
                if s.visibility_mode == PetVisibilityMode::Hidden {
                    s.visibility_mode = PetVisibilityMode::Always;
                }
                state.settings_disk_dirty.store(true, Ordering::Release);
                s.clone()
            });
            if let Some(s) = next {
                spawn_persist_latest_settings(&state);
                let _ = app.emit("whale://settings-updated", s);
            }
            apply_overlay_visibility(app, &state, true, false);
            rebuild_tray_menu(app);
        }
        "open_dsh" => {
            state.bridge.open_dsh(None, Some(state.parent_pid));
        }
        "open_settings" => {
            let app_clone = app.clone();
            std::thread::spawn(move || {
                let _ = open_or_focus_settings_window(&app_clone);
            });
        }
        "quit" => {
            perform_shutdown(app);
            app.exit(0);
        }
        other if other.starts_with("pet:") => {
            let pet_id = other.strip_prefix("pet:").unwrap_or(other).to_string();
            let exists = state
                .pets
                .lock()
                .map(|pets| pets.iter().any(|p| p.id == pet_id))
                .unwrap_or(false);
            if !exists {
                return;
            }
            let next = state.settings.lock().ok().map(|mut s| {
                s.pure_mini_mode = false;
                s.selected_pet_id = pet_id.clone();
                if s.visibility_mode == PetVisibilityMode::Hidden {
                    s.visibility_mode = PetVisibilityMode::Always;
                }
                state.settings_disk_dirty.store(true, Ordering::Release);
                s.clone()
            });
            if let Some(s) = next {
                spawn_persist_latest_settings(&state);
                let _ = app.emit("whale://settings-updated", s);
            }
            apply_overlay_visibility(app, &state, true, false);
            rebuild_tray_menu(app);
            let _ = app.emit_to(
                "main",
                "whale://transient-animation",
                TransientAnimationPayload {
                    state: "waving".to_string(),
                    duration_ms: 1400,
                },
            );
        }
        _ => {}
    }
}

fn read_cursor_for_drag(app: &AppHandle) -> Option<(f64, f64)> {
    #[cfg(windows)]
    {
        platform::cursor_position_physical()
            .map(|(x, y)| (x as f64, y as f64))
            .or_else(|| app.cursor_position().ok().map(|p| (p.x, p.y)))
    }
    #[cfg(not(windows))]
    {
        app.cursor_position().ok().map(|p| (p.x, p.y))
    }
}

// MARK: - 27 Tauri IPC Commands

#[tauri::command]
fn get_bootstrap_state(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> BootstrapPayload {
    let settings = state
        .settings
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let pets = state.pets.lock().map(|g| g.clone()).unwrap_or_default();
    let snapshot = state.bridge.snapshot();
    let monitors = collect_monitors_payload(&app, state.platform_info.is_pure_wayland);
    let power_state = state.bridge.power_state();
    let is_visible = state.overlay_visible.load(Ordering::SeqCst);
    let capabilities = CapabilitiesPayload {
        is_wayland: state.platform_info.is_pure_wayland,
        global_cursor: !state.platform_info.is_pure_wayland,
        absolute_position: !state.platform_info.is_pure_wayland,
        platform: state.platform_info.os.clone(),
    };

    // Only the "main" overlay window consumes the first-run welcome card trigger.
    let welcome_just_shown = if window.label() == "main" {
        state.welcome_just_shown.swap(false, Ordering::SeqCst)
    } else {
        false
    };

    let shortcut_label = if state.hotkey_registered.load(Ordering::SeqCst) {
        state.platform_info.hotkey_label.clone()
    } else {
        String::new()
    };

    BootstrapPayload {
        settings,
        pets,
        capabilities,
        shortcut_label,
        is_visible,
        bridge_port: state.bridge.bridge_port(),
        snapshot,
        monitors,
        power_state,
        welcome_just_shown,
    }
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    mut settings: PetSettings,
    persist: Option<bool>,
) -> Result<PetSettings, String> {
    settings.normalize();
    let should_persist = persist.unwrap_or(true);

    let (changed, was_dirty, prev_visibility, rebuild_tray) =
        if let Ok(mut guard) = state.settings.lock() {
            let changed = *guard != settings;
            let prev_vis = guard.visibility_mode;
            let needs_rebuild = guard.selected_pet_id != settings.selected_pet_id
                || guard.pure_mini_mode != settings.pure_mini_mode
                || guard.stashed_edge != settings.stashed_edge
                || prev_vis != settings.visibility_mode;
            *guard = settings.clone();
            if changed {
                state.settings_disk_dirty.store(true, Ordering::Release);
            }
            let dirty = state.settings_disk_dirty.load(Ordering::Acquire);
            (changed, dirty, prev_vis, needs_rebuild)
        } else {
            state.settings_disk_dirty.store(true, Ordering::Release);
            (true, true, settings.visibility_mode, false)
        };

    if should_persist && (changed || was_dirty) {
        let settings_arc = Arc::clone(&state.settings);
        let io_lock = Arc::clone(&state.settings_io_lock);
        let disk_dirty = Arc::clone(&state.settings_disk_dirty);
        tauri::async_runtime::spawn_blocking(move || {
            persist_latest_settings_blocking(&settings_arc, &io_lock, &disk_dirty)
        })
        .await
        .map_err(|e| format!("保存设置任务失败: {}", e))??;
    }

    if settings.visibility_mode != prev_visibility {
        match settings.visibility_mode {
            PetVisibilityMode::Hidden => {
                apply_overlay_visibility(&app, &state, false, false);
            }
            PetVisibilityMode::Always => {
                apply_overlay_visibility(&app, &state, true, false);
            }
            PetVisibilityMode::OnDemand => {
                sync_bridge_power_for_visibility(
                    &state,
                    state.overlay_visible.load(Ordering::SeqCst),
                    PetVisibilityMode::OnDemand,
                );
                rebuild_tray_menu(&app);
            }
        }
    } else if rebuild_tray {
        rebuild_tray_menu(&app);
    }

    if changed {
        let _ = app.emit("whale://settings-updated", settings.clone());
    }
    Ok(settings)
}

#[tauri::command]
fn get_pets(state: State<'_, AppState>) -> Vec<PetDescriptor> {
    state.pets.lock().map(|g| g.clone()).unwrap_or_default()
}

#[tauri::command]
async fn read_pet_sprite(
    app: AppHandle,
    state: State<'_, AppState>,
    pet_id: String,
) -> Result<Response, String> {
    let pet = state
        .pets
        .lock()
        .map_err(|_| "宠物列表锁异常".to_string())?
        .iter()
        .find(|p| p.id == pet_id)
        .cloned()
        .ok_or_else(|| "找不到指定的皮肤".to_string())?;

    if pet.is_built_in {
        let resolver = app.asset_resolver();
        let asset = resolver
            .get(pet.spritesheet_file_path.clone())
            .or_else(|| resolver.get(format!("/{}", pet.spritesheet_file_path)))
            .ok_or_else(|| format!("内置图集资源不存在: {}", pet.spritesheet_file_path))?;
        return Ok(Response::new(asset.bytes().to_vec()));
    }

    let bytes = tauri::async_runtime::spawn_blocking(move || sprites::read_custom_pet_bytes(&pet))
        .await
        .map_err(|e| format!("读取精灵图任务失败: {}", e))??;
    Ok(Response::new(bytes))
}

#[tauri::command]
async fn import_custom_pet_dialog(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    pick_directory: bool,
) -> Result<Option<PetDescriptor>, String> {
    let _guard = state.tracker.begin_dialog_guard();
    let (tx, mut rx) = tauri::async_runtime::channel(1);

    if pick_directory {
        app.dialog()
            .file()
            .set_parent(&window)
            .set_title("选择自定义小鲸娘图集文件夹")
            .pick_folder(move |path| {
                let _ = tx.try_send(path);
            });
    } else {
        app.dialog()
            .file()
            .set_parent(&window)
            .set_title("选择自定义小鲸娘精灵图 (PNG / WebP)")
            .add_filter("Spritesheet", &["png", "webp"])
            .pick_file(move |path| {
                let _ = tx.try_send(path);
            });
    }

    let Some(file_path) = rx.recv().await.flatten() else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|_| "所选路径无效".to_string())?;

    let pets_io_lock = Arc::clone(&state.pets_io_lock);
    let (canonical_imported, all_pets) = tauri::async_runtime::spawn_blocking(move || {
        let _io = pets_io_lock
            .lock()
            .map_err(|_| "自定义皮肤操作锁异常".to_string())?;
        let imported = sprites::import_custom_pet(&path)?;
        let all_pets = sprites::load_all_pets();
        let canonical = all_pets
            .iter()
            .find(|p| {
                !p.is_built_in
                    && ((imported.folder_name.is_some() && p.folder_name == imported.folder_name)
                        || p.spritesheet_file_path == imported.spritesheet_file_path)
            })
            .cloned()
            .unwrap_or(imported);
        Ok::<(PetDescriptor, Vec<PetDescriptor>), String>((canonical, all_pets))
    })
    .await
    .map_err(|e| format!("导入自定义皮肤任务失败: {}", e))??;

    if let Ok(mut g) = state.pets.lock() {
        *g = all_pets.clone();
    }
    let _ = app.emit("whale://pets-updated", all_pets);
    rebuild_tray_menu(&app);
    Ok(Some(canonical_imported))
}

#[tauri::command]
async fn delete_custom_pet(
    app: AppHandle,
    state: State<'_, AppState>,
    pet_id: String,
) -> Result<Vec<PetDescriptor>, String> {
    let pet = state
        .pets
        .lock()
        .map_err(|_| "宠物列表锁异常".to_string())?
        .iter()
        .find(|p| p.id == pet_id)
        .cloned()
        .ok_or_else(|| "找不到指定的自定义皮肤".to_string())?;

    let pets_io_lock = Arc::clone(&state.pets_io_lock);
    let all_pets = tauri::async_runtime::spawn_blocking(move || {
        let _io = pets_io_lock
            .lock()
            .map_err(|_| "自定义皮肤操作锁异常".to_string())?;
        sprites::delete_custom_pet(&pet)?;
        Ok::<Vec<PetDescriptor>, String>(sprites::load_all_pets())
    })
    .await
    .map_err(|e| format!("删除自定义皮肤任务失败: {}", e))??;

    if let Ok(mut g) = state.pets.lock() {
        *g = all_pets.clone();
    }

    let fallback_settings = state.settings.lock().ok().and_then(|mut s| {
        if s.selected_pet_id == pet_id {
            s.selected_pet_id = "whale-chan".to_string();
            state.settings_disk_dirty.store(true, Ordering::Release);
            Some(s.clone())
        } else {
            None
        }
    });
    if let Some(s) = fallback_settings {
        let settings_arc = Arc::clone(&state.settings);
        let io_lock = Arc::clone(&state.settings_io_lock);
        let disk_dirty = Arc::clone(&state.settings_disk_dirty);
        let _ = tauri::async_runtime::spawn_blocking(move || {
            persist_latest_settings_blocking(&settings_arc, &io_lock, &disk_dirty)
        })
        .await;
        let _ = app.emit("whale://settings-updated", s);
    }

    let _ = app.emit("whale://pets-updated", all_pets.clone());
    rebuild_tray_menu(&app);
    Ok(all_pets)
}

#[tauri::command]
async fn open_custom_pets_dir() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| platform::open_folder(&PetSettings::custom_pets_dir()))
        .await
        .map_err(|e| format!("打开自定义皮肤目录任务失败: {}", e))?
}

#[tauri::command]
fn refresh_bridge_state(state: State<'_, AppState>) -> Result<(), String> {
    state.bridge.request_refresh();
    Ok(())
}

#[tauri::command]
async fn send_quick_chat(
    state: State<'_, AppState>,
    prompt: String,
    attachments: Vec<String>,
) -> Result<models::QuickChatResult, String> {
    let bridge = Arc::clone(&state.bridge);
    tauri::async_runtime::spawn_blocking(move || bridge.send_quick_chat(prompt, attachments))
        .await
        .map_err(|e| format!("发送快捷对话失败: {}", e))
}

#[tauri::command]
fn resolve_approval(state: State<'_, AppState>, id: String, decision: String) -> Result<(), String> {
    state.bridge.resolve_approval(&id, &decision);
    Ok(())
}

#[tauri::command]
fn open_dsh(state: State<'_, AppState>, conversation_id: Option<String>) -> Result<(), String> {
    state.bridge.open_dsh(conversation_id, Some(state.parent_pid));
    Ok(())
}

#[tauri::command]
fn toggle_mute_session(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    state.bridge.toggle_mute_session(&session_id);
    Ok(())
}

#[tauri::command]
async fn dismiss_welcome_card(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.bridge.dismiss_welcome_card();
    let updated = state.settings.lock().ok().and_then(|mut s| {
        if !s.has_seen_welcome {
            s.has_seen_welcome = true;
            state.settings_disk_dirty.store(true, Ordering::Release);
            Some(s.clone())
        } else {
            None
        }
    });
    if let Some(s) = updated {
        let settings_arc = Arc::clone(&state.settings);
        let io_lock = Arc::clone(&state.settings_io_lock);
        let disk_dirty = Arc::clone(&state.settings_disk_dirty);
        let _ = tauri::async_runtime::spawn_blocking(move || {
            persist_latest_settings_blocking(&settings_arc, &io_lock, &disk_dirty)
        })
        .await;
        let _ = app.emit("whale://settings-updated", s);
    }
    Ok(())
}

#[tauri::command]
fn simulate_state(
    state: State<'_, AppState>,
    status: String,
    title: String,
    subtitle: String,
) -> Result<(), String> {
    state.bridge.simulate_state(&status, title, subtitle);
    Ok(())
}

#[tauri::command]
fn simulate_approval(state: State<'_, AppState>) -> Result<(), String> {
    state.bridge.simulate_approval();
    Ok(())
}

#[tauri::command]
fn trigger_transient_animation(
    app: AppHandle,
    state: String,
    duration_ms: u64,
) -> Result<(), String> {
    app.emit_to(
        "main",
        "whale://transient-animation",
        TransientAnimationPayload {
            state,
            duration_ms,
        },
    )
    .map_err(|e| format!("无法触发动画事件: {}", e))
}

#[tauri::command]
async fn pick_attachment_files(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let _guard = state.tracker.begin_dialog_guard();
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    app.dialog()
        .file()
        .set_parent(&window)
        .set_title("选择要附加的文件")
        .pick_files(move |picked| {
            let _ = tx.try_send(picked);
        });

    let picked = rx.recv().await.flatten();
    let paths = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|fp| fp.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    Ok(paths)
}

#[tauri::command]
async fn capture_appshot(state: State<'_, AppState>) -> Result<Option<String>, String> {
    let _guard = state.tracker.begin_dialog_guard();
    tauri::async_runtime::spawn_blocking(platform::capture_appshot)
        .await
        .map_err(|e| format!("区域截图任务异常: {}", e))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn update_interactive_rects(
    state: State<'_, AppState>,
    mut rects: Vec<InteractiveRect>,
    needs_outside_click: bool,
    is_stashed: bool,
    gaze_enabled: bool,
    auto_hide_pill: bool,
    mascot_center_local: [f64; 2],
    mascot_width_px: f64,
) {
    rects.truncate(64);
    state.tracker.update_interactive(
        rects,
        needs_outside_click,
        is_stashed,
        gaze_enabled,
        auto_hide_pill,
        mascot_center_local,
        mascot_width_px,
    );
}

#[tauri::command]
fn set_overlay_visible(
    app: AppHandle,
    state: State<'_, AppState>,
    visible: bool,
    persist_hidden_mode: bool,
) -> Result<(), String> {
    state.frontend_revealed.store(true, Ordering::SeqCst);
    apply_overlay_visibility(&app, &state, visible, persist_hidden_mode);
    Ok(())
}

#[tauri::command]
async fn open_settings_window(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_or_focus_settings_window(&app))
        .await
        .map_err(|e| format!("无法打开设置窗口: {}", e))?
}

#[tauri::command]
fn set_drag_active(
    app: AppHandle,
    state: State<'_, AppState>,
    active: bool,
) -> Result<DragStateSnapshot, String> {
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let (cursor_x, cursor_y) = read_cursor_for_drag(&app).unwrap_or((0.0, 0.0));
    let win_pos = main_win
        .outer_position()
        .unwrap_or_else(|_| PhysicalPosition::new(0, 0));
    let scale = main_win.scale_factor().unwrap_or(1.0);

    let grab_local = if active && scale.is_finite() && scale > 0.0 {
        Some((
            (cursor_x - win_pos.x as f64) / scale,
            (cursor_y - win_pos.y as f64) / scale,
        ))
    } else {
        None
    };

    state
        .tracker
        .update_window_geometry(win_pos.x, win_pos.y, scale);
    state
        .tracker
        .set_drag_active_with_app(active, &app, grab_local);

    Ok(DragStateSnapshot {
        active,
        cursor_x,
        cursor_y,
        win_x: win_pos.x,
        win_y: win_pos.y,
        scale_factor: scale,
    })
}

fn sanitize_scale_factor(raw: f64, fallback: f64) -> f64 {
    if raw.is_finite() && raw > 0.0 {
        raw
    } else if fallback.is_finite() && fallback > 0.0 {
        fallback
    } else {
        1.0
    }
}

#[derive(Debug, Clone, Copy)]
struct MonitorRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scale_factor: f64,
}

#[allow(clippy::too_many_arguments)]
fn rect_intersection_area(
    ax: f64,
    ay: f64,
    aw: f64,
    ah: f64,
    bx: f64,
    by: f64,
    bw: f64,
    bh: f64,
) -> f64 {
    let ix = (ax + aw).min(bx + bw) - ax.max(bx);
    let iy = (ay + ah).min(by + bh) - ay.max(by);
    if ix > 0.0 && iy > 0.0 {
        ix * iy
    } else {
        0.0
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_drag_target_for_monitors(
    cursor_x: f64,
    cursor_y: f64,
    start_win_x: f64,
    start_win_y: f64,
    dx: f64,
    dy: f64,
    grab_local: Option<(f64, f64)>,
    win_scale: f64,
    monitors: &[MonitorRect],
) -> (f64, f64, f64) {
    let safe_win_scale = sanitize_scale_factor(win_scale, 1.0);
    let cursor_mon = monitors.iter().find(|m| {
        cursor_x >= m.x
            && cursor_x < m.x + m.width
            && cursor_y >= m.y
            && cursor_y < m.y + m.height
    });
    let target_scale = cursor_mon
        .map(|m| sanitize_scale_factor(m.scale_factor, safe_win_scale))
        .unwrap_or(safe_win_scale);

    // Preserve logical grab point across mixed-DPI monitor transitions.
    let (mut target_x, mut target_y) = if let Some((grab_lx, grab_ly)) = grab_local {
        (
            cursor_x - grab_lx * target_scale,
            cursor_y - grab_ly * target_scale,
        )
    } else {
        (start_win_x + dx, start_win_y + dy)
    };

    let Some(m) = cursor_mon else {
        return (target_x, target_y, target_scale);
    };

    let crossing_dpi = (target_scale - safe_win_scale).abs() > 0.01;
    let has_other_dpi = monitors.iter().any(|other| {
        let os = sanitize_scale_factor(other.scale_factor, target_scale);
        (os - target_scale).abs() > 0.01
    });
    if !crossing_dpi && !has_other_dpi {
        return (target_x, target_y, target_scale);
    }

    let m_left = m.x;
    let m_right = m.x + m.width;
    let m_top = m.y;
    let m_bottom = m.y + m.height;
    let cur_w = CANVAS_WIDTH * safe_win_scale;
    let cur_h = CANVAS_HEIGHT * safe_win_scale;
    let target_w = CANVAS_WIDTH * target_scale;
    let target_h = CANVAS_HEIGHT * target_scale;
    let min_half_w = (cur_w * 0.5).min(target_w * 0.5);
    let max_half_w = (cur_w * 0.5).max(target_w * 0.5);
    let min_half_h = (cur_h * 0.5).min(target_h * 0.5);
    let max_half_h = (cur_h * 0.5).max(target_h * 0.5);
    let max_w = cur_w.max(target_w);
    let max_h = cur_h.max(target_h);

    let mut clamp_left = crossing_dpi;
    let mut clamp_right = crossing_dpi;
    let mut clamp_top = crossing_dpi;
    let mut clamp_bottom = crossing_dpi;

    for other in monitors {
        let other_scale = sanitize_scale_factor(other.scale_factor, target_scale);
        if (other_scale - target_scale).abs() <= 0.01 {
            continue;
        }
        let seam_tol = 8.0 * target_scale.max(other_scale).max(1.0);
        let o_left = other.x;
        let o_right = other.x + other.width;
        let o_top = other.y;
        let o_bottom = other.y + other.height;

        let y_overlaps = target_y < o_bottom + seam_tol && target_y + max_h > o_top - seam_tol;
        let x_overlaps = target_x < o_right + seam_tol && target_x + max_w > o_left - seam_tol;

        if o_left < m_left && (o_right - m_left).abs() <= seam_tol && y_overlaps {
            clamp_left = true;
        }
        if o_right > m_right && (o_left - m_right).abs() <= seam_tol && y_overlaps {
            clamp_right = true;
        }
        if o_top < m_top && (o_bottom - m_top).abs() <= seam_tol && x_overlaps {
            clamp_top = true;
        }
        if o_bottom > m_bottom && (o_top - m_bottom).abs() <= seam_tol && x_overlaps {
            clamp_bottom = true;
        }
    }

    // Keep both current-DPI and target-DPI window centers across mixed-DPI seams on the
    // cursor's monitor so Windows WM_DPICHANGED cannot ping-pong between scale factors.
    let min_x = m_left + 1.0 - min_half_w;
    let max_x = m_right - 1.0 - max_half_w;
    if clamp_left && clamp_right {
        if min_x <= max_x {
            target_x = target_x.clamp(min_x, max_x);
        } else {
            target_x = m_left + m.width * 0.5 - target_w * 0.5;
        }
    } else if clamp_left {
        target_x = target_x.max(min_x);
    } else if clamp_right {
        target_x = target_x.min(max_x);
    }

    let min_y = m_top + 1.0 - min_half_h;
    let max_y = m_bottom - 1.0 - max_half_h;
    if clamp_top && clamp_bottom {
        if min_y <= max_y {
            target_y = target_y.clamp(min_y, max_y);
        } else {
            target_y = m_top + m.height * 0.5 - target_h * 0.5;
        }
    } else if clamp_top {
        target_y = target_y.max(min_y);
    } else if clamp_bottom {
        target_y = target_y.min(max_y);
    }

    if clamp_left || clamp_right || clamp_top || clamp_bottom {
        for &(w, h) in &[(cur_w, cur_h), (target_w, target_h)] {
            let area_on_m = rect_intersection_area(
                target_x, target_y, w, h, m_left, m_top, m.width, m.height,
            );
            let mut max_other_area = 0.0_f64;
            for other in monitors {
                let other_scale = sanitize_scale_factor(other.scale_factor, target_scale);
                if (other_scale - target_scale).abs() <= 0.01 {
                    continue;
                }
                let area = rect_intersection_area(
                    target_x,
                    target_y,
                    w,
                    h,
                    other.x,
                    other.y,
                    other.width,
                    other.height,
                );
                if area > max_other_area {
                    max_other_area = area;
                }
            }
            if max_other_area >= area_on_m && max_other_area > 0.0 {
                let full_in_min_x = m_left + 1.0;
                let full_in_max_x = m_right - 1.0 - w;
                if clamp_left && !clamp_right {
                    target_x = target_x.max(full_in_min_x.min(m_right - 1.0 - w * 0.5));
                } else if clamp_right && !clamp_left {
                    target_x = target_x.min(full_in_max_x.max(m_left + 1.0 - w * 0.5));
                } else if clamp_left && clamp_right && full_in_min_x <= full_in_max_x {
                    target_x = target_x.clamp(full_in_min_x, full_in_max_x);
                }

                let full_in_min_y = m_top + 1.0;
                let full_in_max_y = m_bottom - 1.0 - h;
                if clamp_top && !clamp_bottom {
                    target_y = target_y.max(full_in_min_y.min(m_bottom - 1.0 - h * 0.5));
                } else if clamp_bottom && !clamp_top {
                    target_y = target_y.min(full_in_max_y.max(m_top + 1.0 - h * 0.5));
                } else if clamp_top && clamp_bottom && full_in_min_y <= full_in_max_y {
                    target_y = target_y.clamp(full_in_min_y, full_in_max_y);
                }
            }
        }
    }

    (target_x, target_y, target_scale)
}

#[tauri::command]
fn step_drag_from_cursor(
    app: AppHandle,
    state: State<'_, AppState>,
    start_cursor_x: f64,
    start_cursor_y: f64,
    start_win_x: f64,
    start_win_y: f64,
) -> Result<DragStepResult, String> {
    if !start_cursor_x.is_finite()
        || !start_cursor_y.is_finite()
        || !start_win_x.is_finite()
        || !start_win_y.is_finite()
        || start_cursor_x.abs() > MAX_WINDOW_COORD
        || start_cursor_y.abs() > MAX_WINDOW_COORD
        || start_win_x.abs() > MAX_WINDOW_COORD
        || start_win_y.abs() > MAX_WINDOW_COORD
    {
        return Err("拖拽坐标参数非法".to_string());
    }
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let (cursor_x, cursor_y) =
        read_cursor_for_drag(&app).ok_or_else(|| "无法获取鼠标位置".to_string())?;
    let dx = cursor_x - start_cursor_x;
    let dy = cursor_y - start_cursor_y;

    let win_scale = sanitize_scale_factor(main_win.scale_factor().unwrap_or(1.0), 1.0);
    let monitors: Vec<MonitorRect> = main_win
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let pos = m.position();
            let size = m.size();
            MonitorRect {
                x: pos.x as f64,
                y: pos.y as f64,
                width: size.width as f64,
                height: size.height as f64,
                scale_factor: m.scale_factor(),
            }
        })
        .collect();

    let (raw_target_x, raw_target_y, target_scale) = compute_drag_target_for_monitors(
        cursor_x,
        cursor_y,
        start_win_x,
        start_win_y,
        dx,
        dy,
        state.tracker.drag_grab_local(),
        win_scale,
        &monitors,
    );

    let target_x = raw_target_x
        .clamp(-MAX_WINDOW_COORD, MAX_WINDOW_COORD)
        .round() as i32;
    let target_y = raw_target_y
        .clamp(-MAX_WINDOW_COORD, MAX_WINDOW_COORD)
        .round() as i32;

    let current = main_win
        .outer_position()
        .unwrap_or_else(|_| PhysicalPosition::new(target_x, target_y));
    let moved = current.x != target_x || current.y != target_y;
    if moved {
        let _ = main_win.set_position(PhysicalPosition::new(target_x, target_y));
    }

    let actual_pos = main_win
        .outer_position()
        .unwrap_or_else(|_| PhysicalPosition::new(target_x, target_y));
    let actual_scale = sanitize_scale_factor(
        main_win.scale_factor().unwrap_or(target_scale),
        target_scale,
    );
    state
        .tracker
        .update_window_geometry(actual_pos.x, actual_pos.y, actual_scale);

    Ok(DragStepResult {
        moved: moved || actual_pos.x != current.x || actual_pos.y != current.y,
        cursor_x,
        cursor_y,
        win_x: actual_pos.x,
        win_y: actual_pos.y,
        dx,
        dy,
        scale_factor: actual_scale,
    })
}

#[tauri::command]
fn set_window_position(
    app: AppHandle,
    state: State<'_, AppState>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    if !x.is_finite()
        || !y.is_finite()
        || x.abs() > MAX_WINDOW_COORD
        || y.abs() > MAX_WINDOW_COORD
    {
        return Err("窗口坐标非法".to_string());
    }
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let ix = x.round() as i32;
    let iy = y.round() as i32;
    main_win
        .set_position(PhysicalPosition::new(ix, iy))
        .map_err(|e| format!("移动窗口失败: {}", e))?;
    let actual_pos = main_win
        .outer_position()
        .unwrap_or_else(|_| PhysicalPosition::new(ix, iy));
    let scale = sanitize_scale_factor(main_win.scale_factor().unwrap_or(1.0), 1.0);
    state
        .tracker
        .update_window_geometry(actual_pos.x, actual_pos.y, scale);
    Ok(())
}

#[tauri::command]
fn get_monitors_info(app: AppHandle, state: State<'_, AppState>) -> Result<MonitorsPayload, String> {
    Ok(collect_monitors_payload(
        &app,
        state.platform_info.is_pure_wayland,
    ))
}

#[tauri::command]
fn focus_main_window(
    app: AppHandle,
    state: State<'_, AppState>,
    focus: bool,
) -> Result<(), String> {
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    if focus {
        let fg = platform::get_foreground_window();
        #[cfg(windows)]
        {
            if let Ok(hwnd) = main_win.hwnd() {
                let main_raw = hwnd.0 as isize;
                if fg != 0 && fg != main_raw {
                    state.prev_foreground_hwnd.store(fg, Ordering::SeqCst);
                }
                platform::configure_overlay_window_styles(
                    hwnd.0 as *mut core::ffi::c_void,
                    false,
                );
            }
        }
        #[cfg(not(windows))]
        {
            if fg != 0 {
                state.prev_foreground_hwnd.store(fg, Ordering::SeqCst);
            }
        }
        let _ = main_win.set_focus();
    } else {
        #[cfg(windows)]
        if let Ok(hwnd) = main_win.hwnd() {
            platform::configure_overlay_window_styles(hwnd.0 as *mut core::ffi::c_void, true);
        }
        let prev = state.prev_foreground_hwnd.swap(0, Ordering::SeqCst);
        if prev != 0 {
            platform::restore_foreground_window(prev);
        }
    }
    Ok(())
}

#[tauri::command]
fn start_native_drag_fallback(app: AppHandle) -> Result<(), String> {
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    main_win
        .start_dragging()
        .map_err(|e| format!("无法启动原生拖拽: {}", e))
}

// MARK: - App Entry

fn install_panic_hook() {
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
            *s
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.as_str()
        } else {
            "<non-string panic payload>"
        };
        let location = info
            .location()
            .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        models::append_desktop_log(&format!("PANIC at {}: {}", location, payload));
        prev_hook(info);
    }));
}

pub fn run(config: RuntimeConfig) {
    install_panic_hook();
    models::append_desktop_log(&format!(
        "run start (bridge_port={}, push_port={}, parent_pid={})",
        config.bridge_port, config.push_port, config.parent_pid
    ));

    let Some(lock) = platform::SingleInstanceLock::acquire("whale.lock") else {
        eprintln!("[WhalePet] Another WhalePet instance is already running; exiting.");
        return;
    };

    let platform_info = platform::detect_platform_info();
    let mut settings = PetSettings::load();
    let initial_visible = settings.visibility_mode == PetVisibilityMode::Always;
    let pets = sprites::load_all_pets();
    let bridge = BridgeService::new(&config);
    let tracker = CursorTracker::new(platform_info.is_pure_wayland);
    // Keep tracker parked until the overlay is actually revealed on the main thread.
    tracker.set_overlay_visible(false);

    let mut welcome_just_shown = false;
    if settings.show_welcome_on_first_run && !settings.has_seen_welcome {
        let pet_name = pets
            .iter()
            .find(|p| p.id == settings.selected_pet_id)
            .or_else(|| pets.first())
            .map(|p| p.display_name.as_str())
            .unwrap_or("深海小鲸娘");
        bridge.inject_welcome_card(pet_name);
        settings.has_seen_welcome = true;
        let _ = settings.save();
        welcome_just_shown = true;
    }

    let initial_persisted = settings.clone();
    let parent_pid = config.parent_pid;

    let app_state = AppState {
        settings: Arc::new(Mutex::new(settings)),
        settings_io_lock: Arc::new(Mutex::new(Some(initial_persisted))),
        settings_disk_dirty: Arc::new(AtomicBool::new(false)),
        pets: Arc::new(Mutex::new(pets)),
        pets_io_lock: Arc::new(Mutex::new(())),
        settings_window_lock: Arc::new(Mutex::new(())),
        tray_rebuild_pending: Arc::new(AtomicBool::new(false)),
        hotkey_registered: Arc::new(AtomicBool::new(false)),
        prev_foreground_hwnd: Arc::new(AtomicIsize::new(0)),
        parent_pid,
        bridge: Arc::clone(&bridge),
        tracker: Arc::clone(&tracker),
        overlay_visible: Arc::new(AtomicBool::new(initial_visible)),
        frontend_revealed: Arc::new(AtomicBool::new(false)),
        welcome_just_shown: AtomicBool::new(welcome_just_shown),
        shutdown_done: Arc::new(AtomicBool::new(false)),
        platform_info: platform_info.clone(),
        instance_lock: lock,
    };

    let builder = tauri::Builder::default()
        .manage(app_state)
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, triggered, event| {
                    if event.state == ShortcutState::Pressed
                        && triggered.matches(Modifiers::ALT | Modifiers::SHIFT, Code::Space)
                    {
                        let state = app.state::<AppState>();
                        if !state.overlay_visible.load(Ordering::SeqCst) {
                            apply_overlay_visibility(app, &state, true, false);
                        }
                        // Do not unconditionally call set_focus(); frontend openQuickChat()
                        // requests focus when opening and restores previous foreground when closing.
                        let _ = app.emit_to(
                            "main",
                            "whale://hotkey",
                            HotkeyPayload {
                                action: "quick-chat".to_string(),
                                shortcut: state.platform_info.hotkey_label.clone(),
                            },
                        );
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_bootstrap_state,
            save_settings,
            get_pets,
            read_pet_sprite,
            import_custom_pet_dialog,
            delete_custom_pet,
            open_custom_pets_dir,
            refresh_bridge_state,
            send_quick_chat,
            resolve_approval,
            open_dsh,
            toggle_mute_session,
            dismiss_welcome_card,
            simulate_state,
            simulate_approval,
            trigger_transient_animation,
            pick_attachment_files,
            capture_appshot,
            update_interactive_rects,
            set_overlay_visible,
            open_settings_window,
            set_drag_active,
            step_drag_from_cursor,
            set_window_position,
            get_monitors_info,
            focus_main_window,
            start_native_drag_fallback,
        ])
        .setup(move |app| {
            let app_handle = app.handle().clone();

            // Wire bridge emitters & power-state transitions to Tauri events.
            let bridge_emit_app = app_handle.clone();
            let wave_emit_app = app_handle.clone();
            let power_emit_app = app_handle.clone();
            let power_tracker = Arc::clone(&app.state::<AppState>().tracker);
            let bridge_ref = Arc::clone(&app.state::<AppState>().bridge);
            bridge_ref.set_callbacks(
                Arc::new(move |payload| {
                    let _ = bridge_emit_app.emit("whale://bridge-state", payload);
                }),
                Arc::new(move |anim_state, duration_ms| {
                    let _ = wave_emit_app.emit_to(
                        "main",
                        "whale://transient-animation",
                        TransientAnimationPayload {
                            state: anim_state,
                            duration_ms,
                        },
                    );
                }),
            );
            bridge_ref.set_on_power_state_changed(Arc::new(move |paused, low_power_mode| {
                power_tracker.set_power_paused(paused);
                let _ = power_emit_app.emit_to(
                    "main",
                    "whale://power-state",
                    PowerStatePayload {
                        paused,
                        low_power_mode,
                    },
                );
            }));
            let shutdown_app = app_handle.clone();
            bridge_ref.set_shutdown_callback(Arc::new(move || {
                perform_shutdown(&shutdown_app);
                shutdown_app.exit(0);
            }));
            let initial_mode = app
                .state::<AppState>()
                .settings
                .lock()
                .map(|s| s.visibility_mode)
                .unwrap_or(PetVisibilityMode::Always);
            sync_bridge_power_for_visibility(
                &app.state::<AppState>(),
                initial_visible,
                initial_mode,
            );
            bridge_ref.start();

            // Configure main overlay window styles and event listeners.
            // Keep "main" hidden until frontend completes restoreInitialPlacement() and
            // calls set_overlay_visible(true, false) (prevents startup flash/focus steal).
            // Do NOT set_ignore_cursor_events(true) while still hidden to avoid pre-paint
            // WS_EX_LAYERED | WS_EX_TRANSPARENT DirectComposition stalls on Windows;
            // sync_ignore_cursor_on_show applies it once shown.
            if let Some(main_win) = app.get_webview_window("main") {
                #[cfg(windows)]
                if let Ok(hwnd) = main_win.hwnd() {
                    platform::configure_overlay_window_styles(
                        hwnd.0 as *mut core::ffi::c_void,
                        true,
                    );
                }

                let init_pos = main_win
                    .outer_position()
                    .unwrap_or_else(|_| PhysicalPosition::new(0, 0));
                let init_scale = main_win.scale_factor().unwrap_or(1.0);
                app.state::<AppState>()
                    .tracker
                    .update_window_geometry(init_pos.x, init_pos.y, init_scale);

                let win_app = app_handle.clone();
                let monitor_emit_state = Arc::new(Mutex::new((
                    None::<Instant>,
                    None::<String>,
                )));
                main_win.on_window_event(move |event| match event {
                    WindowEvent::Moved(pos) => {
                        let st = win_app.state::<AppState>();
                        st.tracker.update_window_position(pos.x, pos.y);
                        if !st.tracker.is_drag_active() {
                            let should_check = monitor_emit_state
                                .lock()
                                .ok()
                                .map(|guard| {
                                    guard
                                        .0
                                        .map(|t| t.elapsed() >= Duration::from_millis(250))
                                        .unwrap_or(true)
                                })
                                .unwrap_or(false);
                            if should_check {
                                let payload = collect_monitors_payload(
                                    &win_app,
                                    st.platform_info.is_pure_wayland,
                                );
                                let sig = monitors_topology_signature(&payload);
                                let changed = monitor_emit_state
                                    .lock()
                                    .ok()
                                    .map(|mut guard| {
                                        guard.0 = Some(Instant::now());
                                        let diff = guard.1.as_deref() != Some(sig.as_str());
                                        if diff {
                                            guard.1 = Some(sig);
                                        }
                                        diff
                                    })
                                    .unwrap_or(false);
                                if changed {
                                    let _ = win_app.emit_to(
                                        "main",
                                        "whale://monitors-changed",
                                        payload,
                                    );
                                }
                            }
                        }
                    }
                    WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                        let st = win_app.state::<AppState>();
                        if let Some(mw) = win_app.get_webview_window("main") {
                            if let Ok(pos) = mw.outer_position() {
                                st.tracker.update_window_geometry(pos.x, pos.y, *scale_factor);
                            } else {
                                st.tracker.update_window_scale(*scale_factor);
                            }
                        } else {
                            st.tracker.update_window_scale(*scale_factor);
                        }
                        let payload = collect_monitors_payload(
                            &win_app,
                            st.platform_info.is_pure_wayland,
                        );
                        let sig = monitors_topology_signature(&payload);
                        if let Ok(mut guard) = monitor_emit_state.lock() {
                            guard.0 = Some(Instant::now());
                            guard.1 = Some(sig);
                        }
                        let _ = win_app.emit_to("main", "whale://monitors-changed", payload);
                    }
                    WindowEvent::DragDrop(drag_event) => match drag_event {
                        DragDropEvent::Enter { paths, position } => {
                            let _ = win_app.emit_to(
                                "main",
                                "whale://file-drop",
                                FileDropPayload {
                                    phase: "enter".to_string(),
                                    paths: paths
                                        .iter()
                                        .map(|p| p.to_string_lossy().into_owned())
                                        .collect(),
                                    x: position.x,
                                    y: position.y,
                                },
                            );
                        }
                        DragDropEvent::Over { position } => {
                            let _ = win_app.emit_to(
                                "main",
                                "whale://file-drop",
                                FileDropPayload {
                                    phase: "over".to_string(),
                                    paths: Vec::new(),
                                    x: position.x,
                                    y: position.y,
                                },
                            );
                        }
                        DragDropEvent::Drop { paths, position } => {
                            let _ = win_app.emit_to(
                                "main",
                                "whale://file-drop",
                                FileDropPayload {
                                    phase: "drop".to_string(),
                                    paths: paths
                                        .iter()
                                        .map(|p| p.to_string_lossy().into_owned())
                                        .collect(),
                                    x: position.x,
                                    y: position.y,
                                },
                            );
                        }
                        DragDropEvent::Leave => {
                            let _ = win_app.emit_to(
                                "main",
                                "whale://file-drop",
                                FileDropPayload {
                                    phase: "leave".to_string(),
                                    paths: Vec::new(),
                                    x: 0.0,
                                    y: 0.0,
                                },
                            );
                        }
                        _ => {}
                    },
                    WindowEvent::Focused(false) => {
                        let st = win_app.state::<AppState>();
                        if st.tracker.needs_outside_click()
                            && !st.tracker.is_dialog_open()
                            && !st.tracker.is_in_dialog_grace()
                            && !st.tracker.is_drag_active()
                        {
                            let _ = win_app.emit_to(
                                "main",
                                "whale://outside-click",
                                serde_json::json!({}),
                            );
                        }
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let st = win_app.state::<AppState>();
                        apply_overlay_visibility(&win_app, &st, false, false);
                    }
                    _ => {}
                });
            }

            // Register global shortcut BEFORE building the tray menu so shortcut label reflects actual status.
            if platform_info.supports_global_shortcut {
                let reg_shortcut =
                    Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::Space);
                match app.global_shortcut().register(reg_shortcut) {
                    Ok(()) => {
                        app.state::<AppState>()
                            .hotkey_registered
                            .store(true, Ordering::SeqCst);
                    }
                    Err(err) => {
                        eprintln!(
                            "[WhalePet] Global shortcut Alt+Shift+Space registration failed: {}",
                            err
                        );
                    }
                }
            } else {
                eprintln!("[WhalePet] Pure Wayland session detected; global shortcut disabled.");
            }

            // Build system tray icon + dynamic menu (degrade gracefully if Explorer tray isn't ready).
            match Image::from_bytes(include_bytes!("../icons/32x32.png")) {
                Ok(tray_icon) => match build_tray_menu(&app_handle) {
                    Ok(tray_menu) => {
                        if let Err(err) = TrayIconBuilder::with_id(TRAY_ID)
                            .icon(tray_icon)
                            .tooltip("DeepSeek 小鲸娘 (dsh-whale-pet)")
                            .menu(&tray_menu)
                            .show_menu_on_left_click(true)
                            .on_menu_event(|app, event| {
                                handle_tray_menu_event(app, event.id().as_ref());
                            })
                            .build(app)
                        {
                            let msg = format!("tray failed: {}", err);
                            eprintln!("[WhalePet] {}", msg);
                            models::append_desktop_log(&msg);
                        }
                    }
                    Err(err) => {
                        let msg = format!("tray failed (menu build): {}", err);
                        eprintln!("[WhalePet] {}", msg);
                        models::append_desktop_log(&msg);
                    }
                },
                Err(err) => {
                    let msg = format!("tray failed (icon decode): {}", err);
                    eprintln!("[WhalePet] {}", msg);
                    models::append_desktop_log(&msg);
                }
            }

            // Start adaptive physical-pixel cursor tracker & click-through thread.
            let tracker_ref = Arc::clone(&app.state::<AppState>().tracker);
            tracker_ref.start(app_handle.clone());

            // Safety fallback: if frontend does not call set_overlay_visible within 2.5s
            // while initial_visible == true, force reveal on the main thread.
            if initial_visible {
                let fallback_app = app_handle.clone();
                let revealed_flag = Arc::clone(&app.state::<AppState>().frontend_revealed);
                let shutdown_flag = Arc::clone(&app.state::<AppState>().shutdown_done);
                let visible_flag = Arc::clone(&app.state::<AppState>().overlay_visible);
                let _ = std::thread::Builder::new()
                    .name("whale-reveal-fallback".to_string())
                    .spawn(move || {
                        std::thread::sleep(Duration::from_millis(2500));
                        if !revealed_flag.load(Ordering::SeqCst)
                            && !shutdown_flag.load(Ordering::SeqCst)
                            && visible_flag.load(Ordering::SeqCst)
                        {
                            let st = fallback_app.state::<AppState>();
                            let still_always = st
                                .settings
                                .lock()
                                .map(|s| s.visibility_mode == PetVisibilityMode::Always)
                                .unwrap_or(false);
                            if still_always {
                                models::append_desktop_log(
                                    "frontend did not call set_overlay_visible within 2.5s; forcing reveal",
                                );
                                apply_overlay_visibility(&fallback_app, &st, true, false);
                            }
                        }
                    });
            }

            // Start parent host watchdog (exits automatically if DSH host terminates).
            let watchdog_app = app_handle.clone();
            platform::spawn_parent_watchdog(parent_pid, move || {
                perform_shutdown(&watchdog_app);
                watchdog_app.exit(0);
            });

            models::append_desktop_log("setup ok");
            Ok(())
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building WhalePet Tauri application");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            perform_shutdown(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persist_latest_settings_re_flushes_mutation_made_during_write() {
        let s1 = PetSettings {
            mascot_width_px: 140.0,
            ..PetSettings::default()
        };
        let mut s2 = s1.clone();
        s2.mascot_width_px = 180.0;

        let settings = Arc::new(Mutex::new(s1));
        let io_lock = Arc::new(Mutex::new(None));
        let disk_dirty = Arc::new(AtomicBool::new(true));

        let mut saved_widths = Vec::new();
        let mut injected = false;
        let settings_for_hook = Arc::clone(&settings);
        let dirty_for_hook = Arc::clone(&disk_dirty);

        persist_latest_settings_with(&settings, &io_lock, &disk_dirty, |latest| {
            saved_widths.push(latest.mascot_width_px);
            if !injected {
                injected = true;
                let mut g = settings_for_hook.lock().unwrap();
                *g = s2.clone();
                dirty_for_hook.store(true, Ordering::Release);
            }
            Ok(())
        })
        .unwrap();

        assert_eq!(saved_widths, vec![140.0, 180.0]);
        assert!(!disk_dirty.load(Ordering::Acquire));
        assert_eq!(io_lock.lock().unwrap().as_ref(), Some(&s2));
    }

    #[test]
    fn persist_latest_settings_keeps_dirty_true_if_bounded_loop_exhausted() {
        let s = PetSettings {
            mascot_width_px: 100.0,
            ..PetSettings::default()
        };
        let settings = Arc::new(Mutex::new(s));
        let io_lock = Arc::new(Mutex::new(None));
        let disk_dirty = Arc::new(AtomicBool::new(true));

        let mut writes = 0usize;
        let settings_for_hook = Arc::clone(&settings);
        let dirty_for_hook = Arc::clone(&disk_dirty);

        persist_latest_settings_with(&settings, &io_lock, &disk_dirty, |_| {
            writes += 1;
            let mut g = settings_for_hook.lock().unwrap();
            g.mascot_width_px += 10.0;
            dirty_for_hook.store(true, Ordering::Release);
            Ok(())
        })
        .unwrap();

        assert_eq!(writes, 4);
        assert!(disk_dirty.load(Ordering::Acquire));
    }

    #[test]
    fn mixed_dpi_drag_prevents_seam_ping_pong_and_preserves_single_monitor() {
        let mon_1x = MonitorRect {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
            scale_factor: 1.0,
        };
        let mon_2x = MonitorRect {
            x: 1920.0,
            y: 0.0,
            width: 3840.0,
            height: 2160.0,
            scale_factor: 2.0,
        };
        let mixed = [mon_1x, mon_2x];

        // Crossing 1.0 -> 2.0 with off-center grab (grab_lx = 250 > CANVAS_WIDTH/2):
        // both pre-DPI and post-DPI centers must stay on mon_2x (>= 1920).
        let (x1, _y1, s1) = compute_drag_target_for_monitors(
            1925.0,
            500.0,
            1600.0,
            100.0,
            325.0,
            400.0,
            Some((250.0, 440.0)),
            1.0,
            &mixed,
        );
        assert!((s1 - 2.0).abs() < 1e-6);
        assert!(x1 + CANVAS_WIDTH * 0.5 * 1.0 > 1920.0);
        assert!(x1 + CANVAS_WIDTH * 0.5 * 2.0 > 1920.0);

        // Next frame after WM_DPICHANGED (win_scale == 2.0): must NOT straddle back onto mon_1x.
        let (x2, _y2, s2) = compute_drag_target_for_monitors(
            1926.0,
            500.0,
            1600.0,
            100.0,
            326.0,
            400.0,
            Some((250.0, 440.0)),
            2.0,
            &mixed,
        );
        assert!((s2 - 2.0).abs() < 1e-6);
        assert!(x2 + CANVAS_WIDTH * 0.5 * 2.0 > 1920.0);

        // Crossing 2.0 -> 1.0 near bottom of 1080p monitor beside taller 4K monitor:
        // pre-DPI window area on mon_1x must strictly exceed area on mon_2x.
        let (x3, y3, s3) = compute_drag_target_for_monitors(
            1915.0,
            1050.0,
            2000.0,
            400.0,
            -85.0,
            650.0,
            Some((200.0, 440.0)),
            2.0,
            &mixed,
        );
        assert!((s3 - 1.0).abs() < 1e-6);
        let a_on_1x = rect_intersection_area(
            x3,
            y3,
            CANVAS_WIDTH * 2.0,
            CANVAS_HEIGHT * 2.0,
            mon_1x.x,
            mon_1x.y,
            mon_1x.width,
            mon_1x.height,
        );
        let a_on_2x = rect_intersection_area(
            x3,
            y3,
            CANVAS_WIDTH * 2.0,
            CANVAS_HEIGHT * 2.0,
            mon_2x.x,
            mon_2x.y,
            mon_2x.width,
            mon_2x.height,
        );
        assert!(a_on_1x > a_on_2x);

        // Single monitor: no vertical clamping when dragging mascot near top of screen.
        let single = [mon_1x];
        let (xs, ys, ss) = compute_drag_target_for_monitors(
            500.0,
            100.0,
            300.0,
            100.0,
            0.0,
            0.0,
            Some((200.0, 440.0)),
            1.0,
            &single,
        );
        assert!((ss - 1.0).abs() < 1e-6);
        assert!((xs - 300.0).abs() < 1e-6);
        assert!((ys - (100.0 - 440.0)).abs() < 1e-6);

        // Cursor outside all monitor rects falls back to win_scale.
        let (_, _, s_out) = compute_drag_target_for_monitors(
            -500.0,
            -500.0,
            0.0,
            0.0,
            0.0,
            0.0,
            Some((200.0, 440.0)),
            1.5,
            &mixed,
        );
        assert!((s_out - 1.5).abs() < 1e-6);
    }

    #[test]
    fn tray_pet_prefix_strips_only_single_prefix() {
        assert_eq!(
            "pet:pet:custom-whale"
                .strip_prefix("pet:")
                .unwrap_or("pet:pet:custom-whale"),
            "pet:custom-whale"
        );
        assert_eq!(
            "pet:whale-chan"
                .strip_prefix("pet:")
                .unwrap_or("pet:whale-chan"),
            "whale-chan"
        );
    }
}
