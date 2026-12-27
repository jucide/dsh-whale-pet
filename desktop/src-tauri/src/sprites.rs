use crate::models::{unique_suffix, LocalPetManifest, PetDescriptor, PetSettings, PetSpriteVersion};
use crate::platform::ensure_dir_private;
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime};

pub const MAX_SPRITE_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
pub const MAX_OTHER_FILE_BYTES: u64 = 1024 * 1024;
pub const MAX_PET_DIR_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_SCAN_ENTRIES: usize = 500;
const STALE_TEMP_MAX_AGE: Duration = Duration::from_secs(300);

const BUILT_IN_IDS: [&str; 4] = [
    "whale-chan",
    "sakura-whale",
    "starlight-whale",
    "snow-beluga",
];

pub fn built_in_pets() -> Vec<PetDescriptor> {
    vec![
        PetDescriptor {
            id: "whale-chan".to_string(),
            display_name: "深海小鲸娘".to_string(),
            description: "DeepSeek 经典深海蓝鲸卫衣 + 银白萌发与水花呆毛".to_string(),
            sprite_version_number: 3,
            spritesheet_file_path: "sprites/whale-chan-spritesheet-v3.png".to_string(),
            is_built_in: true,
            folder_name: None,
        },
        PetDescriptor {
            id: "sakura-whale".to_string(),
            display_name: "樱花小鲸娘".to_string(),
            description: "甜美樱花粉鲸卫衣 + 奶油浅金发与水蓝蝴蝶结".to_string(),
            sprite_version_number: 3,
            spritesheet_file_path: "sprites/sakura-whale-spritesheet-v3.png".to_string(),
            is_built_in: true,
            folder_name: None,
        },
        PetDescriptor {
            id: "starlight-whale".to_string(),
            display_name: "星海小鲸娘".to_string(),
            description: "幻夜星紫鲸卫衣 + 浅紫星光发与金星水花".to_string(),
            sprite_version_number: 3,
            spritesheet_file_path: "sprites/starlight-whale-spritesheet-v3.png".to_string(),
            is_built_in: true,
            folder_name: None,
        },
        PetDescriptor {
            id: "snow-beluga".to_string(),
            display_name: "白鲸小团子".to_string(),
            description: "软萌雪白白鲸卫衣 + 晴空蓝短发与粉红领结".to_string(),
            sprite_version_number: 3,
            spritesheet_file_path: "sprites/snow-beluga-spritesheet-v3.png".to_string(),
            is_built_in: true,
            folder_name: None,
        },
    ]
}

pub fn load_all_pets() -> Vec<PetDescriptor> {
    load_all_pets_from(&PetSettings::custom_pets_dir())
}

pub fn load_all_pets_from(custom_dir: &Path) -> Vec<PetDescriptor> {
    let mut list = built_in_pets();
    let Ok(entries) = fs::read_dir(custom_dir) else {
        return list;
    };

    let mut paths: Vec<PathBuf> = entries
        .take(MAX_SCAN_ENTRIES * 2)
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| !n.starts_with('.'))
                .unwrap_or(false)
        })
        .collect();
    paths.sort_by(|a, b| a.file_name().cmp(&b.file_name()));

    let mut used_ids: HashSet<String> = list.iter().map(|p| p.id.clone()).collect();
    for path in paths.into_iter().take(MAX_SCAN_ENTRIES) {
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.file_type().is_symlink() {
                continue;
            }
            if let Some(mut custom) = load_custom_pet(&path) {
                if used_ids.contains(&custom.id) {
                    let fallback_base = custom
                        .folder_name
                        .as_deref()
                        .map(|f| format!("custom-{}", f))
                        .unwrap_or_else(|| format!("custom-{}", custom.id));
                    let mut candidate = fallback_base.clone();
                    let mut n = 2usize;
                    while used_ids.contains(&candidate) {
                        candidate = format!("{}-{}", fallback_base, n);
                        n += 1;
                    }
                    custom.id = candidate;
                }
                used_ids.insert(custom.id.clone());
                list.push(custom);
            }
        }
    }
    list
}

/// Parses PNG `IHDR` dimensions from raw header bytes without decoding pixels.
pub fn parse_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    if bytes.len() < 24 || bytes[0..8] != SIG {
        return None;
    }
    let chunk_len = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    if chunk_len != 13 || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

/// Parses WebP (`VP8 `, `VP8L`, `VP8X`) dimensions from raw header bytes without decoding pixels.
pub fn parse_webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 20 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    match &bytes[12..16] {
        b"VP8X" => {
            if bytes.len() < 30 {
                return None;
            }
            let width =
                1 + (u32::from(bytes[24]) | (u32::from(bytes[25]) << 8) | (u32::from(bytes[26]) << 16));
            let height =
                1 + (u32::from(bytes[27]) | (u32::from(bytes[28]) << 8) | (u32::from(bytes[29]) << 16));
            Some((width, height))
        }
        b"VP8L" => {
            if bytes.len() < 25 || bytes[20] != 0x2f {
                return None;
            }
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let width = (bits & 0x3fff) + 1;
            let height = ((bits >> 14) & 0x3fff) + 1;
            Some((width, height))
        }
        b"VP8 " => {
            if bytes.len() < 30 {
                return None;
            }
            // Bit 0 of frame tag is 0 for key frame.
            if (bytes[20] & 0x01) != 0 {
                return None;
            }
            if bytes[23..26] != [0x9d, 0x01, 0x2a] {
                return None;
            }
            let width = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff);
            let height = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff);
            if width == 0 || height == 0 {
                return None;
            }
            Some((width, height))
        }
        _ => None,
    }
}

pub fn inspect_image_format_and_version_from_bytes(
    header: &[u8],
) -> Option<(&'static str, PetSpriteVersion)> {
    if let Some((w, h)) = parse_png_dimensions(header) {
        return PetSpriteVersion::detect(w, h).map(|v| ("png", v));
    }
    if let Some((w, h)) = parse_webp_dimensions(header) {
        return PetSpriteVersion::detect(w, h).map(|v| ("webp", v));
    }
    None
}

pub fn inspect_image_version_from_bytes(header: &[u8]) -> Option<PetSpriteVersion> {
    inspect_image_format_and_version_from_bytes(header).map(|(_, v)| v)
}

pub fn inspect_image_format_and_version_from_file(
    path: &Path,
) -> Option<(&'static str, PetSpriteVersion)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() == 0 || meta.len() > MAX_SPRITE_BYTES {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity(64);
    file.take(64).read_to_end(&mut buf).ok()?;
    inspect_image_format_and_version_from_bytes(&buf)
}

pub fn inspect_image_version_from_file(path: &Path) -> Option<PetSpriteVersion> {
    inspect_image_format_and_version_from_file(path).map(|(_, v)| v)
}

fn is_windows_reserved_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let stem = lower
        .split('.')
        .next()
        .unwrap_or(&lower)
        .trim_end_matches(' ');
    matches!(
        stem,
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
}

fn is_safe_single_entry_name(name: &str) -> bool {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
        || name.contains('\0')
        || name == "."
        || name == ".."
        || name.ends_with('.')
        || name.ends_with(' ')
        || is_windows_reserved_name(name)
    {
        return false;
    }
    let mut comps = Path::new(name).components();
    matches!(comps.next(), Some(Component::Normal(_))) && comps.next().is_none()
}

/// Validates that a manifest-supplied relative path cannot trigger UNC/SMB resolution,
/// drive-letter/ADS access, directory traversal, or Windows reserved device openings.
pub fn is_safe_relative_subpath(rel: &str) -> bool {
    if rel.is_empty()
        || rel.contains('\0')
        || rel.contains(':')
        || rel.starts_with('/')
        || rel.starts_with('\\')
    {
        return false;
    }

    let normalized = rel.replace('\\', "/");
    let mut has_segment = false;
    for seg in normalized.split('/') {
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.ends_with('.')
            || seg.ends_with(' ')
            || is_windows_reserved_name(seg)
        {
            return false;
        }
        has_segment = true;
    }
    if !has_segment {
        return false;
    }

    let mut normal_count = 0usize;
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(os_seg) => {
                let Some(s) = os_seg.to_str() else {
                    return false;
                };
                if s.is_empty()
                    || s.ends_with('.')
                    || s.ends_with(' ')
                    || is_windows_reserved_name(s)
                {
                    return false;
                }
                normal_count += 1;
            }
            _ => return false,
        }
    }
    normal_count > 0
}

fn sanitize_manifest_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

pub fn sanitized_folder_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(48));
    let mut prev_dash = false;
    for ch in raw.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() || lower == '_' {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches(|c| c == '-' || c == '_' || c == '.');
    let mut slug: String = trimmed.chars().take(48).collect();
    if slug.is_empty() || slug == "." || slug == ".." {
        let suffix = unique_suffix();
        let tail = if suffix.len() > 44 {
            &suffix[suffix.len() - 44..]
        } else {
            &suffix
        };
        slug = format!("pet-{}", tail);
    } else if is_windows_reserved_name(&slug) {
        slug = format!("pet-{}", slug);
    }
    slug
}

fn read_file_bounded(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| format!("无法打开文件: {}", e))?;
    let mut buf = Vec::new();
    file.take(limit.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取文件失败: {}", e))?;
    if buf.is_empty() {
        return Err("文件内容为空".to_string());
    }
    if buf.len() as u64 > limit {
        return Err(format!("文件超过大小上限 ({} 字节)", limit));
    }
    Ok(buf)
}

fn copy_file_bounded(src: &Path, dst: &Path, max_file_bytes: u64) -> Result<u64, String> {
    let mut reader = File::open(src)
        .map_err(|e| format!("无法打开源文件: {}", e))?
        .take(max_file_bytes.saturating_add(1));
    let mut writer = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dst)
        .map_err(|e| format!("无法创建目标文件: {}", e))?;
    let copied = std::io::copy(&mut reader, &mut writer)
        .map_err(|e| format!("复制文件失败: {}", e))?;
    if copied > max_file_bytes {
        drop(writer);
        let _ = fs::remove_file(dst);
        return Err("文件超过大小上限".to_string());
    }
    writer
        .flush()
        .map_err(|e| format!("写入目标文件失败: {}", e))?;
    Ok(copied)
}

fn rename_with_windows_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..4u64 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                #[cfg(windows)]
                {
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
    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::Other, "rename failed")
    }))
}

fn remove_backup_entry(path: &Path, is_real_dir: bool) {
    if is_real_dir {
        let _ = fs::remove_dir_all(path);
    } else {
        // Handles regular files as well as Windows directory symlinks/junctions.
        let _ = fs::remove_file(path).or_else(|_| fs::remove_dir(path));
    }
}

fn prune_stale_import_temps(custom_root: &Path) {
    let Ok(entries) = fs::read_dir(custom_root) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.take(MAX_SCAN_ENTRIES).flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with(".import-stage-") && !name_str.starts_with(".import-backup-") {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let is_stale = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .map(|age| age > STALE_TEMP_MAX_AGE)
            .unwrap_or(false);
        if is_stale {
            remove_backup_entry(&path, meta.file_type().is_dir());
        }
    }
}

fn read_confined_manifest(folder: &Path, canonical_folder: &Path) -> Option<LocalPetManifest> {
    let manifest_path = folder.join("manifest.json");
    let meta = fs::symlink_metadata(&manifest_path).ok()?;
    if !meta.file_type().is_file() || meta.len() == 0 || meta.len() > MAX_MANIFEST_BYTES {
        return None;
    }
    let resolved = fs::canonicalize(&manifest_path).ok()?;
    if !resolved.starts_with(canonical_folder) {
        return None;
    }
    let bytes = read_file_bounded(&resolved, MAX_MANIFEST_BYTES).ok()?;
    serde_json::from_slice::<LocalPetManifest>(&bytes).ok()
}

pub fn contains_escaping_symlink(folder: &Path) -> bool {
    let Ok(canonical_root) = fs::canonicalize(folder) else {
        return true;
    };
    let mut stack = vec![canonical_root.clone()];
    let mut count = 0usize;

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.take(MAX_SCAN_ENTRIES + 1).flatten() {
            count += 1;
            if count > MAX_SCAN_ENTRIES {
                return true;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                return true;
            };
            let ft = meta.file_type();
            if ft.is_symlink() {
                match fs::canonicalize(&path) {
                    Ok(target) => {
                        if !target.starts_with(&canonical_root) {
                            return true;
                        }
                    }
                    Err(_) => return true, // Dangling symlink rejected
                }
            } else if ft.is_dir() {
                stack.push(path);
            }
        }
    }
    false
}

fn is_supported_image_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("png") || ext.eq_ignore_ascii_case("webp"))
        .unwrap_or(false)
}

fn copy_dir_recursive_safe(
    src: &Path,
    dst: &Path,
    canonical_src_root: &Path,
    seen: &mut usize,
    total_bytes: &mut u64,
) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("无法创建目标目录: {}", e))?;
    let entries = fs::read_dir(src).map_err(|e| format!("无法读取源目录: {}", e))?;
    for entry in entries.take(MAX_SCAN_ENTRIES + 1).flatten() {
        *seen += 1;
        if *seen > MAX_SCAN_ENTRIES {
            return Err("图集目录文件数量超过上限 (500)".to_string());
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            return Err("图集目录包含非 UTF-8 文件名".to_string());
        };
        if !is_safe_single_entry_name(name_str) {
            return Err("图集目录包含非法或系统保留文件名".to_string());
        }
        let src_path = entry.path();
        let meta = fs::symlink_metadata(&src_path)
            .map_err(|e| format!("无法读取文件元数据: {}", e))?;
        let ft = meta.file_type();
        if ft.is_symlink() {
            return Err("不允许复制符号链接".to_string());
        }
        let canon = fs::canonicalize(&src_path)
            .map_err(|e| format!("无法解析源路径: {}", e))?;
        if !canon.starts_with(canonical_src_root) {
            return Err("检测到目录逃逸路径".to_string());
        }
        let dst_path = dst.join(name_str);
        if ft.is_dir() {
            copy_dir_recursive_safe(&src_path, &dst_path, canonical_src_root, seen, total_bytes)?;
        } else if ft.is_file() {
            let is_manifest = name_str.eq_ignore_ascii_case("manifest.json");
            let per_file_limit = if is_supported_image_ext(&src_path) {
                if meta.len() > MAX_SPRITE_BYTES {
                    return Err("精灵图文件超过 16MB 大小上限".to_string());
                }
                MAX_SPRITE_BYTES
            } else if is_manifest {
                if meta.len() > MAX_MANIFEST_BYTES {
                    return Err("manifest.json 超过 64KB 大小上限".to_string());
                }
                MAX_MANIFEST_BYTES
            } else {
                if meta.len() > MAX_OTHER_FILE_BYTES {
                    return Err("图集目录中的附加文件超过 1MB 大小上限".to_string());
                }
                MAX_OTHER_FILE_BYTES
            };

            let remaining = MAX_PET_DIR_BYTES.saturating_sub(*total_bytes);
            if meta.len() > remaining {
                return Err("图集目录总大小超过 32MB 上限".to_string());
            }
            let effective_limit = per_file_limit.min(remaining);
            let copied = copy_file_bounded(&src_path, &dst_path, effective_limit)?;
            *total_bytes = total_bytes.saturating_add(copied);
            if *total_bytes > MAX_PET_DIR_BYTES {
                return Err("图集目录总大小超过 32MB 上限".to_string());
            }
        }
    }
    Ok(())
}

pub fn load_custom_pet(path: &Path) -> Option<PetDescriptor> {
    let meta = fs::symlink_metadata(path).ok()?;
    let ft = meta.file_type();
    if ft.is_symlink() {
        return None;
    }

    if ft.is_dir() {
        let canonical_folder = fs::canonicalize(path).ok()?;
        let manifest_path = path.join("manifest.json");
        if let Ok(mst) = fs::symlink_metadata(&manifest_path) {
            if !mst.file_type().is_file() {
                return None;
            }
        }
        let manifest = read_confined_manifest(path, &canonical_folder);

        let mut sheet_and_ver: Option<(PathBuf, PetSpriteVersion)> = None;
        if let Some(rel) = manifest.as_ref().and_then(|m| m.spritesheet_path.as_deref()) {
            // Gate BEFORE path.join / canonicalize to block UNC/SMB, drive letters, and traversal.
            if is_safe_relative_subpath(rel) {
                let candidate = path.join(rel);
                if let Ok(sst) = fs::symlink_metadata(&candidate) {
                    if sst.file_type().is_file() {
                        if let Ok(resolved) = fs::canonicalize(&candidate) {
                            if resolved.starts_with(&canonical_folder) {
                                if let Some(ver) = inspect_image_version_from_file(&resolved) {
                                    sheet_and_ver = Some((resolved, ver));
                                }
                            }
                        }
                    }
                }
            }
        }

        if sheet_and_ver.is_none() {
            if let Ok(entries) = fs::read_dir(path) {
                let mut candidates: Vec<PathBuf> = entries
                    .take(MAX_SCAN_ENTRIES)
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| is_supported_image_ext(p))
                    .collect();
                candidates.sort();
                for cand in candidates {
                    if let Ok(sst) = fs::symlink_metadata(&cand) {
                        if sst.file_type().is_file() {
                            if let Ok(resolved) = fs::canonicalize(&cand) {
                                if resolved.starts_with(&canonical_folder) {
                                    if let Some(ver) = inspect_image_version_from_file(&resolved) {
                                        sheet_and_ver = Some((resolved, ver));
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let (sheet, version) = sheet_and_ver?;
        let folder_name = path.file_name()?.to_string_lossy().into_owned();
        let raw_id = manifest
            .as_ref()
            .and_then(|m| m.id.as_deref())
            .map(|s| sanitize_manifest_text(s, 64))
            .unwrap_or_default();
        let id = if !raw_id.is_empty() && !BUILT_IN_IDS.contains(&raw_id.as_str()) {
            raw_id
        } else {
            format!("custom-{}", folder_name)
        };
        let display_name = manifest
            .as_ref()
            .and_then(|m| m.display_name.as_deref().or(m.name.as_deref()))
            .map(|s| sanitize_manifest_text(s, 80))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| sanitize_manifest_text(&folder_name, 80));
        let description = manifest
            .as_ref()
            .and_then(|m| m.description.as_deref())
            .map(|s| sanitize_manifest_text(s, 240))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("自定义 V{} 精灵图集", version.number()));

        Some(PetDescriptor {
            id,
            display_name,
            description,
            sprite_version_number: version.number(),
            spritesheet_file_path: sheet.to_string_lossy().into_owned(),
            is_built_in: false,
            folder_name: Some(folder_name),
        })
    } else if ft.is_file() {
        if !is_supported_image_ext(path) {
            return None;
        }
        let canonical_file = fs::canonicalize(path).ok()?;
        let version = inspect_image_version_from_file(&canonical_file)?;
        let file_name = path.file_name()?.to_string_lossy().into_owned();
        let stem = sanitize_manifest_text(&path.file_stem()?.to_string_lossy(), 80);
        let safe_stem = if stem.is_empty() {
            "pet".to_string()
        } else {
            stem
        };
        Some(PetDescriptor {
            id: format!("custom-{}", safe_stem),
            display_name: safe_stem,
            description: format!("自定义 V{} 精灵图集", version.number()),
            sprite_version_number: version.number(),
            spritesheet_file_path: canonical_file.to_string_lossy().into_owned(),
            is_built_in: false,
            folder_name: Some(file_name),
        })
    } else {
        None
    }
}

pub fn import_custom_pet(source: &Path) -> Result<PetDescriptor, String> {
    import_custom_pet_into(source, &PetSettings::custom_pets_dir())
}

pub fn import_custom_pet_into(source: &Path, custom_root: &Path) -> Result<PetDescriptor, String> {
    ensure_dir_private(custom_root).map_err(|e| format!("无法创建宠物目录: {}", e))?;
    let dest_root_canon =
        fs::canonicalize(custom_root).map_err(|e| format!("无法解析宠物目录: {}", e))?;
    prune_stale_import_temps(&dest_root_canon);

    let src_meta = fs::symlink_metadata(source)
        .map_err(|_| "找不到所选文件或文件夹".to_string())?;
    if src_meta.file_type().is_symlink() {
        return Err("不允许直接导入符号链接".to_string());
    }
    let src_canon =
        fs::canonicalize(source).map_err(|_| "找不到所选文件或文件夹".to_string())?;

    if src_meta.file_type().is_dir() {
        if src_canon == dest_root_canon || dest_root_canon.starts_with(&src_canon) {
            return Err("不允许导入系统根目录或宠物存放目录本身及其上级目录".to_string());
        }
        if contains_escaping_symlink(&src_canon) {
            return Err("检测到指向目录外部的符号链接或过大目录，已拒绝导入".to_string());
        }
        if load_custom_pet(&src_canon).is_none() {
            return Err(
                "精灵图尺寸不符合 V1 (1536×1872) / V2 (1536×2288) / V3 (1536×3536) 规范"
                    .to_string(),
            );
        }

        let safe_name = sanitized_folder_slug(
            src_canon
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("pet"),
        );
        let dest_path = dest_root_canon.join(&safe_name);
        if dest_path.parent() != Some(dest_root_canon.as_path()) {
            return Err("目标目录名称非法".to_string());
        }

        if src_canon != dest_path {
            let stage = dest_root_canon.join(format!(".import-stage-{}", unique_suffix()));
            let mut seen = 0usize;
            let mut total_bytes = 0u64;
            if let Err(err) =
                copy_dir_recursive_safe(&src_canon, &stage, &src_canon, &mut seen, &mut total_bytes)
            {
                let _ = fs::remove_dir_all(&stage);
                return Err(err);
            }
            if load_custom_pet(&stage).is_none() {
                let _ = fs::remove_dir_all(&stage);
                return Err("复制后的图集校验失败".to_string());
            }
            let backup = match fs::symlink_metadata(&dest_path) {
                Ok(meta) => {
                    let is_real_dir = meta.file_type().is_dir();
                    let backup_path =
                        dest_root_canon.join(format!(".import-backup-{}", unique_suffix()));
                    rename_with_windows_retry(&dest_path, &backup_path).map_err(|e| {
                        let _ = fs::remove_dir_all(&stage);
                        format!("备份旧图集目录失败: {}", e)
                    })?;
                    Some((backup_path, is_real_dir))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => {
                    let _ = fs::remove_dir_all(&stage);
                    return Err(format!("检查目标目录失败: {}", e));
                }
            };
            if let Err(e) = rename_with_windows_retry(&stage, &dest_path) {
                if let Some((ref backup_path, _)) = backup {
                    let _ = rename_with_windows_retry(backup_path, &dest_path);
                }
                let _ = fs::remove_dir_all(&stage);
                return Err(format!("移动图集目录失败: {}", e));
            }
            if let Some((backup_path, is_real_dir)) = backup {
                remove_backup_entry(&backup_path, is_real_dir);
            }
        }

        load_custom_pet(&dest_path).ok_or_else(|| "导入后读取图集失败".to_string())
    } else if src_meta.file_type().is_file() {
        if src_meta.len() > MAX_SPRITE_BYTES {
            return Err("精灵图文件超过 16MB 大小上限".to_string());
        }
        let Some((detected_ext, _version)) = inspect_image_format_and_version_from_file(&src_canon)
        else {
            return Err(
                "精灵图尺寸不符合 V1 (1536×1872) / V2 (1536×2288) / V3 (1536×3536) 规范"
                    .to_string(),
            );
        };
        let stem = source
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("pet");
        let slug = sanitized_folder_slug(stem);
        let ext = source
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .filter(|e| e == detected_ext)
            .unwrap_or_else(|| detected_ext.to_string());
        let dest_path = dest_root_canon.join(format!("{}.{}", slug, ext));
        if dest_path.parent() != Some(dest_root_canon.as_path()) {
            return Err("目标文件名称非法".to_string());
        }
        if src_canon != dest_path {
            let stage = dest_root_canon.join(format!(".import-stage-{}.{}", unique_suffix(), ext));
            if let Err(e) = copy_file_bounded(&src_canon, &stage, MAX_SPRITE_BYTES) {
                let _ = fs::remove_file(&stage);
                return Err(format!("复制图集文件失败: {}", e));
            }
            if inspect_image_version_from_file(&stage).is_none() {
                let _ = fs::remove_file(&stage);
                return Err("复制后的图集校验失败".to_string());
            }
            crate::platform::set_file_private(&stage);
            let backup = match fs::symlink_metadata(&dest_path) {
                Ok(meta) => {
                    let is_real_dir = meta.file_type().is_dir();
                    let backup_path =
                        dest_root_canon.join(format!(".import-backup-{}", unique_suffix()));
                    rename_with_windows_retry(&dest_path, &backup_path).map_err(|e| {
                        let _ = fs::remove_file(&stage);
                        format!("备份旧图集文件失败: {}", e)
                    })?;
                    Some((backup_path, is_real_dir))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => {
                    let _ = fs::remove_file(&stage);
                    return Err(format!("检查目标文件失败: {}", e));
                }
            };
            if let Err(e) = rename_with_windows_retry(&stage, &dest_path) {
                if let Some((ref backup_path, _)) = backup {
                    let _ = rename_with_windows_retry(backup_path, &dest_path);
                }
                let _ = fs::remove_file(&stage);
                return Err(format!("移动图集文件失败: {}", e));
            }
            if let Some((backup_path, is_real_dir)) = backup {
                remove_backup_entry(&backup_path, is_real_dir);
            }
        }
        load_custom_pet(&dest_path).ok_or_else(|| "导入后读取图集失败".to_string())
    } else {
        Err("不支持的源类型".to_string())
    }
}

pub fn delete_custom_pet(pet: &PetDescriptor) -> Result<(), String> {
    delete_custom_pet_in(pet, &PetSettings::custom_pets_dir())
}

pub fn delete_custom_pet_in(pet: &PetDescriptor, custom_root: &Path) -> Result<(), String> {
    if pet.is_built_in {
        return Err("内置皮肤不可删除".to_string());
    }
    let root_canon = fs::canonicalize(custom_root).map_err(|_| "宠物目录不存在".to_string())?;

    let target = if let Some(name) = pet.folder_name.as_deref() {
        if !is_safe_single_entry_name(name) {
            return Err("非法宠物目录名".to_string());
        }
        root_canon.join(name)
    } else {
        let sheet_canon = fs::canonicalize(Path::new(&pet.spritesheet_file_path))
            .map_err(|_| "找不到要删除的自定义宠物".to_string())?;
        let rel = sheet_canon
            .strip_prefix(&root_canon)
            .map_err(|_| "待删除路径超出自定义宠物目录范围".to_string())?;
        let Some(Component::Normal(first)) = rel.components().next() else {
            return Err("非法宠物路径".to_string());
        };
        let first_str = first
            .to_str()
            .ok_or_else(|| "非法宠物路径".to_string())?;
        if !is_safe_single_entry_name(first_str) {
            return Err("非法宠物目录名".to_string());
        }
        root_canon.join(first)
    };

    let meta = fs::symlink_metadata(&target).map_err(|_| "找不到要删除的自定义宠物".to_string())?;
    let ft = meta.file_type();
    if ft.is_symlink() || (!ft.is_dir() && !ft.is_file()) {
        return Err("拒绝删除符号链接或非常规文件".to_string());
    }

    let canon = fs::canonicalize(&target).map_err(|_| "无法解析待删除路径".to_string())?;
    if canon == root_canon || canon.parent() != Some(root_canon.as_path()) {
        return Err("待删除路径超出自定义宠物目录范围".to_string());
    }

    if ft.is_dir() {
        fs::remove_dir_all(&canon).map_err(|e| format!("删除目录失败: {}", e))?;
    } else {
        fs::remove_file(&canon).map_err(|e| format!("删除文件失败: {}", e))?;
    }
    Ok(())
}

pub fn read_custom_pet_bytes(pet: &PetDescriptor) -> Result<Vec<u8>, String> {
    read_custom_pet_bytes_in(pet, &PetSettings::custom_pets_dir())
}

pub fn read_custom_pet_bytes_in(pet: &PetDescriptor, custom_root: &Path) -> Result<Vec<u8>, String> {
    if pet.is_built_in {
        return Err("内置皮肤请通过前端资源路径读取".to_string());
    }
    let root_canon = fs::canonicalize(custom_root).map_err(|_| "宠物目录不存在".to_string())?;
    let sheet_path = PathBuf::from(&pet.spritesheet_file_path);
    let meta = fs::symlink_metadata(&sheet_path).map_err(|_| "找不到精灵图文件".to_string())?;
    if !meta.file_type().is_file() {
        return Err("精灵图必须是常规文件".to_string());
    }
    if meta.len() == 0 || meta.len() > MAX_SPRITE_BYTES {
        return Err("精灵图文件大小非法（上限 16MB）".to_string());
    }
    let canon = fs::canonicalize(&sheet_path).map_err(|_| "无法解析精灵图路径".to_string())?;
    if !canon.starts_with(&root_canon) {
        return Err("精灵图路径超出自定义宠物目录范围".to_string());
    }
    let buf = read_file_bounded(&canon, MAX_SPRITE_BYTES)?;
    if inspect_image_version_from_bytes(&buf).is_none() {
        return Err("精灵图尺寸不符合 V1/V2/V3 规范".to_string());
    }
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_png_header(w: u32, h: u32) -> Vec<u8> {
        let mut buf = Vec::with_capacity(24);
        buf.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
        buf.extend_from_slice(&13u32.to_be_bytes());
        buf.extend_from_slice(b"IHDR");
        buf.extend_from_slice(&w.to_be_bytes());
        buf.extend_from_slice(&h.to_be_bytes());
        buf
    }

    fn make_webp_vp8x(w: u32, h: u32) -> Vec<u8> {
        let mut buf = vec![0u8; 30];
        buf[0..4].copy_from_slice(b"RIFF");
        buf[8..12].copy_from_slice(b"WEBP");
        buf[12..16].copy_from_slice(b"VP8X");
        let wm = w - 1;
        let hm = h - 1;
        buf[24] = (wm & 0xff) as u8;
        buf[25] = ((wm >> 8) & 0xff) as u8;
        buf[26] = ((wm >> 16) & 0xff) as u8;
        buf[27] = (hm & 0xff) as u8;
        buf[28] = ((hm >> 8) & 0xff) as u8;
        buf[29] = ((hm >> 16) & 0xff) as u8;
        buf
    }

    fn make_webp_vp8l(w: u32, h: u32) -> Vec<u8> {
        let mut buf = vec![0u8; 25];
        buf[0..4].copy_from_slice(b"RIFF");
        buf[8..12].copy_from_slice(b"WEBP");
        buf[12..16].copy_from_slice(b"VP8L");
        buf[20] = 0x2f;
        let bits = (w - 1) | ((h - 1) << 14);
        buf[21..25].copy_from_slice(&bits.to_le_bytes());
        buf
    }

    fn make_webp_vp8(w: u16, h: u16) -> Vec<u8> {
        let mut buf = vec![0u8; 30];
        buf[0..4].copy_from_slice(b"RIFF");
        buf[8..12].copy_from_slice(b"WEBP");
        buf[12..16].copy_from_slice(b"VP8 ");
        buf[20] = 0x00; // keyframe
        buf[23..26].copy_from_slice(&[0x9d, 0x01, 0x2a]);
        buf[26..28].copy_from_slice(&w.to_le_bytes());
        buf[28..30].copy_from_slice(&h.to_le_bytes());
        buf
    }

    #[test]
    fn header_parsers_detect_v1_v2_v3_and_reject_bombs() {
        assert_eq!(
            inspect_image_version_from_bytes(&make_png_header(1536, 1872)),
            Some(PetSpriteVersion::V1)
        );
        assert_eq!(
            inspect_image_version_from_bytes(&make_png_header(1536, 2288)),
            Some(PetSpriteVersion::V2)
        );
        assert_eq!(
            inspect_image_version_from_bytes(&make_png_header(1536, 3536)),
            Some(PetSpriteVersion::V3)
        );
        assert_eq!(inspect_image_version_from_bytes(&make_png_header(30000, 30000)), None);

        assert_eq!(
            inspect_image_version_from_bytes(&make_webp_vp8x(1536, 3536)),
            Some(PetSpriteVersion::V3)
        );
        assert_eq!(
            inspect_image_version_from_bytes(&make_webp_vp8l(1536, 2288)),
            Some(PetSpriteVersion::V2)
        );
        assert_eq!(
            inspect_image_version_from_bytes(&make_webp_vp8(1536, 1872)),
            Some(PetSpriteVersion::V1)
        );
        assert_eq!(inspect_image_version_from_bytes(b"not an image"), None);
    }

    #[test]
    fn relative_subpath_blocks_unc_drives_traversal_and_reserved() {
        assert!(is_safe_relative_subpath("sheet.png"));
        assert!(is_safe_relative_subpath("sprites/whale-v3.webp"));
        assert!(is_safe_relative_subpath("assets\\whale-v3.png"));

        for bad in [
            "",
            r"\\attacker\share\x.png",
            "//attacker/share/x.png",
            "/etc/passwd",
            r"\Windows\win.ini",
            r"C:\Windows\win.ini",
            "C:sheet.png",
            "sheet.png:ads",
            "../secret.png",
            "a/../b.png",
            r"a\..\b.png",
            "./sheet.png",
            "CON",
            "con.png",
            "sub/AUX.webp",
            "nul",
            "COM1.png",
            "LPT9.webp",
            "bad\0name.png",
            "trailing.",
            "trailing ",
        ] {
            assert!(
                !is_safe_relative_subpath(bad),
                "expected subpath {:?} to be rejected",
                bad
            );
        }
    }

    #[test]
    fn slug_sanitization_handles_windows_reserved_names() {
        for reserved in [
            "con", "CON", "prn", "Prn", "aux", "nul", "com1", "COM5", "com9", "lpt1", "lpt9",
        ] {
            let slug = sanitized_folder_slug(reserved);
            assert!(
                slug.starts_with("pet-"),
                "expected reserved name {} to be prefixed, got {}",
                reserved,
                slug
            );
        }
        assert_eq!(sanitized_folder_slug("console"), "console");
        assert_eq!(sanitized_folder_slug("common"), "common");
        assert_eq!(sanitized_folder_slug("com10"), "com10");
        assert_eq!(sanitized_folder_slug("lpt0"), "lpt0");
    }

    #[test]
    fn duplicate_custom_pet_ids_are_disambiguated() {
        let temp = std::env::temp_dir().join(format!("whale-pet-dup-{}", unique_suffix()));
        let custom_dir = temp.join("pets");
        let dir_a = custom_dir.join("alpha");
        let dir_b = custom_dir.join("beta");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();

        let png = make_png_header(1536, 3536);
        let manifest = br#"{"id":"same-id","displayName":"Same"}"#;
        fs::write(dir_a.join("sheet.png"), &png).unwrap();
        fs::write(dir_a.join("manifest.json"), manifest).unwrap();
        fs::write(dir_b.join("sheet.png"), &png).unwrap();
        fs::write(dir_b.join("manifest.json"), manifest).unwrap();

        let pets = load_all_pets_from(&custom_dir);
        let custom_ids: Vec<&str> = pets
            .iter()
            .filter(|p| !p.is_built_in)
            .map(|p| p.id.as_str())
            .collect();
        assert_eq!(custom_ids, vec!["same-id", "custom-beta"]);

        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn slug_sanitization_and_traversal_blocking() {
        assert_eq!(sanitized_folder_slug("My Cool Whale!!"), "my-cool-whale");
        assert_eq!(sanitized_folder_slug("../etc/passwd"), "etc-passwd");
        assert!(sanitized_folder_slug("...").starts_with("pet-"));

        let temp = std::env::temp_dir().join(format!("whale-pet-sprites-{}", unique_suffix()));
        let custom_dir = temp.join("pets");
        fs::create_dir_all(&custom_dir).unwrap();

        let bad_pet = PetDescriptor {
            id: "evil".to_string(),
            display_name: "Evil".to_string(),
            description: "".to_string(),
            sprite_version_number: 3,
            spritesheet_file_path: temp.join("outside.png").to_string_lossy().into_owned(),
            is_built_in: false,
            folder_name: Some("../outside".to_string()),
        };
        assert!(delete_custom_pet_in(&bad_pet, &custom_dir).is_err());

        let built_in = &built_in_pets()[0];
        assert!(delete_custom_pet_in(built_in, &custom_dir).is_err());

        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn import_and_read_custom_pet_bytes_end_to_end() {
        let temp = std::env::temp_dir().join(format!("whale-pet-imp-{}", unique_suffix()));
        let src_dir = temp.join("src-pack");
        let custom_root = temp.join("pets");
        fs::create_dir_all(&src_dir).unwrap();
        fs::create_dir_all(&custom_root).unwrap();

        // Include an invalid-dimension icon.png ahead of the valid spritesheet.png
        // to verify auto-discovery skips non-spritesheet images.
        fs::write(src_dir.join("a-icon.png"), make_png_header(64, 64)).unwrap();
        let valid_png = make_png_header(1536, 3536);
        fs::write(src_dir.join("z-sheet.png"), &valid_png).unwrap();
        fs::write(
            src_dir.join("manifest.json"),
            br#"{"id":"my\u0007-pet","displayName":"My\nWhale","description":"Cool\tPet"}"#,
        )
        .unwrap();

        let imported = import_custom_pet_into(&src_dir, &custom_root).unwrap();
        assert_eq!(imported.id, "my-pet");
        assert_eq!(imported.display_name, "MyWhale");
        assert_eq!(imported.description, "CoolPet");
        assert_eq!(imported.sprite_version_number, 3);

        let bytes = read_custom_pet_bytes_in(&imported, &custom_root).unwrap();
        assert_eq!(bytes, valid_png);

        // Single-file WebP import derives .webp extension even if input had mismatched ext.
        let single_webp = temp.join("SoloSkin.png");
        let valid_webp = make_webp_vp8x(1536, 2288);
        fs::write(&single_webp, &valid_webp).unwrap();
        let imported_single = import_custom_pet_into(&single_webp, &custom_root).unwrap();
        assert!(imported_single.spritesheet_file_path.ends_with(".webp"));
        assert_eq!(imported_single.sprite_version_number, 2);
        assert_eq!(
            read_custom_pet_bytes_in(&imported_single, &custom_root).unwrap(),
            valid_webp
        );

        // Outside-root sprite read must fail.
        let outside_pet = PetDescriptor {
            id: "outside".to_string(),
            display_name: "Outside".to_string(),
            description: String::new(),
            sprite_version_number: 2,
            spritesheet_file_path: single_webp.to_string_lossy().into_owned(),
            is_built_in: false,
            folder_name: None,
        };
        assert!(read_custom_pet_bytes_in(&outside_pet, &custom_root).is_err());

        // Delete works with folder_name = None fallback via strip_prefix.
        let mut no_folder = imported.clone();
        no_folder.folder_name = None;
        delete_custom_pet_in(&no_folder, &custom_root).unwrap();
        assert!(read_custom_pet_bytes_in(&imported, &custom_root).is_err());

        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn consecutive_non_ascii_slugs_do_not_collide() {
        assert_ne!(
            sanitized_folder_slug("樱花小鲸娘"),
            sanitized_folder_slug("星海小鲸娘")
        );
    }
}
