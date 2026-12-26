use crate::models::{CursorTickPayload, InteractiveRect};
use crate::platform;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub struct TrackingState {
    pub rects: Vec<InteractiveRect>,
    pub needs_outside_click: bool,
    pub is_stashed: bool,
    pub gaze_enabled: bool,
    pub auto_hide_pill: bool,
    pub mascot_center_local: [f64; 2],
    pub mascot_width_px: f64,
    pub overlay_visible: bool,
    pub dialog_open_depth: usize,
    pub drag_active: bool,
    pub latest_inside: bool,
    pub last_ignore_cursor_events: Option<bool>,
    pub is_pure_wayland: bool,
}

impl TrackingState {
    fn new(is_pure_wayland: bool) -> Self {
        Self {
            rects: Vec::new(),
            needs_outside_click: false,
            is_stashed: false,
            gaze_enabled: true,
            auto_hide_pill: false,
            mascot_center_local: [200.0, 440.0],
            mascot_width_px: 112.0,
            overlay_visible: true,
            dialog_open_depth: 0,
            drag_active: false,
            latest_inside: false,
            last_ignore_cursor_events: None,
            is_pure_wayland,
        }
    }
}

pub struct CursorTracker {
    state: Arc<Mutex<TrackingState>>,
    shutdown: Arc<AtomicBool>,
}

pub struct DialogGuard {
    state: Arc<Mutex<TrackingState>>,
}

impl Drop for DialogGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = self.state.lock() {
            g.dialog_open_depth = g.dialog_open_depth.saturating_sub(1);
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

pub fn compute_sleep_ms(
    inside: bool,
    needs_outside_click: bool,
    is_stashed: bool,
    gaze_enabled: bool,
    auto_hide_pill: bool,
    dist_logical: f64,
) -> u64 {
    if inside || needs_outside_click || (!is_stashed && gaze_enabled && dist_logical < 680.0) {
        33
    } else if !is_stashed && (gaze_enabled || auto_hide_pill) {
        66
    } else {
        120
    }
}

pub fn should_emit_cursor_tick(
    moved: bool,
    inside: bool,
    prev_inside: bool,
    is_stashed: bool,
    gaze_enabled: bool,
    auto_hide_pill: bool,
) -> bool {
    (prev_inside && !inside) || (moved && !is_stashed && (gaze_enabled || auto_hide_pill))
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
            shutdown: Arc::new(AtomicBool::new(false)),
        })
    }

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
            g.rects = rects;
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
    }

    pub fn set_overlay_visible(&self, visible: bool) {
        if let Ok(mut g) = self.state.lock() {
            g.overlay_visible = visible;
            if !visible {
                g.last_ignore_cursor_events = None;
            }
        }
    }

    pub fn set_drag_active(&self, active: bool) {
        if let Ok(mut g) = self.state.lock() {
            g.drag_active = active;
        }
    }

    pub fn set_drag_active_with_app(&self, active: bool, app: &AppHandle) {
        if let Ok(mut g) = self.state.lock() {
            g.drag_active = active;
        }
        apply_ignore_cursor_on_main_thread(app, &self.state, None);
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

    pub fn begin_dialog_guard(&self) -> DialogGuard {
        if let Ok(mut g) = self.state.lock() {
            g.dialog_open_depth = g.dialog_open_depth.saturating_add(1);
        }
        DialogGuard {
            state: Arc::clone(&self.state),
        }
    }

    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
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
                let mut prev_inside = false;
                let mut last_cursor: Option<(f64, f64, i32, i32, bool)> = None;
                let mut last_emit: Option<Instant> = None;

                loop {
                    if tracker.shutdown.load(Ordering::SeqCst) {
                        break;
                    }

                    let snapshot = {
                        let Ok(g) = tracker.state.lock() else {
                            break;
                        };
                        (
                            g.overlay_visible,
                            g.drag_active,
                            g.is_pure_wayland,
                            g.needs_outside_click,
                            g.dialog_open_depth > 0,
                            g.is_stashed,
                            g.gaze_enabled,
                            g.auto_hide_pill,
                            g.mascot_center_local,
                            g.mascot_width_px,
                            g.rects.clone(),
                            g.latest_inside,
                            g.last_ignore_cursor_events,
                        )
                    };

                    let (
                        overlay_visible,
                        drag_active,
                        is_pure_wayland,
                        needs_outside_click,
                        dialog_open,
                        is_stashed,
                        gaze_enabled,
                        auto_hide_pill,
                        mascot_center_local,
                        mascot_width_px,
                        rects,
                        latest_inside,
                        last_ignore,
                    ) = snapshot;

                    if !overlay_visible {
                        prev_mouse_down = false;
                        prev_inside = false;
                        last_cursor = None;
                        std::thread::sleep(Duration::from_millis(200));
                        continue;
                    }

                    if drag_active {
                        prev_mouse_down = platform::is_mouse_button_pressed();
                        std::thread::sleep(Duration::from_millis(25));
                        continue;
                    }

                    let Some(main_win) = app.get_webview_window("main") else {
                        std::thread::sleep(Duration::from_millis(120));
                        continue;
                    };

                    let cursor_res = app.cursor_position();
                    let win_pos_res = main_win.outer_position();
                    let scale = main_win.scale_factor().unwrap_or(1.0);

                    if let (Ok(cursor), Ok(win_pos)) = (cursor_res, win_pos_res) {
                        let wx = win_pos.x as f64;
                        let wy = win_pos.y as f64;
                        let inside = point_in_interactive_rects(
                            cursor.x, cursor.y, wx, wy, scale, &rects, 2.0,
                        );
                        let dist = distance_to_mascot_logical(
                            cursor.x,
                            cursor.y,
                            wx,
                            wy,
                            scale,
                            mascot_center_local,
                        );

                        let next_ignore =
                            should_ignore_cursor_events(inside, drag_active, is_pure_wayland);
                        if !is_pure_wayland
                            && (last_ignore != Some(next_ignore) || latest_inside != inside)
                        {
                            apply_ignore_cursor_on_main_thread(&app, &tracker.state, Some(inside));
                        }

                        // Windows global outside-click detection via GetAsyncKeyState high bit.
                        let mouse_down = platform::is_mouse_button_pressed();
                        if mouse_down
                            && !prev_mouse_down
                            && needs_outside_click
                            && !dialog_open
                            && !inside
                        {
                            let _ = app.emit("whale://outside-click", serde_json::json!({}));
                        }
                        prev_mouse_down = mouse_down;

                        let moved = match last_cursor {
                            None => true,
                            Some((lx, ly, lwx, lwy, linside)) => {
                                (cursor.x - lx).abs() >= 1.0
                                    || (cursor.y - ly).abs() >= 1.0
                                    || lwx != win_pos.x
                                    || lwy != win_pos.y
                                    || linside != inside
                            }
                        };

                        let min_emit_interval = if inside || (!is_stashed && dist < 680.0) {
                            Duration::from_millis(33)
                        } else {
                            Duration::from_millis(80)
                        };

                        let is_exit = prev_inside && !inside;
                        let emit_due = last_emit
                            .map(|t| t.elapsed() >= min_emit_interval)
                            .unwrap_or(true);
                        if should_emit_cursor_tick(
                            moved,
                            inside,
                            prev_inside,
                            is_stashed,
                            gaze_enabled,
                            auto_hide_pill,
                        ) && (is_exit || emit_due)
                        {
                            let near_pet = inside || dist <= mascot_width_px * 1.65;
                            let _ = app.emit(
                                "whale://cursor-tick",
                                CursorTickPayload {
                                    screen_x: cursor.x,
                                    screen_y: cursor.y,
                                    win_x: win_pos.x,
                                    win_y: win_pos.y,
                                    scale_factor: scale,
                                    near_pet,
                                    inside_interactive: inside,
                                    distance_to_mascot_logical: dist,
                                },
                            );
                            last_cursor = Some((cursor.x, cursor.y, win_pos.x, win_pos.y, inside));
                            last_emit = Some(Instant::now());
                        }
                        prev_inside = inside;

                        let sleep_ms = compute_sleep_ms(
                            inside,
                            needs_outside_click,
                            is_stashed,
                            gaze_enabled,
                            auto_hide_pill,
                            dist,
                        );
                        std::thread::sleep(Duration::from_millis(sleep_ms));
                    } else {
                        std::thread::sleep(Duration::from_millis(120));
                    }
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
    fn sleep_and_emit_rules_avoid_stashed_and_pure_mini_polling() {
        assert_eq!(compute_sleep_ms(false, false, true, true, true, 100.0), 120);
        assert_eq!(compute_sleep_ms(false, false, false, false, false, 100.0), 120);
        assert_eq!(compute_sleep_ms(false, false, false, true, false, 100.0), 33);
        assert_eq!(compute_sleep_ms(false, false, false, true, false, 900.0), 66);
        assert_eq!(compute_sleep_ms(false, false, false, false, true, 900.0), 66);
        assert_eq!(compute_sleep_ms(true, false, true, false, false, 900.0), 33);
        assert_eq!(compute_sleep_ms(false, true, true, false, false, 900.0), 33);

        // Single exit transition always emits, even when stashed or gaze/auto-hide are disabled.
        assert!(should_emit_cursor_tick(false, false, true, true, false, false));
        // Stashed or disabled gaze+auto-hide suppress normal movement ticks.
        assert!(!should_emit_cursor_tick(true, false, false, true, true, true));
        assert!(!should_emit_cursor_tick(true, false, false, false, false, false));
        // Active gaze or auto-hide emit when moved and not stashed.
        assert!(should_emit_cursor_tick(true, false, false, false, true, false));
        assert!(should_emit_cursor_tick(true, false, false, false, false, true));
        assert!(!should_emit_cursor_tick(false, false, false, false, true, true));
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
