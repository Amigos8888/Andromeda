use serde::Serialize;
use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{BufWriter, Write},
    net::Ipv6Addr,
    path::{Path, PathBuf},
    str::FromStr,
    sync::{
        atomic::{AtomicIsize, AtomicU64, AtomicUsize, Ordering},
        mpsc::{self, Sender, SyncSender, TrySendError},
        OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareProfileInfo {
    pub os: String,
    pub os_version: String,
    pub cpu_model: String,
    pub cpu_cores: u32,
    pub ram_total_mb: u64,
    pub gpu_adapters: Vec<String>,
    pub gpu_drivers: Vec<String>,
    pub hags_status: String,
    pub monitors: Vec<String>,
    pub audio_outputs: Vec<String>,
    pub audio_inputs: Vec<String>,
    pub app_version: String,
}

#[derive(Debug, Clone)]
struct RingEntry {
    ts_ms: u64,
    last_ts_ms: u64,
    tag: String,
    level: String,
    message: String,
    count: u32,
    flushed_count: u32,
    dedup_closed: bool,
}

#[derive(Debug)]
struct DiagEntry {
    ts_ms: u64,
    tag: String,
    level: String,
    message: String,
    repeat: Option<u32>,
    is_panic: bool,
}

enum WriterCmd {
    Record(DiagEntry),
    RecordPanicRingOnly {
        ts_ms: u64,
        message: String,
    },
    WakePriority,
    InitDirs {
        primary_dir: PathBuf,
        dev_dir: Option<PathBuf>,
        persistent_dir: Option<PathBuf>,
    },
    FlushSync(mpsc::SyncSender<()>),
    SnapshotRing(mpsc::SyncSender<Vec<RingEntry>>),
}

struct DiagWriterChannels {
    normal: SyncSender<WriterCmd>,
    priority: Sender<WriterCmd>,
}

const MAX_ACTIVE_SEGMENT_BYTES: u64 = 8 * 1024 * 1024; // 8 МБ на активный сегмент (Audit 7.4)
const MAX_SESSION_FILES: usize = 5;
const MAX_TOTAL_DIAGNOSTICS_BYTES: u64 = 40 * 1024 * 1024; // до 5 сегментов * 8 МБ (Audit 7.4)
const RING_WINDOW_MS: u64 = 15 * 60 * 1_000; // 15 минут
const RING_MAX_ENTRIES: usize = 4_000;
const DEDUP_WINDOW_MS: u64 = 5_000; // 5 секунд (xN / "repeat": N)
const DEDUP_LOOKBACK: usize = 16;
const WRITER_CHANNEL_CAPACITY: usize = 2_048;
const PRIORITY_QUEUE_SAFETY_CAP: usize = 16_384;
const WRITER_FLUSH_INTERVAL: Duration = Duration::from_millis(300);
const DEDUP_SWEEP_INTERVAL: Duration = Duration::from_millis(1_000);
const MAX_EARLY_BUFFERED_LINES: usize = 512;
const VERSION_MARKER_FILE: &str = "last_logged_version.txt";
const PREV_VERSION_JSONL_SUFFIX: &str = "-prev-version.jsonl";

#[cfg(all(windows, debug_assertions))]
const DEV_DIAGNOSTICS_DIR: &str = r"d:\sparta\diagnostics";
#[cfg(all(windows, debug_assertions))]
const DEV_REPO_MARKER: &str = r"d:\sparta\AGENTS.md";

static SESSION_BASE_STEM: OnceLock<String> = OnceLock::new();
static PRIMARY_DIAGNOSTICS_DIR: OnceLock<PathBuf> = OnceLock::new();
#[cfg(debug_assertions)]
static DEV_MIRROR_DIR_CACHE: OnceLock<Option<PathBuf>> = OnceLock::new();
static WRITER_CHANNELS: OnceLock<DiagWriterChannels> = OnceLock::new();
static STARTUP_SNAPSHOT_LOGGED: OnceLock<()> = OnceLock::new();
static STATIC_HW_CACHE: OnceLock<HardwareProfileInfo> = OnceLock::new();
static DROPPED_DIAG_EVENTS: AtomicU64 = AtomicU64::new(0);
static PENDING_PRIORITY_EVENTS: AtomicUsize = AtomicUsize::new(0);
static PANIC_JSONL_HANDLE: AtomicIsize = AtomicIsize::new(0);

fn current_app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

use crate::win_util::{format_utc_hms_ms, format_utc_stamp, unix_millis_now, unix_seconds_now};

fn session_base_stem() -> &'static str {
    SESSION_BASE_STEM.get_or_init(|| {
        let stamp = format_utc_stamp(unix_seconds_now());
        let pid = std::process::id();
        format!("session-{stamp}-{pid}")
    })
}

fn normalize_tag(raw: &str) -> String {
    match raw.trim().to_ascii_uppercase().as_str() {
        "APP" => "APP".to_string(),
        "UPDATER" => "UPDATER".to_string(),
        "VOICE" => "VOICE".to_string(),
        "NOSTR" => "NOSTR".to_string(),
        "FRIENDS" => "FRIENDS".to_string(),
        "RUST-CAPTURE" | "RUST_CAPTURE" => "RUST-CAPTURE".to_string(),
        "RUST-AUDIO" | "RUST_AUDIO" => "RUST-AUDIO".to_string(),
        "WEBRTC-NET" | "WEBRTC_NET" => "WEBRTC-NET".to_string(),
        "PERF" => "PERF".to_string(),
        _ => "APP".to_string(),
    }
}

fn normalize_level(raw: &str) -> String {
    match raw.trim().to_ascii_uppercase().as_str() {
        "ERROR" | "ERR" | "FATAL" | "PANIC" => "ERROR".to_string(),
        "WARN" | "WARNING" => "WARN".to_string(),
        _ => "INFO".to_string(),
    }
}

const SENSITIVE_KV_KEYS_LOWER: &[&str] = &[
    "nostrsecretkeyhex",
    "secretkeyhex",
    "secret_key",
    "secretkey",
    "api_key",
    "apikey",
    "privatekey",
    "turncredential",
    "credential",
    "password",
    "token",
    "authorization",
    "sharedsecret",
    "conversationkey",
    "convkey",
    "bootstrapkey",
    "chattext",
    "messagebody",
    "plaintext",
    "bodytext",
    "ciphertext",
];

fn starts_with_ignore_ascii_case(haystack: &[u8], needle_lower: &[u8]) -> bool {
    haystack.len() >= needle_lower.len()
        && haystack[..needle_lower.len()].eq_ignore_ascii_case(needle_lower)
}

fn is_bearer_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn match_ipv4_at(bytes: &[u8], start: usize) -> Option<(usize, bool)> {
    let mut idx = start;
    let mut octets = [0u16; 4];
    for (part, slot) in octets.iter_mut().enumerate() {
        let mut digits = 0usize;
        let mut val = 0u16;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() && digits < 3 {
            val = val * 10 + (bytes[idx] - b'0') as u16;
            idx += 1;
            digits += 1;
        }
        if digits == 0 || val > 255 {
            return None;
        }
        // Не принимаем ведущие нули вроде 01.02.03.04
        if digits > 1 && bytes[idx - digits] == b'0' {
            return None;
        }
        *slot = val;
        if part < 3 {
            if idx >= bytes.len() || bytes[idx] != b'.' {
                return None;
            }
            idx += 1;
        }
    }
    let is_loopback = (octets == [127, 0, 0, 1]) || (octets == [0, 0, 0, 0]);
    Some((idx, is_loopback))
}

fn match_ipv6_at(input: &str, bytes: &[u8], start: usize) -> Option<(usize, bool)> {
    let prev_ok = start == 0
        || !(bytes[start - 1].is_ascii_alphanumeric()
            || bytes[start - 1] == b'.'
            || bytes[start - 1] == b'_'
            || bytes[start - 1] == b':');
    if !prev_ok {
        return None;
    }
    let mut end = start;
    let mut colon_count = 0usize;
    while end < bytes.len() {
        let b = bytes[end];
        if b.is_ascii_hexdigit() || b == b':' || b == b'.' {
            if b == b':' {
                colon_count += 1;
            }
            end += 1;
        } else {
            break;
        }
    }
    if colon_count < 2 || end <= start + 2 {
        return None;
    }

    // Срезаем хвостовые точки/одиночные двоеточия (например, `2001:db8::1:` в логе)
    while end > start && bytes[end - 1] == b'.' {
        end -= 1;
    }
    if end > start && bytes[end - 1] == b':' && (end - start < 2 || bytes[end - 2] != b':') {
        end -= 1;
    }

    let next_ok = end >= bytes.len()
        || !(bytes[end].is_ascii_alphanumeric() || bytes[end] == b'.' || bytes[end] == b'_');
    if !next_ok || end <= start + 2 {
        return None;
    }

    let candidate = &input[start..end];
    let Ok(addr) = Ipv6Addr::from_str(candidate) else {
        return None;
    };
    if addr.is_loopback() || addr.is_unspecified() {
        return Some((end, true));
    }

    // Защита от ложных срабатываний на идентификаторах Rust/C++ вида `a::b` или `dead::beef`
    let in_brackets = start > 0 && bytes[start - 1] == b'[' && end < bytes.len() && bytes[end] == b']';
    let non_empty_groups = candidate.split(':').filter(|g| !g.is_empty()).count();
    let has_ipv4_tail = candidate.contains('.');
    let has_digit = candidate.bytes().any(|b| b.is_ascii_digit());
    let low = candidate.to_ascii_lowercase();
    let global_or_ula_prefix = low.starts_with('2')
        || low.starts_with('3')
        || low.starts_with("fc")
        || low.starts_with("fd")
        || low.starts_with("fe8")
        || low.starts_with("fe9")
        || low.starts_with("fea")
        || low.starts_with("feb");

    if in_brackets || non_empty_groups >= 3 || has_ipv4_tail || (global_or_ula_prefix && has_digit) {
        Some((end, false))
    } else {
        None
    }
}

fn match_windows_user_path_prefix(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes[start].is_ascii_alphabetic() {
        return None;
    }
    let rest = &bytes[start + 1..];
    if starts_with_ignore_ascii_case(rest, b":\\\\users\\\\") {
        return Some(11);
    }
    if starts_with_ignore_ascii_case(rest, b":\\users\\")
        || starts_with_ignore_ascii_case(rest, b":/users/")
    {
        return Some(9);
    }
    None
}

fn find_unescaped_quote(s: &str, quote: char) -> Option<usize> {
    let mut escaped = false;
    for (idx, ch) in s.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == quote {
            return Some(idx);
        }
    }
    None
}

fn try_match_sensitive_kv(input: &str, bytes: &[u8], start: usize) -> Option<(String, usize)> {
    let first_lower = bytes[start].to_ascii_lowercase();
    let rest_bytes = &bytes[start..];

    for &key_lower in SENSITIVE_KV_KEYS_LOWER {
        let key_bytes = key_lower.as_bytes();
        if key_bytes[0] != first_lower || !starts_with_ignore_ascii_case(rest_bytes, key_bytes) {
            continue;
        }
        let end_key = start + key_bytes.len();
        let after_key = &input[end_key..];
        let trimmed = after_key.trim_start_matches(['\\', '"', '\'', ' ']);
        let consumed_ws = after_key.len() - trimmed.len();
        if !trimmed.starts_with(':') && !trimmed.starts_with('=') {
            continue;
        }

        let sep_end = end_key + consumed_ws + 1;
        let after_sep = &input[sep_end..];
        let val_trimmed = after_sep.trim_start_matches(' ');
        let ws2 = after_sep.len() - val_trimmed.len();
        let val_start = sep_end + ws2;
        let val_rest = &input[val_start..];

        let mut prefix = String::with_capacity(val_start - start + 18);
        prefix.push_str(&input[start..val_start]);

        if let Some(after_escaped) = val_rest.strip_prefix("\\\"") {
            if let Some(close_q) = after_escaped.find("\\\"") {
                prefix.push_str("\\\"[REDACTED]\\\"");
                return Some((prefix, val_start + 2 + close_q + 2));
            }
        } else if let Some(after_quote) = val_rest.strip_prefix('"') {
            if let Some(close_q) = find_unescaped_quote(after_quote, '"') {
                prefix.push_str("\"[REDACTED]\"");
                return Some((prefix, val_start + 1 + close_q + 1));
            }
        } else if let Some(after_quote) = val_rest.strip_prefix('\'') {
            if let Some(close_q) = find_unescaped_quote(after_quote, '\'') {
                prefix.push_str("'[REDACTED]'");
                return Some((prefix, val_start + 1 + close_q + 1));
            }
        } else {
            let tok_end = val_rest
                .find(|c: char| c.is_whitespace() || matches!(c, ',' | '}' | ']' | '&' | ';'))
                .unwrap_or(val_rest.len());
            if tok_end > 0 {
                prefix.push_str("[REDACTED]");
                return Some((prefix, val_start + tok_end));
            }
        }
    }
    None
}

/// Однопроходный O(N) скраббер секретов Чёрного ящика v3 (Audit 7.5, 10.5):
/// за один проход маскирует `nsec1...`, `Bearer`-токены, чувствительные KV-поля (включая `\"` в JSON),
/// пути с именем пользователя Windows (`C:\Users\<USER>`, `C:\\Users\\<USER>`, `C:/Users/<USER>`),
/// публичные IPv4 и IPv6 адреса (сохраняя loopback `127.0.0.1` / `0.0.0.0` / `::1`).
pub fn scrub_sensitive_secrets(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        let low = b.to_ascii_lowercase();

        // 1. Bech32 приватный ключ nsec1...
        if low == b'n' && starts_with_ignore_ascii_case(&bytes[i..], b"nsec1") {
            let mut j = i + 5;
            while j < bytes.len() && bytes[j].is_ascii_alphanumeric() {
                j += 1;
            }
            if j - i >= 20 {
                out.push_str("[REDACTED_NSEC]");
                i = j;
                continue;
            }
        }

        // 2. Bearer-токен
        if low == b'b' && starts_with_ignore_ascii_case(&bytes[i..], b"bearer") {
            let prev_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            if prev_ok {
                let mut ws = i + 6;
                while ws < bytes.len() && bytes[ws].is_ascii_whitespace() {
                    ws += 1;
                }
                if ws > i + 6 {
                    let mut tok_end = ws;
                    while tok_end < bytes.len() && is_bearer_token_byte(bytes[tok_end]) {
                        tok_end += 1;
                    }
                    if tok_end - ws >= 8 {
                        out.push_str("Bearer [REDACTED_TOKEN]");
                        i = tok_end;
                        continue;
                    }
                }
            }
        }

        // 3. Путь Windows с именем пользователя (`C:\Users\<USER>`, `C:\\Users\\<USER>`, `C:/Users/<USER>`)
        if b.is_ascii_alphabetic() {
            if let Some(prefix_len) = match_windows_user_path_prefix(bytes, i) {
                let user_start = i + prefix_len;
                let mut j = user_start;
                while j < bytes.len() {
                    let ub = bytes[j];
                    if ub == b'\\'
                        || ub == b'/'
                        || ub == b':'
                        || ub == b'*'
                        || ub == b'?'
                        || ub == b'"'
                        || ub == b'<'
                        || ub == b'>'
                        || ub == b'|'
                        || ub == b','
                        || ub == b'}'
                        || ub == b']'
                        || ub == b'\''
                        || ub.is_ascii_whitespace()
                    {
                        break;
                    }
                    j += 1;
                }
                if j > user_start {
                    out.push_str(&input[i..user_start]);
                    out.push_str("<USER>");
                    i = j;
                    continue;
                }
            }

            // 4. Чувствительные KV-поля (включая экранированный JSON `\"key\":\"val\"`)
            if let Some((redacted, next_idx)) = try_match_sensitive_kv(input, bytes, i) {
                out.push_str(&redacted);
                i = next_idx;
                continue;
            }
        }

        // 5. IPv6 (проверяем до IPv4, чтобы корректно захватить IPv4-mapped `::ffff:203.0.113.42`)
        if b.is_ascii_hexdigit() || b == b':' {
            if let Some((end_idx, keep_as_is)) = match_ipv6_at(input, bytes, i) {
                if keep_as_is {
                    out.push_str(&input[i..end_idx]);
                } else {
                    out.push_str("[REDACTED_IP]");
                }
                i = end_idx;
                continue;
            }
        }

        // 6. IPv4
        if b.is_ascii_digit() {
            let prev_boundary =
                i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'.');
            if prev_boundary {
                if let Some((end_idx, is_loopback)) = match_ipv4_at(bytes, i) {
                    let next_boundary = end_idx >= bytes.len()
                        || !(bytes[end_idx].is_ascii_alphanumeric() || bytes[end_idx] == b'.');
                    if next_boundary {
                        if is_loopback {
                            out.push_str(&input[i..end_idx]);
                        } else {
                            out.push_str("[REDACTED_IP]");
                        }
                        i = end_idx;
                        continue;
                    }
                }
            }
        }

        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    out
}

#[cfg(windows)]
fn update_lockfree_panic_jsonl_handle(path: &Path) {
    let Some(handle) = crate::win_util::fs_win::open_append_handle(path) else {
        return;
    };
    let prev = PANIC_JSONL_HANDLE.swap(handle, Ordering::AcqRel);
    crate::win_util::fs_win::close_raw_handle(prev);
}

#[cfg(not(windows))]
fn update_lockfree_panic_jsonl_handle(_path: &Path) {}

#[cfg(windows)]
fn write_panic_jsonl_lockfree(bytes: &[u8]) -> bool {
    let raw = PANIC_JSONL_HANDLE.load(Ordering::Acquire);
    crate::win_util::fs_win::write_raw_handle_lockfree(raw, bytes)
}

#[cfg(not(windows))]
fn write_panic_jsonl_lockfree(_bytes: &[u8]) -> bool {
    false
}

fn format_jsonl_record(ts_ms: u64, tag: &str, level: &str, msg: &str, repeat: Option<u32>) -> Option<String> {
    let val = match repeat {
        Some(n) if n > 1 => serde_json::json!({
            "v": current_app_version(),
            "ts_ms": ts_ms,
            "tag": tag,
            "level": level,
            "msg": msg,
            "repeat": n,
        }),
        _ => serde_json::json!({
            "v": current_app_version(),
            "ts_ms": ts_ms,
            "tag": tag,
            "level": level,
            "msg": msg,
        }),
    };
    serde_json::to_string(&val).ok()
}

struct DedupRing {
    entries: VecDeque<RingEntry>,
}

impl DedupRing {
    fn new() -> Self {
        Self {
            entries: VecDeque::with_capacity(512),
        }
    }

    fn has_pending_repeats(&self) -> bool {
        let len = self.entries.len();
        let start = len.saturating_sub(DEDUP_LOOKBACK);
        self.entries
            .iter()
            .skip(start)
            .any(|e| !e.dedup_closed && e.count > e.flushed_count)
    }

    fn flush_entry_repeat(entry: &mut RingEntry, out_lines: &mut Vec<String>) {
        entry.dedup_closed = true;
        if entry.count > entry.flushed_count {
            if let Some(line) = format_jsonl_record(
                entry.last_ts_ms,
                &entry.tag,
                &entry.level,
                &entry.message,
                Some(entry.count),
            ) {
                out_lines.push(line);
            }
            entry.flushed_count = entry.count;
        }
    }

    /// Сбрасывает в `.jsonl` протухшие (> 5 с) окна дедупликации с полем `"repeat": N` (Audit 7.4).
    fn sweep_expired_repeats(&mut self, now_ms: u64) -> Vec<String> {
        let mut out = Vec::new();
        let len = self.entries.len();
        let start = len.saturating_sub(DEDUP_LOOKBACK);
        for entry in self.entries.iter_mut().skip(start) {
            if !entry.dedup_closed && now_ms.saturating_sub(entry.last_ts_ms) > DEDUP_WINDOW_MS {
                Self::flush_entry_repeat(entry, &mut out);
            }
        }
        out
    }

    /// Принудительно сбрасывает все активные окна дедупликации (перед экспортом / выходом, Audit 7.4).
    fn flush_all_pending_repeats(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        for entry in &mut self.entries {
            if !entry.dedup_closed && entry.count > entry.flushed_count {
                Self::flush_entry_repeat(entry, &mut out);
            }
        }
        out
    }

    fn push_event(
        &mut self,
        tag: String,
        level: String,
        message: String,
        ts_ms: u64,
    ) -> Vec<String> {
        self.push_event_with_repeat(tag, level, message, ts_ms, None)
    }

    /// Записывает событие с поддержкой пересылки JS-повторов (`repeat = Some(N > 1)`, Audit 7.4).
    fn push_event_with_repeat(
        &mut self,
        tag: String,
        level: String,
        message: String,
        ts_ms: u64,
        repeat: Option<u32>,
    ) -> Vec<String> {
        let single_line = message.replace(['\r', '\n'], " ");
        let safe_msg = scrub_sensitive_secrets(single_line.trim());
        if safe_msg.is_empty() {
            return Vec::new();
        }

        let mut out = self.sweep_expired_repeats(ts_ms);

        // Если JS-дедупликатор прислал итоговый счётчик повторов ("repeat": N), обновляем
        // существующую запись в кольце и пишем одну сводную строку с полем "repeat": N.
        if let Some(repeat_n) = repeat.filter(|&n| n > 1) {
            let len = self.entries.len();
            let search_start = len.saturating_sub(DEDUP_LOOKBACK * 2);
            for existing in self.entries.iter_mut().skip(search_start).rev() {
                let msg_matches = existing.message == safe_msg
                    || existing
                        .message
                        .strip_prefix(&safe_msg)
                        .is_some_and(|rest| rest.starts_with(" | perf_snapshot={"));
                if existing.tag == tag && existing.level == level && msg_matches {
                    let final_count = existing.count.max(repeat_n);
                    existing.count = final_count;
                    existing.last_ts_ms = ts_ms;
                    existing.dedup_closed = true;
                    if existing.count > existing.flushed_count {
                        if let Some(line) = format_jsonl_record(
                            ts_ms,
                            &existing.tag,
                            &existing.level,
                            &existing.message,
                            Some(existing.count),
                        ) {
                            out.push(line);
                        }
                        existing.flushed_count = existing.count;
                    }
                    return out;
                }
            }

            if let Some(line) = format_jsonl_record(ts_ms, &tag, &level, &safe_msg, Some(repeat_n))
            {
                out.push(line);
            }
            if self.entries.len() >= RING_MAX_ENTRIES {
                if let Some(mut evicted) = self.entries.pop_front() {
                    if !evicted.dedup_closed && evicted.count > evicted.flushed_count {
                        Self::flush_entry_repeat(&mut evicted, &mut out);
                    }
                }
            }
            self.entries.push_back(RingEntry {
                ts_ms,
                last_ts_ms: ts_ms,
                tag,
                level,
                message: safe_msg,
                count: repeat_n,
                flushed_count: repeat_n,
                dedup_closed: true,
            });
            return out;
        }

        // Проверяем дедупликацию в пределах последних DEDUP_LOOKBACK записей и 5 с
        let len = self.entries.len();
        let lookback_start = len.saturating_sub(DEDUP_LOOKBACK);
        for existing in self.entries.iter_mut().skip(lookback_start).rev() {
            if existing.dedup_closed {
                continue;
            }
            if ts_ms.saturating_sub(existing.last_ts_ms) > DEDUP_WINDOW_MS {
                continue;
            }
            if existing.tag == tag && existing.level == level && existing.message == safe_msg {
                existing.count = existing.count.saturating_add(1);
                existing.last_ts_ms = ts_ms;
                return out;
            }
        }

        // Если текущая запись вытолкнет 16-ю с конца за пределы окна дедупликации — сбрасываем её "repeat": N
        if len >= DEDUP_LOOKBACK {
            if let Some(leaving) = self.entries.get_mut(len - DEDUP_LOOKBACK) {
                if !leaving.dedup_closed {
                    Self::flush_entry_repeat(leaving, &mut out);
                }
            }
        }

        // Очищаем записи старше 15 минут / превышающие лимит кольцевого буфера
        let cutoff = ts_ms.saturating_sub(RING_WINDOW_MS);
        while let Some(front) = self.entries.front() {
            if front.last_ts_ms < cutoff || self.entries.len() >= RING_MAX_ENTRIES {
                if let Some(mut evicted) = self.entries.pop_front() {
                    if !evicted.dedup_closed && evicted.count > evicted.flushed_count {
                        Self::flush_entry_repeat(&mut evicted, &mut out);
                    }
                }
            } else {
                break;
            }
        }

        if let Some(line) = format_jsonl_record(ts_ms, &tag, &level, &safe_msg, None) {
            out.push(line);
        }

        self.entries.push_back(RingEntry {
            ts_ms,
            last_ts_ms: ts_ms,
            tag,
            level,
            message: safe_msg,
            count: 1,
            flushed_count: 1,
            dedup_closed: false,
        });

        out
    }

    fn push_panic_ring_only(&mut self, ts_ms: u64, safe_msg: String) {
        if safe_msg.is_empty() {
            return;
        }
        if self.entries.len() >= RING_MAX_ENTRIES {
            let _ = self.entries.pop_front();
        }
        self.entries.push_back(RingEntry {
            ts_ms,
            last_ts_ms: ts_ms,
            tag: "APP".to_string(),
            level: "ERROR".to_string(),
            message: safe_msg,
            count: 1,
            flushed_count: 1,
            dedup_closed: true,
        });
    }

    fn snapshot_recent(&self, now_ms: u64) -> Vec<RingEntry> {
        let cutoff = now_ms.saturating_sub(RING_WINDOW_MS);
        self.entries
            .iter()
            .filter(|e| e.last_ts_ms >= cutoff)
            .cloned()
            .collect()
    }
}

struct RotatingFileWriter {
    dir: PathBuf,
    base_stem: String,
    segment_index: u32,
    active_file_name: String,
    writer: Option<BufWriter<File>>,
    bytes_in_file: u64,
    max_segment_bytes: u64,
    update_panic_handle: bool,
}

impl RotatingFileWriter {
    fn new(
        dir: PathBuf,
        base_stem: String,
        max_segment_bytes: u64,
        update_panic_handle: bool,
    ) -> Self {
        let active_file_name = format!("{base_stem}.jsonl");
        Self {
            dir,
            base_stem,
            segment_index: 0,
            active_file_name,
            writer: None,
            bytes_in_file: 0,
            max_segment_bytes: max_segment_bytes.max(128),
            update_panic_handle,
        }
    }

    fn open_current_segment(&mut self) -> bool {
        if fs::create_dir_all(&self.dir).is_err() {
            return false;
        }
        let path = self.dir.join(&self.active_file_name);
        let mut opts = OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_SHARE_ALL: u32 = 0x0001 | 0x0002 | 0x0004;
            opts.share_mode(FILE_SHARE_ALL);
        }
        let Ok(file) = opts.open(&path) else {
            return false;
        };
        self.bytes_in_file = file.metadata().map(|m| m.len()).unwrap_or(0);
        self.writer = Some(BufWriter::with_capacity(16 * 1024, file));
        if self.update_panic_handle {
            update_lockfree_panic_jsonl_handle(&path);
        }
        true
    }

    fn rotate(&mut self) {
        if let Some(mut w) = self.writer.take() {
            let _ = w.flush();
        }
        self.segment_index = self.segment_index.saturating_add(1);
        self.active_file_name = format!("{}-part{:02}.jsonl", self.base_stem, self.segment_index);
        self.bytes_in_file = 0;
        let _ = self.open_current_segment();
        prune_diagnostics_dir(&self.dir, &self.active_file_name);
    }

    fn write_line(&mut self, line: &str) {
        if self.writer.is_none() && !self.open_current_segment() {
            return;
        }
        let line_bytes = (line.len() as u64).saturating_add(1);
        if self.bytes_in_file > 0
            && self.bytes_in_file.saturating_add(line_bytes) > self.max_segment_bytes
        {
            self.rotate();
        }
        if let Some(ref mut w) = self.writer {
            if w.write_all(line.as_bytes()).is_ok() && w.write_all(b"\n").is_ok() {
                self.bytes_in_file = self.bytes_in_file.saturating_add(line_bytes);
            }
        }
    }

    fn flush(&mut self) {
        if let Some(ref mut w) = self.writer {
            let _ = w.flush();
        }
    }
}

struct DiagWriterActor {
    ring: DedupRing,
    primary: Option<RotatingFileWriter>,
    dev_mirror: Option<RotatingFileWriter>,
    early_lines: Vec<String>,
    version_synced: bool,
    dirty: bool,
    last_flush: Instant,
}

impl DiagWriterActor {
    fn new() -> Self {
        Self {
            ring: DedupRing::new(),
            primary: None,
            dev_mirror: None,
            early_lines: Vec::new(),
            version_synced: false,
            dirty: false,
            last_flush: Instant::now(),
        }
    }

    fn write_lines(&mut self, lines: &[String]) {
        if lines.is_empty() {
            return;
        }
        if self.primary.is_none() && self.dev_mirror.is_none() {
            for line in lines {
                if self.early_lines.len() < MAX_EARLY_BUFFERED_LINES {
                    self.early_lines.push(line.clone());
                }
            }
            return;
        }
        for line in lines {
            if let Some(ref mut primary) = self.primary {
                primary.write_line(line);
            }
            if let Some(ref mut dev) = self.dev_mirror {
                dev.write_line(line);
            }
        }
        self.dirty = true;
    }

    fn flush_writers(&mut self) {
        if let Some(ref mut primary) = self.primary {
            primary.flush();
        }
        if let Some(ref mut dev) = self.dev_mirror {
            dev.flush();
        }
        self.dirty = false;
        self.last_flush = Instant::now();
    }

    fn handle_init_dirs(
        &mut self,
        primary_dir: PathBuf,
        dev_dir: Option<PathBuf>,
        persistent_dir: Option<PathBuf>,
    ) {
        if !self.version_synced {
            let ver = current_app_version();
            let primary_rotated = sync_dir_version_marker(&primary_dir, ver);
            if primary_rotated {
                if let Some(ref pdir) = persistent_dir {
                    crate::storage::archive_crash_log_for_prev_version(pdir);
                }
            }
            if let Some(ref ddir) = dev_dir {
                if ddir != &primary_dir {
                    let _ = sync_dir_version_marker(ddir, ver);
                }
            }
            self.version_synced = true;
        }

        let base_stem = session_base_stem().to_string();
        if self.primary.is_none() {
            let mut writer = RotatingFileWriter::new(
                primary_dir.clone(),
                base_stem.clone(),
                MAX_ACTIVE_SEGMENT_BYTES,
                true,
            );
            let _ = writer.open_current_segment();
            prune_diagnostics_dir(&primary_dir, &writer.active_file_name);
            self.primary = Some(writer);
        }

        if self.dev_mirror.is_none() {
            if let Some(ddir) = dev_dir {
                if ddir != primary_dir {
                    let mut dev_writer = RotatingFileWriter::new(
                        ddir.clone(),
                        base_stem,
                        MAX_ACTIVE_SEGMENT_BYTES,
                        false,
                    );
                    let _ = dev_writer.open_current_segment();
                    prune_diagnostics_dir(&ddir, &dev_writer.active_file_name);
                    self.dev_mirror = Some(dev_writer);
                }
            }
        }

        if !self.early_lines.is_empty() {
            let buffered = std::mem::take(&mut self.early_lines);
            self.write_lines(&buffered);
            self.flush_writers();
        }
    }

    fn handle_record(&mut self, entry: DiagEntry) {
        let norm_tag = normalize_tag(&entry.tag);
        let norm_level = if entry.is_panic {
            "ERROR".to_string()
        } else {
            normalize_level(&entry.level)
        };
        let is_repeat_summary = entry.repeat.is_some_and(|n| n > 1);
        let is_error = (norm_level == "ERROR" || entry.is_panic) && norm_tag != "PERF";
        let is_idr_reset = norm_tag != "PERF" && entry.message.contains("reset_request_idr");

        let enriched_msg = if is_error && !entry.is_panic && !is_repeat_summary {
            if let Some(perf_snap) = crate::performance::get_latest_system_load_summary() {
                format!("{} | perf_snapshot={{{perf_snap}}}", entry.message)
            } else {
                entry.message
            }
        } else {
            entry.message
        };

        if !entry.is_panic && !is_repeat_summary {
            if is_error {
                crate::performance::trigger_immediate_perf_snapshot("error_event");
            } else if is_idr_reset {
                crate::performance::trigger_immediate_perf_snapshot("reset_request_idr");
            }
        }

        let lines = self.ring.push_event_with_repeat(
            norm_tag,
            norm_level.clone(),
            enriched_msg,
            entry.ts_ms,
            entry.repeat,
        );
        if !lines.is_empty() {
            self.write_lines(&lines);
        }

        // Немедленный flush на ERROR/PANIC (Audit 7.1)
        if norm_level == "ERROR" || entry.is_panic {
            self.flush_writers();
        }
    }

    fn handle_cmd(&mut self, cmd: WriterCmd) {
        match cmd {
            WriterCmd::Record(entry) => self.handle_record(entry),
            WriterCmd::RecordPanicRingOnly { ts_ms, message } => {
                self.ring.push_panic_ring_only(ts_ms, message);
            }
            WriterCmd::WakePriority => {}
            WriterCmd::InitDirs {
                primary_dir,
                dev_dir,
                persistent_dir,
            } => self.handle_init_dirs(primary_dir, dev_dir, persistent_dir),
            WriterCmd::FlushSync(ack) => {
                let repeat_lines = self.ring.flush_all_pending_repeats();
                if !repeat_lines.is_empty() {
                    self.write_lines(&repeat_lines);
                }
                let dropped = DROPPED_DIAG_EVENTS.swap(0, Ordering::AcqRel);
                if dropped > 0 {
                    let drop_lines = self.ring.push_event(
                        "APP".to_string(),
                        "WARN".to_string(),
                        format!("DIAGNOSTICS_BACKPRESSURE: dropped {dropped} non-critical events"),
                        unix_millis_now(),
                    );
                    if !drop_lines.is_empty() {
                        self.write_lines(&drop_lines);
                    }
                }
                self.flush_writers();
                let _ = ack.send(());
            }
            WriterCmd::SnapshotRing(ack) => {
                let repeat_lines = self.ring.sweep_expired_repeats(unix_millis_now());
                if !repeat_lines.is_empty() {
                    self.write_lines(&repeat_lines);
                }
                let snap = self.ring.snapshot_recent(unix_millis_now());
                let _ = ack.send(snap);
            }
        }
    }
}

fn drain_priority_queue(
    actor: &mut DiagWriterActor,
    priority_rx: &mpsc::Receiver<WriterCmd>,
    normal_rx: &mpsc::Receiver<WriterCmd>,
) {
    while let Ok(prio_cmd) = priority_rx.try_recv() {
        PENDING_PRIORITY_EVENTS.fetch_sub(1, Ordering::AcqRel);
        match prio_cmd {
            WriterCmd::FlushSync(ack) => {
                // Сначала дренируем уже поставленные в normal_rx записи, затем сбрасываем буфер на диск
                while let Ok(norm_cmd) = normal_rx.try_recv() {
                    actor.handle_cmd(norm_cmd);
                }
                actor.handle_cmd(WriterCmd::FlushSync(ack));
            }
            WriterCmd::SnapshotRing(ack) => {
                while let Ok(norm_cmd) = normal_rx.try_recv() {
                    actor.handle_cmd(norm_cmd);
                }
                actor.handle_cmd(WriterCmd::SnapshotRing(ack));
            }
            other => actor.handle_cmd(other),
        }
    }
}

fn writer_channels() -> &'static DiagWriterChannels {
    WRITER_CHANNELS.get_or_init(|| {
        let (normal_tx, normal_rx) = mpsc::sync_channel::<WriterCmd>(WRITER_CHANNEL_CAPACITY);
        let (priority_tx, priority_rx) = mpsc::channel::<WriterCmd>();
        let _ = std::thread::Builder::new()
            .name("andromeda-diag-writer".to_string())
            .spawn(move || {
                let mut actor = DiagWriterActor::new();
                loop {
                    drain_priority_queue(&mut actor, &priority_rx, &normal_rx);

                    let wait_res = if actor.dirty {
                        let rem = WRITER_FLUSH_INTERVAL.saturating_sub(actor.last_flush.elapsed());
                        normal_rx.recv_timeout(rem)
                    } else if actor.ring.has_pending_repeats() {
                        normal_rx.recv_timeout(DEDUP_SWEEP_INTERVAL)
                    } else {
                        normal_rx
                            .recv()
                            .map_err(|_| mpsc::RecvTimeoutError::Disconnected)
                    };

                    drain_priority_queue(&mut actor, &priority_rx, &normal_rx);

                    match wait_res {
                        Ok(first_cmd) => {
                            actor.handle_cmd(first_cmd);
                            // Дренируем накопленный пакет сообщений, отдавая приоритет ERROR-каналу
                            for _ in 0..64 {
                                drain_priority_queue(&mut actor, &priority_rx, &normal_rx);
                                match normal_rx.try_recv() {
                                    Ok(cmd) => actor.handle_cmd(cmd),
                                    Err(_) => break,
                                }
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            drain_priority_queue(&mut actor, &priority_rx, &normal_rx);
                            let repeat_lines = actor.ring.flush_all_pending_repeats();
                            if !repeat_lines.is_empty() {
                                actor.write_lines(&repeat_lines);
                            }
                            actor.flush_writers();
                            return;
                        }
                    }

                    let expired = actor.ring.sweep_expired_repeats(unix_millis_now());
                    if !expired.is_empty() {
                        actor.write_lines(&expired);
                    }

                    if actor.dirty && actor.last_flush.elapsed() >= WRITER_FLUSH_INTERVAL {
                        actor.flush_writers();
                    }
                }
            });
        DiagWriterChannels {
            normal: normal_tx,
            priority: priority_tx,
        }
    })
}

fn send_priority_cmd(channels: &DiagWriterChannels, cmd: WriterCmd) -> bool {
    let queued = PENDING_PRIORITY_EVENTS.fetch_add(1, Ordering::AcqRel);
    if queued >= PRIORITY_QUEUE_SAFETY_CAP {
        PENDING_PRIORITY_EVENTS.fetch_sub(1, Ordering::AcqRel);
        DROPPED_DIAG_EVENTS.fetch_add(1, Ordering::Relaxed);
        return false;
    }
    if channels.priority.send(cmd).is_err() {
        PENDING_PRIORITY_EVENTS.fetch_sub(1, Ordering::AcqRel);
        return false;
    }
    // Если normal-очередь пуста/не заполнена — будим актор; если полна — он уже активен и вычитает priority_rx первым.
    let _ = channels.normal.try_send(WriterCmd::WakePriority);
    true
}

/// Неблокирующая запись события Чёрного ящика v3 через двухприоритетный MPSC-канал:
/// - `ERROR` события идут в выделенный приоритетный MPSC-канал без потерь при переполнении обычной очереди;
/// - `INFO`/`WARN` события идут через ограниченный `SyncSender::try_send` без блокировки горячих потоков.
///
/// INVARIANT: diagnostics::record MUST be strictly non-blocking (bounded SyncSender::try_send + priority ERROR lane, zero locks and zero disk I/O on calling thread, Audit 7.1).
pub fn record_with_repeat(tag: &str, level: &str, message: &str, repeat: Option<u32>) {
    let is_priority = normalize_level(level) == "ERROR";
    let entry = DiagEntry {
        ts_ms: unix_millis_now(),
        tag: tag.to_string(),
        level: level.to_string(),
        message: message.to_string(),
        repeat: repeat.filter(|&n| n > 1),
        is_panic: false,
    };
    let channels = writer_channels();
    if is_priority {
        let _ = send_priority_cmd(channels, WriterCmd::Record(entry));
    } else if let Err(TrySendError::Full(_)) = channels.normal.try_send(WriterCmd::Record(entry)) {
        DROPPED_DIAG_EVENTS.fetch_add(1, Ordering::Relaxed);
    }
}

/// Неблокирующая запись события Чёрного ящика v3.
pub fn record(tag: &str, level: &str, message: &str) {
    record_with_repeat(tag, level, message, None);
}

/// Записывает событие из любого Rust-модуля (`[APP]`, `[UPDATER]`, `[RUST-CAPTURE]`, `[RUST-AUDIO]`, `[PERF]`)
/// в единый неблокирующий MPSC-контур Чёрного ящика v3 (совместимость со всеми существующими вызовами).
pub fn log_rust_event(tag: &str, level: &str, message: &str) {
    record(tag, level, message);
}

/// Единоразовый лёгкий снимок окружения при старте приложения в `[APP]`.
/// Выполняется немедленно при инициализации диагностики (без задержки 900 мс),
/// НЕ инициализирует WASAPI/COM и НЕ пробуждает дискретный GPU.
pub fn log_startup_environment_once() {
    if STARTUP_SNAPSHOT_LOGGED.set(()).is_err() {
        return;
    }
    let hw = get_hardware_profile_light();
    let runtime = crate::updater_watch::get_build_runtime_info();
    let webview_ver = runtime.webview_version.as_deref().unwrap_or("unknown");
    let gpus = if !hw.gpu_drivers.is_empty() {
        hw.gpu_drivers.join(" | ")
    } else if !hw.gpu_adapters.is_empty() {
        hw.gpu_adapters.join(" | ")
    } else {
        "none".to_string()
    };
    let monitors = if hw.monitors.is_empty() {
        "none".to_string()
    } else {
        hw.monitors.join(" | ")
    };
    record(
        "APP",
        "INFO",
        &format!(
            "Startup snapshot: Andromeda v{} | OS={} | Runtime=WebView2:{}/Tauri:{}/{} | CPU={} ({} cores) | RAM={}MB | GPU=[{}] | HAGS={} | Monitors=[{}] | Audio=deferred_until_use",
            hw.app_version,
            hw.os_version,
            webview_ver,
            runtime.tauri_version,
            runtime.arch,
            hw.cpu_model,
            hw.cpu_cores,
            hw.ram_total_mb,
            gpus,
            hw.hags_status,
            monitors
        ),
    );
}

/// Фиксирует суммарный Private Working Set процесса `sparta.exe` и дочерних `msedgewebview2.exe`.
pub fn log_memory_snapshot(context: &str) {
    let mem = crate::performance::query_process_tree_memory();
    log_memory_snapshot_values(context, mem.app_mb, mem.webview2_mb);
}

/// Фиксирует уже измеренные значения памяти (переиспользуется единым циклом телеметрии без повторного системного вызова, Audit 7.5).
pub fn log_memory_snapshot_values(context: &str, app_mb: f64, webview2_mb: f64) {
    let total_mb = app_mb + webview2_mb;
    record(
        "APP",
        "INFO",
        &format!(
            "Memory: app={app_mb:.1}MB webview2={webview2_mb:.1}MB total={total_mb:.1}MB ({context})"
        ),
    );
}

/// Записывает панику Rust-бэкенда напрямую в Чёрный ящик v3 (`[APP]`).
/// INVARIANT: Panic hook diagnostics path MUST be strictly non-blocking (try_lock only, never blocking .lock() or perf queries, Audit 1.2).
pub fn append_rust_panic_event(location: &str, payload: &str) {
    let safe_loc = scrub_sensitive_secrets(location).replace(['\r', '\n'], " ");
    let safe_msg = scrub_sensitive_secrets(payload).replace(['\r', '\n'], " ");
    let full_msg = format!("RUST_PANIC at {safe_loc}: {safe_msg}");
    let ts_ms = unix_millis_now();

    if let Some(mut jsonl_line) = format_jsonl_record(ts_ms, "APP", "ERROR", &full_msg, None) {
        jsonl_line.push('\n');
        // При panic = "abort" пишем немедленно в заранее открытый lock-free HANDLE активного session-*.jsonl
        let written_direct = write_panic_jsonl_lockfree(jsonl_line.as_bytes());
        if let Some(channels) = WRITER_CHANNELS.get() {
            if written_direct {
                let _ = send_priority_cmd(
                    channels,
                    WriterCmd::RecordPanicRingOnly {
                        ts_ms,
                        message: full_msg,
                    },
                );
            } else {
                let _ = send_priority_cmd(
                    channels,
                    WriterCmd::Record(DiagEntry {
                        ts_ms,
                        tag: "APP".to_string(),
                        level: "ERROR".to_string(),
                        message: full_msg,
                        repeat: None,
                        is_panic: true,
                    }),
                );
            }
        }
    }
}

/// Синхронно сбрасывает накопленные пакеты дедупликатора (`"repeat": N`) и `BufWriter<File>` на диск (Audit 7.1).
pub fn flush_sync() {
    let Some(channels) = WRITER_CHANNELS.get() else {
        return;
    };
    let (ack_tx, ack_rx) = mpsc::sync_channel::<()>(1);
    if send_priority_cmd(channels, WriterCmd::FlushSync(ack_tx)) {
        let _ = ack_rx.recv_timeout(Duration::from_secs(2));
    }
}

/// Завершающий сброс состояния диагностики при выходе из приложения (`shutdown_all_subsystems`, Audit 1.3, 7.1).
pub fn flush() {
    record("APP", "INFO", "App shutdown: diagnostics flushed cleanly");
    flush_sync();
}

pub fn append_black_box_log(
    app: &AppHandle,
    tag: String,
    level: String,
    message: String,
    repeat: Option<u32>,
) -> Result<(), String> {
    if PRIMARY_DIAGNOSTICS_DIR.get().is_none() {
        update_diagnostics_dir_cache(app);
    }
    record_with_repeat(&tag, &level, &message, repeat);
    Ok(())
}

/// Возвращает хронологический отчёт Чёрного ящика v3 за последние 15 минут (однопроходная сборка в Rust).
pub fn get_black_box_report() -> String {
    let hw = get_hardware_profile();
    let runtime = crate::updater_watch::get_build_runtime_info();
    let webview_ver = runtime.webview_version.as_deref().unwrap_or("unknown");
    let now_ms = unix_millis_now();

    let mut header = String::with_capacity(1024);
    header.push_str(&format!(
        "=== Andromeda Black Box v3 Report (v{}) ===\n",
        hw.app_version
    ));
    header.push_str(&format!(
        "Generated (UTC): {}\n",
        format_utc_stamp(now_ms / 1_000)
    ));
    header.push_str(&format!("OS: {}\n", hw.os_version));
    header.push_str(&format!(
        "Runtime: WebView2={} | Tauri={} | Arch={}\n",
        webview_ver, runtime.tauri_version, runtime.arch
    ));
    header.push_str(&format!(
        "CPU: {} ({} cores) | RAM: {} MB\n",
        hw.cpu_model, hw.cpu_cores, hw.ram_total_mb
    ));
    header.push_str(&format!(
        "GPU: {}\n",
        if !hw.gpu_drivers.is_empty() {
            hw.gpu_drivers.join(" | ")
        } else if !hw.gpu_adapters.is_empty() {
            hw.gpu_adapters.join(" | ")
        } else {
            "N/A".to_string()
        }
    ));
    header.push_str(&format!("HAGS: {}\n", hw.hags_status));
    header.push_str(&format!(
        "Monitors: {}\n",
        if hw.monitors.is_empty() {
            "N/A".to_string()
        } else {
            hw.monitors.join(" | ")
        }
    ));
    header.push_str(&format!(
        "Audio Outputs: {}\n",
        if hw.audio_outputs.is_empty() {
            "N/A".to_string()
        } else {
            hw.audio_outputs.join(", ")
        }
    ));
    header.push_str(&format!(
        "Audio Inputs: {}\n",
        if hw.audio_inputs.is_empty() {
            "N/A".to_string()
        } else {
            hw.audio_inputs.join(", ")
        }
    ));
    header.push_str("------------------------------------------------------------\n");

    // Однопроходный скраббинг заголовка; записи из кольцевого буфера уже прошли скраббер при записи (Audit 7.5).
    let mut out = String::with_capacity(8192);
    out.push_str(&scrub_sensitive_secrets(&header));

    let entries = {
        let (ack_tx, ack_rx) = mpsc::sync_channel::<Vec<RingEntry>>(1);
        if send_priority_cmd(writer_channels(), WriterCmd::SnapshotRing(ack_tx)) {
            ack_rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default()
        } else {
            Vec::new()
        }
    };

    for entry in entries {
        let ts = format_utc_hms_ms(entry.ts_ms);
        if entry.count > 1 {
            out.push_str(&format!(
                "{} [{}] [{}] {} (x{})\n",
                ts, entry.tag, entry.level, entry.message, entry.count
            ));
        } else {
            out.push_str(&format!(
                "{} [{}] [{}] {}\n",
                ts, entry.tag, entry.level, entry.message
            ));
        }
    }

    out
}

/// При смене версии архивирует последний `.jsonl` предыдущей версии с суффиксом `-prev-version.jsonl`
/// вместо полного удаления, а остальные устаревшие `.jsonl` удаляет (Audit 7.4).
fn sync_dir_version_marker(dir: &Path, expected_version: &str) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let marker_path = dir.join(VERSION_MARKER_FILE);
    let stored = fs::read_to_string(&marker_path)
        .ok()
        .map(|s| s.trim().to_string());
    if stored.as_deref() == Some(expected_version) {
        return false;
    }

    let mut current_candidates: Vec<(PathBuf, SystemTime, String, u64)> = Vec::new();
    let mut old_prev_archives: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
                continue;
            };
            if name.ends_with(PREV_VERSION_JSONL_SUFFIX) {
                old_prev_archives.push(path);
                continue;
            }
            let meta = entry.metadata().ok();
            let modified = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .unwrap_or(UNIX_EPOCH);
            let size = meta.map(|m| m.len()).unwrap_or(0);
            current_candidates.push((path, modified, name, size));
        }
    }

    // Удаляем устаревшие архивы позапрошлых версий
    for old in old_prev_archives {
        let _ = fs::remove_file(old);
    }

    // Выбираем 1 самый свежий непустой .jsonl предыдущей версии для архивации
    current_candidates.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
    let mut archived_one = false;
    for (path, _, name, size) in current_candidates {
        if !archived_one && size > 0 {
            let stem = name.strip_suffix(".jsonl").unwrap_or(&name);
            let archived_path = dir.join(format!("{stem}{PREV_VERSION_JSONL_SUFFIX}"));
            if fs::rename(&path, &archived_path).is_ok() {
                archived_one = true;
                continue;
            }
        }
        let _ = fs::remove_file(&path);
    }

    if crate::storage::atomic_write_bytes(&marker_path, expected_version.as_bytes()).is_err() {
        let _ = fs::write(&marker_path, expected_version.as_bytes());
    }
    true
}

pub fn update_diagnostics_dir_cache(app: &AppHandle) {
    if let Ok(primary_dir) = resolve_primary_diagnostics_dir(app) {
        let dev_dir = resolve_dev_mirror_dir();
        let persistent_dir = crate::storage::resolve_persistent_dir(app).ok();
        let _ = send_priority_cmd(
            writer_channels(),
            WriterCmd::InitDirs {
                primary_dir,
                dev_dir,
                persistent_dir,
            },
        );
    }
    log_startup_environment_once();
}

#[cfg(windows)]
mod win_hw {
    use std::ffi::c_void;
    use windows::Win32::Media::Audio::{
        eCapture, eRender, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::Foundation::PROPERTYKEY;

    // PKEY_Device_FriendlyName: {a45c254e-df1c-4efd-8020-67d146a850e0}, 14
    const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: windows::core::GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
        pid: 14,
    };

    const DISPLAY_CLASS_REG_PREFIX: &str =
        r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";

    use crate::win_util::registry::{read_hklm_dword, read_hklm_string};
    use crate::win_util::wide_slice_to_string;

    pub fn query_ram_total_mb() -> u64 {
        crate::win_util::query_system_memory_mb()
            .map(|m| m.total_mb)
            .unwrap_or(0)
    }

    pub fn query_cpu_model() -> String {
        read_hklm_string(
            r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            "ProcessorNameString",
        )
        .or_else(|| std::env::var("PROCESSOR_IDENTIFIER").ok())
        .unwrap_or_else(|| "Unknown CPU".to_string())
    }

    pub fn query_os_version() -> String {
        let mut product = read_hklm_string(
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            "ProductName",
        )
        .unwrap_or_else(|| "Windows".to_string());
        let display_ver = read_hklm_string(
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            "DisplayVersion",
        );
        let build = read_hklm_string(
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            "CurrentBuildNumber",
        );

        if let Some(ref b) = build {
            if b.parse::<u32>().unwrap_or(0) >= 22_000 && product.contains("Windows 10") {
                product = product.replacen("Windows 10", "Windows 11", 1);
            }
        }

        let mut parts = vec![product];
        if let Some(dv) = display_ver {
            parts.push(dv);
        }
        if let Some(b) = build {
            parts.push(format!("Build {b}"));
        }
        parts.join(" ")
    }

    pub fn query_gpu_adapters() -> Vec<String> {
        use windows::core::PCWSTR;
        use windows::Win32::Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW};

        let mut adapters: Vec<String> = Vec::new();
        for idx in 0..16u32 {
            let mut dev = DISPLAY_DEVICEW {
                cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
                ..Default::default()
            };
            let ok = unsafe { EnumDisplayDevicesW(PCWSTR::null(), idx, &mut dev, 0) }.as_bool();
            if !ok {
                break;
            }
            let name = wide_slice_to_string(&dev.DeviceString).trim().to_string();
            if !name.is_empty() && !adapters.contains(&name) {
                adapters.push(name);
            }
        }
        adapters
    }

    pub fn query_hags_status() -> String {
        match read_hklm_dword(r"SYSTEM\CurrentControlSet\Control\GraphicsDrivers", "HwSchMode") {
            Some(2) => "Enabled".to_string(),
            _ => "Disabled".to_string(),
        }
    }

    /// Читает версии видеодрайверов (`DriverDesc` + `DriverVersion`) из ветки реестра
    /// Display Class без пробуждения дискретной видеокарты.
    pub fn query_gpu_drivers(adapters: &[String]) -> Vec<String> {
        let mut reg_entries: Vec<(String, String)> = Vec::new();
        for idx in 0..32u32 {
            let subkey = format!("{DISPLAY_CLASS_REG_PREFIX}\\{idx:04}");
            let Some(desc) = read_hklm_string(&subkey, "DriverDesc") else {
                continue;
            };
            let Some(ver) = read_hklm_string(&subkey, "DriverVersion") else {
                continue;
            };
            let exists = reg_entries
                .iter()
                .any(|(d, v)| d.eq_ignore_ascii_case(&desc) && v == &ver);
            if !exists {
                reg_entries.push((desc, ver));
            }
        }

        if adapters.is_empty() {
            return reg_entries
                .into_iter()
                .map(|(desc, ver)| format!("{desc} (driver {ver})"))
                .collect();
        }

        let mut out = Vec::with_capacity(adapters.len());
        for adapter in adapters {
            let exact = reg_entries
                .iter()
                .find(|(desc, _)| desc.eq_ignore_ascii_case(adapter));
            let matched = exact.or_else(|| {
                let low = adapter.to_ascii_lowercase();
                reg_entries.iter().find(|(desc, _)| {
                    let dl = desc.to_ascii_lowercase();
                    dl.contains(&low) || low.contains(&dl)
                })
            });
            match matched {
                Some((_, ver)) => out.push(format!("{adapter} (driver {ver})")),
                None => out.push(adapter.clone()),
            }
        }
        out
    }

    /// Перечисляет подключённые мониторы с физическим разрешением, частотой обновления (Гц)
    /// и масштабом DPI (`EnumDisplaySettingsW` + `GetDpiForMonitor`).
    pub fn query_monitors() -> Vec<String> {
        use windows::core::{BOOL, PCWSTR};
        use windows::Win32::Foundation::{LPARAM, RECT};
        use windows::Win32::Graphics::Gdi::{
            EnumDisplayMonitors, EnumDisplaySettingsW, GetMonitorInfoW, DEVMODEW,
            ENUM_CURRENT_SETTINGS, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
        };
        use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};

        const MONITORINFOF_PRIMARY: u32 = 1;

        unsafe extern "system" fn callback(
            hmonitor: HMONITOR,
            _hdc: HDC,
            _rect: *mut RECT,
            lparam: LPARAM,
        ) -> BOOL {
            let list = &mut *(lparam.0 as *mut Vec<(bool, String)>);
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
            if !GetMonitorInfoW(
                hmonitor,
                &mut info as *mut MONITORINFOEXW as *mut MONITORINFO,
            )
            .as_bool()
            {
                return BOOL(1);
            }

            let is_primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
            let mut devmode = DEVMODEW {
                dmSize: std::mem::size_of::<DEVMODEW>() as u16,
                ..Default::default()
            };
            let has_mode = EnumDisplaySettingsW(
                PCWSTR(info.szDevice.as_ptr()),
                ENUM_CURRENT_SETTINGS,
                &mut devmode,
            )
            .as_bool();

            let rc = info.monitorInfo.rcMonitor;
            let width = if has_mode && devmode.dmPelsWidth > 0 {
                devmode.dmPelsWidth
            } else {
                (rc.right - rc.left).unsigned_abs()
            };
            let height = if has_mode && devmode.dmPelsHeight > 0 {
                devmode.dmPelsHeight
            } else {
                (rc.bottom - rc.top).unsigned_abs()
            };
            let hz = if has_mode {
                devmode.dmDisplayFrequency
            } else {
                0
            };

            let mut dpi_x: u32 = 96;
            let mut dpi_y: u32 = 96;
            let dpi_ok = GetDpiForMonitor(hmonitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok();
            let rc_w = (rc.right - rc.left).unsigned_abs();
            let scale_pct = if dpi_ok && dpi_x > 96 {
                ((dpi_x as f64 / 96.0) * 100.0).round() as u32
            } else if has_mode && devmode.dmPelsWidth > 0 && rc_w > 0 && devmode.dmPelsWidth != rc_w
            {
                ((devmode.dmPelsWidth as f64 / rc_w as f64) * 100.0).round() as u32
            } else if dpi_ok && dpi_x > 0 {
                ((dpi_x as f64 / 96.0) * 100.0).round() as u32
            } else {
                100
            };

            let label = if hz > 1 {
                format!("{width}x{height}@{hz}Hz ({scale_pct}%)")
            } else {
                format!("{width}x{height} ({scale_pct}%)")
            };
            list.push((is_primary, label));
            BOOL(1)
        }

        let mut raw: Vec<(bool, String)> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(
                None,
                None,
                Some(callback),
                LPARAM(&mut raw as *mut Vec<(bool, String)> as isize),
            );
        }
        raw.sort_by_key(|a| std::cmp::Reverse(a.0));
        raw.into_iter().map(|(_, label)| label).collect()
    }

    pub fn query_active_audio_devices() -> (Vec<String>, Vec<String>) {
        let co_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        let mut outputs = Vec::new();
        let mut inputs = Vec::new();

        if let Ok(enumerator) =
            unsafe { CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) }
        {
            for (flow, target) in [(eRender, &mut outputs), (eCapture, &mut inputs)] {
                if let Ok(collection) =
                    unsafe { enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) }
                {
                    let count = unsafe { collection.GetCount() }.unwrap_or(0);
                    for idx in 0..count.min(12) {
                        let Ok(device) = (unsafe { collection.Item(idx) }) else {
                            continue;
                        };
                        let Ok(store) = (unsafe { device.OpenPropertyStore(STGM_READ) }) else {
                            continue;
                        };
                        if let Ok(pv) = unsafe { store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME) } {
                            if let Ok(pwstr) = unsafe { PropVariantToStringAlloc(&pv) } {
                                if !pwstr.is_null() {
                                    let name = unsafe { pwstr.to_string() }.unwrap_or_default();
                                    unsafe { CoTaskMemFree(Some(pwstr.0 as *const c_void)) };
                                    let trimmed = name.trim().to_string();
                                    if !trimmed.is_empty() && !target.contains(&trimmed) {
                                        target.push(trimmed);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if co_ok {
            unsafe { CoUninitialize() };
        }
        (outputs, inputs)
    }
}

/// Лёгкий кэшированный профиль железа (ОС, CPU, ОЗУ, GPU) без инициализации WASAPI/COM.
pub fn get_hardware_profile_light() -> HardwareProfileInfo {
    STATIC_HW_CACHE
        .get_or_init(|| {
            let cpu_cores = std::thread::available_parallelism()
                .map(|n| n.get() as u32)
                .unwrap_or(0);

            #[cfg(windows)]
            {
                let gpu_adapters = win_hw::query_gpu_adapters();
                let gpu_drivers = win_hw::query_gpu_drivers(&gpu_adapters);
                HardwareProfileInfo {
                    os: "windows".to_string(),
                    os_version: win_hw::query_os_version(),
                    cpu_model: win_hw::query_cpu_model(),
                    cpu_cores,
                    ram_total_mb: win_hw::query_ram_total_mb(),
                    gpu_adapters,
                    gpu_drivers,
                    hags_status: win_hw::query_hags_status(),
                    monitors: win_hw::query_monitors(),
                    audio_outputs: Vec::new(),
                    audio_inputs: Vec::new(),
                    app_version: env!("CARGO_PKG_VERSION").to_string(),
                }
            }

            #[cfg(not(windows))]
            {
                HardwareProfileInfo {
                    os: std::env::consts::OS.to_string(),
                    os_version: std::env::consts::ARCH.to_string(),
                    cpu_model: "unknown".to_string(),
                    cpu_cores,
                    ram_total_mb: 0,
                    gpu_adapters: Vec::new(),
                    gpu_drivers: Vec::new(),
                    hags_status: "Disabled".to_string(),
                    monitors: Vec::new(),
                    audio_outputs: Vec::new(),
                    audio_inputs: Vec::new(),
                    app_version: env!("CARGO_PKG_VERSION").to_string(),
                }
            }
        })
        .clone()
}

pub fn get_os_version_fast() -> String {
    get_hardware_profile_light().os_version
}

/// Полный профиль железа (включая актуальные мониторы и активные WASAPI-аудиоустройства).
/// Вызывается строго лениво в фоновом потоке при экспорте отчёта Чёрного ящика или первом звонке,
/// никогда не блокирует старт окна и экран входа (Audit 7.5).
pub fn get_hardware_profile() -> HardwareProfileInfo {
    let mut profile = get_hardware_profile_light();
    #[cfg(windows)]
    {
        let fresh_monitors = win_hw::query_monitors();
        if !fresh_monitors.is_empty() {
            profile.monitors = fresh_monitors;
        }
        let (audio_outputs, audio_inputs) = win_hw::query_active_audio_devices();
        profile.audio_outputs = audio_outputs;
        profile.audio_inputs = audio_inputs;
    }
    profile
}

/// Разрешает и безусловно кэширует основную директорию диагностики `app_data_dir()/diagnostics` (Audit 7.2).
fn resolve_primary_diagnostics_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(cached) = PRIMARY_DIAGNOSTICS_DIR.get() {
        return Ok(cached.clone());
    }
    let base = app
        .path()
        .app_data_dir()
        .ok()
        .or_else(|| app.path().app_log_dir().ok())
        .or_else(|| app.path().app_config_dir().ok())
        .or_else(|| {
            std::env::var_os("LOCALAPPDATA")
                .map(|p| PathBuf::from(p).join("Andromeda").join("data"))
        })
        .ok_or_else(|| "Unable to resolve diagnostics log directory".to_string())?;
    let dir = base.join("diagnostics");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create diagnostics dir: {e}"))?;
    let _ = PRIMARY_DIAGNOSTICS_DIR.set(dir.clone());
    Ok(dir)
}

// INVARIANT: Hardcoded dev mirror path d:\sparta\diagnostics is allowed ONLY under #[cfg(debug_assertions)] (Audit 7.2, 7.5).
#[cfg(debug_assertions)]
fn resolve_dev_mirror_dir() -> Option<PathBuf> {
    DEV_MIRROR_DIR_CACHE
        .get_or_init(|| {
            if let Ok(env_dir) = std::env::var("ANDROMEDA_DIAG_DIR") {
                let trimmed = env_dir.trim();
                if !trimmed.is_empty() {
                    let path = PathBuf::from(trimmed);
                    if fs::create_dir_all(&path).is_ok() {
                        return Some(path);
                    }
                }
            }
            #[cfg(windows)]
            {
                let dir = PathBuf::from(DEV_DIAGNOSTICS_DIR);
                if dir.exists() {
                    return Some(dir);
                }
                if Path::new(DEV_REPO_MARKER).exists() && fs::create_dir_all(&dir).is_ok() {
                    return Some(dir);
                }
            }
            None
        })
        .clone()
}

#[cfg(not(debug_assertions))]
fn resolve_dev_mirror_dir() -> Option<PathBuf> {
    None
}

fn prune_diagnostics_dir(dir: &Path, keep_file_name: &str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    let mut files: Vec<(PathBuf, u64, SystemTime, String)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
            continue;
        };
        // Архив предыдущей версии (`*-prev-version.jsonl`) сохраняется отдельно от активных сегментов (Audit 7.4)
        if !name.starts_with("session-") || name.ends_with(PREV_VERSION_JSONL_SUFFIX) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                let modified = meta.modified().unwrap_or(UNIX_EPOCH);
                files.push((path, meta.len(), modified, name));
            }
        }
    }

    files.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.3.cmp(&b.3)));

    let mut total_bytes: u64 = files.iter().map(|(_, sz, _, _)| *sz).sum();
    let mut remaining_count = files.len();

    for (path, size, _, name) in files {
        if name == keep_file_name {
            continue;
        }
        if remaining_count > MAX_SESSION_FILES || total_bytes > MAX_TOTAL_DIAGNOSTICS_BYTES {
            if fs::remove_file(&path).is_ok() {
                remaining_count = remaining_count.saturating_sub(1);
                total_bytes = total_bytes.saturating_sub(size);
            }
        } else {
            break;
        }
    }
}

// ---------------------------------------------------------------------------
// Минимальный стандартный ZIP-архиватор (PKZIP Store + CRC-32, без внешних крейтов)
// ---------------------------------------------------------------------------

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn build_standard_zip(files: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut archive: Vec<u8> = Vec::new();
    let mut central_dir: Vec<u8> = Vec::new();

    for (name, data) in files {
        let name_bytes = name.as_bytes();
        let crc = crc32_ieee(data);
        let size = data.len() as u32;
        let local_offset = archive.len() as u32;

        archive.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        archive.extend_from_slice(&20u16.to_le_bytes());
        archive.extend_from_slice(&0x0800u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&crc.to_le_bytes());
        archive.extend_from_slice(&size.to_le_bytes());
        archive.extend_from_slice(&size.to_le_bytes());
        archive.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(name_bytes);
        archive.extend_from_slice(data);

        central_dir.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
        central_dir.extend_from_slice(&20u16.to_le_bytes());
        central_dir.extend_from_slice(&20u16.to_le_bytes());
        central_dir.extend_from_slice(&0x0800u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&crc.to_le_bytes());
        central_dir.extend_from_slice(&size.to_le_bytes());
        central_dir.extend_from_slice(&size.to_le_bytes());
        central_dir.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u16.to_le_bytes());
        central_dir.extend_from_slice(&0u32.to_le_bytes());
        central_dir.extend_from_slice(&local_offset.to_le_bytes());
        central_dir.extend_from_slice(name_bytes);
    }

    let cd_offset = archive.len() as u32;
    let cd_size = central_dir.len() as u32;
    let count = files.len() as u16;
    archive.extend_from_slice(&central_dir);

    archive.extend_from_slice(&0x0605_4B50u32.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&cd_size.to_le_bytes());
    archive.extend_from_slice(&cd_offset.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());

    archive
}

fn sanitize_zip_label(raw: Option<String>) -> String {
    let fallback = "windows".to_string();
    let Some(s) = raw else {
        return fallback;
    };
    let clean: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(20)
        .collect();
    if clean.is_empty() {
        fallback
    } else {
        clean
    }
}

fn resolve_export_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .desktop_dir()
        .ok()
        .or_else(|| {
            std::env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join("Desktop"))
        })
        .ok_or_else(|| "Не удалось определить папку Рабочего стола".to_string())
}

fn filter_jsonl_bytes_by_version(
    raw: &[u8],
    expected_version: Option<&str>,
) -> Vec<u8> {
    let text = String::from_utf8_lossy(raw);
    let mut filtered = String::with_capacity(text.len());
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let include = match expected_version {
            Some(ver_req) => serde_json::from_str::<serde_json::Value>(trimmed)
                .ok()
                .and_then(|val| {
                    val.get("v")
                        .and_then(|v| v.as_str())
                        .map(|ver| ver == ver_req)
                })
                .unwrap_or(false),
            None => true,
        };
        if include {
            let safe = scrub_sensitive_secrets(trimmed);
            filtered.push_str(&safe);
            filtered.push('\n');
        }
    }
    filtered.into_bytes()
}

fn filter_crash_log_bytes(raw: &[u8], expected_version: Option<&str>) -> Vec<u8> {
    let tag = expected_version.map(|v| format!("[v:{v}]"));
    let text = String::from_utf8_lossy(raw);
    let mut filtered = String::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let include = match tag {
            Some(ref t) => line.contains(t),
            None => true,
        };
        if include {
            filtered.push_str(&scrub_sensitive_secrets(line));
            filtered.push('\n');
        }
    }
    filtered.into_bytes()
}

fn collect_jsonl_from_dir(
    dir: &Path,
    expected_version: &str,
    entries: &mut Vec<(String, Vec<u8>)>,
) {
    if let Ok(read_dir) = fs::read_dir(dir) {
        for item in read_dir.flatten() {
            let path = item.path();
            let is_jsonl = path.extension().and_then(|e| e.to_str()) == Some("jsonl");
            if !is_jsonl {
                continue;
            }
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if entries.iter().any(|(existing, _)| existing == name) {
                    continue;
                }
                if let Ok(bytes) = fs::read(&path) {
                    let version_filter = if name.ends_with(PREV_VERSION_JSONL_SUFFIX) {
                        None
                    } else {
                        Some(expected_version)
                    };
                    let filtered = filter_jsonl_bytes_by_version(&bytes, version_filter);
                    if !filtered.is_empty() {
                        entries.push((name.to_string(), filtered));
                    }
                }
            }
        }
    }
}

fn reveal_file_in_explorer(path: &Path) {
    #[cfg(windows)]
    {
        let select_arg = format!("/select,{}", path.display());
        if let Err(err) = std::process::Command::new("explorer.exe")
            .arg(select_arg)
            .spawn()
        {
            let msg = format!("Explorer reveal warning for BlackBox export: {err}");
            record("APP", "WARN", &msg);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
}

/// Сохраняет текстовый отчёт Чёрного ящика v3 (.txt, UTF-8 без BOM) на Рабочий стол.
/// Сборка и однопроходный скраббинг выполняются целиком на стороне Rust (Audit 7.5).
pub fn export_black_box_txt(
    app: &AppHandle,
    frontend_report: Option<String>,
) -> Result<String, String> {
    flush_sync();
    let report = match frontend_report {
        Some(text) if !text.trim().is_empty() => scrub_sensitive_secrets(&text),
        _ => get_black_box_report(),
    };

    let export_dir = resolve_export_dir(app)?;
    fs::create_dir_all(&export_dir)
        .map_err(|e| format!("Не удалось открыть папку экспорта: {e}"))?;

    let stamp = format_utc_stamp(unix_seconds_now());
    let file_name = format!("Andromeda-BlackBox-v{}-{stamp}.txt", current_app_version());
    let file_path = export_dir.join(&file_name);

    fs::write(&file_path, report.as_bytes())
        .map_err(|e| format!("Не удалось сохранить отчёт чёрного ящика (.txt): {e}"))?;

    reveal_file_in_explorer(&file_path);
    Ok(file_path.display().to_string())
}

pub fn export_black_box_zip(
    app: &AppHandle,
    label: Option<String>,
    frontend_report: Option<String>,
) -> Result<String, String> {
    if PRIMARY_DIAGNOSTICS_DIR.get().is_none() {
        update_diagnostics_dir_cache(app);
    }
    flush_sync();

    let primary_dir = resolve_primary_diagnostics_dir(app)?;
    let expected_version = current_app_version();
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();

    let report_txt = match frontend_report {
        Some(text) if !text.trim().is_empty() => scrub_sensitive_secrets(&text),
        _ => get_black_box_report(),
    };
    entries.push(("blackbox-report.txt".to_string(), report_txt.into_bytes()));

    collect_jsonl_from_dir(&primary_dir, expected_version, &mut entries);
    if entries.len() <= 1 {
        if let Some(dev_dir) = resolve_dev_mirror_dir() {
            collect_jsonl_from_dir(&dev_dir, expected_version, &mut entries);
        }
    }

    if let Ok(cfg_dir) = crate::storage::resolve_persistent_dir(app) {
        let crash_path = cfg_dir.join("crash.log");
        if crash_path.exists() {
            if let Ok(bytes) = fs::read(&crash_path) {
                let filtered_crash = filter_crash_log_bytes(&bytes, Some(expected_version));
                if !filtered_crash.is_empty() {
                    entries.push(("crash.log".to_string(), filtered_crash));
                }
            }
        }
        let prev_crash_path = cfg_dir.join("crash-prev-version.log");
        if prev_crash_path.exists() {
            if let Ok(bytes) = fs::read(&prev_crash_path) {
                let cleaned_prev = filter_crash_log_bytes(&bytes, None);
                if !cleaned_prev.is_empty() {
                    entries.push(("crash-prev-version.log".to_string(), cleaned_prev));
                }
            }
        }
    }

    entries.sort_by(|(a, _), (b, _)| a.cmp(b));

    let zip_bytes = build_standard_zip(&entries);
    let export_dir = resolve_export_dir(app)?;
    fs::create_dir_all(&export_dir)
        .map_err(|e| format!("Не удалось открыть папку экспорта: {e}"))?;

    let safe_label = sanitize_zip_label(label);
    let stamp = format_utc_stamp(unix_seconds_now());
    let zip_name = format!("Andromeda-BlackBox-{safe_label}-{stamp}.zip");
    let zip_path = export_dir.join(&zip_name);

    fs::write(&zip_path, &zip_bytes)
        .map_err(|e| format!("Не удалось записать архив чёрного ящика: {e}"))?;

    reveal_file_in_explorer(&zip_path);
    Ok(zip_path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        flush_sync, get_black_box_report, get_hardware_profile_light, record,
        scrub_sensitive_secrets, sync_dir_version_marker, DedupRing, RotatingFileWriter,
        PREV_VERSION_JSONL_SUFFIX,
    };
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_test_dir(tag: &str) -> std::path::PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "sparta-diag-test-{tag}-{}-{nonce}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn scrubs_all_frontend_and_rust_secret_patterns_single_pass() {
        let sample = concat!(
            "nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq ",
            "Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig ",
            "token=abc12345 privateKey=deadbeef sharedSecret=\"s3cr3t\" ",
            "conversationKey='k123' bootstrapKey=boot99 ",
            "api_key=my_api_key_99 \\\"secret_key\\\":\\\"esc_secret\\\" ",
            "path1=C:\\Users\\AliceSmith\\AppData\\Local\\Temp ",
            "path2=C:\\\\Users\\\\BobJones\\\\Documents ",
            "path3=D:/Users/Charlie/Logs ",
            "peer=203.0.113.42 local=127.0.0.1 ver=4.1.0 ",
            "ipv6=2001:db8:85a3::8a2e:370:7334 bracket=[2606:4700:4700::1111]:443 ",
            "loop6=::1 time=12:34:56.789 rust=a::b ",
            "\"chatText\": \"Привет секрет\" messageBody=\"hello\" plaintext=topsecret"
        );
        let cleaned = scrub_sensitive_secrets(sample);
        assert!(!cleaned.contains("nsec1qqqq"));
        assert!(cleaned.contains("[REDACTED_NSEC]"));
        assert!(!cleaned.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(cleaned.contains("Bearer [REDACTED_TOKEN]"));
        assert!(!cleaned.contains("abc12345"));
        assert!(!cleaned.contains("deadbeef"));
        assert!(!cleaned.contains("s3cr3t"));
        assert!(!cleaned.contains("k123"));
        assert!(!cleaned.contains("boot99"));
        assert!(!cleaned.contains("my_api_key_99"));
        assert!(!cleaned.contains("esc_secret"));
        assert!(cleaned.contains("\\\"secret_key\\\":\\\"[REDACTED]\\\""));
        assert!(!cleaned.contains("AliceSmith"));
        assert!(cleaned.contains("C:\\Users\\<USER>\\AppData"));
        assert!(!cleaned.contains("BobJones"));
        assert!(cleaned.contains("C:\\\\Users\\\\<USER>\\\\Documents"));
        assert!(!cleaned.contains("Charlie"));
        assert!(cleaned.contains("D:/Users/<USER>/Logs"));
        assert!(!cleaned.contains("203.0.113.42"));
        assert!(!cleaned.contains("2001:db8:85a3"));
        assert!(!cleaned.contains("2606:4700:4700"));
        assert!(cleaned.contains("[REDACTED_IP]"));
        assert!(cleaned.contains("127.0.0.1"));
        assert!(cleaned.contains("loop6=::1"));
        assert!(cleaned.contains("time=12:34:56.789"));
        assert!(cleaned.contains("rust=a::b"));
        assert!(cleaned.contains("4.1.0"));
        assert!(!cleaned.contains("Привет секрет"));
        assert!(!cleaned.contains("hello"));
        assert!(!cleaned.contains("topsecret"));
    }

    #[test]
    fn dedup_ring_emits_repeat_count_on_window_flush() {
        let mut ring = DedupRing::new();
        let first = ring.push_event(
            "VOICE".to_string(),
            "WARN".to_string(),
            "ICE jitter spike".to_string(),
            10_000,
        );
        assert_eq!(first.len(), 1);
        assert!(!first[0].contains("\"repeat\""));

        // 4 повтора в пределах 5с окна -> подавлены без немедленных строк
        for offset in [500u64, 1_000, 2_000, 3_000] {
            let dup = ring.push_event(
                "VOICE".to_string(),
                "WARN".to_string(),
                "ICE jitter spike".to_string(),
                10_000 + offset,
            );
            assert!(dup.is_empty());
        }

        // По истечении окна 5с дедупликатор сбрасывает итоговую запись с "repeat": 5
        let flushed = ring.sweep_expired_repeats(20_000);
        assert_eq!(flushed.len(), 1);
        let parsed: serde_json::Value = serde_json::from_str(&flushed[0]).expect("valid jsonl");
        assert_eq!(parsed["repeat"].as_u64(), Some(5));
        assert_eq!(parsed["msg"].as_str(), Some("ICE jitter spike"));

        // Повторный sweep не дублирует уже сброшенный счётчик
        assert!(ring.sweep_expired_repeats(25_000).is_empty());
    }

    #[test]
    fn version_change_archives_latest_jsonl_and_crash_log_as_prev_version() {
        let dir = make_temp_test_dir("prev-ver");
        fs::write(dir.join("last_logged_version.txt"), "4.0.0").expect("write marker");
        fs::write(
            dir.join("session-20261201-100000-100.jsonl"),
            "{\"v\":\"4.0.0\",\"msg\":\"older\"}\n",
        )
        .expect("write older");
        std::thread::sleep(std::time::Duration::from_millis(25));
        fs::write(
            dir.join("session-20261205-120000-200.jsonl"),
            "{\"v\":\"4.0.0\",\"msg\":\"latest\"}\n",
        )
        .expect("write latest");
        fs::write(dir.join("crash.log"), "[v:4.0.0] PANIC test\n").expect("write crash");

        let changed = sync_dir_version_marker(&dir, "4.1.0");
        assert!(changed);
        crate::storage::archive_crash_log_for_prev_version(&dir);

        let archived_jsonl = dir.join(format!(
            "session-20261205-120000-200{PREV_VERSION_JSONL_SUFFIX}"
        ));
        assert!(archived_jsonl.is_file());
        assert!(!dir.join("session-20261201-100000-100.jsonl").exists());
        assert!(dir.join("crash-prev-version.log").is_file());
        let prev_crash = fs::read_to_string(dir.join("crash-prev-version.log")).expect("read");
        assert!(prev_crash.contains("PANIC test"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotating_writer_splits_active_file_and_keeps_max_5_segments() {
        let dir = make_temp_test_dir("rotate");
        let mut writer =
            RotatingFileWriter::new(dir.clone(), "session-20261205-160000-999".to_string(), 200, false);

        for idx in 0..40 {
            let line = format!(
                "{{\"v\":\"4.1.0\",\"ts_ms\":{},\"tag\":\"APP\",\"level\":\"INFO\",\"msg\":\"segment-line-{idx:03}-padding-padding-padding\"}}",
                1_000 + idx
            );
            writer.write_line(&line);
        }
        writer.flush();

        let mut session_files: Vec<String> = fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .filter_map(|e| e.file_name().to_str().map(str::to_string))
            .filter(|n| n.starts_with("session-") && n.ends_with(".jsonl"))
            .collect();
        session_files.sort();
        assert!(
            session_files.len() <= super::MAX_SESSION_FILES,
            "expected <= 5 segments, got {:?}",
            session_files
        );
        assert!(
            session_files.iter().any(|n| n.contains("-part")),
            "expected rotated -part segments, got {:?}",
            session_files
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hardware_snapshot_and_mpsc_report_work_non_blocking() {
        let hw = get_hardware_profile_light();
        assert_eq!(hw.app_version, env!("CARGO_PKG_VERSION"));
        assert!(hw.hags_status == "Enabled" || hw.hags_status == "Disabled");

        record("APP", "INFO", "stage3-mpsc-smoke-event");
        flush_sync();

        let report = get_black_box_report();
        assert!(report.contains("Runtime: WebView2="));
        assert!(report.contains(" | Tauri="));
        assert!(report.contains(" | Arch="));
        assert!(report.contains("HAGS: "));
        assert!(report.contains("Monitors: "));
        assert!(report.contains("stage3-mpsc-smoke-event"));
    }

    #[test]
    fn forwarded_js_repeat_updates_existing_entry_and_emits_repeat_json() {
        let mut ring = DedupRing::new();
        let initial = ring.push_event(
            "WEBRTC-NET".to_string(),
            "ERROR".to_string(),
            "VideoDecoder decode failed | perf_snapshot={sys_cpu=12%}".to_string(),
            10_000,
        );
        assert_eq!(initial.len(), 1);

        let summary = ring.push_event_with_repeat(
            "WEBRTC-NET".to_string(),
            "ERROR".to_string(),
            "VideoDecoder decode failed".to_string(),
            15_200,
            Some(9),
        );
        assert_eq!(summary.len(), 1);
        let parsed: serde_json::Value = serde_json::from_str(&summary[0]).expect("valid jsonl");
        assert_eq!(parsed["repeat"].as_u64(), Some(9));
        assert!(parsed["msg"]
            .as_str()
            .expect("msg str")
            .starts_with("VideoDecoder decode failed"));

        let snap = ring.snapshot_recent(16_000);
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].count, 9);
    }

    #[test]
    fn priority_error_lane_delivers_errors_without_loss_under_burst() {
        for i in 0..300 {
            record("APP", "INFO", &format!("burst-info-{i}"));
        }
        record("APP", "ERROR", "priority-critical-error-must-not-drop");
        super::record_with_repeat("VOICE", "WARN", "js-repeat-forwarded-check", Some(7));
        flush_sync();

        let report = get_black_box_report();
        assert!(report.contains("priority-critical-error-must-not-drop"));
        assert!(report.contains("js-repeat-forwarded-check (x7)"));
    }
}
