use std::collections::VecDeque;
use std::path::Path;
use std::sync::Mutex;

use log::warn;
use serde::Serialize;

pub const PENDING_BUNDLE_EVENT: &str = "kamehouse:pending-bundle";
const MAX_BUNDLE_BYTES: u64 = 25 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingBundle {
    pub file_name: String,
    pub content: String,
}

pub struct PendingBundleManager {
    queue: Mutex<VecDeque<PendingBundle>>,
}

impl PendingBundleManager {
    pub fn new() -> Self {
        Self {
            queue: Mutex::new(VecDeque::new()),
        }
    }

    /// Reads any `.kamehouse` bundle file paths passed via CLI arguments (skipping argv[0] and flags)
    /// and queues them for the frontend. Returns the number of newly queued bundles.
    pub fn enqueue_from_args<I, S>(&self, args: I) -> usize
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut added = 0usize;
        for (idx, raw) in args.into_iter().enumerate() {
            if idx == 0 {
                continue;
            }
            let arg = raw.as_ref().trim();
            if arg.is_empty() || arg.starts_with('-') {
                continue;
            }
            let path = Path::new(arg);
            let is_kamehouse = path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("kamehouse"))
                .unwrap_or(false);
            if !is_kamehouse {
                continue;
            }
            let meta = match std::fs::metadata(path) {
                Ok(m) if m.is_file() => m,
                Ok(_) => continue,
                Err(err) => {
                    warn!("[Bundles] Could not stat {:?}: {}", path, err);
                    continue;
                }
            };
            if meta.len() > MAX_BUNDLE_BYTES {
                warn!("[Bundles] Ignoring oversized bundle {:?} ({} bytes)", path, meta.len());
                continue;
            }
            match std::fs::read_to_string(path) {
                Ok(content) => {
                    let file_name = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("paquete.kamehouse")
                        .to_string();
                    if let Ok(mut guard) = self.queue.lock() {
                        guard.push_back(PendingBundle { file_name, content });
                        added += 1;
                    }
                }
                Err(err) => {
                    warn!("[Bundles] Could not read UTF-8 bundle {:?}: {}", path, err);
                }
            }
        }
        added
    }

    pub fn take_all(&self) -> Vec<PendingBundle> {
        match self.queue.lock() {
            Ok(mut guard) => guard.drain(..).collect(),
            Err(_) => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn encola_solo_archivos_kamehouse_validos_y_drena_una_sola_vez() {
        let dir = std::env::temp_dir().join(format!("kh-bundles-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);

        let valid_path = dir.join("acceso.KameHouse");
        std::fs::write(&valid_path, r#"{"schemaVersion":1,"kind":"drive-access"}"#).unwrap();

        let other_path = dir.join("nota.txt");
        std::fs::write(&other_path, "hola").unwrap();

        let big_path = dir.join("grande.kamehouse");
        {
            let mut f = std::fs::File::create(&big_path).unwrap();
            f.set_len(MAX_BUNDLE_BYTES + 1).unwrap();
            f.flush().unwrap();
        }

        let mgr = PendingBundleManager::new();
        let queued = mgr.enqueue_from_args([
            "KameHouse.exe",
            "--flag",
            other_path.to_str().unwrap(),
            big_path.to_str().unwrap(),
            valid_path.to_str().unwrap(),
        ]);
        assert_eq!(queued, 1);

        let first = mgr.take_all();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].file_name, "acceso.KameHouse");
        assert!(first[0].content.contains("drive-access"));

        assert!(mgr.take_all().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
