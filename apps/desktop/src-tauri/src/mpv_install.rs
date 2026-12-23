//! Automatic discovery and zero-config portable installation of `mpv`.
//!
//! Resolution priority:
//!   1. Explicit allowlisted `settings.mpv_path` (if configured)
//!   2. Managed portable copy in `<app_data_dir>/bin/mpv/mpv.exe`
//!   3. `mpv` on `PATH`
//!   4. Common system/package-manager locations (WinGet, Scoop, Chocolatey, Program Files, Homebrew)
//!
//! On Windows x86_64, if no `mpv` binary is found anywhere, KameHouse downloads the
//! official portable build from `shinchiro/mpv-winbuild-cmake` (linked by mpv.io)
//! into `<app_data_dir>/bin/mpv`, verifies `mpv.exe --version`, and swaps it in atomically.

use std::path::{Path, PathBuf};
use std::time::Duration;

use log::{info, warn};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::settings::is_allowed_mpv_binary;

const MPV_RELEASES_API: &str =
    "https://api.github.com/repos/shinchiro/mpv-winbuild-cmake/releases/latest";
const MPV_DOWNLOAD_PREFIX: &str =
    "https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/";
const MAX_MPV_DOWNLOAD_BYTES: u64 = 150 * 1024 * 1024;
pub const MPV_INSTALL_PROGRESS_EVENT: &str = "mpv:install-progress";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MpvInstallProgress {
    pub phase: String,
    pub progress: u8,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubAsset {
    name: String,
    size: u64,
    browser_download_url: String,
}

/// Whether automatic self-contained mpv installation is supported on this host.
pub fn can_auto_install() -> bool {
    cfg!(all(target_os = "windows", target_arch = "x86_64"))
}

pub fn managed_mpv_dir(app: &AppHandle) -> PathBuf {
    let base = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| {
            dirs::data_dir()
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_default())
                .join("KameHouse")
        });
    base.join("bin").join("mpv")
}

pub fn managed_mpv_binary(app: &AppHandle) -> PathBuf {
    let name = if cfg!(windows) { "mpv.exe" } else { "mpv" };
    managed_mpv_dir(app).join(name)
}

/// Returns candidate mpv executable paths in priority order (already allowlisted).
pub fn candidate_mpv_paths(app: &AppHandle, configured_path: &Option<String>) -> Vec<String> {
    let managed = managed_mpv_binary(app);
    candidate_mpv_paths_with_managed(configured_path, &managed)
}

fn candidate_mpv_paths_with_managed(
    configured_path: &Option<String>,
    managed_bin: &Path,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push_unique = |val: String| {
        if !out.iter().any(|existing| existing.eq_ignore_ascii_case(&val)) {
            out.push(val);
        }
    };

    // 1. User-configured path (allowlisted).
    if let Some(p) = configured_path {
        let trimmed = p.trim();
        if is_allowed_mpv_binary(trimmed) {
            push_unique(trimmed.to_string());
        }
    }

    // 2. KameHouse-managed portable binary.
    if managed_bin.is_file() {
        if let Some(s) = managed_bin.to_str() {
            if is_allowed_mpv_binary(s) {
                push_unique(s.to_string());
            }
        }
    }

    // 3. Bare "mpv" on PATH.
    push_unique("mpv".to_string());

    // 4. Common system/package-manager locations (no manual PATH setup needed).
    for path in common_system_mpv_paths() {
        if path.is_file() {
            if let Some(s) = path.to_str() {
                if is_allowed_mpv_binary(s) {
                    push_unique(s.to_string());
                }
            }
        }
    }

    out
}

fn common_system_mpv_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let local_pb = PathBuf::from(&local);
            paths.push(local_pb.join("Microsoft").join("WinGet").join("Links").join("mpv.exe"));
            paths.push(local_pb.join("Programs").join("mpv").join("mpv.exe"));
            // WinGet portable packages extract into Packages\<pkg>\...\mpv.exe
            let winget_pkgs = local_pb.join("Microsoft").join("WinGet").join("Packages");
            if let Ok(entries) = std::fs::read_dir(&winget_pkgs) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                    if name.contains("mpv") {
                        if let Some(found) = find_file_shallow(&entry.path(), "mpv.exe", 2) {
                            paths.push(found);
                        }
                    }
                }
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let pb = PathBuf::from(&profile);
            paths.push(pb.join("scoop").join("shims").join("mpv.exe"));
            paths.push(pb.join("scoop").join("apps").join("mpv").join("current").join("mpv.exe"));
        }
        paths.push(PathBuf::from(r"C:\ProgramData\chocolatey\bin\mpv.exe"));
        paths.push(PathBuf::from(r"C:\Program Files\mpv\mpv.exe"));
        paths.push(PathBuf::from(r"C:\Program Files (x86)\mpv\mpv.exe"));
        paths.push(PathBuf::from(r"C:\mpv\mpv.exe"));
    }

    #[cfg(target_os = "macos")]
    {
        paths.push(PathBuf::from("/opt/homebrew/bin/mpv"));
        paths.push(PathBuf::from("/usr/local/bin/mpv"));
        paths.push(PathBuf::from("/Applications/mpv.app/Contents/MacOS/mpv"));
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        paths.push(PathBuf::from("/usr/bin/mpv"));
        paths.push(PathBuf::from("/usr/local/bin/mpv"));
        paths.push(PathBuf::from("/snap/bin/mpv"));
    }

    paths
}

fn find_file_shallow(root: &Path, target_lower: &str, max_depth: usize) -> Option<PathBuf> {
    let direct = root.join(target_lower);
    if direct.is_file() {
        return Some(direct);
    }
    if max_depth == 0 {
        return None;
    }
    let entries = std::fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                if name.eq_ignore_ascii_case(target_lower) {
                    return Some(p);
                }
            }
        } else if p.is_dir() {
            if let Some(found) = find_file_shallow(&p, target_lower, max_depth - 1) {
                return Some(found);
            }
        }
    }
    None
}

/// Verifies that `bin` executes `mpv --version` cleanly (with a bounded timeout).
pub async fn probe_mpv_binary(bin: &str) -> bool {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match tokio::time::timeout(Duration::from_secs(5), cmd.status()).await {
        Ok(Ok(status)) => status.success(),
        _ => false,
    }
}

/// Finds the first working `mpv` binary across managed, configured, PATH and system locations.
pub async fn find_mpv_binary(app: &AppHandle, configured_path: &Option<String>) -> Option<String> {
    for candidate in candidate_mpv_paths(app, configured_path) {
        if probe_mpv_binary(&candidate).await {
            return Some(candidate);
        }
    }
    None
}

fn select_windows_mpv_asset(assets: &[GitHubAsset]) -> Option<&GitHubAsset> {
    let valid: Vec<&GitHubAsset> = assets
        .iter()
        .filter(|a| {
            a.name.starts_with("mpv-x86_64-")
                && !a.name.starts_with("mpv-dev-")
                && a.name.ends_with(".7z")
                && a.browser_download_url.starts_with(MPV_DOWNLOAD_PREFIX)
                && a.size > 0
                && a.size <= MAX_MPV_DOWNLOAD_BYTES
        })
        .collect();

    // Prefer baseline x86_64 build (works on all 64-bit CPUs, even without AVX2).
    valid
        .iter()
        .copied()
        .find(|a| !a.name.starts_with("mpv-x86_64-v3-"))
        .or_else(|| valid.first().copied())
}

fn emit_install_progress(app: &AppHandle, emit: bool, phase: &str, progress: u8, message: &str) {
    if !emit {
        return;
    }
    let _ = app.emit(
        MPV_INSTALL_PROGRESS_EVENT,
        MpvInstallProgress {
            phase: phase.to_string(),
            progress,
            message: message.to_string(),
        },
    );
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
async fn extract_7z(archive: &Path, dest: &Path) -> Result<(), String> {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // 1. Native Windows bsdtar (libarchive supports 7z + LZMA2 + BCJ2).
    let sys_tar = std::env::var("WINDIR")
        .map(|w| PathBuf::from(w).join("System32").join("tar.exe"))
        .unwrap_or_else(|_| PathBuf::from("tar.exe"));
    let tar_program = if sys_tar.is_file() {
        sys_tar.to_string_lossy().into_owned()
    } else {
        "tar.exe".to_string()
    };

    let tar_out = tokio::process::Command::new(&tar_program)
        .arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(dest)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .await;

    if let Ok(out) = &tar_out {
        if out.status.success() {
            return Ok(());
        }
        warn!(
            "[mpv] tar.exe extraction failed ({}): {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }

    // 2. Fallback: 7-Zip if installed on the machine.
    for candidate in [
        r"C:\Program Files\7-Zip\7z.exe",
        r"C:\Program Files (x86)\7-Zip\7z.exe",
        "7z.exe",
    ] {
        if candidate.contains('\\') && !Path::new(candidate).is_file() {
            continue;
        }
        let res = tokio::process::Command::new(candidate)
            .arg("x")
            .arg("-y")
            .arg(format!("-o{}", dest.display()))
            .arg(archive)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .await;
        if let Ok(out) = res {
            if out.status.success() {
                return Ok(());
            }
        }
    }

    Err("No se pudo descomprimir el paquete de mpv (.7z)".to_string())
}

/// Downloads and installs portable `mpv` into `<app_data_dir>/bin/mpv` on Windows x86_64.
pub async fn install_managed(app: &AppHandle, emit_progress: bool) -> Result<String, String> {
    #[cfg(not(all(target_os = "windows", target_arch = "x86_64")))]
    {
        let _ = (app, emit_progress);
        return Err("La instalación automática de mpv solo está disponible en Windows 64-bit".to_string());
    }

    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        let target_dir = managed_mpv_dir(app);
        let parent_dir = target_dir
            .parent()
            .ok_or_else(|| "Directorio de instalación de mpv inválido".to_string())?;
        std::fs::create_dir_all(parent_dir)
            .map_err(|e| format!("No se pudo crear la carpeta de binarios: {e}"))?;

        let staging_dir = parent_dir.join(format!(".mpv-staging-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&staging_dir);
        std::fs::create_dir_all(&staging_dir)
            .map_err(|e| format!("No se pudo crear carpeta temporal para mpv: {e}"))?;

        let result =
            download_and_extract_windows(app, emit_progress, &staging_dir, &target_dir).await;
        let _ = std::fs::remove_dir_all(&staging_dir);
        if let Err(ref e) = result {
            emit_install_progress(app, emit_progress, "error", 0, e);
        }
        result
    }
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
async fn download_and_extract_windows(
    app: &AppHandle,
    emit_progress: bool,
    staging_dir: &Path,
    target_dir: &Path,
) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;

    emit_install_progress(app, emit_progress, "downloading", 2, "Buscando mpv portátil…");

    let client = reqwest::Client::builder()
        .user_agent("KameHouse-Desktop")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| format!("No se pudo inicializar cliente HTTP: {e}"))?;

    let release: GitHubRelease = client
        .get(MPV_RELEASES_API)
        .send()
        .await
        .map_err(|e| format!("No se pudo consultar la descarga de mpv: {e}"))?
        .error_for_status()
        .map_err(|e| format!("GitHub devolvió un error al buscar mpv: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Respuesta inválida al buscar mpv: {e}"))?;

    let asset = select_windows_mpv_asset(&release.assets)
        .ok_or_else(|| "No se encontró un paquete compatible de mpv para Windows x64".to_string())?;

    info!(
        "[mpv] Downloading portable mpv {} ({}, {:.1} MB)",
        release.tag_name,
        asset.name,
        asset.size as f64 / (1024.0 * 1024.0)
    );
    emit_install_progress(
        app,
        emit_progress,
        "downloading",
        5,
        "Descargando mpv por primera vez…",
    );

    let mut resp = client
        .get(&asset.browser_download_url)
        .send()
        .await
        .map_err(|e| format!("Error al descargar mpv: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Error HTTP al descargar mpv: {e}"))?;

    let total_bytes = resp.content_length().unwrap_or(asset.size).max(1);
    if total_bytes > MAX_MPV_DOWNLOAD_BYTES {
        return Err("El paquete de mpv supera el límite de tamaño permitido".to_string());
    }

    let archive_path = staging_dir.join("mpv.7z");
    let mut file = tokio::fs::File::create(&archive_path)
        .await
        .map_err(|e| format!("No se pudo escribir el archivo temporal de mpv: {e}"))?;

    let mut downloaded: u64 = 0;
    let mut last_pct: u8 = 5;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Error durante la descarga de mpv: {e}"))?
    {
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_MPV_DOWNLOAD_BYTES {
            return Err("La descarga de mpv superó el límite de tamaño permitido".to_string());
        }
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Error guardando el paquete de mpv: {e}"))?;

        let pct = 5u8.saturating_add(((downloaded.saturating_mul(75)) / total_bytes).min(75) as u8);
        if pct >= last_pct + 4 || pct == 80 {
            last_pct = pct;
            emit_install_progress(
                app,
                emit_progress,
                "downloading",
                pct,
                &format!("Preparando mpv por primera vez… ({pct}%)"),
            );
        }
    }
    file.flush()
        .await
        .map_err(|e| format!("Error finalizando la escritura de mpv: {e}"))?;
    drop(file);

    emit_install_progress(app, emit_progress, "extracting", 84, "Extrayendo mpv…");
    let extract_dir = staging_dir.join("extracted");
    std::fs::create_dir_all(&extract_dir)
        .map_err(|e| format!("No se pudo crear carpeta de extracción de mpv: {e}"))?;
    extract_7z(&archive_path, &extract_dir).await?;
    let _ = std::fs::remove_file(&archive_path);

    let extracted_exe = find_file_shallow(&extract_dir, "mpv.exe", 2)
        .ok_or_else(|| "El paquete descargado no contiene mpv.exe".to_string())?;
    let extracted_root = extracted_exe
        .parent()
        .ok_or_else(|| "Ruta extraída de mpv inválida".to_string())?
        .to_path_buf();

    emit_install_progress(app, emit_progress, "verifying", 94, "Verificando mpv…");
    let extracted_str = extracted_exe.to_string_lossy().into_owned();
    if !probe_mpv_binary(&extracted_str).await {
        return Err("mpv descargado no pasó la verificación (--version)".to_string());
    }

    // Atomic directory swap (move old dir aside first on Windows).
    let backup_dir = staging_dir.join("old-mpv");
    if target_dir.exists() {
        let _ = std::fs::rename(target_dir, &backup_dir);
    }
    if let Err(e) = std::fs::rename(&extracted_root, target_dir) {
        if backup_dir.exists() && !target_dir.exists() {
            let _ = std::fs::rename(&backup_dir, target_dir);
        }
        return Err(format!("No se pudo instalar mpv en la carpeta de la app: {e}"));
    }

    let final_exe = target_dir.join("mpv.exe");
    if !final_exe.is_file() {
        return Err("mpv.exe no apareció en la carpeta final".to_string());
    }
    let final_str = final_exe.to_string_lossy().into_owned();
    info!("[mpv] Installed portable mpv at {}", final_str);
    emit_install_progress(app, emit_progress, "ready", 100, "mpv listo");
    Ok(final_str)
}

#[cfg(test)]
mod tests {
    use super::{
        candidate_mpv_paths_with_managed, find_file_shallow, select_windows_mpv_asset,
        GitHubAsset, MAX_MPV_DOWNLOAD_BYTES, MPV_DOWNLOAD_PREFIX,
    };
    use std::path::PathBuf;

    fn mk_asset(name: &str, size: u64) -> GitHubAsset {
        GitHubAsset {
            name: name.to_string(),
            size,
            browser_download_url: format!("{MPV_DOWNLOAD_PREFIX}20261111/{name}"),
        }
    }

    #[test]
    fn selecciona_build_baseline_x86_64_y_descarta_dev_y_enormes() {
        let assets = vec![
            mk_asset("mpv-dev-x86_64-20261111-git-abc.7z", 20_000_000),
            mk_asset("mpv-x86_64-v3-20261111-git-abc.7z", 35_000_000),
            mk_asset("mpv-x86_64-20261111-git-abc.7z", 34_000_000),
            mk_asset("mpv-i686-20261111-git-abc.7z", 30_000_000),
        ];
        let picked = select_windows_mpv_asset(&assets).expect("should select baseline asset");
        assert_eq!(picked.name, "mpv-x86_64-20261111-git-abc.7z");

        // Fallback a v3 si solo existe v3.
        let only_v3 = vec![mk_asset("mpv-x86_64-v3-20261111-git-abc.7z", 35_000_000)];
        assert_eq!(
            select_windows_mpv_asset(&only_v3).unwrap().name,
            "mpv-x86_64-v3-20261111-git-abc.7z"
        );

        // Rechaza URLs externas y paquetes mayores al tope.
        let bad = vec![
            GitHubAsset {
                name: "mpv-x86_64-20261111-git-abc.7z".to_string(),
                size: 34_000_000,
                browser_download_url: "https://evil.example/mpv.7z".to_string(),
            },
            mk_asset("mpv-x86_64-20261111-git-big.7z", MAX_MPV_DOWNLOAD_BYTES + 1),
        ];
        assert!(select_windows_mpv_asset(&bad).is_none());
    }

    #[test]
    fn busca_mpv_exe_en_raiz_o_subcarpeta_extraida() {
        let root = std::env::temp_dir().join(format!("kamehouse-mpv-test-{}", std::process::id()));
        let nested = root.join("mpv-build");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&nested).unwrap();
        let exe = nested.join("mpv.exe");
        std::fs::write(&exe, b"stub").unwrap();

        let found = find_file_shallow(&root, "mpv.exe", 2).expect("should find nested mpv.exe");
        assert_eq!(found, exe);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn prioridad_candidatos_respeta_setting_luego_managed_luego_path() {
        let root = std::env::temp_dir().join(format!("kamehouse-mpv-order-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let managed = root.join("mpv.exe");
        std::fs::write(&managed, b"stub").unwrap();

        let custom = Some(r"C:\Custom\mpv.exe".to_string());
        let list = candidate_mpv_paths_with_managed(&custom, &managed);
        assert_eq!(list[0], r"C:\Custom\mpv.exe");
        assert_eq!(PathBuf::from(&list[1]), managed);
        assert_eq!(list[2], "mpv");

        let _ = std::fs::remove_dir_all(&root);
    }
}
