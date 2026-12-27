use crate::models::{CursorTickPayload, InteractiveRect, CANVAS_HEIGHT, CANVAS_WIDTH};
use crate::platform;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const POST_DIALOG_OUTSIDE_CLICK_GRACE: Duration = Duration::from_millis(150);
const STUCK_DRAG_CLEAR_AFTER: Duration = Duration::from_millis(400);

pub struct TrackingState {
    pub rects: Arc<[InteractiveRect]>,
    pub needs_outside_click: bool,
    pub is_stashed: bool,
    pub gaze_enabled: bool,
    pub auto_hide_pill: bool,
    pub mascot_center_local: [f64; 2],
    pub mascot_width_px: f64,
    pub overlay_visible: bool,
    pub power_paused: bool,
    pub dialog_open_depth: usize,
    pub last_dialog_closed_at: Option<Instant>,
    pub drag_active: bool,
    pub drag_started_at: Option<Instant>,
    pub drag_grab_local: Option<(f64, f64)>,
    pub win_x: i32,
    pub win_y: i32,
    pub scale_factor: f64,
    pub geometry_initialized: bool,
    pub latest_inside: bool,
    pub last_ignore_cursor_events: Option<bool>,
    pub is_pure_wayland: bool,
}

impl TrackingState {
    fn new(is_pure_wayland: bool) -> Self {
        Self {
            rects: Arc::from(Vec::new()),
            needs_outside_click: false,
            is_stashed: false,
            gaze_enabled: true,
            auto_hide_pill: false,
            mascot_center_local: [200.0, 440.0],
            mascot_width_px: 112.0,
            overlay_visible: true,
            power_paused: false,
            dialog_open_depth: 0,
            last_dialog_closed_at: None,
            drag_active: false,
            drag_started_at: None,
            drag_grab_local: None,
            win_x: 0,
            win_y: 0,
            scale_factor: 1.0,
            geometry_initialized: false,
            latest_inside: false,
            last_ignore_cursor_events: None,
            is_pure_wayland,
        }
    }
}

pub struct CursorTracker {
    state: Arc<Mutex<TrackingState>>,
    wake_signal: Arc<(Mutex<u64>, Condvar)>,
    shutdown: Arc<AtomicBool>,
}

pub struct DialogGuard {
    state: Arc<Mutex<TrackingState>>,
    wake_signal: Arc<(Mutex<u64>, Condvar)>,
}

impl Drop for DialogGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = self.state.lock() {
            g.dialog_open_depth = g.dialog_open_depth.saturating_sub(1);
            if g.dialog_open_depth == 0 {
                g.last_dialog_closed_at = Some(Instant::now());
            }
        }
        let (lock, cvar) = &*self.wake_signal;
        if let Ok(mut g) = lock.lock() {
            *g = g.wrapping_add(1);
            cvar.notify_all();
        }
    }
}

pub fn point_in_interactive_rects(
    cursor_x: f64,
    cursor_y: f64,
    win_x: f64,
    win_y: f64,
    scale: f64,
    rects: &[InteractiveRect],
    pad_logical: f64,
) -> bool {
    if !scale.is_finite() || scale <= 0.0 {
        return false;
    }
    let lx = (cursor_x - win_x) / scale;
    let ly = (cursor_y - win_y) / scale;
    if !lx.is_finite() || !ly.is_finite() {
        return false;
    }
    for r in rects {
        if !r.x.is_finite() || !r.y.is_finite() || !r.width.is_finite() || !r.height.is_finite() {
            continue;
        }
        if r.width <= 0.0 || r.height <= 0.0 {
            continue;
        }
        if lx >= r.x - pad_logical
            && lx <= r.x + r.width + pad_logical
            && ly >= r.y - pad_logical
            && ly <= r.y + r.height + pad_logical
        {
            return true;
        }
    }
    false
}

pub fn distance_to_mascot_logical(
    cursor_x: f64,
    cursor_y: f64,
    win_x: f64,
    win_y: f64,
    scale: f64,
    mascot_center_local: [f64; 2],
) -> f64 {
    if !scale.is_finite() || scale <= 0.0 {
        return f64::INFINITY;
    }
    let lx = (cursor_x - win_x) / scale;
    let ly = (cursor_y - win_y) / scale;
    if !lx.is_finite() || !ly.is_finite() {
        return f64::INFINITY;
    }
    (lx - mascot_center_local[0]).hypot(ly - mascot_center_local[1])
}

/// Discrete 16-sector gaze bucket matching frontend `gazeCellYDown`:
/// - `None`: gaze disabled, stashed, or outside 620 logical px radius
/// - `Some(16)`: inside 24 logical px center deadzone
/// - `Some(0..=15)`: 16 directional sectors (22.5 deg each; 0 = Up, 4 = Right, 8 = Down, 12 = Left)
#[allow(clippy::too_many_arguments)]
pub fn compute_gaze_bucket(
    cursor_x: f64,
    cursor_y: f64,
    win_x: f64,
    win_y: f64,
    scale: f64,
    mascot_center_local: [f64; 2],
    gaze_enabled: bool,
    is_stashed: bool,
) -> Option<u8> {
    if !gaze_enabled || is_stashed || !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let dx = (cursor_x - win_x) / scale - mascot_center_local[0];
    let dy_up = -((cursor_y - win_y) / scale - mascot_center_local[1]);
    let dist = dx.hypot(dy_up);
    if !dist.is_finite() {
        return None;
    }
    if dist < 24.0 {
        return Some(16);
    }
    if dist > 620.0 {
        return None;
    }
    let deg = (dx.atan2(dy_up).to_degrees() + 360.0) % 360.0;
    if !deg.is_finite() {
        return None;
    }
    let idx = (((deg + 11.25) / 22.5).floor() as i32).rem_euclid(16) as u8;
    Some(idx)
}

pub fn should_ignore_cursor_events(
    inside_interactive: bool,
    drag_active: bool,
    is_pure_wayland: bool,
) -> bool {
    if is_pure_wayland || drag_active {
        return false;
    }
    !inside_interactive
}

#[allow(clippy::too_many_arguments)]
pub fn compute_sleep_ms(
    inside: bool,
    in_window_bbox: bool,
    needs_outside_click: bool,
    pointer_captured_inside: bool,
    is_stashed: bool,
    gaze_enabled: bool,
    auto_hide_pill: bool,
    dist_logical: f64,
    motionless_ms: u64,
) -> u64 {
    if inside || in_window_bbox || needs_outside_click || pointer_captured_inside {
        33
    } else if motionless_ms >= 5_000 {
        250
    } else if motionless_ms >= 1_500 {
        100
    } else if !is_stashed && gaze_enabled && dist_logical < 680.0 {
        33
    } else if !is_stashed && (gaze_enabled || auto_hide_pill) {
        66
    } else {
        120
    }
}

#[allow(clippy::too_many_arguments)]
pub fn should_emit_cursor_tick(
    moved: bool,
    inside: bool,
    prev_inside: bool,
    near_pet: bool,
    prev_near_pet: bool,
    auto_hide_pill: bool,
    gaze_bucket: Option<u8>,
    prev_gaze_bucket: Option<u8>,
    scale_changed: bool,
) -> bool {
    inside != prev_inside
        || (inside && moved)
        || (auto_hide_pill && near_pet != prev_near_pet)
        || gaze_bucket != prev_gaze_bucket
        || scale_changed
}

fn read_cursor_physical(app: &AppHandle) -> Option<(f64, f64)> {
    #[cfg(windows)]
    {
        let _ = app;
        platform::cursor_position_physical().map(|(x, y)| (x as f64, y as f64))
    }
    #[cfg(not(windows))]
    {
        app.cursor_position().ok().map(|p| (p.x, p.y))
    }
}

fn apply_ignore_cursor_on_main_thread(
    app: &AppHandle,
    state: &Arc<Mutex<TrackingState>>,
    inside_hint: Option<bool>,
) {
    let should_schedule = state
        .lock()
        .map(|mut g| {
            if let Some(inside) = inside_hint {
                g.latest_inside = inside;
            }
            if !g.overlay_visible || g.is_pure_wayland {
                return false;
            }
            let desired =
                should_ignore_cursor_events(g.latest_inside, g.drag_active, g.is_pure_wayland);
            g.last_ignore_cursor_events != Some(desired)
        })
        .unwrap_or(false);

    if !should_schedule {
        return;
    }

    let app_clone = app.clone();
    let state_clone = Arc::clone(state);
    let _ = app.run_on_main_thread(move || {
        let desired = {
            let Ok(g) = state_clone.lock() else {
                return;
            };
            if !g.overlay_visible || g.is_pure_wayland {
                return;
            }
            let d = should_ignore_cursor_events(g.latest_inside, g.drag_active, g.is_pure_wayland);
            if g.last_ignore_cursor_events == Some(d) {
                return;
            }
            d
        };

        let Some(main_win) = app_clone.get_webview_window("main") else {
            return;
        };
        if main_win.set_ignore_cursor_events(desired).is_ok() {
            if let Ok(mut g) = state_clone.lock() {
                if g.overlay_visible && !g.is_pure_wayland {
                    g.last_ignore_cursor_events = Some(desired);
                }
            }
        }
    });
}

impl CursorTracker {
    pub fn new(is_pure_wayland: bool) -> Arc<Self> {
        Arc::new(Self {
            state: Arc::new(Mutex::new(TrackingState::new(is_pure_wayland))),
            wake_signal: Arc::new((Mutex::new(0), Condvar::new())),
            shutdown: Arc::new(AtomicBool::new(false)),
        })
    }

    fn notify_wake(&self) {
        let (lock, cvar) = &*self.wake_signal;
        if let Ok(mut g) = lock.lock() {
            *g = g.wrapping_add(1);
            cvar.notify_all();
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_interactive(
        &self,
        rects: Vec<InteractiveRect>,
        needs_outside_click: bool,
        is_stashed: bool,
        gaze_enabled: bool,
        auto_hide_pill: bool,
        mascot_center_local: [f64; 2],
        mascot_width_px: f64,
    ) {
        if let Ok(mut g) = self.state.lock() {
            g.rects = Arc::from(rects);
            g.needs_outside_click = needs_outside_click;
            g.is_stashed = is_stashed;
            g.gaze_enabled = gaze_enabled;
            g.auto_hide_pill = auto_hide_pill;
            if mascot_center_local[0].is_finite() && mascot_center_local[1].is_finite() {
                g.mascot_center_local = mascot_center_local;
            }
            if mascot_width_px.is_finite() && mascot_width_px > 0.0 {
                g.mascot_width_px = mascot_width_px;
            }
        }
        self.notify_wake();
    }

    pub fn update_window_geometry(&self, win_x: i32, win_y: i32, scale_factor: f64) {
        if let Ok(mut g) = self.state.lock() {
            g.win_x = win_x;
            g.win_y = win_y;
            if scale_factor.is_finite() && scale_factor > 0.0 {
                g.scale_factor = scale_factor;
            }
            g.geometry_initialized = true;
        }
        self.notify_wake();
    }

    pub fn update_window_position(&self, win_x: i32, win_y: i32) {
        if let Ok(mut g) = self.state.lock() {
            g.win_x = win_x;
            g.win_y = win_y;
            g.geometry_initialized = true;
        }
        self.notify_wake();
    }

    pub fn update_window_scale(&self, scale_factor: f64) {
        if let Ok(mut g) = self.state.lock() {
            if scale_factor.is_finite() && scale_factor > 0.0 {
                g.scale_factor = scale_factor;
            }
            g.geometry_initialized = true;
        }
        self.notify_wake();
    }

    pub fn set_overlay_visible(&self, visible: bool) {
        if let Ok(mut g) = self.state.lock() {
            g.overlay_visible = visible;
            if !visible {
                g.last_ignore_cursor_events = None;
                g.latest_inside = false;
                g.drag_active = false;
                g.drag_started_at = None;
                g.drag_grab_local = None;
            }
        }
        self.notify_wake();
    }

    pub fn set_power_paused(&self, paused: bool) {
        if let Ok(mut g) = self.state.lock() {
            g.power_paused = paused;
        }
        self.notify_wake();
    }

    pub fn sync_ignore_cursor_on_show(&self, main_win: &WebviewWindow) {
        let desired = {
            let Ok(g) = self.state.lock() else {
                return;
            };
            if !g.overlay_visible || g.is_pure_wayland {
                return;
            }
            should_ignore_cursor_events(g.latest_inside, g.drag_active, g.is_pure_wayland)
        };
        if main_win.set_ignore_cursor_events(desired).is_ok() {
            if let Ok(mut g) = self.state.lock() {
                if g.overlay_visible && !g.is_pure_wayland {
                    g.last_ignore_cursor_events = Some(desired);
                }
            }
        }
    }

    pub fn set_drag_active_with_app(
        &self,
        active: bool,
        app: &AppHandle,
        grab_local: Option<(f64, f64)>,
    ) {
        if let Ok(mut g) = self.state.lock() {
            g.drag_active = active;
            if active {
                g.drag_started_at = Some(Instant::now());
                g.drag_grab_local = grab_local;
            } else {
                g.drag_started_at = None;
                g.drag_grab_local = None;
            }
        }
        self.notify_wake();
        apply_ignore_cursor_on_main_thread(app, &self.state, None);
    }

    pub fn drag_grab_local(&self) -> Option<(f64, f64)> {
        self.state.lock().ok().and_then(|g| g.drag_grab_local)
    }

    pub fn is_drag_active(&self) -> bool {
        self.state.lock().map(|g| g.drag_active).unwrap_or(false)
    }

    pub fn needs_outside_click(&self) -> bool {
        self.state
            .lock()
            .map(|g| g.needs_outside_click)
            .unwrap_or(false)
    }

    pub fn is_dialog_open(&self) -> bool {
        self.state
            .lock()
            .map(|g| g.dialog_open_depth > 0)
            .unwrap_or(false)
    }

    pub fn is_in_dialog_grace(&self) -> bool {
        self.state
            .lock()
            .ok()
            .and_then(|g| g.last_dialog_closed_at)
            .is_some_and(|t| t.elapsed() < POST_DIALOG_OUTSIDE_CLICK_GRACE)
    }

    pub fn begin_dialog_guard(&self) -> DialogGuard {
        if let Ok(mut g) = self.state.lock() {
            g.dialog_open_depth = g.dialog_open_depth.saturating_add(1);
        }
        self.notify_wake();
        DialogGuard {
            state: Arc::clone(&self.state),
            wake_signal: Arc::clone(&self.wake_signal),
        }
    }

    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.notify_wake();
    }

    fn wait_or_wake(&self, seen_gen: u64, dur: Duration) {
        let (lock, cvar) = &*self.wake_signal;
        if let Ok(guard) = lock.lock() {
            if *guard == seen_gen && !self.shutdown.load(Ordering::SeqCst) {
                let _ = cvar.wait_timeout(guard, dur);
            }
        }
    }

    pub fn start(self: &Arc<Self>, app: AppHandle) {
        if self.state.lock().map(|g| g.is_pure_wayland).unwrap_or(false) {
            return;
        }
        let tracker = Arc::clone(self);
        std::thread::Builder::new()
            .name("whale-cursor-tracker".to_string())
            .spawn(move || {
                let mut prev_mouse_down = false;
                let mut mouse_state_armed = false;
                let mut prev_dialog_open = false;
                let mut pointer_captured_inside = false;
                let mut prev_inside = false;
                let mut prev_near_pet = false;
                let mut prev_gaze_bucket: Option<u8> = None;
                let mut prev_scale: Option<f64> = None;
                let mut last_raw_cursor: Option<(f64, f64)> = None;
                let mut last_motion_at = Instant::now();
                let mut last_emit_cursor: Option<(f64, f64, i32, i32)> = None;
                let mut last_inside_emit: Option<Instant> = None;
                let mut cursor_fail_streak: u32 = 0;

                loop {
                    let seen_gen = tracker.wake_signal.0.lock().map(|g| *g).unwrap_or(0);
                    if tracker.shutdown.load(Ordering::SeqCst) {
                        break;
                    }

                    let snapshot = {
                        let Ok(g) = tracker.state.lock() else {
                            break;
                        };
                        (
                            g.overlay_visible,
                            g.power_paused,
                            g.drag_active,
                            g.drag_started_at,
                            g.is_pure_wayland,
                            g.needs_outside_click,
                            g.dialog_open_depth > 0,
                            g.last_dialog_closed_at,
                            g.is_stashed,
                            g.gaze_enabled,
                            g.auto_hide_pill,
                            g.mascot_center_local,
                            g.mascot_width_px,
                            Arc::clone(&g.rects),
                            g.win_x,
                            g.win_y,
                            g.scale_factor,
                            g.geometry_initialized,
                            g.latest_inside,
                            g.last_ignore_cursor_events,
                        )
                    };

                    let (
                        overlay_visible,
                        power_paused,
                        drag_active,
                        drag_started_at,
                        is_pure_wayland,
                        needs_outside_click,
                        dialog_open,
                        last_dialog_closed_at,
                        is_stashed,
                        gaze_enabled,
                        auto_hide_pill,
                        mascot_center_local,
                        mascot_width_px,
                        rects,
                        mut win_x,
                        mut win_y,
                        mut scale,
                        geometry_initialized,
                        latest_inside,
                        last_ignore,
                    ) = snapshot;

                    // Park indefinitely via Condvar::wait when hidden or power-paused (0 wakeups/sec).
                    if !overlay_visible || power_paused {
                        prev_mouse_down = false;
                        mouse_state_armed = false;
                        prev_dialog_open = dialog_open;
                        pointer_captured_inside = false;
                        prev_inside = false;
                        prev_near_pet = false;
                        prev_gaze_bucket = None;
                        prev_scale = None;
                        last_raw_cursor = None;
                        last_emit_cursor = None;
                        cursor_fail_streak = 0;

                        let (lock, cvar) = &*tracker.wake_signal;
                        if let Ok(mut guard) = lock.lock() {
                            while *guard == seen_gen && !tracker.shutdown.load(Ordering::SeqCst) {
                                let still_parked = tracker
                                    .state
                                    .lock()
                                    .map(|g| !g.overlay_visible || g.power_paused)
                                    .unwrap_or(true);
                                if !still_parked {
                                    break;
                                }
                                guard = match cvar.wait(guard) {
                                    Ok(g) => g,
                                    Err(e) => e.into_inner(),
                                };
                            }
                        }
                        continue;
                    }

                    if drag_active {
                        let down = platform::is_mouse_button_pressed();
                        prev_mouse_down = down;
                        mouse_state_armed = true;
                        prev_dialog_open = dialog_open;
                        if !down
                            && drag_started_at
                                .is_some_and(|started| started.elapsed() >= STUCK_DRAG_CLEAR_AFTER)
                        {
                            if let Ok(mut g) = tracker.state.lock() {
                                g.drag_active = false;
                                g.drag_started_at = None;
                                g.drag_grab_local = None;
                            }
                            apply_ignore_cursor_on_main_thread(&app, &tracker.state, None);
                            continue;
                        }
                        tracker.wait_or_wake(seen_gen, Duration::from_millis(25));
                        continue;
                    }

                    // Seed geometry once on startup if not yet reported by WindowEvent/commands.
                    if !geometry_initialized {
                        if let Some(main_win) = app.get_webview_window("main") {
                            if let Ok(pos) = main_win.outer_position() {
                                win_x = pos.x;
                                win_y = pos.y;
                            }
                            if let Ok(sf) = main_win.scale_factor() {
                                if sf.is_finite() && sf > 0.0 {
                                    scale = sf;
                                }
                            }
                            if let Ok(mut g) = tracker.state.lock() {
                                g.win_x = win_x;
                                g.win_y = win_y;
                                g.scale_factor = scale;
                                g.geometry_initialized = true;
                            }
                        }
                    }

                    let Some((cursor_x, cursor_y)) = read_cursor_physical(&app) else {
                        // UAC / Lock screen / RDP disconnect: reset state, restore click-through, back off.
                        cursor_fail_streak = cursor_fail_streak.saturating_add(1);
                        prev_inside = false;
                        prev_mouse_down = false;
                        mouse_state_armed = false;
                        pointer_captured_inside = false;
                        prev_dialog_open = dialog_open;
                        apply_ignore_cursor_on_main_thread(&app, &tracker.state, Some(false));
                        let backoff_ms = match cursor_fail_streak {
                            1 => 120,
                            2 => 250,
                            3 => 500,
                            _ => 1000,
                        };
                        tracker.wait_or_wake(seen_gen, Duration::from_millis(backoff_ms));
                        continue;
                    };

                    cursor_fail_streak = 0;

                    let raw_moved = match last_raw_cursor {
                        None => true,
                        Some((lx, ly)) => {
                            (cursor_x - lx).abs() >= 1.0 || (cursor_y - ly).abs() >= 1.0
                        }
                    };
                    if raw_moved {
                        last_raw_cursor = Some((cursor_x, cursor_y));
                        last_motion_at = Instant::now();
                    }

                    let wx = win_x as f64;
                    let wy = win_y as f64;
                    let inside = point_in_interactive_rects(
                        cursor_x, cursor_y, wx, wy, scale, &rects, 2.0,
                    );
                    let dist = distance_to_mascot_logical(
                        cursor_x,
                        cursor_y,
                        wx,
                        wy,
                        scale,
                        mascot_center_local,
                    );

                    let in_window_bbox = if scale.is_finite() && scale > 0.0 {
                        let lx = (cursor_x - wx) / scale;
                        let ly = (cursor_y - wy) / scale;
                        lx.is_finite()
                            && ly.is_finite()
                            && lx >= -8.0
                            && lx <= CANVAS_WIDTH + 8.0
                            && ly >= -8.0
                            && ly <= CANVAS_HEIGHT + 8.0
                    } else {
                        false
                    };

                    // Gate GetAsyncKeyState behind active interaction / outside-click monitoring.
                    let should_poll_mouse =
                        (needs_outside_click && !dialog_open) || pointer_captured_inside || inside;
                    let dialog_just_closed = prev_dialog_open && !dialog_open;
                    prev_dialog_open = dialog_open;

                    if should_poll_mouse {
                        let mouse_down = platform::is_mouse_button_pressed();
                        if !mouse_state_armed || dialog_just_closed {
                            // Re-seed button state on arm/dialog-close to avoid phantom rising edges.
                            prev_mouse_down = mouse_down;
                            mouse_state_armed = true;
                        } else {
                            let rising_edge = mouse_down && !prev_mouse_down;
                            if rising_edge && inside {
                                pointer_captured_inside = true;
                            } else if !mouse_down {
                                pointer_captured_inside = false;
                            }

                            let in_dialog_grace = last_dialog_closed_at
                                .is_some_and(|t| t.elapsed() < POST_DIALOG_OUTSIDE_CLICK_GRACE);
                            if rising_edge
                                && needs_outside_click
                                && !dialog_open
                                && !in_dialog_grace
                                && !inside
                                && !pointer_captured_inside
                            {
                                let _ = app.emit_to(
                                    "main",
                                    "whale://outside-click",
                                    serde_json::json!({}),
                                );
                            }
                            prev_mouse_down = mouse_down;
                        }
                    } else {
                        mouse_state_armed = false;
                        prev_mouse_down = false;
                        pointer_captured_inside = false;
                    }

                    let effective_inside = inside || pointer_captured_inside;
                    let next_ignore = should_ignore_cursor_events(
                        effective_inside,
                        drag_active,
                        is_pure_wayland,
                    );
                    if !is_pure_wayland
                        && (last_ignore != Some(next_ignore) || latest_inside != effective_inside)
                    {
                        apply_ignore_cursor_on_main_thread(
                            &app,
                            &tracker.state,
                            Some(effective_inside),
                        );
                    }

                    let near_pet = inside || dist <= mascot_width_px * 1.65;
                    let gaze_bucket = compute_gaze_bucket(
                        cursor_x,
                        cursor_y,
                        wx,
                        wy,
                        scale,
                        mascot_center_local,
                        gaze_enabled,
                        is_stashed,
                    );
                    let scale_changed = prev_scale
                        .map(|ps| (ps - scale).abs() > 1e-6)
                        .unwrap_or(false);

                    let moved_since_emit = match last_emit_cursor {
                        None => true,
                        Some((lx, ly, lwx, lwy)) => {
                            (cursor_x - lx).abs() >= 1.0
                                || (cursor_y - ly).abs() >= 1.0
                                || lwx != win_x
                                || lwy != win_y
                        }
                    };

                    let discrete_change = inside != prev_inside
                        || (auto_hide_pill && near_pet != prev_near_pet)
                        || gaze_bucket != prev_gaze_bucket
                        || scale_changed;
                    let inside_motion_due = inside
                        && moved_since_emit
                        && last_inside_emit
                            .map(|t| t.elapsed() >= Duration::from_millis(33))
                            .unwrap_or(true);

                    if should_emit_cursor_tick(
                        moved_since_emit,
                        inside,
                        prev_inside,
                        near_pet,
                        prev_near_pet,
                        auto_hide_pill,
                        gaze_bucket,
                        prev_gaze_bucket,
                        scale_changed,
                    ) && (discrete_change || inside_motion_due)
                    {
                        let _ = app.emit_to(
                            "main",
                            "whale://cursor-tick",
                            CursorTickPayload {
                                screen_x: cursor_x,
                                screen_y: cursor_y,
                                win_x,
                                win_y,
                                scale_factor: scale,
                                near_pet,
                                inside_interactive: inside,
                                distance_to_mascot_logical: dist,
                            },
                        );
                        last_emit_cursor = Some((cursor_x, cursor_y, win_x, win_y));
                        if inside {
                            last_inside_emit = Some(Instant::now());
                        }
                    }

                    prev_inside = inside;
                    prev_near_pet = near_pet;
                    prev_gaze_bucket = gaze_bucket;
                    prev_scale = Some(scale);

                    let motionless_ms = last_motion_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
                    let sleep_ms = compute_sleep_ms(
                        inside,
                        in_window_bbox,
                        needs_outside_click,
                        pointer_captured_inside,
                        is_stashed,
                        gaze_enabled,
                        auto_hide_pill,
                        dist,
                        motionless_ms,
                    );
                    tracker.wait_or_wake(seen_gen, Duration::from_millis(sleep_ms));
                }
            })
            .ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hit_test_handles_mixed_dpi_and_padding() {
        let rects = vec![InteractiveRect {
            x: 100.0,
            y: 200.0,
            width: 80.0,
            height: 40.0,
        }];
        // Window at physical (500, 300), scale 1.5 -> logical (100, 200) is physical (650, 600).
        assert!(point_in_interactive_rects(650.0, 600.0, 500.0, 300.0, 1.5, &rects, 0.0));
        assert!(point_in_interactive_rects(770.0, 660.0, 500.0, 300.0, 1.5, &rects, 0.0));
        assert!(!point_in_interactive_rects(640.0, 600.0, 500.0, 300.0, 1.5, &rects, 0.0));
        // Padding 2.0 logical = 3.0 physical at scale 1.5
        assert!(point_in_interactive_rects(647.5, 600.0, 500.0, 300.0, 1.5, &rects, 2.0));
        assert!(!point_in_interactive_rects(646.0, 600.0, 500.0, 300.0, 1.5, &rects, 2.0));
    }

    #[test]
    fn ignore_cursor_events_rules() {
        assert!(!should_ignore_cursor_events(true, false, false));
        assert!(should_ignore_cursor_events(false, false, false));
        assert!(!should_ignore_cursor_events(false, true, false));
        assert!(!should_ignore_cursor_events(false, false, true));
    }

    #[test]
    fn distance_converts_to_logical_units() {
        // Window at (0, 0), scale 2.0, center logical (200, 200) -> physical (400, 400).
        // Cursor at (460, 480) -> delta physical (60, 80) -> logical (30, 40) -> hypot 50.
        let d = distance_to_mascot_logical(460.0, 480.0, 0.0, 0.0, 2.0, [200.0, 200.0]);
        assert!((d - 50.0).abs() < 1e-6);
    }

    #[test]
    fn gaze_bucket_matches_16_sectors_deadzone_and_range() {
        let c = [200.0, 200.0];
        // Center deadzone (<24 logical px) -> Some(16)
        assert_eq!(compute_gaze_bucket(205.0, 205.0, 0.0, 0.0, 1.0, c, true, false), Some(16));
        // Straight up -> sector 0
        assert_eq!(compute_gaze_bucket(200.0, 100.0, 0.0, 0.0, 1.0, c, true, false), Some(0));
        // Straight right -> sector 4
        assert_eq!(compute_gaze_bucket(300.0, 200.0, 0.0, 0.0, 1.0, c, true, false), Some(4));
        // Straight down -> sector 8
        assert_eq!(compute_gaze_bucket(200.0, 300.0, 0.0, 0.0, 1.0, c, true, false), Some(8));
        // Straight left -> sector 12
        assert_eq!(compute_gaze_bucket(100.0, 200.0, 0.0, 0.0, 1.0, c, true, false), Some(12));
        // Far away (>620 logical px) -> None
        assert_eq!(compute_gaze_bucket(900.0, 200.0, 0.0, 0.0, 1.0, c, true, false), None);
        // Stashed or disabled -> None
        assert_eq!(compute_gaze_bucket(300.0, 200.0, 0.0, 0.0, 1.0, c, false, false), None);
        assert_eq!(compute_gaze_bucket(300.0, 200.0, 0.0, 0.0, 1.0, c, true, true), None);
    }

    #[test]
    fn sleep_and_emit_rules_backoff_when_motionless_and_filter_ticks() {
        // Inside bbox or interactive or outside-click -> always 33ms
        assert_eq!(compute_sleep_ms(true, false, false, false, true, false, false, 900.0, 9_000), 33);
        assert_eq!(compute_sleep_ms(false, true, false, false, true, false, false, 900.0, 9_000), 33);
        assert_eq!(compute_sleep_ms(false, false, true, false, true, false, false, 900.0, 9_000), 33);
        assert_eq!(compute_sleep_ms(false, false, false, true, true, false, false, 900.0, 9_000), 33);

        // Motionless backoff when outside bbox and !needs_outside_click
        assert_eq!(compute_sleep_ms(false, false, false, false, false, true, false, 100.0, 1_500), 100);
        assert_eq!(compute_sleep_ms(false, false, false, false, false, true, false, 100.0, 5_000), 250);

        // Moving outside bbox
        assert_eq!(compute_sleep_ms(false, false, false, false, true, true, true, 100.0, 0), 120);
        assert_eq!(compute_sleep_ms(false, false, false, false, false, false, false, 100.0, 0), 120);
        assert_eq!(compute_sleep_ms(false, false, false, false, false, true, false, 100.0, 0), 33);
        assert_eq!(compute_sleep_ms(false, false, false, false, false, true, false, 900.0, 0), 66);
        assert_eq!(compute_sleep_ms(false, false, false, false, false, false, true, 900.0, 0), 66);

        // Event-driven cursor tick filtering
        assert!(should_emit_cursor_tick(false, false, true, false, false, false, None, None, false));
        assert!(should_emit_cursor_tick(true, true, true, true, true, false, Some(4), Some(4), false));
        assert!(!should_emit_cursor_tick(true, false, false, false, false, false, Some(4), Some(4), false));
        assert!(should_emit_cursor_tick(true, false, false, false, false, false, Some(5), Some(4), false));
        assert!(should_emit_cursor_tick(true, false, false, true, false, true, None, None, false));
        assert!(!should_emit_cursor_tick(true, false, false, true, false, false, None, None, false));
        assert!(should_emit_cursor_tick(false, false, false, false, false, false, None, None, true));
    }

    #[test]
    fn hit_test_supports_negative_coords_and_rejects_invalid_inputs() {
        let rects = vec![
            InteractiveRect {
                x: 100.0,
                y: 200.0,
                width: 80.0,
                height: 40.0,
            },
            InteractiveRect {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 50.0,
            },
            InteractiveRect {
                x: 0.0,
                y: 0.0,
                width: -10.0,
                height: 50.0,
            },
            InteractiveRect {
                x: f64::NAN,
                y: 0.0,
                width: 50.0,
                height: 50.0,
            },
        ];
        // Secondary monitor to the left/above primary: (-1920, -200), scale 1.5.
        assert!(point_in_interactive_rects(-1770.0, 100.0, -1920.0, -200.0, 1.5, &rects, 0.0));
        assert!(!point_in_interactive_rects(-1920.0, -200.0, -1920.0, -200.0, 1.5, &rects, 0.0));
        // Invalid scales rejected.
        assert!(!point_in_interactive_rects(-1770.0, 100.0, -1920.0, -200.0, 0.0, &rects, 0.0));
        assert!(!point_in_interactive_rects(-1770.0, 100.0, -1920.0, -200.0, -1.0, &rects, 0.0));
        assert!(!point_in_interactive_rects(-1770.0, 100.0, -1920.0, -200.0, f64::NAN, &rects, 0.0));
        assert!(distance_to_mascot_logical(0.0, 0.0, 0.0, 0.0, 0.0, [10.0, 10.0]).is_infinite());
    }

    #[test]
    fn nested_dialog_guards_and_visibility_reset() {
        let tracker = CursorTracker::new(false);
        assert!(!tracker.is_dialog_open());
        let g1 = tracker.begin_dialog_guard();
        assert!(tracker.is_dialog_open());
        let g2 = tracker.begin_dialog_guard();
        assert!(tracker.is_dialog_open());
        drop(g1);
        assert!(tracker.is_dialog_open());
        drop(g2);
        assert!(!tracker.is_dialog_open());
        assert!(tracker.is_in_dialog_grace());

        {
            let mut g = tracker.state.lock().unwrap();
            g.last_ignore_cursor_events = Some(true);
        }
        tracker.set_overlay_visible(false);
        assert_eq!(
            tracker.state.lock().unwrap().last_ignore_cursor_events,
            None
        );
    }
}
