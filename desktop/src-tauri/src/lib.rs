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
    PetVisibilityMode, PhysicalRectPayload, PlatformInfo, RuntimeConfig,
    TransientAnimationPayload, TrayActionPayload,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::image::Image;
use tauri::ipc::Response;
use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, Monitor, PhysicalPosition, State, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const TRAY_ID: &str = "whale-pet-tray";

pub struct AppState {
    settings: Arc<Mutex<PetSettings>>,
    pets: Arc<Mutex<Vec<PetDescriptor>>>,
    bridge: Arc<BridgeService>,
    tracker: Arc<CursorTracker>,
    overlay_visible: Arc<AtomicBool>,
    welcome_just_shown: AtomicBool,
    shutdown_done: Arc<AtomicBool>,
    platform_info: PlatformInfo,
    instance_lock: Mutex<Option<platform::SingleInstanceLock>>,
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
    let primary_id = primary_mon.as_ref().map(|m| monitor_id_for(m, 0));

    let available = main_win.available_monitors().unwrap_or_default();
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

fn apply_overlay_visibility(app: &AppHandle, state: &AppState, visible: bool, persist_hidden_mode: bool) {
    let prev = state.overlay_visible.swap(visible, Ordering::SeqCst);
    state.tracker.set_overlay_visible(visible);

    if let Some(main_win) = app.get_webview_window("main") {
        if visible {
            let _ = main_win.show();
        } else {
            let _ = main_win.hide();
        }
    }

    if prev != visible {
        let _ = app.emit(
            "whale://tray-action",
            TrayActionPayload {
                action: "set-visible".to_string(),
                pet_id: None,
                visible: Some(visible),
            },
        );
    }

    let updated_settings = if let Ok(mut s) = state.settings.lock() {
        let mut dirty = false;
        if !visible && persist_hidden_mode && s.visibility_mode != PetVisibilityMode::Hidden {
            s.visibility_mode = PetVisibilityMode::Hidden;
            dirty = true;
        } else if visible && s.visibility_mode == PetVisibilityMode::Hidden {
            s.visibility_mode = PetVisibilityMode::Always;
            dirty = true;
        }
        if dirty {
            Some(s.clone())
        } else {
            None
        }
    } else {
        None
    };

    if let Some(s) = updated_settings {
        let _ = s.save();
        let _ = app.emit("whale://settings-updated", s);
    }
    rebuild_tray_menu(app);
}

fn open_or_focus_settings_window(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("settings") {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
        .title("DeepSeek 小鲸娘 · 设置")
        .inner_size(580.0, 640.0)
        .min_inner_size(550.0, 580.0)
        .resizable(true)
        .center()
        .build()
        .map_err(|e| format!("无法打开设置窗口: {}", e))?;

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
    let quick_chat_item =
        MenuItemBuilder::with_id("quick_chat", "快捷对话 (Alt+Shift+Space)").build(app)?;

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
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

fn perform_shutdown(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.shutdown_done.swap(true, Ordering::SeqCst) {
        return;
    }
    state.tracker.shutdown();
    state.bridge.shutdown();
    if let Ok(mut lock) = state.instance_lock.lock() {
        lock.take();
    };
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
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = main_win.set_focus();
            }
            let _ = app.emit(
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
            let _ = app.emit(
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
                s.clone()
            });
            if let Some(s) = next {
                let _ = s.save();
                let _ = app.emit("whale://settings-updated", s);
            }
            apply_overlay_visibility(app, &state, true, false);
        }
        "open_dsh" => {
            state.bridge.open_dsh(None);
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
            let pet_id = other.trim_start_matches("pet:").to_string();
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
                s.clone()
            });
            if let Some(s) = next {
                let _ = s.save();
                let _ = app.emit("whale://settings-updated", s);
            }
            apply_overlay_visibility(app, &state, true, false);
            let _ = app.emit(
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

// MARK: - 27 Tauri IPC Commands

#[tauri::command]
fn get_bootstrap_state(app: AppHandle, state: State<'_, AppState>) -> BootstrapPayload {
    let settings = state
        .settings
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let pets = state.pets.lock().map(|g| g.clone()).unwrap_or_default();
    let snapshot = state.bridge.snapshot();
    let monitors = collect_monitors_payload(&app, state.platform_info.is_pure_wayland);
    let is_visible = state.overlay_visible.load(Ordering::SeqCst);
    let capabilities = CapabilitiesPayload {
        is_wayland: state.platform_info.is_pure_wayland,
        global_cursor: !state.platform_info.is_pure_wayland,
        absolute_position: !state.platform_info.is_pure_wayland,
        platform: state.platform_info.os.clone(),
    };

    let welcome_just_shown = state.welcome_just_shown.swap(false, Ordering::SeqCst);

    BootstrapPayload {
        settings,
        pets,
        capabilities,
        shortcut_label: state.platform_info.hotkey_label.clone(),
        is_visible,
        bridge_port: state.bridge.bridge_port(),
        snapshot,
        monitors,
        welcome_just_shown,
    }
}

#[tauri::command]
fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    mut settings: PetSettings,
) -> Result<PetSettings, String> {
    settings.normalize();
    settings.save()?;

    let (prev_visibility, rebuild_tray) = if let Ok(mut guard) = state.settings.lock() {
        let prev_vis = guard.visibility_mode;
        let needs_rebuild = guard.selected_pet_id != settings.selected_pet_id
            || guard.pure_mini_mode != settings.pure_mini_mode
            || guard.stashed_edge != settings.stashed_edge
            || prev_vis != settings.visibility_mode;
        *guard = settings.clone();
        (prev_vis, needs_rebuild)
    } else {
        (settings.visibility_mode, false)
    };

    if settings.visibility_mode != prev_visibility {
        match settings.visibility_mode {
            PetVisibilityMode::Hidden => {
                apply_overlay_visibility(&app, &state, false, false);
            }
            PetVisibilityMode::Always => {
                apply_overlay_visibility(&app, &state, true, false);
            }
            PetVisibilityMode::OnDemand => {
                rebuild_tray_menu(&app);
            }
        }
    } else if rebuild_tray {
        rebuild_tray_menu(&app);
    }
    let _ = app.emit("whale://settings-updated", settings.clone());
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
    state: State<'_, AppState>,
    pick_directory: bool,
) -> Result<Option<PetDescriptor>, String> {
    let _guard = state.tracker.begin_dialog_guard();
    let picker_app = app.clone();

    let selected = tauri::async_runtime::spawn_blocking(move || {
        if pick_directory {
            picker_app
                .dialog()
                .file()
                .set_title("选择自定义小鲸娘图集文件夹")
                .blocking_pick_folder()
        } else {
            picker_app
                .dialog()
                .file()
                .set_title("选择自定义小鲸娘精灵图 (PNG / WebP)")
                .add_filter("Spritesheet", &["png", "webp"])
                .blocking_pick_file()
        }
    })
    .await
    .map_err(|e| format!("文件选择对话框失败: {}", e))?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|_| "所选路径无效".to_string())?;

    let (imported, all_pets) = tauri::async_runtime::spawn_blocking(move || {
        let imported = sprites::import_custom_pet(&path)?;
        let all_pets = sprites::load_all_pets();
        Ok::<(PetDescriptor, Vec<PetDescriptor>), String>((imported, all_pets))
    })
    .await
    .map_err(|e| format!("导入自定义皮肤任务失败: {}", e))??;
    if let Ok(mut g) = state.pets.lock() {
        *g = all_pets.clone();
    }
    let _ = app.emit("whale://pets-updated", all_pets);
    rebuild_tray_menu(&app);
    Ok(Some(imported))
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

    let all_pets = tauri::async_runtime::spawn_blocking(move || {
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
            Some(s.clone())
        } else {
            None
        }
    });
    if let Some(s) = fallback_settings {
        let _ = s.save();
        let _ = app.emit("whale://settings-updated", s);
    }

    let _ = app.emit("whale://pets-updated", all_pets.clone());
    rebuild_tray_menu(&app);
    Ok(all_pets)
}

#[tauri::command]
fn open_custom_pets_dir() -> Result<(), String> {
    platform::open_folder(&PetSettings::custom_pets_dir())
}

#[tauri::command]
fn refresh_bridge_state(state: State<'_, AppState>) -> Result<(), String> {
    let bridge = Arc::clone(&state.bridge);
    std::thread::spawn(move || bridge.refresh_state_from_plugin());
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
    state.bridge.open_dsh(conversation_id);
    Ok(())
}

#[tauri::command]
fn toggle_mute_session(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    state.bridge.toggle_mute_session(&session_id);
    Ok(())
}

#[tauri::command]
fn dismiss_welcome_card(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.bridge.dismiss_welcome_card();
    let updated = state.settings.lock().ok().map(|mut s| {
        s.has_seen_welcome = true;
        s.clone()
    });
    if let Some(s) = updated {
        let _ = s.save();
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
    app.emit(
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
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let _guard = state.tracker.begin_dialog_guard();
    let picker_app = app.clone();

    let picked = tauri::async_runtime::spawn_blocking(move || {
        picker_app
            .dialog()
            .file()
            .set_title("选择要附加的文件")
            .blocking_pick_files()
    })
    .await
    .map_err(|e| format!("打开文件选择器失败: {}", e))?;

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
    rects: Vec<InteractiveRect>,
    needs_outside_click: bool,
    is_stashed: bool,
    gaze_enabled: bool,
    auto_hide_pill: bool,
    mascot_center_local: [f64; 2],
    mascot_width_px: f64,
) {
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
    state.tracker.set_drag_active_with_app(active, &app);
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let cursor = app
        .cursor_position()
        .unwrap_or_else(|_| PhysicalPosition::new(0.0, 0.0));
    let win_pos = main_win
        .outer_position()
        .unwrap_or_else(|_| PhysicalPosition::new(0, 0));
    let scale = main_win.scale_factor().unwrap_or(1.0);

    Ok(DragStateSnapshot {
        active,
        cursor_x: cursor.x,
        cursor_y: cursor.y,
        win_x: win_pos.x,
        win_y: win_pos.y,
        scale_factor: scale,
    })
}

#[tauri::command]
fn step_drag_from_cursor(
    app: AppHandle,
    start_cursor_x: f64,
    start_cursor_y: f64,
    start_win_x: f64,
    start_win_y: f64,
) -> Result<DragStepResult, String> {
    if !start_cursor_x.is_finite()
        || !start_cursor_y.is_finite()
        || !start_win_x.is_finite()
        || !start_win_y.is_finite()
    {
        return Err("拖拽坐标参数非法".to_string());
    }
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let cursor = app
        .cursor_position()
        .map_err(|e| format!("无法获取鼠标位置: {}", e))?;
    let dx = cursor.x - start_cursor_x;
    let dy = cursor.y - start_cursor_y;
    let target_x = (start_win_x + dx).round() as i32;
    let target_y = (start_win_y + dy).round() as i32;

    let current = main_win
        .outer_position()
        .unwrap_or_else(|_| PhysicalPosition::new(target_x, target_y));
    let moved = current.x != target_x || current.y != target_y;
    if moved {
        let _ = main_win.set_position(PhysicalPosition::new(target_x, target_y));
    }

    let scale = main_win.scale_factor().unwrap_or(1.0);

    Ok(DragStepResult {
        moved,
        cursor_x: cursor.x,
        cursor_y: cursor.y,
        win_x: target_x,
        win_y: target_y,
        dx,
        dy,
        scale_factor: scale,
    })
}

#[tauri::command]
fn set_window_position(app: AppHandle, x: f64, y: f64) -> Result<(), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("窗口坐标非法".to_string());
    }
    let main_win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    main_win
        .set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32))
        .map_err(|e| format!("移动窗口失败: {}", e))
}

#[tauri::command]
fn get_monitors_info(app: AppHandle, state: State<'_, AppState>) -> Result<MonitorsPayload, String> {
    Ok(collect_monitors_payload(
        &app,
        state.platform_info.is_pure_wayland,
    ))
}

#[tauri::command]
fn focus_main_window(app: AppHandle, focus: bool) -> Result<(), String> {
    if focus {
        let main_win = app
            .get_webview_window("main")
            .ok_or_else(|| "主窗口不存在".to_string())?;
        let _ = main_win.set_focus();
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

pub fn run(config: RuntimeConfig) {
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
    tracker.set_overlay_visible(initial_visible);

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

    let app_state = AppState {
        settings: Arc::new(Mutex::new(settings)),
        pets: Arc::new(Mutex::new(pets)),
        bridge: Arc::clone(&bridge),
        tracker: Arc::clone(&tracker),
        overlay_visible: Arc::new(AtomicBool::new(initial_visible)),
        welcome_just_shown: AtomicBool::new(welcome_just_shown),
        shutdown_done: Arc::new(AtomicBool::new(false)),
        platform_info: platform_info.clone(),
        instance_lock: Mutex::new(Some(lock)),
    };

    let parent_pid = config.parent_pid;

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
                        apply_overlay_visibility(app, &state, true, false);
                        if let Some(main_win) = app.get_webview_window("main") {
                            let _ = main_win.set_focus();
                        }
                        let _ = app.emit(
                            "whale://hotkey",
                            HotkeyPayload {
                                action: "quick-chat".to_string(),
                                shortcut: "Alt+Shift+Space".to_string(),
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

            // Wire bridge emitters to Tauri events.
            let bridge_emit_app = app_handle.clone();
            let wave_emit_app = app_handle.clone();
            let bridge_ref = Arc::clone(&app.state::<AppState>().bridge);
            bridge_ref.set_callbacks(
                Arc::new(move |payload| {
                    let _ = bridge_emit_app.emit("whale://bridge-state", payload);
                }),
                Arc::new(move |anim_state, duration_ms| {
                    let _ = wave_emit_app.emit(
                        "whale://transient-animation",
                        TransientAnimationPayload {
                            state: anim_state,
                            duration_ms,
                        },
                    );
                }),
            );
            let shutdown_app = app_handle.clone();
            bridge_ref.set_shutdown_callback(Arc::new(move || {
                perform_shutdown(&shutdown_app);
                shutdown_app.exit(0);
            }));
            bridge_ref.start();

            // Configure main overlay window events and initial visibility.
            if let Some(main_win) = app.get_webview_window("main") {
                if !initial_visible {
                    let _ = main_win.hide();
                }
                let win_app = app_handle.clone();
                main_win.on_window_event(move |event| match event {
                    WindowEvent::DragDrop(drag_event) => match drag_event {
                        DragDropEvent::Enter { paths, position } => {
                            let _ = win_app.emit(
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
                            let _ = win_app.emit(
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
                            let _ = win_app.emit(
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
                            let _ = win_app.emit(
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
                            && !st.tracker.is_drag_active()
                        {
                            let _ = win_app.emit("whale://outside-click", serde_json::json!({}));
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

            // Build system tray icon + dynamic menu.
            let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))
                .map_err(|e| format!("Failed to load tray icon: {}", e))?;
            let tray_menu = build_tray_menu(&app_handle)?;
            TrayIconBuilder::with_id(TRAY_ID)
                .icon(tray_icon)
                .tooltip("DeepSeek 小鲸娘 (dsh-whale-pet)")
                .menu(&tray_menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| {
                    handle_tray_menu_event(app, event.id().as_ref());
                })
                .build(app)?;

            // Register global shortcut gracefully (Wayland / conflict must never panic).
            if platform_info.supports_global_shortcut {
                let reg_shortcut =
                    Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::Space);
                if let Err(err) = app.global_shortcut().register(reg_shortcut) {
                    eprintln!(
                        "[WhalePet] Global shortcut Alt+Shift+Space registration failed: {}",
                        err
                    );
                }
            } else {
                eprintln!("[WhalePet] Pure Wayland session detected; global shortcut disabled.");
            }

            // Start adaptive physical-pixel cursor tracker & click-through thread.
            let tracker_ref = Arc::clone(&app.state::<AppState>().tracker);
            tracker_ref.start(app_handle.clone());

            // Start parent host watchdog (exits automatically if DSH host terminates).
            let watchdog_app = app_handle.clone();
            platform::spawn_parent_watchdog(parent_pid, move || {
                perform_shutdown(&watchdog_app);
                watchdog_app.exit(0);
            });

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
