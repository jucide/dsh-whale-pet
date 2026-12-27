use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(windows)]
use std::time::Duration;

pub const DEFAULT_BRIDGE_PORT: u16 = 47829;
pub const DEFAULT_PUSH_PORT: u16 = 47830;
pub const CANVAS_WIDTH: f64 = 400.0;
pub const CANVAS_HEIGHT: f64 = 580.0;
const MAX_DESKTOP_LOG_BYTES: u64 = 128 * 1024;

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
static DESKTOP_LOG_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone)]
pub struct RuntimeConfig {
    pub bridge_port: u16,
    pub push_port: u16,
    pub parent_pid: u32,
    pub bridge_token: String,
}

impl std::fmt::Debug for RuntimeConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RuntimeConfig")
            .field("bridge_port", &self.bridge_port)
            .field("push_port", &self.push_port)
            .field("parent_pid", &self.parent_pid)
            .field("bridge_token", &"<redacted>")
            .finish()
    }
}

impl Default for RuntimeConfig {
    fn default() -> Self {
        Self {
            bridge_port: DEFAULT_BRIDGE_PORT,
            push_port: DEFAULT_PUSH_PORT,
            parent_pid: 0,
            bridge_token: String::new(),
        }
    }
}

pub fn now_epoch_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

pub fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{}", std::process::id(), nanos, seq)
}

pub fn atomic_write_private_file(target: &Path, data: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "Target file has no parent directory".to_string())?;
    if !parent.as_os_str().is_empty() {
        crate::platform::ensure_dir_private(parent)
            .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
    }

    let tmp_name = format!(
        ".{}.tmp-{}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("whale"),
        unique_suffix()
    );
    let tmp_path = parent.join(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(data)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed writing temp file {}: {}", tmp_path.display(), err));
    }

    crate::platform::set_file_private(&tmp_path);

    let mut last_err = None;
    for attempt in 0..4u64 {
        match fs::rename(&tmp_path, target) {
            Ok(()) => {
                crate::platform::set_file_private(target);
                return Ok(());
            }
            Err(err) => {
                last_err = Some(err);
                #[cfg(windows)]
                {
                    // On Windows, replacing an existing file can briefly hit sharing violations.
                    if attempt < 3 {
                        std::thread::sleep(Duration::from_millis(25 * (attempt + 1)));
                        continue;
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = attempt;
                    break;
                }
            }
        }
    }

    let _ = fs::remove_file(&tmp_path);
    Err(format!(
        "Failed renaming temp file to {}: {}",
        target.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    ))
}

fn is_non_empty_env_path(val: &OsStr) -> bool {
    if val.is_empty() {
        return false;
    }
    match val.to_str() {
        Some(s) => !s.trim().is_empty(),
        None => true,
    }
}

fn resolve_settings_dir(
    dsh_home: Option<OsString>,
    userprofile: Option<OsString>,
    home_dir: Option<PathBuf>,
    temp_dir: PathBuf,
) -> PathBuf {
    if let Some(dsh) = dsh_home.filter(|v| is_non_empty_env_path(v)) {
        return PathBuf::from(dsh).join("whale-pet");
    }
    #[cfg(windows)]
    if let Some(up) = userprofile.filter(|v| is_non_empty_env_path(v)) {
        return PathBuf::from(up).join(".dsh").join("whale-pet");
    }
    #[cfg(not(windows))]
    let _ = userprofile;

    home_dir.unwrap_or(temp_dir).join(".dsh").join("whale-pet")
}

fn append_desktop_log_to_dir(dir: &Path, message: &str) {
    let _guard = DESKTOP_LOG_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if crate::platform::ensure_dir_private(dir).is_err() {
        return;
    }
    let log_path = dir.join("desktop.log");
    let rotated_path = dir.join("desktop.log.1");

    match fs::symlink_metadata(&log_path) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                return;
            }
            if meta.len() >= MAX_DESKTOP_LOG_BYTES {
                match fs::symlink_metadata(&rotated_path) {
                    Ok(rmeta) if !rmeta.file_type().is_file() => return,
                    Ok(_) => {
                        let _ = fs::remove_file(&rotated_path);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => return,
                }
                if fs::rename(&log_path, &rotated_path).is_err() {
                    return;
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return,
    }

    let clean: String = message
        .chars()
        .take(2048)
        .map(|c| if c == '\r' || c == '\n' || c == '\0' { ' ' } else { c })
        .collect();
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let line = format!("[{}][pid={}] {}\n", secs, std::process::id(), clean);

    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    if let Ok(mut file) = opts.open(&log_path) {
        let _ = file.write_all(line.as_bytes());
        crate::platform::set_file_private(&log_path);
    }
}

/// Fail-safe diagnostic logger writing to `settings_dir()/desktop.log` with a single 128 KiB
/// rotation (`desktop.log.1`). Refuses symlinks, ignores I/O errors, and must never log secrets.
pub fn append_desktop_log(message: &str) {
    let dir = PetSettings::settings_dir();
    append_desktop_log_to_dir(&dir, message);
}

// MARK: - Spritesheet Contract (V1 / V2 / V3 192x208 8-column sheets)

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PetSpriteVersion {
    V1 = 1,
    V2 = 2,
    V3 = 3,
}

impl PetSpriteVersion {
    pub const CELL_WIDTH: u32 = 192;
    pub const CELL_HEIGHT: u32 = 208;
    pub const COLUMNS: u32 = 8;

    pub fn number(self) -> u8 {
        match self {
            Self::V1 => 1,
            Self::V2 => 2,
            Self::V3 => 3,
        }
    }

    pub fn rows(self) -> u32 {
        match self {
            Self::V1 => 9,
            Self::V2 => 11,
            Self::V3 => 17,
        }
    }

    pub fn detect(width: u32, height: u32) -> Option<Self> {
        if width != Self::CELL_WIDTH * Self::COLUMNS {
            return None;
        }
        match height {
            1872 => Some(Self::V1),
            2288 => Some(Self::V2),
            3536 => Some(Self::V3),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PetDescriptor {
    pub id: String,
    pub display_name: String,
    pub description: String,
    pub sprite_version_number: u8,
    pub spritesheet_file_path: String,
    pub is_built_in: bool,
    #[serde(default)]
    pub folder_name: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPetManifest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub sprite_version_number: Option<u8>,
    #[serde(default)]
    pub spritesheet_path: Option<String>,
}

// MARK: - Settings (~/.dsh/whale-pet/settings.json)

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PetVisibilityMode {
    Always,
    OnDemand,
    Hidden,
}

impl Default for PetVisibilityMode {
    fn default() -> Self {
        Self::Always
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StashedEdge {
    Left,
    Right,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayPosition {
    pub center_x: f64,
    pub center_y: f64,
}

fn default_selected_pet_id() -> String {
    "whale-chan".to_string()
}

fn default_mascot_width_px() -> f64 {
    112.0
}

fn default_glass_tint_opacity() -> f64 {
    0.24
}

fn default_true() -> bool {
    true
}

fn de_selected_pet_id<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    Ok(match v {
        serde_json::Value::String(s) => s,
        _ => default_selected_pet_id(),
    })
}

fn de_bool_default_false<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    Ok(v.as_bool().unwrap_or(false))
}

fn de_bool_default_true<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    Ok(v.as_bool().unwrap_or(true))
}

fn de_mascot_width<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    Ok(v.as_f64().unwrap_or_else(default_mascot_width_px))
}

fn de_glass_tint_opacity<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    Ok(v.as_f64().unwrap_or_else(default_glass_tint_opacity))
}

fn de_visibility_mode<'de, D>(deserializer: D) -> Result<PetVisibilityMode, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(v).unwrap_or_default())
}

fn de_stashed_edge<'de, D>(deserializer: D) -> Result<Option<StashedEdge>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(v).unwrap_or(None))
}

fn de_positions_by_display<'de, D>(
    deserializer: D,
) -> Result<BTreeMap<String, DisplayPosition>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = serde_json::Value::deserialize(deserializer)?;
    let serde_json::Value::Object(map) = v else {
        return Ok(BTreeMap::new());
    };
    let mut out = BTreeMap::new();
    for (k, val) in map {
        if let Ok(pos) = serde_json::from_value::<DisplayPosition>(val) {
            out.insert(k, pos);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PetSettings {
    #[serde(
        default = "default_selected_pet_id",
        deserialize_with = "de_selected_pet_id"
    )]
    pub selected_pet_id: String,
    #[serde(deserialize_with = "de_bool_default_false")]
    pub pure_mini_mode: bool,
    #[serde(
        default = "default_mascot_width_px",
        deserialize_with = "de_mascot_width"
    )]
    pub mascot_width_px: f64,
    #[serde(
        default = "default_glass_tint_opacity",
        deserialize_with = "de_glass_tint_opacity"
    )]
    pub glass_tint_opacity: f64,
    #[serde(deserialize_with = "de_visibility_mode")]
    pub visibility_mode: PetVisibilityMode,
    #[serde(deserialize_with = "de_bool_default_false")]
    pub auto_hide_pill_when_far: bool,
    #[serde(default = "default_true", deserialize_with = "de_bool_default_true")]
    pub gaze_tracking_enabled: bool,
    #[serde(default = "default_true", deserialize_with = "de_bool_default_true")]
    pub gentle_float_enabled: bool,
    #[serde(default = "default_true", deserialize_with = "de_bool_default_true")]
    pub hover_jump_enabled: bool,
    #[serde(default = "default_true", deserialize_with = "de_bool_default_true")]
    pub throw_physics_enabled: bool,
    #[serde(default = "default_true", deserialize_with = "de_bool_default_true")]
    pub edge_stash_enabled: bool,
    #[serde(default = "default_true", deserialize_with = "de_bool_default_true")]
    pub sound_effects_enabled: bool,
    #[serde(default = "default_true", deserialize_with = "de_bool_default_true")]
    pub show_welcome_on_first_run: bool,
    #[serde(deserialize_with = "de_bool_default_false")]
    pub has_seen_welcome: bool,
    #[serde(deserialize_with = "de_stashed_edge")]
    pub stashed_edge: Option<StashedEdge>,
    #[serde(deserialize_with = "de_positions_by_display")]
    pub positions_by_display: BTreeMap<String, DisplayPosition>,
}

impl Default for PetSettings {
    fn default() -> Self {
        Self {
            selected_pet_id: default_selected_pet_id(),
            pure_mini_mode: false,
            mascot_width_px: default_mascot_width_px(),
            glass_tint_opacity: default_glass_tint_opacity(),
            visibility_mode: PetVisibilityMode::Always,
            auto_hide_pill_when_far: false,
            gaze_tracking_enabled: true,
            gentle_float_enabled: true,
            hover_jump_enabled: true,
            throw_physics_enabled: true,
            edge_stash_enabled: true,
            sound_effects_enabled: true,
            show_welcome_on_first_run: true,
            has_seen_welcome: false,
            stashed_edge: None,
            positions_by_display: BTreeMap::new(),
        }
    }
}

impl PetSettings {
    pub fn normalize(&mut self) {
        let trimmed_pet_id = self.selected_pet_id.trim();
        if trimmed_pet_id.is_empty() {
            self.selected_pet_id = default_selected_pet_id();
        } else if trimmed_pet_id.len() != self.selected_pet_id.len() {
            self.selected_pet_id = trimmed_pet_id.to_string();
        }
        if self.pure_mini_mode {
            self.stashed_edge = None;
        }
        if !self.mascot_width_px.is_finite() {
            self.mascot_width_px = default_mascot_width_px();
        } else {
            self.mascot_width_px = self.mascot_width_px.clamp(80.0, 224.0);
        }
        if !self.glass_tint_opacity.is_finite() {
            self.glass_tint_opacity = default_glass_tint_opacity();
        } else {
            self.glass_tint_opacity = self.glass_tint_opacity.clamp(0.05, 0.65);
        }
        self.positions_by_display
            .retain(|k, pos| !k.is_empty() && pos.center_x.is_finite() && pos.center_y.is_finite());
    }

    pub fn settings_dir() -> PathBuf {
        #[cfg(windows)]
        let userprofile = std::env::var_os("USERPROFILE");
        #[cfg(not(windows))]
        let userprofile = None;
        resolve_settings_dir(
            std::env::var_os("DSH_HOME"),
            userprofile,
            dirs::home_dir(),
            std::env::temp_dir(),
        )
    }

    pub fn custom_pets_dir() -> PathBuf {
        Self::settings_dir().join("pets")
    }

    pub fn appshots_dir() -> PathBuf {
        Self::settings_dir().join("appshots")
    }

    pub fn settings_file_path() -> PathBuf {
        Self::settings_dir().join("settings.json")
    }

    pub fn sessions_cache_path() -> PathBuf {
        Self::settings_dir().join("sessions_cache_v2.json")
    }

    pub fn load() -> Self {
        Self::load_from_path(&Self::settings_file_path())
    }

    pub fn load_from_path(path: &Path) -> Self {
        let Ok(bytes) = fs::read(path) else {
            return Self::default();
        };
        let mut parsed = serde_json::from_slice::<Self>(&bytes).unwrap_or_default();
        parsed.normalize();
        parsed
    }

    pub fn save(&self) -> Result<(), String> {
        self.save_to_path(&Self::settings_file_path())
    }

    pub fn save_to_path(&self, path: &Path) -> Result<(), String> {
        let mut copy = self.clone();
        copy.normalize();
        let json = serde_json::to_vec_pretty(&copy)
            .map_err(|e| format!("Failed to serialize settings: {}", e))?;
        atomic_write_private_file(path, &json)
    }
}

// MARK: - Sessions, Approvals & Bridge Wire Schema

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Idle,
    Running,
    Waiting,
    Review,
    Failed,
}

impl SessionStatus {
    pub fn from_wire_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "running" => Self::Running,
            "waiting" => Self::Waiting,
            "review" => Self::Review,
            "failed" => Self::Failed,
            _ => Self::Idle,
        }
    }

    pub fn priority(self) -> u8 {
        match self {
            Self::Failed => 5,
            Self::Waiting => 4,
            Self::Running => 3,
            Self::Review => 2,
            Self::Idle => 1,
        }
    }
}

impl Default for SessionStatus {
    fn default() -> Self {
        Self::Idle
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionActivity {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    #[serde(default)]
    pub status: SessionStatus,
    pub updated_at: f64,
    #[serde(default)]
    pub workspace_name: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub is_unread: bool,
    #[serde(default)]
    pub is_muted: bool,
    #[serde(default)]
    pub is_welcome_card: bool,
    #[serde(default)]
    pub is_waiting_approval: bool,
    #[serde(default)]
    pub has_canonical_title: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalSource {
    DshPlugin,
    Demo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApprovalRequest {
    pub id: String,
    pub conversation_id: String,
    pub conversation_title: String,
    pub tool_name: String,
    #[serde(rename = "actionBadgeZH")]
    pub action_badge_zh: String,
    pub summary: String,
    pub detail: String,
    pub created_at: f64,
    pub source: ApprovalSource,
    pub allow_label: String,
    pub deny_label: String,
    #[serde(default)]
    pub always_allow_label: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshSessionWireItem {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub updated_at: Option<f64>,
    #[serde(default)]
    pub workspace_name: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub is_unread: Option<bool>,
    #[serde(default)]
    pub is_muted: Option<bool>,
    #[serde(default)]
    pub is_waiting_approval: Option<bool>,
    #[serde(default)]
    pub has_canonical_title: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshApprovalWireItem {
    pub id: String,
    pub conversation_id: String,
    #[serde(default)]
    pub conversation_title: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default, rename = "actionBadgeZH")]
    pub action_badge_zh: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub created_at: Option<f64>,
    #[serde(default)]
    pub allow_label: Option<String>,
    #[serde(default)]
    pub deny_label: Option<String>,
    #[serde(default)]
    pub always_allow_label: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshEscalationWire {
    pub status: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshBridgeSnapshot {
    #[serde(default)]
    pub connected: Option<bool>,
    #[serde(default)]
    pub client_connected: Option<bool>,
    #[serde(default)]
    pub sessions: Option<Vec<DshSessionWireItem>>,
    #[serde(default)]
    pub pending_approvals: Option<Vec<DshApprovalWireItem>>,
    #[serde(default)]
    pub escalation: Option<DshEscalationWire>,
    #[serde(default)]
    pub timestamp: Option<f64>,
}

// MARK: - IPC Command & Event Payloads

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EscalationPayload {
    pub status: String,
    pub session_id: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatePayload {
    pub connected: bool,
    pub client_connected: bool,
    pub sessions: Vec<SessionActivity>,
    pub pending_approvals: Vec<PendingApprovalRequest>,
    pub escalation: Option<EscalationPayload>,
    pub latest_notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitiesPayload {
    pub is_wayland: bool,
    pub global_cursor: bool,
    pub absolute_position: bool,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalRectPayload {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickChatResult {
    pub ok: bool,
    pub session_id: Option<String>,
    pub error: Option<String>,
    pub clipboard_fallback_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub scale_factor: f64,
    pub is_primary: bool,
    pub full: PhysicalRectPayload,
    pub work_area: PhysicalRectPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorsPayload {
    pub monitors: Vec<MonitorInfo>,
    pub active_monitor_id: Option<String>,
    pub current_monitor_id: Option<String>,
    pub primary_monitor_id: Option<String>,
    pub win_x: i32,
    pub win_y: i32,
    pub scale_factor: f64,
    pub is_pure_wayland: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DragStateSnapshot {
    pub active: bool,
    pub cursor_x: f64,
    pub cursor_y: f64,
    pub win_x: i32,
    pub win_y: i32,
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DragStepResult {
    pub moved: bool,
    pub cursor_x: f64,
    pub cursor_y: f64,
    pub win_x: i32,
    pub win_y: i32,
    pub dx: f64,
    pub dy: f64,
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub os: String,
    pub arch: String,
    pub is_wayland: bool,
    pub is_xwayland: bool,
    pub is_pure_wayland: bool,
    pub supports_click_through: bool,
    pub supports_global_shortcut: bool,
    pub hotkey_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapPayload {
    pub settings: PetSettings,
    pub pets: Vec<PetDescriptor>,
    pub capabilities: CapabilitiesPayload,
    pub shortcut_label: String,
    pub is_visible: bool,
    pub bridge_port: u16,
    pub snapshot: BridgeStatePayload,
    pub monitors: MonitorsPayload,
    pub power_state: PowerStatePayload,
    pub welcome_just_shown: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorTickPayload {
    pub screen_x: f64,
    pub screen_y: f64,
    pub win_x: i32,
    pub win_y: i32,
    pub scale_factor: f64,
    pub near_pet: bool,
    pub inside_interactive: bool,
    pub distance_to_mascot_logical: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransientAnimationPayload {
    pub state: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDropPayload {
    pub phase: String,
    pub paths: Vec<String>,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayActionPayload {
    pub action: String,
    pub pet_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visible: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyPayload {
    pub action: String,
    pub shortcut: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerStatePayload {
    pub paused: bool,
    pub low_power_mode: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_defaults_and_clamping() {
        let mut s: PetSettings = serde_json::from_str(r#"{"unknownField": 123}"#).unwrap();
        assert_eq!(s.selected_pet_id, "whale-chan");
        assert!(!s.pure_mini_mode);
        assert_eq!(s.mascot_width_px, 112.0);
        assert_eq!(s.glass_tint_opacity, 0.24);
        assert!(s.gaze_tracking_enabled);
        assert!(s.gentle_float_enabled);
        assert!(s.hover_jump_enabled);
        assert!(s.throw_physics_enabled);
        assert!(s.edge_stash_enabled);
        assert!(s.sound_effects_enabled);
        assert_eq!(s.visibility_mode, PetVisibilityMode::Always);
        assert!(s.stashed_edge.is_none());

        s.mascot_width_px = 999.0;
        s.glass_tint_opacity = -2.0;
        s.selected_pet_id = "   ".to_string();
        s.positions_by_display.insert(
            "bad".to_string(),
            DisplayPosition {
                center_x: f64::NAN,
                center_y: 100.0,
            },
        );
        s.positions_by_display.insert(
            "win-primary".to_string(),
            DisplayPosition {
                center_x: 500.0,
                center_y: 400.0,
            },
        );
        s.normalize();
        assert_eq!(s.mascot_width_px, 224.0);
        assert_eq!(s.glass_tint_opacity, 0.05);
        assert_eq!(s.selected_pet_id, "whale-chan");
        assert!(!s.positions_by_display.contains_key("bad"));
        assert!(s.positions_by_display.contains_key("win-primary"));
    }

    #[test]
    fn settings_round_trip_camel_case_and_nan_fallback() {
        let temp_dir = std::env::temp_dir().join(format!("whale-pet-models-{}", unique_suffix()));
        let path = temp_dir.join("settings.json");

        let mut s = PetSettings::default();
        s.mascot_width_px = f64::INFINITY;
        s.visibility_mode = PetVisibilityMode::OnDemand;
        s.stashed_edge = Some(StashedEdge::Left);
        s.save_to_path(&path).unwrap();

        let raw = fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"visibilityMode\": \"on-demand\""));
        assert!(raw.contains("\"stashedEdge\": \"left\""));
        assert!(raw.contains("\"mascotWidthPx\": 112.0"));

        let loaded = PetSettings::load_from_path(&path);
        assert_eq!(loaded.visibility_mode, PetVisibilityMode::OnDemand);
        assert_eq!(loaded.stashed_edge, Some(StashedEdge::Left));
        assert_eq!(loaded.mascot_width_px, 112.0);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn approval_action_badge_zh_serializes_exact_case() {
        let item = PendingApprovalRequest {
            id: "a1".to_string(),
            conversation_id: "c1".to_string(),
            conversation_title: "t".to_string(),
            tool_name: "bash".to_string(),
            action_badge_zh: "权限确认 · bash".to_string(),
            summary: "ls".to_string(),
            detail: "ls".to_string(),
            created_at: 1700000000.0,
            source: ApprovalSource::DshPlugin,
            allow_label: "允许本次".to_string(),
            deny_label: "拒绝".to_string(),
            always_allow_label: None,
        };
        let json = serde_json::to_string(&item).unwrap();
        assert!(json.contains("\"actionBadgeZH\":\"权限确认 · bash\""));
        let wire: DshApprovalWireItem =
            serde_json::from_str(r#"{"id":"x","conversationId":"c","actionBadgeZH":"权限确认"}"#)
                .unwrap();
        assert_eq!(wire.action_badge_zh.as_deref(), Some("权限确认"));
    }

    #[test]
    fn sprite_version_detection() {
        assert_eq!(PetSpriteVersion::detect(1536, 1872), Some(PetSpriteVersion::V1));
        assert_eq!(PetSpriteVersion::detect(1536, 2288), Some(PetSpriteVersion::V2));
        assert_eq!(PetSpriteVersion::detect(1536, 3536), Some(PetSpriteVersion::V3));
        assert_eq!(PetSpriteVersion::detect(1536, 1000), None);
        assert_eq!(PetSpriteVersion::detect(1024, 3536), None);
    }

    #[test]
    fn settings_resilient_to_nulls_and_invalid_variants() {
        let raw = r#"{
            "selectedPetId": "  sakura-whale  ",
            "pureMiniMode": true,
            "mascotWidthPx": null,
            "glassTintOpacity": "bad",
            "visibilityMode": "bogus-mode",
            "gazeTrackingEnabled": null,
            "gentleFloatEnabled": false,
            "hoverJumpEnabled": "yes",
            "stashedEdge": "top",
            "positionsByDisplay": {
                "good": {"centerX": 120.0, "centerY": 240.0},
                "corrupt": {"centerX": null, "centerY": 100.0}
            }
        }"#;
        let mut s: PetSettings = serde_json::from_str(raw).unwrap();
        s.normalize();
        assert_eq!(s.selected_pet_id, "sakura-whale");
        assert!(s.pure_mini_mode);
        assert_eq!(s.mascot_width_px, 112.0);
        assert_eq!(s.glass_tint_opacity, 0.24);
        assert_eq!(s.visibility_mode, PetVisibilityMode::Always);
        assert!(s.gaze_tracking_enabled);
        assert!(!s.gentle_float_enabled);
        assert!(s.hover_jump_enabled);
        assert!(s.throw_physics_enabled);
        assert!(s.edge_stash_enabled);
        assert!(s.sound_effects_enabled);
        assert!(s.stashed_edge.is_none());
        assert_eq!(s.positions_by_display.len(), 1);
        assert!(s.positions_by_display.contains_key("good"));

        // pure_mini_mode clears stashed_edge on normalize
        let mut s2 = PetSettings::default();
        s2.pure_mini_mode = true;
        s2.stashed_edge = Some(StashedEdge::Left);
        s2.normalize();
        assert!(s2.stashed_edge.is_none());
    }

    #[test]
    fn settings_dir_resolution_precedence_and_temp_fallback() {
        let temp = PathBuf::from("/tmp/whale-fallback");
        let home = PathBuf::from("/home/alice");

        let from_dsh = resolve_settings_dir(
            Some(OsString::from("/custom/dsh")),
            Some(OsString::from("C:\\Users\\Alice")),
            Some(home.clone()),
            temp.clone(),
        );
        assert_eq!(from_dsh, PathBuf::from("/custom/dsh").join("whale-pet"));

        // Blank DSH_HOME is ignored.
        let from_home = resolve_settings_dir(
            Some(OsString::from("   ")),
            None,
            Some(home.clone()),
            temp.clone(),
        );
        assert_eq!(from_home, home.join(".dsh").join("whale-pet"));

        // Fallback uses temp_dir, never ".".
        let from_temp = resolve_settings_dir(None, None, None, temp.clone());
        assert_eq!(from_temp, temp.join(".dsh").join("whale-pet"));
        assert_ne!(from_temp, PathBuf::from(".").join(".dsh").join("whale-pet"));

        #[cfg(windows)]
        {
            let from_up = resolve_settings_dir(
                None,
                Some(OsString::from("C:\\Users\\Alice")),
                Some(home),
                temp,
            );
            assert_eq!(
                from_up,
                PathBuf::from("C:\\Users\\Alice")
                    .join(".dsh")
                    .join("whale-pet")
            );
        }
    }

    #[test]
    fn desktop_log_appends_rotates_and_refuses_non_files() {
        let temp_dir = std::env::temp_dir().join(format!("whale-pet-log-{}", unique_suffix()));
        let log_path = temp_dir.join("desktop.log");
        let rotated_path = temp_dir.join("desktop.log.1");

        append_desktop_log_to_dir(&temp_dir, "line1\nforged\rline");
        let content = fs::read_to_string(&log_path).unwrap();
        assert!(content.contains("line1 forged line"));
        assert_eq!(content.lines().count(), 1);

        // Seed file over 128 KiB to verify single rotation to desktop.log.1.
        fs::write(&log_path, vec![b'x'; (MAX_DESKTOP_LOG_BYTES as usize) + 16]).unwrap();
        append_desktop_log_to_dir(&temp_dir, "after rotation");
        assert!(rotated_path.is_file());
        assert_eq!(
            fs::metadata(&rotated_path).unwrap().len(),
            MAX_DESKTOP_LOG_BYTES + 16
        );
        let fresh = fs::read_to_string(&log_path).unwrap();
        assert!(fresh.contains("after rotation"));
        assert!(fresh.len() < 256);

        // Refuses non-file (directory) at desktop.log without erroring.
        let dir_case = temp_dir.join("dir-case");
        fs::create_dir_all(dir_case.join("desktop.log")).unwrap();
        append_desktop_log_to_dir(&dir_case, "should be ignored");
        assert!(dir_case.join("desktop.log").is_dir());

        #[cfg(unix)]
        {
            let sym_case = temp_dir.join("sym-case");
            fs::create_dir_all(&sym_case).unwrap();
            let target = sym_case.join("victim.txt");
            fs::write(&target, "untouched").unwrap();
            std::os::unix::fs::symlink(&target, sym_case.join("desktop.log")).unwrap();
            append_desktop_log_to_dir(&sym_case, "must not follow symlink");
            assert_eq!(fs::read_to_string(&target).unwrap(), "untouched");
        }

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn bootstrap_payload_serializes_power_state_camel_case() {
        let payload = BootstrapPayload {
            settings: PetSettings::default(),
            pets: Vec::new(),
            capabilities: CapabilitiesPayload {
                is_wayland: false,
                global_cursor: true,
                absolute_position: true,
                platform: "windows".to_string(),
            },
            shortcut_label: "Alt+Shift+Space".to_string(),
            is_visible: true,
            bridge_port: DEFAULT_BRIDGE_PORT,
            snapshot: BridgeStatePayload {
                connected: false,
                client_connected: false,
                sessions: Vec::new(),
                pending_approvals: Vec::new(),
                escalation: None,
                latest_notice: None,
            },
            monitors: MonitorsPayload {
                monitors: Vec::new(),
                active_monitor_id: None,
                current_monitor_id: None,
                primary_monitor_id: None,
                win_x: 0,
                win_y: 0,
                scale_factor: 1.0,
                is_pure_wayland: false,
            },
            power_state: PowerStatePayload {
                paused: false,
                low_power_mode: true,
            },
            welcome_just_shown: false,
        };
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("\"powerState\":{\"paused\":false,\"lowPowerMode\":true}"));
    }
}
