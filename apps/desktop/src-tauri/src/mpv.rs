// External mpv player integration.
//
// Spawns the user's mpv binary with a JSON IPC socket (named pipe on Windows,
// unix socket elsewhere), observes playback properties and forwards them to the
// webview as Tauri events. The frontend relays progress to the Go server's
// playback-sync endpoint, so continuity/scrobbling work exactly like the web player.
//
// Events emitted to the webview:
//   mpv:progress { currentTime, duration, paused, mediaId, episodeNumber }
//   mpv:exited   { currentTime, duration, mediaId, episodeNumber }
//
// The reader task parses mpv's JSON IPC events with serde_json::from_slice
// directly on the raw line bytes (no intermediate String allocation).

use std::sync::Arc;
use std::time::Duration;

use log::{error, info, warn};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, Mutex};

use crate::mpv_install;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MpvPlayRequest {
    /// Absolute path (or local HTTP proxy URL) of the media to play.
    pub path: String,
    /// Title shown in mpv's window/OSD.
    #[serde(default)]
    pub title: Option<String>,
    /// Resume position in seconds.
    #[serde(default)]
    pub start_time: Option<f64>,
    #[serde(default)]
    pub media_id: i64,
    #[serde(default)]
    pub episode_number: i64,
    /// Optional 1-based mpv audio track id (`--aid=N`) matching the user's preferred/active track.
    #[serde(default)]
    pub audio_track: Option<u32>,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct MpvPlaybackEvent {
    current_time: f64,
    duration: f64,
    paused: bool,
    media_id: i64,
    episode_number: i64,
}

struct MpvSession {
    cmd_tx: mpsc::UnboundedSender<String>,
    /// Generation counter so a stale reader task can't clear a newer session.
    generation: u64,
}

pub struct MpvManager {
    session: Arc<Mutex<Option<MpvSession>>>,
    generation: std::sync::atomic::AtomicU64,
    /// Verdadero mientras `play` espera a que mpv conecte por IPC (hasta 10 s).
    launching: std::sync::atomic::AtomicBool,
    /// Serializa la descarga automática portátil de mpv (singleflight entre arranque y clic).
    install_lock: Arc<Mutex<()>>,
    /// Ruta resuelta en caché para evitar ejecutar `--version` en cada apertura.
    cached_binary: Arc<Mutex<Option<String>>>,
}

/// Marca un lanzamiento en curso. `None` si ya hay otro: quien llama lo rechaza.
/// Sin esto, un segundo `play` en ese lapso no ve sesión guardada y abre otra ventana de mpv.
fn begin_launch(flag: &std::sync::atomic::AtomicBool) -> Option<LaunchGuard<'_>> {
    if flag.swap(true, std::sync::atomic::Ordering::SeqCst) {
        None
    } else {
        Some(LaunchGuard(flag))
    }
}

/// Libera el flag al salir de `play`, tanto en éxito como en error.
struct LaunchGuard<'a>(&'a std::sync::atomic::AtomicBool);

impl Drop for LaunchGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

impl MpvManager {
    pub fn new() -> Self {
        Self {
            session: Arc::new(Mutex::new(None)),
            generation: std::sync::atomic::AtomicU64::new(0),
            launching: std::sync::atomic::AtomicBool::new(false),
            install_lock: Arc::new(Mutex::new(())),
            cached_binary: Arc::new(Mutex::new(None)),
        }
    }

    async fn resolve_existing(&self, app: &AppHandle, mpv_path: &Option<String>) -> Option<String> {
        // Si el usuario no configuró una ruta explícita diferente, reusar caché válida.
        if mpv_path.is_none() {
            let cached = self.cached_binary.lock().await.clone();
            if let Some(bin) = cached {
                if bin == "mpv" || std::path::Path::new(&bin).is_file() {
                    return Some(bin);
                }
            }
        }
        let found = mpv_install::find_mpv_binary(app, mpv_path).await;
        if let Some(ref bin) = found {
            *self.cached_binary.lock().await = Some(bin.clone());
        }
        found
    }

    /// Devuelve un binario funcional de mpv: si ya existe en el sistema o en la carpeta
    /// administrada lo devuelve al instante; en Windows x64 lo descarga automáticamente.
    pub async fn ensure_binary(
        &self,
        app: &AppHandle,
        mpv_path: &Option<String>,
        emit_progress: bool,
    ) -> Result<String, String> {
        if let Some(bin) = self.resolve_existing(app, mpv_path).await {
            return Ok(bin);
        }
        if !mpv_install::can_auto_install() {
            return Err("mpv no está instalado en este sistema".to_string());
        }

        let _guard = self.install_lock.lock().await;
        // Re-comprobar por si el calentamiento en segundo plano acaba de terminarlo.
        if let Some(bin) = self.resolve_existing(app, mpv_path).await {
            return Ok(bin);
        }

        let installed = mpv_install::install_managed(app, emit_progress).await?;
        *self.cached_binary.lock().await = Some(installed.clone());
        Ok(installed)
    }

    /// Prepara mpv silenciosamente tras el arranque (solo Windows x64 y si aún no existe),
    /// sin bloquear ni mostrar errores si no hay conexión.
    pub fn warm_install_background(self: Arc<Self>, app: AppHandle, mpv_path: Option<String>) {
        if !mpv_install::can_auto_install() {
            return;
        }
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(6)).await;
            if self.resolve_existing(&app, &mpv_path).await.is_some() {
                return;
            }
            match self.ensure_binary(&app, &mpv_path, false).await {
                Ok(bin) => info!("[mpv] Auto-installed portable mpv in background: {}", bin),
                Err(e) => warn!("[mpv] Background auto-install skipped: {}", e),
            }
        });
    }

    /// Validate an incoming play request (IPC input is untrusted).
    fn validate_request(req: &MpvPlayRequest) -> Result<(), String> {
        let trimmed = req.path.trim();
        if trimmed.is_empty() || req.path.len() > 4096 {
            return Err("mpv_play: invalid media path".to_string());
        }
        if trimmed.starts_with("gdrive://") {
            return Err("mpv_play: gdrive:// paths must be resolved to the local HTTP proxy URL".to_string());
        }
        if req.path.chars().any(|c| c.is_control() && c != '\0') {
            return Err("mpv_play: media path contains control characters".to_string());
        }
        if let Some(start) = req.start_time {
            if !start.is_finite() || start < 0.0 || start > 24.0 * 3600.0 {
                return Err("mpv_play: invalid start_time".to_string());
            }
        }
        if let Some(title) = &req.title {
            if title.len() > 200 {
                return Err("mpv_play: title too long".to_string());
            }
        }
        if let Some(aid) = req.audio_track {
            if aid == 0 || aid > 64 {
                return Err("mpv_play: invalid audio_track".to_string());
            }
        }
        Ok(())
    }

    pub async fn is_available(&self, app: &AppHandle, mpv_path: &Option<String>) -> bool {
        if self.resolve_existing(app, mpv_path).await.is_some() {
            return true;
        }
        // En Windows x64 la app descarga mpv portátil automáticamente al primer uso.
        mpv_install::can_auto_install()
    }

    /// Stop the current session (if any) by asking mpv to quit.
    pub async fn stop(&self) {
        let session = self.session.lock().await;
        if let Some(s) = session.as_ref() {
            let _ = s.cmd_tx.send(r#"{"command":["quit"]}"#.to_string());
        }
    }

    pub async fn play(
        &self,
        app: AppHandle,
        mpv_path: Option<String>,
        req: MpvPlayRequest,
    ) -> Result<(), String> {
        Self::validate_request(&req)?;
        let _launch = begin_launch(&self.launching)
            .ok_or_else(|| "mpv ya se está abriendo".to_string())?;
        let bin = self.ensure_binary(&app, &mpv_path, true).await?;

        // Replace any existing session: ask it to quit, then drop the handle.
        {
            let mut session = self.session.lock().await;
            if let Some(s) = session.take() {
                let _ = s.cmd_tx.send(r#"{"command":["quit"]}"#.to_string());
            }
        }

        let generation = self
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;

        let ipc_path = ipc_socket_path(generation);

        let mut cmd = tokio::process::Command::new(&bin);
        cmd.arg(format!("--input-ipc-server={}", ipc_path))
            .arg("--keep-open=no")
            .arg("--force-window=yes")
            .arg("--hwdec=d3d11va")
            .arg("--vo=gpu")
            .arg("--gpu-api=d3d11")
            .arg("--cache=yes")
            .arg("--demuxer-max-bytes=150M")
            .arg("--demuxer-max-back-bytes=50M")
            .arg("--demuxer-readahead-secs=20")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .stdin(std::process::Stdio::null());

        if let Some(title) = &req.title {
            cmd.arg(format!("--force-media-title={}", title));
        }
        if let Some(aid) = req.audio_track {
            cmd.arg(format!("--aid={}", aid));
        }
        if let Some(start) = req.start_time {
            if start > 1.0 {
                cmd.arg(format!("--start={:.3}", start));
            }
        }
        cmd.arg("--").arg(&req.path);

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("No se pudo lanzar mpv ({}): {}", bin, e))?;

        info!("[mpv] Launched {} for {}", bin, sanitize_path_for_log(&req.path));

        // Connect to the IPC socket, retrying while mpv boots.
        let stream = match connect_ipc(&ipc_path, Duration::from_secs(10)).await {
            Ok(s) => s,
            Err(e) => {
                let _ = child.start_kill();
                return Err(format!("No se pudo conectar al IPC de mpv: {}", e));
            }
        };

        let (reader, mut writer) = tokio::io::split(stream);
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<String>();

        {
            let mut session = self.session.lock().await;
            *session = Some(MpvSession {
                cmd_tx: cmd_tx.clone(),
                generation,
            });
        }

        // Writer task: serialize commands to the socket.
        tauri::async_runtime::spawn(async move {
            while let Some(line) = cmd_rx.recv().await {
                if writer.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if writer.write_all(b"\n").await.is_err() {
                    break;
                }
            }
        });

        // Observe the properties we care about.
        for (id, prop) in [(1, "time-pos"), (2, "duration"), (3, "pause")] {
            let _ = cmd_tx.send(format!(r#"{{"command":["observe_property",{},"{}"]}}"#, id, prop));
        }

        // Reader task: parse mpv events with serde_json::from_slice on raw bytes.
        // Avoids UTF-8 validation and String allocation from lines().
        // Uses a simple byte buffer to find newline-delimited JSON messages.
        let session_ref = self.session.clone();
        let media_id = req.media_id;
        let episode_number = req.episode_number;
        tauri::async_runtime::spawn(async move {
            let mut reader = BufReader::new(reader);
            let mut current_time: f64 = req.start_time.unwrap_or(0.0);
            let mut duration: f64 = 0.0;
            let mut paused = false;
            let mut last_emit = std::time::Instant::now() - Duration::from_secs(10);

            let mut buf = Vec::with_capacity(4096);
            let mut tmp = [0u8; 4096];

            loop {
                let n = match reader.read(&mut tmp).await {
                    Ok(0) => break, // EOF
                    Ok(n) => n,
                    Err(_) => break,
                };
                buf.extend_from_slice(&tmp[..n]);

                // Process complete lines (newline-delimited JSON)
                while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                    // Copy the line bytes to avoid borrow checker issues
                    let line_bytes = buf[..pos].to_vec();
                    buf.drain(..=pos);

                    // Parse directly from bytes - avoids UTF-8 validation + String allocation
                    let msg: serde_json::Value = match serde_json::from_slice(&line_bytes) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };

                    if msg.get("event").and_then(|e| e.as_str()) != Some("property-change") {
                        continue;
                    }
                    let name = msg.get("name").and_then(|n| n.as_str()).unwrap_or("");

                    match name {
                        "time-pos" => {
                            if let Some(v) = msg.get("data").and_then(|d| d.as_f64()) {
                                current_time = v;
                            }
                        }
                        "duration" => {
                            if let Some(v) = msg.get("data").and_then(|d| d.as_f64()) {
                                duration = v;
                            }
                        }
                        "pause" => {
                            if let Some(v) = msg.get("data").and_then(|d| d.as_bool()) {
                                paused = v;
                            }
                        }
                        _ => continue,
                    }

                    // Throttle to ~1 event/sec; pause toggles flush immediately.
                    if name == "pause" || last_emit.elapsed() >= Duration::from_secs(1) {
                        last_emit = std::time::Instant::now();
                        let _ = app.emit(
                            "mpv:progress",
                            MpvPlaybackEvent {
                                current_time,
                                duration,
                                paused,
                                media_id,
                                episode_number,
                            },
                        );
                    }
                }
            }

            // Socket closed: mpv exited (user closed the window or quit command).
            info!("[mpv] IPC closed, playback ended at {:.1}s", current_time);
            let _ = app.emit(
                "mpv:exited",
                MpvPlaybackEvent {
                    current_time,
                    duration,
                    paused,
                    media_id,
                    episode_number,
                },
            );

            // Clear the session only if it is still ours.
            let mut session = session_ref.lock().await;
            if session.as_ref().map(|s| s.generation) == Some(generation) {
                *session = None;
            }
        });

        // Reap the child in the background so it doesn't zombie.
        tauri::async_runtime::spawn(async move {
            match child.wait().await {
                Ok(status) if !status.success() => {
                    warn!("[mpv] Process exited with status {}", status)
                }
                Err(e) => error!("[mpv] Failed to wait for process: {}", e),
                _ => {}
            }
        });

        Ok(())
    }
}

fn sanitize_path_for_log(path: &str) -> String {
    if path.starts_with("http://") || path.starts_with("https://") {
        if let Some(q) = path.find('?') {
            return format!("{}?<redacted>", &path[..q]);
        }
    }
    path.to_string()
}

fn ipc_socket_path(generation: u64) -> String {
    #[cfg(windows)]
    {
        format!(r"\\.\pipe\kamehouse-mpv-{}-{}", std::process::id(), generation)
    }
    #[cfg(not(windows))]
    {
        format!(
            "{}/kamehouse-mpv-{}-{}.sock",
            std::env::temp_dir().display(),
            std::process::id(),
            generation
        )
    }
}

#[cfg(windows)]
type IpcStream = tokio::net::windows::named_pipe::NamedPipeClient;
#[cfg(not(windows))]
type IpcStream = tokio::net::UnixStream;

async fn connect_ipc(path: &str, timeout: Duration) -> Result<IpcStream, String> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        #[cfg(windows)]
        let attempt = tokio::net::windows::named_pipe::ClientOptions::new().open(path);
        #[cfg(not(windows))]
        let attempt = tokio::net::UnixStream::connect(path).await;

        match attempt {
            Ok(stream) => return Ok(stream),
            Err(e) => {
                if std::time::Instant::now() >= deadline {
                    return Err(e.to_string());
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        }
    }
}

#[cfg(test)]
mod launch_guard_tests {
    use super::{begin_launch, sanitize_path_for_log, MpvManager, MpvPlayRequest};
    use std::sync::atomic::AtomicBool;

    fn sample_req(path: &str) -> MpvPlayRequest {
        MpvPlayRequest {
            path: path.to_string(),
            title: Some("Super Hero".to_string()),
            start_time: Some(12.5),
            media_id: 1,
            episode_number: 1,
            audio_track: Some(7),
        }
    }

    #[test]
    fn segundo_lanzamiento_se_rechaza_hasta_soltar_el_primero() {
        let flag = AtomicBool::new(false);
        let primero = begin_launch(&flag);
        assert!(primero.is_some());
        assert!(begin_launch(&flag).is_none());
        drop(primero);
        assert!(begin_launch(&flag).is_some());
    }

    #[test]
    fn valida_rutas_locales_proxy_drive_y_rechaza_gdrive_crudo() {
        assert!(MpvManager::validate_request(&sample_req(r"E:\Anime\Super Hero.mkv")).is_ok());
        assert!(MpvManager::validate_request(&sample_req(
            "http://127.0.0.1:43211/api/v1/drive/play?fileId=abc&token=secret"
        ))
        .is_ok());
        assert!(MpvManager::validate_request(&sample_req("gdrive://abc/Super Hero.mkv")).is_err());

        let mut bad_aid = sample_req(r"E:\Anime\Super Hero.mkv");
        bad_aid.audio_track = Some(0);
        assert!(MpvManager::validate_request(&bad_aid).is_err());
    }

    #[test]
    fn sanitize_path_oculta_query_con_token_en_urls_http() {
        assert_eq!(
            sanitize_path_for_log("http://127.0.0.1:43211/api/v1/drive/play?fileId=abc&token=secret"),
            "http://127.0.0.1:43211/api/v1/drive/play?<redacted>"
        );
        assert_eq!(
            sanitize_path_for_log(r"E:\Anime\Super Hero.mkv"),
            r"E:\Anime\Super Hero.mkv"
        );
    }
}
