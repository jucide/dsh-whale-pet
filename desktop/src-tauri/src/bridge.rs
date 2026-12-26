use crate::models::{
    atomic_write_private_file, now_epoch_secs, unique_suffix, ApprovalSource, BridgeStatePayload,
    DshBridgeSnapshot, EscalationPayload, PendingApprovalRequest, PetSettings, QuickChatResult,
    RuntimeConfig, SessionActivity, SessionStatus,
};
use crate::platform;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const MAX_HEADER_BYTES: usize = 65_536;
pub const MAX_BODY_BYTES: usize = 512_000;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_PUSH_CONNECTIONS: usize = 16;
const READ_DEADLINE: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(3);
const CACHE_DEBOUNCE: Duration = Duration::from_millis(500);
const MAX_SESSIONS: usize = 14;

struct PushConnGuard {
    active: Arc<AtomicUsize>,
}

impl Drop for PushConnGuard {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::AcqRel);
    }
}

pub fn sanitize_bridge_token(raw: &str) -> String {
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        String::new()
    } else {
        raw.to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHttpHeaders {
    pub target: String,
    pub content_length: usize,
    pub host: String,
    pub token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpReject {
    pub status_code: u16,
    pub reason: &'static str,
    pub message: &'static str,
}

impl HttpReject {
    const fn new(status_code: u16, reason: &'static str, message: &'static str) -> Self {
        Self {
            status_code,
            reason,
            message,
        }
    }
}

pub fn constant_time_equal(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.is_empty() || ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_valid_port(raw: &str) -> bool {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    matches!(raw.parse::<u16>(), Ok(p) if p >= 1)
}

fn is_http_tchar(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

pub fn is_allowed_loopback_host(raw: &str) -> bool {
    let s = raw.trim_matches(|c| c == ' ' || c == '\t').to_ascii_lowercase();
    if s == "127.0.0.1" || s == "localhost" || s == "[::1]" {
        return true;
    }
    if s.contains('/')
        || s.contains('@')
        || s.contains('?')
        || s.contains('#')
        || s.contains(' ')
        || s.contains('\t')
    {
        return false;
    }
    if let Some(port) = s.strip_prefix("[::1]:") {
        return is_valid_port(port);
    }
    if let Some((host, port)) = s.split_once(':') {
        if port.contains(':') {
            return false;
        }
        return (host == "127.0.0.1" || host == "localhost") && is_valid_port(port);
    }
    false
}

/// Strictly validates incoming HTTP/1.1 request headers for the loopback push receiver.
pub fn parse_http_headers(raw_headers: &str) -> Result<ParsedHttpHeaders, HttpReject> {
    if raw_headers.is_empty() {
        return Err(HttpReject::new(400, "Bad Request", "empty headers"));
    }

    let lines: Vec<&str> = raw_headers.split("\r\n").collect();
    if lines.iter().any(|l| l.contains('\n') || l.contains('\r')) {
        return Err(HttpReject::new(
            400,
            "Bad Request",
            "malformed header line",
        ));
    }

    let mut req_parts = lines[0].split(' ');
    let method = req_parts.next().unwrap_or("");
    let target = req_parts.next().unwrap_or("");
    let version = req_parts.next().unwrap_or("");
    if method.is_empty() || target.is_empty() || version.is_empty() || req_parts.next().is_some() {
        return Err(HttpReject::new(
            400,
            "Bad Request",
            "malformed request line",
        ));
    }
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err(HttpReject::new(
            400,
            "Bad Request",
            "unsupported HTTP version",
        ));
    }
    if method != "POST" {
        return Err(HttpReject::new(
            405,
            "Method Not Allowed",
            "method not allowed",
        ));
    }
    if !target.starts_with('/')
        || target
            .bytes()
            .any(|b| b < 0x20 || b == 0x7f || b.is_ascii_whitespace())
    {
        return Err(HttpReject::new(
            400,
            "Bad Request",
            "invalid request target",
        ));
    }

    let mut content_length: Option<usize> = None;
    let mut has_origin_or_fetch_site = false;
    let mut host: Option<String> = None;
    let mut token: Option<String> = None;

    for line in &lines[1..] {
        if line.is_empty() {
            return Err(HttpReject::new(
                400,
                "Bad Request",
                "unexpected empty header line",
            ));
        }
        let Some((name_raw, value_raw)) = line.split_once(':') else {
            return Err(HttpReject::new(
                400,
                "Bad Request",
                "malformed header separator",
            ));
        };
        if name_raw.is_empty() || !name_raw.bytes().all(is_http_tchar) {
            return Err(HttpReject::new(
                400,
                "Bad Request",
                "invalid header name",
            ));
        }
        if value_raw
            .bytes()
            .any(|b| (b < 0x20 && b != b'\t') || b == 0x7f)
        {
            return Err(HttpReject::new(
                400,
                "Bad Request",
                "invalid header value",
            ));
        }

        let name = name_raw.to_ascii_lowercase();
        let value = value_raw.trim_matches(|c| c == ' ' || c == '\t');

        match name.as_str() {
            "content-length" => {
                if content_length.is_some() {
                    return Err(HttpReject::new(
                        400,
                        "Bad Request",
                        "duplicate content-length",
                    ));
                }
                if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(HttpReject::new(
                        400,
                        "Bad Request",
                        "invalid content-length",
                    ));
                }
                let parsed = value.parse::<usize>().map_err(|_| {
                    HttpReject::new(400, "Bad Request", "content-length overflow")
                })?;
                content_length = Some(parsed);
            }
            "transfer-encoding" => {
                return Err(HttpReject::new(
                    400,
                    "Bad Request",
                    "transfer-encoding not allowed",
                ));
            }
            "origin" | "sec-fetch-site" => {
                has_origin_or_fetch_site = true;
            }
            "host" => {
                if host.is_some() {
                    return Err(HttpReject::new(400, "Bad Request", "duplicate host"));
                }
                host = Some(value.to_string());
            }
            "x-whale-token" => {
                if token.is_some() {
                    return Err(HttpReject::new(
                        400,
                        "Bad Request",
                        "duplicate auth token header",
                    ));
                }
                token = Some(value.to_string());
            }
            _ => {}
        }
    }

    let Some(host_value) = host else {
        return Err(HttpReject::new(400, "Bad Request", "missing host header"));
    };
    let expected_len = content_length.unwrap_or(0);
    if expected_len > MAX_BODY_BYTES {
        return Err(HttpReject::new(
            413,
            "Payload Too Large",
            "payload too large",
        ));
    }
    if has_origin_or_fetch_site {
        return Err(HttpReject::new(
            403,
            "Forbidden",
            "browser origin blocked",
        ));
    }
    if !is_allowed_loopback_host(&host_value) {
        return Err(HttpReject::new(
            403,
            "Forbidden",
            "non-loopback host rejected",
        ));
    }

    Ok(ParsedHttpHeaders {
        target: target.to_string(),
        content_length: expected_len,
        host: host_value,
        token,
    })
}

/// Fail-closed token verification: empty or control-char server token always rejects with 401.
pub fn verify_push_token(expected_token: &str, provided: Option<&str>) -> Result<(), HttpReject> {
    if expected_token.is_empty() || expected_token.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(HttpReject::new(401, "Unauthorized", "unauthorized"));
    }
    match provided {
        Some(t) if constant_time_equal(t, expected_token) => Ok(()),
        _ => Err(HttpReject::new(401, "Unauthorized", "unauthorized")),
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn send_http_json(stream: &mut TcpStream, status_code: u16, reason: &str, json: &str) {
    let resp = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status_code,
        reason,
        json.len(),
        json
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn reject_http(stream: &mut TcpStream, rej: HttpReject) {
    let body = format!(r#"{{"ok":false,"error":"{}"}}"#, rej.message);
    send_http_json(stream, rej.status_code, rej.reason, &body);
}

fn remaining_read_timeout(deadline: Instant) -> Option<Duration> {
    let now = Instant::now();
    if now >= deadline {
        None
    } else {
        Some((deadline - now).max(Duration::from_millis(1)))
    }
}

fn decode_chunked_body(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        let rest = raw.get(pos..)?;
        let line_end = rest.windows(2).position(|w| w == b"\r\n")?;
        let size_line = std::str::from_utf8(&rest[..line_end]).ok()?;
        let size_hex = size_line.split(';').next()?.trim();
        if size_hex.is_empty() || !size_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let chunk_len = usize::from_str_radix(size_hex, 16).ok()?;
        pos += line_end + 2;
        if chunk_len == 0 {
            return if raw
                .get(pos..)
                .is_some_and(|t| t.starts_with(b"\r\n") || find_header_end(t).is_some())
            {
                Some(out)
            } else {
                None
            };
        }
        let end = pos.checked_add(chunk_len)?;
        if end > raw.len() || out.len().saturating_add(chunk_len) > MAX_RESPONSE_BYTES {
            return None;
        }
        out.extend_from_slice(&raw[pos..end]);
        if raw.get(end..end.checked_add(2)?) != Some(b"\r\n") {
            return None;
        }
        pos = end + 2;
    }
}

fn http_loopback_request(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<(u16, Vec<u8>), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("bridge connect failed: {}", e))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let payload = body.unwrap_or(&[]);
    let mut req = format!(
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n",
        method, path, port
    );
    if !token.is_empty() && !token.bytes().any(|b| b < 0x20 || b == 0x7f) {
        req.push_str(&format!("X-Whale-Token: {}\r\n", token));
    }
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("bridge write header failed: {}", e))?;
    if !payload.is_empty() {
        stream
            .write_all(payload)
            .map_err(|e| format!("bridge write body failed: {}", e))?;
    }
    let _ = stream.flush();

    let deadline = Instant::now() + timeout;
    let mut raw = Vec::with_capacity(4096);
    let mut chunk = [0u8; 8192];
    let mut header_end: Option<usize> = None;
    let mut status_code: u16 = 0;
    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;

    loop {
        let Some(rem) = remaining_read_timeout(deadline) else {
            return Err("bridge response timed out".to_string());
        };
        let _ = stream.set_read_timeout(Some(rem));
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if raw.len().saturating_add(n) > MAX_RESPONSE_BYTES {
                    return Err("bridge response exceeded size cap".to_string());
                }
                let prev_len = raw.len();
                raw.extend_from_slice(&chunk[..n]);

                let sep = if let Some(s) = header_end {
                    s
                } else {
                    let search_start = prev_len.saturating_sub(3);
                    if let Some(rel) = find_header_end(&raw[search_start..]) {
                        let s = search_start + rel;
                        let header_str = std::str::from_utf8(&raw[..s])
                            .map_err(|_| "non-UTF8 HTTP response headers".to_string())?;
                        let mut lines = header_str.split("\r\n");
                        let status_line = lines.next().unwrap_or("");
                        status_code = status_line
                            .split_ascii_whitespace()
                            .nth(1)
                            .and_then(|st| st.parse::<u16>().ok())
                            .ok_or_else(|| "missing HTTP status code".to_string())?;
                        for line in lines {
                            if let Some((k, v)) = line.split_once(':') {
                                let key = k.trim_matches(|c| c == ' ' || c == '\t');
                                let val = v.trim_matches(|c| c == ' ' || c == '\t');
                                if key.eq_ignore_ascii_case("transfer-encoding")
                                    && val.to_ascii_lowercase().contains("chunked")
                                {
                                    is_chunked = true;
                                } else if key.eq_ignore_ascii_case("content-length") {
                                    if !val.is_empty() && val.bytes().all(|b| b.is_ascii_digit()) {
                                        let cl = val.parse::<usize>().map_err(|_| {
                                            "HTTP response content-length overflow".to_string()
                                        })?;
                                        if cl > MAX_RESPONSE_BYTES {
                                            return Err(
                                                "bridge response exceeded size cap".to_string()
                                            );
                                        }
                                        content_length = Some(cl);
                                    } else {
                                        return Err("invalid HTTP content-length".to_string());
                                    }
                                }
                            }
                        }
                        if is_chunked {
                            content_length = None;
                        }
                        header_end = Some(s);
                        s
                    } else {
                        continue;
                    }
                };

                if !is_chunked {
                    if let Some(cl) = content_length {
                        if raw.len().saturating_sub(sep + 4) >= cl {
                            break;
                        }
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("bridge read failed: {}", e)),
        }
    }

    let sep = header_end.ok_or_else(|| "invalid HTTP response".to_string())?;
    let body_slice = &raw[sep + 4..];
    let decoded = if is_chunked {
        decode_chunked_body(body_slice)
            .ok_or_else(|| "invalid or truncated chunked HTTP response".to_string())?
    } else if let Some(cl) = content_length {
        if body_slice.len() < cl {
            return Err("truncated HTTP response body".to_string());
        }
        body_slice[..cl].to_vec()
    } else {
        body_slice.to_vec()
    };

    Ok((status_code, decoded))
}

fn sort_and_cap_sessions(sessions: &mut Vec<SessionActivity>) {
    sessions.sort_by(|a, b| {
        b.is_welcome_card
            .cmp(&a.is_welcome_card)
            .then_with(|| b.status.priority().cmp(&a.status.priority()))
            .then_with(|| {
                b.updated_at
                    .partial_cmp(&a.updated_at)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    if sessions.len() > MAX_SESSIONS {
        sessions.truncate(MAX_SESSIONS);
    }
}

struct BridgeInner {
    sessions: Vec<SessionActivity>,
    pending_approvals: Vec<PendingApprovalRequest>,
    is_connected_to_plugin: bool,
    is_client_bridge_connected: bool,
    latest_notice: Option<String>,
    muted_session_ids: HashSet<String>,
    disconnected_streak: u32,
    last_saved_sessions_json: Option<Vec<u8>>,
    cache_dirty_at: Option<Instant>,
}

impl BridgeInner {
    fn to_payload(&self, escalation: Option<EscalationPayload>) -> BridgeStatePayload {
        BridgeStatePayload {
            connected: self.is_connected_to_plugin,
            client_connected: self.is_client_bridge_connected,
            sessions: self.sessions.clone(),
            pending_approvals: self.pending_approvals.clone(),
            escalation,
            latest_notice: self.latest_notice.clone(),
        }
    }

    fn mark_cache_dirty(&mut self) {
        self.cache_dirty_at = Some(Instant::now());
    }

    fn prepare_cache_write_candidate(&mut self) -> Option<(Vec<u8>, Instant)> {
        let dirty_at = self.cache_dirty_at?;
        let to_save: Vec<&SessionActivity> = self
            .sessions
            .iter()
            .filter(|s| !s.is_welcome_card && !s.id.starts_with("demo-"))
            .collect();
        let data = serde_json::to_vec(&to_save).ok()?;
        if self.last_saved_sessions_json.as_deref() == Some(data.as_slice()) {
            self.cache_dirty_at = None;
            return None;
        }
        Some((data, dirty_at))
    }
}

type StateCallback = Arc<dyn Fn(BridgeStatePayload) + Send + Sync>;
type WaveCallback = Arc<dyn Fn(String, u64) + Send + Sync>;
type ShutdownCallback = Arc<dyn Fn() + Send + Sync>;

pub struct BridgeService {
    bridge_port: u16,
    push_port: u16,
    bridge_token: String,
    cache_io_lock: Mutex<()>,
    inner: Mutex<BridgeInner>,
    shutdown: AtomicBool,
    poll_signal: (Mutex<u64>, Condvar),
    cache_signal: (Mutex<u64>, Condvar),
    on_state_changed: Mutex<Option<StateCallback>>,
    on_wave: Mutex<Option<WaveCallback>>,
    on_shutdown: Mutex<Option<ShutdownCallback>>,
}

impl BridgeService {
    pub fn new(config: &RuntimeConfig) -> Arc<Self> {
        let cache_path = PetSettings::sessions_cache_path();
        let (initial_sessions, initial_bytes) = Self::load_cached_sessions(&cache_path);
        let initial_muted: HashSet<String> = initial_sessions
            .iter()
            .filter(|s| s.is_muted)
            .map(|s| s.id.clone())
            .collect();

        Arc::new(Self {
            bridge_port: config.bridge_port,
            push_port: config.push_port,
            bridge_token: sanitize_bridge_token(&config.bridge_token),
            cache_io_lock: Mutex::new(()),
            inner: Mutex::new(BridgeInner {
                sessions: initial_sessions,
                pending_approvals: Vec::new(),
                is_connected_to_plugin: false,
                is_client_bridge_connected: false,
                latest_notice: None,
                muted_session_ids: initial_muted,
                disconnected_streak: 0,
                last_saved_sessions_json: initial_bytes,
                cache_dirty_at: None,
            }),
            shutdown: AtomicBool::new(false),
            poll_signal: (Mutex::new(0), Condvar::new()),
            cache_signal: (Mutex::new(0), Condvar::new()),
            on_state_changed: Mutex::new(None),
            on_wave: Mutex::new(None),
            on_shutdown: Mutex::new(None),
        })
    }

    pub fn set_callbacks(&self, on_state_changed: StateCallback, on_wave: WaveCallback) {
        if let Ok(mut cb) = self.on_state_changed.lock() {
            *cb = Some(on_state_changed);
        }
        if let Ok(mut cb) = self.on_wave.lock() {
            *cb = Some(on_wave);
        }
    }

    pub fn set_shutdown_callback(&self, on_shutdown: ShutdownCallback) {
        if let Ok(mut cb) = self.on_shutdown.lock() {
            *cb = Some(on_shutdown);
        }
    }

    fn load_cached_sessions(path: &Path) -> (Vec<SessionActivity>, Option<Vec<u8>>) {
        let Ok(bytes) = fs::read(path) else {
            return (Vec::new(), None);
        };
        let Ok(parsed) = serde_json::from_slice::<Vec<SessionActivity>>(&bytes) else {
            return (Vec::new(), None);
        };
        let filtered: Vec<SessionActivity> = parsed
            .into_iter()
            .filter(|s| !s.is_welcome_card && !s.id.starts_with("demo-"))
            .collect();
        (filtered, Some(bytes))
    }

    fn emit_state(&self, payload: BridgeStatePayload) {
        let cb = self.on_state_changed.lock().ok().and_then(|g| g.clone());
        if let Some(f) = cb {
            f(payload);
        }
    }

    fn emit_wave(&self, state: &str, duration_ms: u64) {
        let cb = self.on_wave.lock().ok().and_then(|g| g.clone());
        if let Some(f) = cb {
            f(state.to_string(), duration_ms);
        }
    }

    fn notify_poll(&self) {
        let (lock, cvar) = &self.poll_signal;
        if let Ok(mut g) = lock.lock() {
            *g = g.wrapping_add(1);
            cvar.notify_all();
        }
    }

    fn notify_cache(&self) {
        let (lock, cvar) = &self.cache_signal;
        if let Ok(mut g) = lock.lock() {
            *g = g.wrapping_add(1);
            cvar.notify_all();
        }
    }

    pub fn snapshot(&self) -> BridgeStatePayload {
        self.inner
            .lock()
            .map(|g| g.to_payload(None))
            .unwrap_or(BridgeStatePayload {
                connected: false,
                client_connected: false,
                sessions: Vec::new(),
                pending_approvals: Vec::new(),
                escalation: None,
                latest_notice: None,
            })
    }

    pub fn bridge_port(&self) -> u16 {
        self.bridge_port
    }

    pub fn start(self: &Arc<Self>) {
        self.spawn_push_server();
        self.spawn_poll_loop();
        self.spawn_cache_flusher();
    }

    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.notify_poll();
        self.notify_cache();
        // Wake the push listener accept loop so it exits promptly.
        let addr = SocketAddr::from(([127, 0, 0, 1], self.push_port));
        let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(80));
        self.flush_cache_now();
    }

    pub fn flush_cache_now(&self) {
        let Ok(_io_guard) = self.cache_io_lock.lock() else {
            return;
        };
        let candidate = self
            .inner
            .lock()
            .ok()
            .and_then(|mut g| g.prepare_cache_write_candidate());
        let Some((bytes, dirty_at)) = candidate else {
            return;
        };
        if atomic_write_private_file(&PetSettings::sessions_cache_path(), &bytes).is_ok() {
            if let Ok(mut g) = self.inner.lock() {
                g.last_saved_sessions_json = Some(bytes);
                if g.cache_dirty_at == Some(dirty_at) {
                    g.cache_dirty_at = None;
                }
            }
        }
    }

    fn spawn_cache_flusher(self: &Arc<Self>) {
        let svc = Arc::clone(self);
        std::thread::Builder::new()
            .name("whale-cache-flusher".to_string())
            .spawn(move || loop {
                let seen_gen = svc.cache_signal.0.lock().map(|g| *g).unwrap_or(0);
                if svc.shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let wait_dur = {
                    let dirty_at = svc.inner.lock().ok().and_then(|g| g.cache_dirty_at);
                    match dirty_at {
                        None => Duration::from_secs(3600),
                        Some(t) => {
                            let elapsed = t.elapsed();
                            if elapsed >= CACHE_DEBOUNCE {
                                svc.flush_cache_now();
                                continue;
                            }
                            CACHE_DEBOUNCE - elapsed
                        }
                    }
                };
                let (lock, cvar) = &svc.cache_signal;
                if let Ok(guard) = lock.lock() {
                    if *guard == seen_gen {
                        let _ = cvar.wait_timeout(guard, wait_dur);
                    }
                }
            })
            .ok();
    }

    fn spawn_push_server(self: &Arc<Self>) {
        let svc = Arc::clone(self);
        let port = self.push_port;
        std::thread::Builder::new()
            .name("whale-push-server".to_string())
            .spawn(move || {
                let addr = SocketAddr::from(([127, 0, 0, 1], port));
                let listener = match TcpListener::bind(addr) {
                    Ok(l) => l,
                    Err(e) => {
                        eprintln!("[DshBridge] Push receiver bind 127.0.0.1:{} failed: {}", port, e);
                        return;
                    }
                };
                let active_conns = Arc::new(AtomicUsize::new(0));
                for incoming in listener.incoming() {
                    if svc.shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(mut stream) = incoming else {
                        std::thread::sleep(Duration::from_millis(50));
                        continue;
                    };
                    let prev = active_conns.fetch_add(1, Ordering::AcqRel);
                    if prev >= MAX_PUSH_CONNECTIONS {
                        active_conns.fetch_sub(1, Ordering::AcqRel);
                        let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
                        send_http_json(
                            &mut stream,
                            503,
                            "Service Unavailable",
                            r#"{"ok":false,"error":"too many connections"}"#,
                        );
                        continue;
                    }
                    let guard = PushConnGuard {
                        active: Arc::clone(&active_conns),
                    };
                    let conn_svc = Arc::clone(&svc);
                    let _ = std::thread::Builder::new()
                        .name("whale-push-conn".to_string())
                        .spawn(move || {
                            let _guard = guard;
                            conn_svc.handle_push_connection(stream);
                        });
                }
            })
            .ok();
    }

    fn handle_push_connection(&self, mut stream: TcpStream) {
        let deadline = Instant::now() + READ_DEADLINE;
        let _ = stream.set_read_timeout(Some(READ_DEADLINE));
        let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));

        let mut buf = Vec::with_capacity(4096);
        let mut temp = [0u8; 8192];
        let mut header_end: Option<usize> = None;

        while header_end.is_none() {
            let Some(rem) = remaining_read_timeout(deadline) else {
                return;
            };
            let _ = stream.set_read_timeout(Some(rem));
            match stream.read(&mut temp) {
                Ok(0) => return,
                Ok(n) => {
                    let prev_len = buf.len();
                    buf.extend_from_slice(&temp[..n]);
                    let search_start = prev_len.saturating_sub(3);
                    if let Some(rel) = find_header_end(&buf[search_start..]) {
                        let pos = search_start + rel;
                        if pos > MAX_HEADER_BYTES {
                            reject_http(
                                &mut stream,
                                HttpReject::new(
                                    431,
                                    "Request Header Fields Too Large",
                                    "headers too large",
                                ),
                            );
                            return;
                        }
                        header_end = Some(pos);
                    } else if buf.len() > MAX_HEADER_BYTES + 4 {
                        reject_http(
                            &mut stream,
                            HttpReject::new(
                                431,
                                "Request Header Fields Too Large",
                                "headers too large",
                            ),
                        );
                        return;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return,
            }
        }

        let Some(sep) = header_end else {
            return;
        };
        let Ok(header_str) = std::str::from_utf8(&buf[..sep]) else {
            reject_http(
                &mut stream,
                HttpReject::new(400, "Bad Request", "invalid header encoding"),
            );
            return;
        };

        let parsed = match parse_http_headers(header_str) {
            Ok(p) => p,
            Err(rej) => {
                reject_http(&mut stream, rej);
                return;
            }
        };

        if let Err(rej) = verify_push_token(&self.bridge_token, parsed.token.as_deref()) {
            reject_http(&mut stream, rej);
            return;
        }

        if parsed.target != "/state" && parsed.target != "/shutdown" {
            reject_http(&mut stream, HttpReject::new(404, "Not Found", "not found"));
            return;
        }

        let body_start = sep + 4;
        let expected_len = parsed.content_length;
        let needed_total = body_start + expected_len;

        while buf.len() < needed_total {
            let Some(rem) = remaining_read_timeout(deadline) else {
                return;
            };
            let _ = stream.set_read_timeout(Some(rem));
            match stream.read(&mut temp) {
                Ok(0) => {
                    reject_http(
                        &mut stream,
                        HttpReject::new(400, "Bad Request", "incomplete request body"),
                    );
                    return;
                }
                Ok(n) => {
                    let take = n.min(needed_total - buf.len());
                    buf.extend_from_slice(&temp[..take]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return,
            }
        }

        send_http_json(&mut stream, 200, "OK", r#"{"ok":true}"#);

        if parsed.target == "/shutdown" {
            drop(stream);
            if !self.shutdown.swap(true, Ordering::SeqCst) {
                self.notify_poll();
                self.notify_cache();
                self.flush_cache_now();
                let cb = self.on_shutdown.lock().ok().and_then(|g| g.clone());
                if let Some(f) = cb {
                    std::thread::Builder::new()
                        .name("whale-remote-shutdown".to_string())
                        .spawn(move || {
                            f();
                        })
                        .ok();
                }
            }
            return;
        }

        if expected_len > 0 {
            let body_slice = &buf[body_start..body_start + expected_len];
            if let Ok(snap) = serde_json::from_slice::<DshBridgeSnapshot>(body_slice) {
                self.apply_plugin_snapshot(snap);
            }
        }
    }

    fn spawn_poll_loop(self: &Arc<Self>) {
        let svc = Arc::clone(self);
        std::thread::Builder::new()
            .name("whale-bridge-poll".to_string())
            .spawn(move || {
                // Immediate initial refresh on startup.
                svc.refresh_state_from_plugin();

                loop {
                    let seen_gen = svc.poll_signal.0.lock().map(|g| *g).unwrap_or(0);
                    if svc.shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    let wait_dur = {
                        let Ok(g) = svc.inner.lock() else {
                            break;
                        };
                        if g.is_connected_to_plugin {
                            Duration::from_secs(60)
                        } else {
                            let shift = g.disconnected_streak.min(3);
                            Duration::from_secs((15u64 << shift).min(120))
                        }
                    };
                    let (lock, cvar) = &svc.poll_signal;
                    if let Ok(guard) = lock.lock() {
                        if *guard == seen_gen {
                            let _ = cvar.wait_timeout(guard, wait_dur);
                        }
                    }
                    if svc.shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    svc.refresh_state_from_plugin();
                }
            })
            .ok();
    }

    pub fn refresh_state_from_plugin(&self) {
        let res = http_loopback_request(
            self.bridge_port,
            "GET",
            "/api/state",
            &self.bridge_token,
            None,
            Duration::from_millis(2500),
        );

        match res {
            Ok((status, body)) if (200..300).contains(&status) => {
                if let Ok(snap) = serde_json::from_slice::<DshBridgeSnapshot>(&body) {
                    if let Ok(mut g) = self.inner.lock() {
                        g.disconnected_streak = 0;
                    }
                    self.apply_plugin_snapshot(snap);
                    return;
                }
            }
            _ => {}
        }

        let changed = self
            .inner
            .lock()
            .ok()
            .and_then(|mut g| {
                g.disconnected_streak = g.disconnected_streak.saturating_add(1).min(10);
                if g.is_connected_to_plugin {
                    g.is_connected_to_plugin = false;
                    Some(g.to_payload(None))
                } else {
                    None
                }
            });
        if let Some(payload) = changed {
            self.emit_state(payload);
        }
    }

    pub fn apply_plugin_snapshot(&self, snap: DshBridgeSnapshot) {
        let mut emit_payload: Option<BridgeStatePayload> = None;
        let mut should_wave = false;
        let mut should_flush_cache = false;

        if let Ok(mut g) = self.inner.lock() {
            let mut changed = false;
            let next_connected = snap.connected.unwrap_or(true);
            if next_connected {
                g.disconnected_streak = 0;
                if g.latest_notice.is_some() {
                    g.latest_notice = None;
                    changed = true;
                }
            }
            if g.is_connected_to_plugin != next_connected {
                g.is_connected_to_plugin = next_connected;
                changed = true;
            }
            if let Some(cc) = snap.client_connected {
                if g.is_client_bridge_connected != cc {
                    g.is_client_bridge_connected = cc;
                    changed = true;
                }
            }

            if let Some(wire_sessions) = snap.sessions {
                let welcome_cards: Vec<SessionActivity> = g
                    .sessions
                    .iter()
                    .filter(|s| s.is_welcome_card)
                    .cloned()
                    .collect();
                let demo_cards: Vec<SessionActivity> = g
                    .sessions
                    .iter()
                    .filter(|s| s.id.starts_with("demo-"))
                    .cloned()
                    .collect();
                let prev_updated_at: HashMap<String, f64> =
                    g.sessions.iter().map(|s| (s.id.clone(), s.updated_at)).collect();

                let mut mapped: Vec<SessionActivity> = wire_sessions
                    .into_iter()
                    .map(|w| {
                        let is_muted = g.muted_session_ids.contains(&w.id)
                            || w.is_muted.unwrap_or(false);
                        let updated_at = w
                            .updated_at
                            .or_else(|| prev_updated_at.get(&w.id).copied())
                            .unwrap_or(0.0);
                        SessionActivity {
                            id: w.id,
                            title: w.title.unwrap_or_else(|| "DeepSeek 会话".to_string()),
                            subtitle: w
                                .subtitle
                                .unwrap_or_else(|| "点击在 DeepSeek Harness 打开".to_string()),
                            status: w
                                .status
                                .as_deref()
                                .map(SessionStatus::from_wire_str)
                                .unwrap_or(SessionStatus::Idle),
                            updated_at,
                            workspace_name: w.workspace_name,
                            tool_name: w.tool_name,
                            error_message: w.error_message,
                            is_unread: w.is_unread.unwrap_or(false),
                            is_muted,
                            is_welcome_card: false,
                            is_waiting_approval: w.is_waiting_approval.unwrap_or(false),
                            has_canonical_title: w.has_canonical_title.unwrap_or(false),
                        }
                    })
                    .collect();

                if !prev_updated_at.is_empty()
                    && mapped.iter().any(|s| !prev_updated_at.contains_key(&s.id))
                {
                    should_wave = true;
                }

                let mut combined = welcome_cards;
                combined.append(&mut mapped);
                for d in demo_cards {
                    if !combined.iter().any(|s| s.id == d.id) {
                        combined.push(d);
                    }
                }
                sort_and_cap_sessions(&mut combined);

                if g.sessions != combined {
                    g.sessions = combined;
                    g.mark_cache_dirty();
                    should_flush_cache = true;
                    changed = true;
                }
            }

            if let Some(wire_approvals) = snap.pending_approvals {
                let existing_demo: Vec<PendingApprovalRequest> = g
                    .pending_approvals
                    .iter()
                    .filter(|a| a.source == ApprovalSource::Demo)
                    .cloned()
                    .collect();
                let prev_created_at: HashMap<String, f64> = g
                    .pending_approvals
                    .iter()
                    .map(|a| (a.id.clone(), a.created_at))
                    .collect();
                let mut combined: Vec<PendingApprovalRequest> = wire_approvals
                    .into_iter()
                    .map(|a| {
                        let summary = a
                            .summary
                            .clone()
                            .unwrap_or_else(|| "等待用户确认".to_string());
                        let detail = a.detail.unwrap_or_else(|| summary.clone());
                        let created_at = a
                            .created_at
                            .or_else(|| prev_created_at.get(&a.id).copied())
                            .unwrap_or(0.0);
                        PendingApprovalRequest {
                            id: a.id,
                            conversation_id: a.conversation_id,
                            conversation_title: a
                                .conversation_title
                                .unwrap_or_else(|| "DeepSeek 任务".to_string()),
                            tool_name: a.tool_name.unwrap_or_else(|| "tool".to_string()),
                            action_badge_zh: a
                                .action_badge_zh
                                .unwrap_or_else(|| "权限确认".to_string()),
                            summary,
                            detail,
                            created_at,
                            source: ApprovalSource::DshPlugin,
                            allow_label: a.allow_label.unwrap_or_else(|| "允许本次".to_string()),
                            deny_label: a.deny_label.unwrap_or_else(|| "拒绝".to_string()),
                            always_allow_label: a.always_allow_label,
                        }
                    })
                    .collect();
                combined.extend(existing_demo);

                if g.pending_approvals != combined {
                    g.pending_approvals = combined;
                    changed = true;
                }
            }

            let mut escalation_out: Option<EscalationPayload> = None;
            if let Some(esc) = snap.escalation {
                let muted = esc
                    .session_id
                    .as_deref()
                    .map(|sid| g.muted_session_ids.contains(sid))
                    .unwrap_or(false);
                if !muted {
                    escalation_out = Some(EscalationPayload {
                        status: esc.status,
                        session_id: esc.session_id,
                        title: esc.title,
                    });
                    changed = true;
                }
            }

            if changed {
                emit_payload = Some(g.to_payload(escalation_out));
            }
        }

        if should_flush_cache {
            self.notify_cache();
        }
        if let Some(payload) = emit_payload {
            self.emit_state(payload);
        }
        if should_wave {
            self.emit_wave("waving", 1600);
        }
    }

    pub fn send_quick_chat(
        self: &Arc<Self>,
        prompt: String,
        attachments: Vec<String>,
    ) -> QuickChatResult {
        let trimmed = prompt.trim().to_string();
        if trimmed.is_empty() && attachments.is_empty() {
            return QuickChatResult {
                ok: false,
                session_id: None,
                error: Some("请输入消息内容".to_string()),
                clipboard_fallback_text: None,
            };
        }

        let body_json = serde_json::json!({
            "prompt": trimmed,
            "attachments": attachments,
        });
        if let Ok(body_bytes) = serde_json::to_vec(&body_json) {
            if let Ok((status, resp_bytes)) = http_loopback_request(
                self.bridge_port,
                "POST",
                "/api/quick-chat",
                &self.bridge_token,
                Some(&body_bytes),
                Duration::from_secs(8),
            ) {
                if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&resp_bytes) {
                    if (200..300).contains(&status) && val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                        let sid = val
                            .get("sessionId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("dsh-new")
                            .to_string();
                        let cleared_notice = self.inner.lock().ok().and_then(|mut g| {
                            if g.latest_notice.take().is_some() {
                                Some(g.to_payload(None))
                            } else {
                                None
                            }
                        });
                        if let Some(payload) = cleared_notice {
                            self.emit_state(payload);
                        }
                        let svc = Arc::clone(self);
                        std::thread::spawn(move || svc.refresh_state_from_plugin());
                        return QuickChatResult {
                            ok: true,
                            session_id: Some(sid),
                            error: None,
                            clipboard_fallback_text: None,
                        };
                    }
                    if let Some(err_msg) = val.get("error").and_then(|v| v.as_str()) {
                        return QuickChatResult {
                            ok: false,
                            session_id: None,
                            error: Some(err_msg.to_string()),
                            clipboard_fallback_text: None,
                        };
                    }
                }
            }
        }

        // Offline fallback: copy prompt + attachments directly to OS clipboard in Rust & open DSH.
        let mut fallback = trimmed;
        if !attachments.is_empty() {
            let joined = attachments.join("\n");
            if fallback.is_empty() {
                fallback = joined;
            } else {
                fallback.push_str("\n\n");
                fallback.push_str(&joined);
            }
        }
        let clipboard_ok = platform::write_clipboard_text(&fallback).is_ok();
        let notice = if clipboard_ok {
            "已复制内容并唤起 DeepSeek Harness".to_string()
        } else {
            "连接离线且自动复制失败，已唤起 DeepSeek Harness（请手动复制）".to_string()
        };
        if let Ok(mut g) = self.inner.lock() {
            g.latest_notice = Some(notice);
        }
        self.emit_state(self.snapshot());
        self.open_dsh(None);

        QuickChatResult {
            ok: clipboard_ok,
            session_id: Some("clipboard-fallback".to_string()),
            error: if clipboard_ok {
                None
            } else {
                Some("写入系统剪贴板失败".to_string())
            },
            clipboard_fallback_text: Some(fallback),
        }
    }

    pub fn resolve_approval(self: &Arc<Self>, id: &str, decision: &str) {
        let target = {
            let Ok(mut g) = self.inner.lock() else {
                return;
            };
            let Some(pos) = g.pending_approvals.iter().position(|a| a.id == id) else {
                return;
            };
            if decision == "open" {
                let conv_id = g.pending_approvals[pos].conversation_id.clone();
                drop(g);
                self.open_dsh(Some(conv_id));
                return;
            }
            let req = g.pending_approvals.remove(pos);
            if req.source == ApprovalSource::Demo {
                if let Some(s) = g.sessions.iter_mut().find(|s| s.id == req.conversation_id) {
                    s.is_waiting_approval = false;
                    if decision == "allow" {
                        s.status = SessionStatus::Review;
                        s.subtitle = "模拟审核已通过 ✓".to_string();
                    } else {
                        s.status = SessionStatus::Idle;
                        s.subtitle = "模拟审核已拒绝 ✕".to_string();
                    }
                    g.mark_cache_dirty();
                }
            }
            (req, g.to_payload(None))
        };

        let (req, payload) = target;
        self.emit_state(payload);

        if req.source == ApprovalSource::DshPlugin {
            let svc = Arc::clone(self);
            let approval_id = req.id;
            let dec = decision.to_string();
            std::thread::spawn(move || {
                let body = serde_json::json!({
                    "id": approval_id,
                    "decision": dec,
                });
                if let Ok(bytes) = serde_json::to_vec(&body) {
                    let _ = http_loopback_request(
                        svc.bridge_port,
                        "POST",
                        "/api/approval",
                        &svc.bridge_token,
                        Some(&bytes),
                        Duration::from_secs(4),
                    );
                }
                svc.refresh_state_from_plugin();
            });
        }
    }

    pub fn open_dsh(&self, conversation_id: Option<String>) {
        let mut emit_payload: Option<BridgeStatePayload> = None;
        let mut skip_remote_focus = false;

        let mut welcome_dismissed: Option<BridgeStatePayload> = None;
        if let Some(ref id) = conversation_id {
            if let Ok(mut g) = self.inner.lock() {
                if let Some(pos) = g.sessions.iter().position(|s| s.id == *id) {
                    if g.sessions[pos].is_welcome_card {
                        g.sessions.remove(pos);
                        welcome_dismissed = Some(g.to_payload(None));
                    } else {
                        g.sessions[pos].is_unread = false;
                        if g.sessions[pos].status == SessionStatus::Review {
                            g.sessions[pos].status = SessionStatus::Idle;
                        }
                        g.mark_cache_dirty();
                        emit_payload = Some(g.to_payload(None));
                    }
                }
            }
            if let Some(payload) = welcome_dismissed {
                self.emit_state(payload);
                return;
            }
            if id.starts_with("welcome-") || id.starts_with("demo-") {
                skip_remote_focus = true;
            }
        }

        if let Some(payload) = emit_payload {
            self.notify_cache();
            self.emit_state(payload);
        }

        // Open registered dsh:// scheme only when present (avoids OS "no app" error popups).
        std::thread::Builder::new()
            .name("whale-open-dsh".to_string())
            .spawn(|| {
                let _ = platform::open_dsh_scheme();
            })
            .ok();

        if skip_remote_focus {
            return;
        }
        if let Some(id) = conversation_id {
            let port = self.bridge_port;
            let token = self.bridge_token.clone();
            std::thread::spawn(move || {
                let body = serde_json::json!({
                    "sessionId": id,
                    "skipOpen": true,
                });
                if let Ok(bytes) = serde_json::to_vec(&body) {
                    let _ = http_loopback_request(
                        port,
                        "POST",
                        "/api/focus",
                        &token,
                        Some(&bytes),
                        Duration::from_secs(3),
                    );
                }
            });
        }
    }

    pub fn toggle_mute_session(&self, session_id: &str) {
        let payload = {
            let Ok(mut g) = self.inner.lock() else {
                return;
            };
            if g.muted_session_ids.contains(session_id) {
                g.muted_session_ids.remove(session_id);
            } else {
                g.muted_session_ids.insert(session_id.to_string());
            }
            let muted = g.muted_session_ids.contains(session_id);
            if let Some(s) = g.sessions.iter_mut().find(|s| s.id == session_id) {
                s.is_muted = muted;
                g.mark_cache_dirty();
            }
            g.to_payload(None)
        };
        self.notify_cache();
        self.emit_state(payload);
    }

    pub fn inject_welcome_card(&self, pet_name: &str) {
        let payload = {
            let Ok(mut g) = self.inner.lock() else {
                return;
            };
            if g.sessions.iter().any(|s| s.id == "welcome-first-awake") {
                return;
            }
            g.sessions.insert(
                0,
                SessionActivity {
                    id: "welcome-first-awake".to_string(),
                    title: format!("你好，我是 {} 🐳", pet_name),
                    subtitle: "我是 DeepSeek Harness 插件小宠物，会实时同步你的任务进度哦～"
                        .to_string(),
                    status: SessionStatus::Review,
                    updated_at: now_epoch_secs(),
                    workspace_name: Some("DeepSeek Harness".to_string()),
                    tool_name: None,
                    error_message: None,
                    is_unread: true,
                    is_muted: false,
                    is_welcome_card: true,
                    is_waiting_approval: false,
                    has_canonical_title: false,
                },
            );
            g.to_payload(None)
        };
        self.emit_state(payload);
    }

    pub fn dismiss_welcome_card(&self) {
        let payload = {
            let Ok(mut g) = self.inner.lock() else {
                return;
            };
            g.sessions.retain(|s| !s.is_welcome_card);
            g.to_payload(None)
        };
        self.emit_state(payload);
    }

    pub fn simulate_state(&self, status_raw: &str, title: String, subtitle: String) {
        let status = SessionStatus::from_wire_str(status_raw);
        let payload = {
            let Ok(mut g) = self.inner.lock() else {
                return;
            };
            g.sessions.retain(|s| s.id != "demo-preview");
            let mut esc = None;
            if status != SessionStatus::Idle {
                let is_unread = matches!(
                    status,
                    SessionStatus::Review | SessionStatus::Waiting | SessionStatus::Failed
                );
                esc = Some(EscalationPayload {
                    status: status_raw.trim().to_ascii_lowercase(),
                    session_id: Some("demo-preview".to_string()),
                    title: Some(title.clone()),
                });
                g.sessions.insert(
                    0,
                    SessionActivity {
                        id: "demo-preview".to_string(),
                        title,
                        subtitle,
                        status,
                        updated_at: now_epoch_secs(),
                        workspace_name: Some("Preview".to_string()),
                        tool_name: None,
                        error_message: if status == SessionStatus::Failed {
                            Some("模拟错误状态".to_string())
                        } else {
                            None
                        },
                        is_unread,
                        is_muted: false,
                        is_welcome_card: false,
                        is_waiting_approval: status == SessionStatus::Waiting,
                        has_canonical_title: false,
                    },
                );
            }
            sort_and_cap_sessions(&mut g.sessions);
            g.to_payload(esc)
        };
        self.emit_state(payload);
    }

    pub fn simulate_approval(&self) {
        let suffix = unique_suffix();
        let short = &suffix[..suffix.len().min(6)];
        let payload = {
            let Ok(mut g) = self.inner.lock() else {
                return;
            };
            g.pending_approvals
                .retain(|a| a.source != ApprovalSource::Demo);
            g.pending_approvals.insert(
                0,
                PendingApprovalRequest {
                    id: format!("demo-{}", short),
                    conversation_id: "demo-preview".to_string(),
                    conversation_title: "终端命令权限示例".to_string(),
                    tool_name: "bash".to_string(),
                    action_badge_zh: "权限确认 · bash".to_string(),
                    summary: "npm run build && pnpm test".to_string(),
                    detail: "DeepSeek Harness 请求执行终端命令：npm run build && pnpm test"
                        .to_string(),
                    created_at: now_epoch_secs(),
                    source: ApprovalSource::Demo,
                    allow_label: "允许本次".to_string(),
                    deny_label: "拒绝".to_string(),
                    always_allow_label: None,
                },
            );
            g.to_payload(None)
        };
        self.emit_state(payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_compare_and_fail_closed_token() {
        assert!(constant_time_equal("secret-123", "secret-123"));
        assert!(!constant_time_equal("secret-123", "secret-124"));
        assert!(!constant_time_equal("short", "longer"));
        assert!(!constant_time_equal("", ""));

        // Fail-closed: empty server token always rejects with 401!
        assert_eq!(verify_push_token("", Some("")).unwrap_err().status_code, 401);
        assert_eq!(verify_push_token("", None).unwrap_err().status_code, 401);
        assert_eq!(
            verify_push_token("abc", None).unwrap_err().status_code,
            401
        );
        assert_eq!(
            verify_push_token("abc", Some("xyz")).unwrap_err().status_code,
            401
        );
        assert!(verify_push_token("abc", Some("abc")).is_ok());
    }

    #[test]
    fn loopback_host_validation() {
        assert!(is_allowed_loopback_host("127.0.0.1"));
        assert!(is_allowed_loopback_host("127.0.0.1:47830"));
        assert!(is_allowed_loopback_host("localhost:47830"));
        assert!(is_allowed_loopback_host("[::1]:47830"));
        assert!(is_allowed_loopback_host("[::1]"));
        assert!(!is_allowed_loopback_host("127.0.0.1.evil.com:47830"));
        assert!(!is_allowed_loopback_host("127.0.0.1@evil.com"));
        assert!(!is_allowed_loopback_host("127.0.0.1:0"));
        assert!(!is_allowed_loopback_host("127.0.0.1:99999"));
        assert!(!is_allowed_loopback_host("0.0.0.0:47830"));
        assert!(!is_allowed_loopback_host("192.168.1.1:47830"));
    }

    #[test]
    fn http_header_parser_security_rules() {
        let ok = "POST /state HTTP/1.1\r\nHost: 127.0.0.1:47830\r\nContent-Length: 12\r\nX-Whale-Token: tok";
        let parsed = parse_http_headers(ok).unwrap();
        assert_eq!(parsed.content_length, 12);
        assert_eq!(parsed.token.as_deref(), Some("tok"));

        let bad_method = "GET /state HTTP/1.1\r\nHost: 127.0.0.1:47830";
        assert_eq!(parse_http_headers(bad_method).unwrap_err().status_code, 405);

        let with_origin = "POST /state HTTP/1.1\r\nHost: 127.0.0.1:47830\r\nOrigin: https://evil.com";
        assert_eq!(parse_http_headers(with_origin).unwrap_err().status_code, 403);

        let with_fetch_site = "POST /state HTTP/1.1\r\nHost: 127.0.0.1:47830\r\nSec-Fetch-Site: cross-site";
        assert_eq!(parse_http_headers(with_fetch_site).unwrap_err().status_code, 403);

        let missing_host = "POST /state HTTP/1.1\r\nContent-Length: 2";
        assert_eq!(parse_http_headers(missing_host).unwrap_err().status_code, 400);

        let dup_host = "POST /state HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: 127.0.0.1";
        assert_eq!(parse_http_headers(dup_host).unwrap_err().status_code, 400);

        let bad_host = "POST /state HTTP/1.1\r\nHost: evil.example.com";
        assert_eq!(parse_http_headers(bad_host).unwrap_err().status_code, 403);

        let te = "POST /state HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked";
        assert_eq!(parse_http_headers(te).unwrap_err().status_code, 400);

        let dup_cl = "POST /state HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1\r\nContent-Length: 2";
        assert_eq!(parse_http_headers(dup_cl).unwrap_err().status_code, 400);

        let too_large = "POST /state HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 512001";
        assert_eq!(parse_http_headers(too_large).unwrap_err().status_code, 413);
    }

    #[test]
    fn token_rejects_crlf_and_nul() {
        assert_eq!(sanitize_bridge_token("valid-tok_123"), "valid-tok_123");
        assert_eq!(sanitize_bridge_token("bad\r\nX-Injected: 1"), "");
        assert_eq!(sanitize_bridge_token("bad\ntok"), "");
        assert_eq!(sanitize_bridge_token("bad\0tok"), "");
        assert_eq!(
            verify_push_token("bad\r\ntok", Some("bad\r\ntok"))
                .unwrap_err()
                .status_code,
            401
        );
        assert_eq!(
            verify_push_token("bad\0tok", Some("bad\0tok"))
                .unwrap_err()
                .status_code,
            401
        );
    }

    #[test]
    fn shutdown_route_requires_auth_and_triggers_callback() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let svc = BridgeService::new(&RuntimeConfig {
            bridge_port: 47829,
            push_port: port,
            parent_pid: 0,
            bridge_token: "secret-shutdown-tok".to_string(),
        });
        let called = Arc::new(AtomicBool::new(false));
        let called_cb = Arc::clone(&called);
        svc.set_shutdown_callback(Arc::new(move || {
            called_cb.store(true, Ordering::SeqCst);
        }));

        let run_one = |raw_req: String| -> String {
            let svc_ref = Arc::clone(&svc);
            let listener_clone = listener.try_clone().unwrap();
            let server = std::thread::spawn(move || {
                let (stream, _) = listener_clone.accept().unwrap();
                svc_ref.handle_push_connection(stream);
            });
            let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
            client.write_all(raw_req.as_bytes()).unwrap();
            let mut resp = String::new();
            client.read_to_string(&mut resp).unwrap();
            server.join().unwrap();
            resp
        };

        let unauth = format!(
            "POST /shutdown HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Length: 0\r\n\r\n",
            port
        );
        assert!(run_one(unauth).starts_with("HTTP/1.1 401"));
        assert!(!svc.shutdown.load(Ordering::SeqCst));

        let with_origin = format!(
            "POST /shutdown HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: https://evil.example\r\nX-Whale-Token: secret-shutdown-tok\r\nContent-Length: 0\r\n\r\n",
            port
        );
        assert!(run_one(with_origin).starts_with("HTTP/1.1 403"));
        assert!(!svc.shutdown.load(Ordering::SeqCst));

        let ok_req = format!(
            "POST /shutdown HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Whale-Token: secret-shutdown-tok\r\nContent-Length: 0\r\n\r\n",
            port
        );
        let ok_resp = run_one(ok_req);
        assert!(ok_resp.starts_with("HTTP/1.1 200"));
        assert!(ok_resp.contains(r#"{"ok":true}"#));
        assert!(svc.shutdown.load(Ordering::SeqCst));

        let deadline = Instant::now() + Duration::from_secs(2);
        while !called.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(called.load(Ordering::SeqCst));
    }

    #[test]
    fn chunked_body_decoder() {
        let encoded = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        assert_eq!(decode_chunked_body(encoded).unwrap(), b"hello world");
        assert!(decode_chunked_body(b"5\r\nhello\r\n0\r\n").is_none());
        assert!(decode_chunked_body(b"5\r\nhell").is_none());
        assert!(decode_chunked_body(b"+5\r\nhello\r\n0\r\n\r\n").is_none());
        assert!(decode_chunked_body(b"\r\n0\r\n\r\n").is_none());
        assert!(decode_chunked_body(b"zz\r\nhello\r\n0\r\n\r\n").is_none());
        assert_eq!(
            decode_chunked_body(b"3\r\nabc\r\n0\r\nX-Trailer: 1\r\n\r\n").unwrap(),
            b"abc"
        );
    }

    #[test]
    fn unknown_route_returns_404_after_auth() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let svc = BridgeService::new(&RuntimeConfig {
            bridge_port: 47829,
            push_port: port,
            parent_pid: 0,
            bridge_token: "secret-route-tok".to_string(),
        });
        let svc_ref = Arc::clone(&svc);
        let listener_clone = listener.try_clone().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener_clone.accept().unwrap();
            svc_ref.handle_push_connection(stream);
        });
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let req = format!(
            "POST /unknown HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Whale-Token: secret-route-tok\r\nContent-Length: 2\r\n\r\n{{}}",
            port
        );
        client.write_all(req.as_bytes()).unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).unwrap();
        server.join().unwrap();
        assert!(resp.starts_with("HTTP/1.1 404"));
        assert!(resp.contains(r#"{"ok":false,"error":"not found"}"#));
    }

    #[test]
    fn malformed_request_line_and_headers_return_400() {
        let cases = [
            "POST /state\r\nHost: 127.0.0.1",
            "POST  /state HTTP/1.1\r\nHost: 127.0.0.1",
            "POST /state HTTP/1.1 extra\r\nHost: 127.0.0.1",
            "POST /state HTTP/2.0\r\nHost: 127.0.0.1",
            "POST state HTTP/1.1\r\nHost: 127.0.0.1",
            "POST /state\x7f HTTP/1.1\r\nHost: 127.0.0.1",
            "POST /state HTTP/1.1\r\nHost: 127.0.0.1\r\nBad(Name): 1",
            "POST /state HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Test: bad\x01val",
        ];
        for raw in cases {
            assert_eq!(
                parse_http_headers(raw).unwrap_err().status_code,
                400,
                "expected 400 for {:?}",
                raw
            );
        }
    }

    #[test]
    fn truncated_chunked_http_response_returns_err() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = stream.read(&mut req_buf);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhel",
            );
        });
        let res = http_loopback_request(port, "GET", "/api/state", "", None, Duration::from_secs(2));
        server.join().unwrap();
        assert!(res.is_err());
    }

    #[test]
    fn remaining_read_timeout_honors_eight_seconds() {
        let rem = remaining_read_timeout(Instant::now() + Duration::from_secs(8)).unwrap();
        assert!(
            rem > Duration::from_secs(6) && rem <= Duration::from_secs(8),
            "expected remaining timeout near 8s, got {:?}",
            rem
        );
    }
}
