use crate::models::{unique_suffix, PetSettings, PlatformInfo};
use fs2::FileExt;
use std::fs::{self, File, OpenOptions};
use std::path::Path;
use std::time::{Duration, SystemTime};

pub fn ensure_dir_private(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

pub fn set_file_private(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

pub struct SingleInstanceLock {
    file: File,
}

impl SingleInstanceLock {
    pub fn acquire(lock_file_name: &str) -> Option<Self> {
        let dir = PetSettings::settings_dir();
        ensure_dir_private(&dir).ok()?;
        let lock_path = dir.join(lock_file_name);

        let mut opts = OpenOptions::new();
        opts.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        let file = opts.open(&lock_path).ok()?;
        file.try_lock_exclusive().ok()?;
        set_file_private(&lock_path);
        Some(Self { file })
    }
}

impl Drop for SingleInstanceLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

pub fn detect_platform_info() -> PlatformInfo {
    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();

    PlatformInfo {
        os,
        arch,
        is_wayland: false,
        is_xwayland: false,
        is_pure_wayland: false,
        supports_click_through: true,
        supports_global_shortcut: true,
        hotkey_label: "Alt+Shift+Space".to_string(),
    }
}

pub fn spawn_parent_watchdog<F>(parent_pid: u32, on_parent_exit: F)
where
    F: FnOnce() + Send + 'static,
{
    #[cfg(windows)]
    {
        if parent_pid <= 4 {
            return;
        }
        std::thread::Builder::new()
            .name("whale-parent-watchdog".to_string())
            .spawn(move || unsafe {
                use windows_sys::Win32::Foundation::{
                    CloseHandle, GetLastError, ERROR_INVALID_PARAMETER,
                };
                use windows_sys::Win32::System::Threading::{
                    OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
                };

                let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, parent_pid);
                if handle.is_null() {
                    let err = GetLastError();
                    if err == ERROR_INVALID_PARAMETER {
                        on_parent_exit();
                    } else {
                        eprintln!(
                            "[WhalePet] OpenProcess({}) returned null with error {}; watchdog skipped",
                            parent_pid, err
                        );
                    }
                    return;
                }
                let _ = WaitForSingleObject(handle, INFINITE);
                let _ = CloseHandle(handle);
                on_parent_exit();
            })
            .ok();
    }

    #[cfg(not(windows))]
    {
        let _ = (parent_pid, on_parent_exit);
    }
}

pub fn is_mouse_button_pressed() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON,
        };
        unsafe {
            GetAsyncKeyState(VK_LBUTTON as i32) < 0 || GetAsyncKeyState(VK_RBUTTON as i32) < 0
        }
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub fn is_dsh_scheme_registered() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, KEY_READ,
        };

        let check_key = |root: HKEY, subkey: &str| -> bool {
            let wide = to_wide_null(subkey);
            let mut hkey: HKEY = std::ptr::null_mut();
            let status = unsafe { RegOpenKeyExW(root, wide.as_ptr(), 0, KEY_READ, &mut hkey) };
            if status == ERROR_SUCCESS {
                if !hkey.is_null() {
                    unsafe {
                        let _ = RegCloseKey(hkey);
                    }
                }
                true
            } else {
                false
            }
        };

        return check_key(HKEY_CLASSES_ROOT, "dsh\\shell\\open\\command")
            || check_key(HKEY_CURRENT_USER, "Software\\Classes\\dsh\\shell\\open\\command");
    }

    #[cfg(not(windows))]
    {
        false
    }
}

pub fn open_dsh_scheme() -> bool {
    if !is_dsh_scheme_registered() {
        return false;
    }

    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        const SW_SHOWNORMAL: i32 = 1;
        let verb = to_wide_null("open");
        let target = to_wide_null("dsh://open");
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        return (result as usize) > 32;
    }

    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(windows)]
fn resolve_system_exe(rel_path: &str, fallback: &str) -> std::ffi::OsString {
    if let Some(root) = std::env::var_os("SystemRoot").filter(|v| !v.is_empty()) {
        let candidate = std::path::PathBuf::from(root).join(rel_path);
        if candidate.is_file() {
            return candidate.into_os_string();
        }
    }
    std::ffi::OsString::from(fallback)
}

pub fn open_folder(path: &Path) -> Result<(), String> {
    ensure_dir_private(path)
        .map_err(|e| format!("无法创建目录 {}: {}", path.display(), e))?;

    #[cfg(windows)]
    {
        let explorer = resolve_system_exe("explorer.exe", "explorer");
        std::process::Command::new(explorer)
            .arg(path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("无法打开文件夹: {}", e))?;
        return Ok(());
    }

    #[cfg(not(windows))]
    {
        Err("当前平台暂不支持打开目录".to_string())
    }
}

pub fn write_clipboard_text(text: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{GlobalFree, HGLOBAL};
        use windows_sys::Win32::System::DataExchange::{
            CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
        };
        use windows_sys::Win32::System::Memory::{
            GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
        };

        const CF_UNICODETEXT: u32 = 13;

        let utf16: Vec<u16> = std::ffi::OsStr::new(text)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let byte_len = utf16
            .len()
            .checked_mul(std::mem::size_of::<u16>())
            .ok_or_else(|| "剪贴板文本过大".to_string())?;

        unsafe {
            let hmem: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, byte_len);
            if hmem.is_null() {
                return Err("GlobalAlloc 分配剪贴板内存失败".to_string());
            }

            let locked = GlobalLock(hmem);
            if locked.is_null() {
                let _ = GlobalFree(hmem);
                return Err("GlobalLock 失败".to_string());
            }

            std::ptr::copy_nonoverlapping(utf16.as_ptr(), locked as *mut u16, utf16.len());
            let _ = GlobalUnlock(hmem);

            let mut opened = false;
            for attempt in 0..4u8 {
                if OpenClipboard(std::ptr::null_mut()) != 0 {
                    opened = true;
                    break;
                }
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(15));
                }
            }
            if !opened {
                let _ = GlobalFree(hmem);
                return Err("OpenClipboard 失败".to_string());
            }

            if EmptyClipboard() == 0 {
                let _ = CloseClipboard();
                let _ = GlobalFree(hmem);
                return Err("EmptyClipboard 失败".to_string());
            }

            let set_res = SetClipboardData(CF_UNICODETEXT, hmem);
            let _ = CloseClipboard();
            if set_res.is_null() {
                // Ownership was NOT transferred on failure; free manually.
                let _ = GlobalFree(hmem);
                return Err("SetClipboardData 失败".to_string());
            }
        }
        return Ok(());
    }

    #[cfg(not(windows))]
    {
        let _ = text;
        Err("当前平台暂不支持原生剪贴板写入".to_string())
    }
}

pub fn prune_old_appshots(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let max_age = Duration::from_secs(86_400);
    let now = SystemTime::now();

    for entry in entries.flatten() {
        let path = entry.path();
        let is_png = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("png"))
            .unwrap_or(false);
        if !is_png {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        if let Ok(modified) = meta.modified() {
            if let Ok(age) = now.duration_since(modified) {
                if age > max_age {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
}

pub fn capture_appshot() -> Result<Option<String>, String> {
    let dir = PetSettings::appshots_dir();
    ensure_dir_private(&dir).map_err(|e| format!("无法创建截图目录: {}", e))?;
    prune_old_appshots(&dir);

    let file_name = format!("appshot-{}.png", unique_suffix());
    let out_path = dir.join(file_name);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let script = r#"
$ErrorActionPreference = 'Stop'
$outPath = $env:DSH_WHALE_APPSHOT_OUT
if ([string]::IsNullOrWhiteSpace($outPath)) { exit 2 }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
try {
  Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class WhaleDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
  [WhaleDpi]::SetProcessDPIAware() | Out-Null
} catch {}
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Bounds = $bounds
$form.TopMost = $true
$form.Opacity = 0.28
$form.BackColor = [System.Drawing.Color]::Black
$form.Cursor = [System.Windows.Forms.Cursors]::Cross
$form.ShowInTaskbar = $false
$form.KeyPreview = $true
$script:dragStart = [System.Drawing.Point]::Empty
$script:dragEnd = [System.Drawing.Point]::Empty
$script:dragging = $false
$script:cancelled = $true
$script:rect = [System.Drawing.Rectangle]::Empty
$form.Add_KeyDown({
  if ($_.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
    $script:cancelled = $true
    $form.Close()
  }
})
$form.Add_MouseDown({
  if ($_.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    $script:dragging = $true
    $script:dragStart = [System.Windows.Forms.Cursor]::Position
    $script:dragEnd = $script:dragStart
  } elseif ($_.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
    $script:cancelled = $true
    $form.Close()
  }
})
$form.Add_MouseMove({
  if ($script:dragging) {
    $script:dragEnd = [System.Windows.Forms.Cursor]::Position
    $form.Invalidate()
  }
})
$form.Add_MouseUp({
  if ($script:dragging) {
    $script:dragging = $false
    $script:dragEnd = [System.Windows.Forms.Cursor]::Position
    $x = [Math]::Min($script:dragStart.X, $script:dragEnd.X)
    $y = [Math]::Min($script:dragStart.Y, $script:dragEnd.Y)
    $w = [Math]::Abs($script:dragEnd.X - $script:dragStart.X)
    $h = [Math]::Abs($script:dragEnd.Y - $script:dragStart.Y)
    if ($w -ge 4 -and $h -ge 4) {
      $script:rect = New-Object System.Drawing.Rectangle($x, $y, $w, $h)
      $script:cancelled = $false
    }
    $form.Close()
  }
})
$form.Add_Paint({
  if ($script:dragging) {
    $x = [Math]::Min($script:dragStart.X, $script:dragEnd.X) - $bounds.X
    $y = [Math]::Min($script:dragStart.Y, $script:dragEnd.Y) - $bounds.Y
    $w = [Math]::Abs($script:dragEnd.X - $script:dragStart.X)
    $h = [Math]::Abs($script:dragEnd.Y - $script:dragStart.Y)
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::DeepSkyBlue, 2)
    $_.Graphics.DrawRectangle($pen, $x, $y, $w, $h)
    $pen.Dispose()
  }
})
[System.Windows.Forms.Application]::Run($form)
$form.Dispose()
if ($script:cancelled -or $script:rect.Width -lt 4 -or $script:rect.Height -lt 4) { exit 2 }
Start-Sleep -Milliseconds 120
$bmp = New-Object System.Drawing.Bitmap($script:rect.Width, $script:rect.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($script:rect.Location, [System.Drawing.Point]::Empty, $script:rect.Size)
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
exit 0
"#;

        let powershell = resolve_system_exe(
            r"System32\WindowsPowerShell\v1.0\powershell.exe",
            "powershell",
        );
        let status = std::process::Command::new(powershell)
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script])
            .env("DSH_WHALE_APPSHOT_OUT", &out_path)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map_err(|e| format!("启动截图工具失败: {}", e))?;

        if status.success() && is_non_empty_regular_file(&out_path) {
            return Ok(Some(out_path.to_string_lossy().into_owned()));
        }
        let _ = fs::remove_file(&out_path);
        return Ok(None);
    }

    #[cfg(not(windows))]
    {
        let _ = out_path;
        Ok(None)
    }
}

#[cfg(windows)]
fn is_non_empty_regular_file(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => meta.file_type().is_file() && meta.len() > 0,
        Err(_) => false,
    }
}
