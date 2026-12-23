// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bundles;
mod sidecar;
mod settings;
#[path = "window.rs"]
mod window_manager;
mod tray;
mod ipc;
mod mpv;
mod mpv_install;
#[cfg(target_os = "windows")]
mod updates;

use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Listener, Manager};
use tauri_plugin_log::{RotationStrategy, Target, TargetKind};

use bundles::PendingBundleManager;
use sidecar::SidecarManager;
use window_manager::WindowManager;
use tray::TrayManager;
use settings::SettingsManager;
use mpv::MpvManager;

/// Carpeta de registros compartida con el servidor Go: `<datadir>/logs`, con el mismo
/// datadir que usa el sidecar (ver `config.go`: en producción `%APPDATA%\KameHouse`; en
/// desarrollo `-datadir` apunta a `<data_dir>/kamehouse-dev`). Así la pestaña Sistema de
/// los ajustes lista el registro de la app de escritorio junto al del servidor.
pub(crate) fn shared_logs_dir(is_dev: bool) -> PathBuf {
    let datadir = if is_dev {
        dirs::data_dir().unwrap_or_default().join("kamehouse-dev")
    } else {
        dirs::config_dir().unwrap_or_default().join("KameHouse")
    };
    datadir.join("logs")
}

pub fn run() {
    let sidecar_manager = Arc::new(SidecarManager::new());
    let settings_manager = Arc::new(SettingsManager::new());
    let window_manager = Arc::new(WindowManager::new(settings_manager.clone()));
    let tray_manager = Arc::new(TrayManager::new());
    let mpv_manager = Arc::new(MpvManager::new());
    let bundle_manager = Arc::new(PendingBundleManager::new());
    bundle_manager.enqueue_from_args(std::env::args());

    let single_instance_window_manager = window_manager.clone();
    let single_instance_bundle_manager = bundle_manager.clone();
    let setup_settings_manager = settings_manager.clone();
    let setup_window_manager = window_manager.clone();
    let setup_sidecar_manager = sidecar_manager.clone();
    let setup_mpv_manager = mpv_manager.clone();

    // Registro en la carpeta del servidor (ver shared_logs_dir). Antes: LogDir con
    // rotación KeepOne y 40 KB, es decir, solo sobrevivía el último tramo del log.
    let logs_dir = shared_logs_dir(cfg!(debug_assertions));
    let _ = std::fs::create_dir_all(&logs_dir);

    let builder = tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::default()
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::Folder {
                        path: logs_dir,
                        file_name: Some("desktop".to_string()),
                    }),
                    Target::new(TargetKind::Webview),
                ])
                .rotation_strategy(RotationStrategy::KeepSome(5))
                .max_file_size(2 * 1024 * 1024)
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(move |app, args, _cwd| {
            let loaded = single_instance_bundle_manager.enqueue_from_args(args);
            single_instance_window_manager.show_main_window(app);
            if loaded > 0 {
                single_instance_window_manager.emit_to_main(app, bundles::PENDING_BUNDLE_EVENT, ());
            }
        }));

    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .manage(sidecar_manager.clone())
        .manage(settings_manager.clone())
        .manage(window_manager.clone())
        .manage(tray_manager.clone())
        .manage(mpv_manager.clone())
        .manage(bundle_manager.clone())
        .invoke_handler(tauri::generate_handler![
            ipc::get_local_server_port,
            ipc::startup_renderer_ready,
            ipc::take_pending_bundles,
            ipc::shell_open,
            ipc::mpv_play,
            ipc::mpv_stop,
            ipc::mpv_is_available,
            ipc::open_logs_folder,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();

            app.listen("web-error", |event| {
                log::error!("[WebError] {}", event.payload());
            });

            // Initialize logging
            if cfg!(debug_assertions) {
                log::info!("KameHouse Desktop starting in development mode");
            } else {
                log::info!("KameHouse Desktop starting in production mode");
            }

            // Initialize settings
            let settings = setup_settings_manager.load(&handle);
            log::info!("[Settings] Loaded: {:?}", settings);

            // Apply GPU/hardware-acceleration flags to the WebView2 renderer.
            // These must be set before the webview environment is created (below).
            // NOTE: this targets the webview (which does the heavy blur/animation
            // rendering), not the Go sidecar — the sidecar does not render anything.
            #[cfg(target_os = "windows")]
            if std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_none() {
                // AudioVideoTracks expone `video.audioTracks`: el player cambia de pista
                // de audio en direct play sin pasar al transcode (cambio instantáneo).
                let mut webview_args: Vec<&str> = vec!["--enable-blink-features=AudioVideoTracks"];
                if settings.disable_hardware_acceleration {
                    webview_args.push("--disable-gpu");
                    webview_args.push("--disable-gpu-compositing");
                } else {
                    webview_args.push("--enable-gpu-rasterization");
                    webview_args.push("--enable-zero-copy");
                    webview_args.push("--ignore-gpu-blocklist");
                    webview_args.push("--enable-accelerated-2d-canvas");
                    webview_args.push("--use-angle=d3d11");
                    webview_args.push("--enable-features=D3D11VideoDecoder,DirectCompositionOverlays,DirectCompositionVideoOverlays,CanvasOopRasterization,TouchpadAndWheelScrollLatching");

                    if settings.enable_aggressive_gpu_flags {
                        webview_args.push("--disable-frame-rate-limit");
                        webview_args.push("--enable-gpu-memory-buffer-video-frames");
                    }
                }
                if !webview_args.is_empty() && std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_none() {
                    let joined = webview_args.join(" ");
                    log::info!("[WebView2] Applying browser args: {}", joined);
                    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", joined);
                }
            }

            app.listen("web-error", |event| {
                log::error!("[WebError] {}", event.payload());
            });

            // Initialize window manager
            let dev_mode = cfg!(debug_assertions);
            setup_window_manager.create_windows(&handle, dev_mode, settings.clone()).map_err(|e| e as Box<dyn std::error::Error>)?;

            // Initialize tray
            tray_manager.create_tray(&handle, setup_sidecar_manager.clone()).map_err(|e| e as Box<dyn std::error::Error>)?;

            #[cfg(target_os = "windows")]
            if !dev_mode {
                updates::check(handle.clone(), setup_sidecar_manager.clone());
            }

            // Prepara mpv portátil automáticamente en segundo plano (Windows x64) si no
            // está instalado, para que "Abrir en mpv" funcione al instante sin configuración.
            setup_mpv_manager.warm_install_background(handle.clone(), settings.mpv_path.clone());

            // Initialize sidecar
            let sidecar_mgr = setup_sidecar_manager.clone();
            let window_mgr = setup_window_manager.clone();
            let settings_clone = settings.clone();

            let sidecar_handle = handle.clone();
            let sidecar_window_mgr = window_mgr.clone();
            let launch_sidecar_mgr = sidecar_mgr.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = launch_sidecar_mgr.launch(&sidecar_handle, settings_clone, sidecar_window_mgr.clone()).await {
                    log::error!("[Sidecar] Failed to launch: {}", e);
                    let _ = sidecar_window_mgr.show_crash_screen(&sidecar_handle, &format!("Failed to start server: {}", e));
                }
            });

            // Handle single instance - macOS activation policy
            #[cfg(target_os = "macos")]
            {
                use tauri::ActivationPolicy;
                app.set_activation_policy(ActivationPolicy::Regular);
            }

            Ok(())
        })
        .on_window_event(move |window, event| {
            let label = window.label().to_string();
            let window_manager = window_manager.clone();

            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if label == "main" {
                        let settings = settings_manager.load(window.app_handle());
                        if settings.minimize_to_tray && !sidecar_manager.is_shutdown() {
                            api.prevent_close();
                            let _ = window.hide();
                        } else {
                            api.prevent_close();
                            // Save window state BEFORE hiding, otherwise is_minimized() returns true
                            // and save_window_state returns early without persisting the bounds.
                            let _ = window_manager.save_window_state(window);
                            let _ = window.hide();
                            let sidecar_mgr = sidecar_manager.clone();
                            let app_handle = window.app_handle().clone();
                            tauri::async_runtime::spawn(async move {
                                sidecar_mgr.shutdown().await;
                                app_handle.exit(0);
                            });
                        }
                    }
                }
                tauri::WindowEvent::Focused(_) => {}
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_)
                    if label == "main" => {
                        // Debounced: coalesces the burst of events during a drag/resize
                        // into a single disk write once movement settles (no per-event I/O).
                        window_manager.queue_save_window_state(window);
                    }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}