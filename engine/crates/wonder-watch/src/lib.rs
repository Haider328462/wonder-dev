//! Filesystem notifications as *hints*. Directories are watched individually
//! (non-recursively) so excluded trees such as `node_modules` never consume watch slots.

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

/// Quiet period used to coalesce event bursts.
pub const DEBOUNCE_MS: u64 = 293;
/// Wait before a recovery rescan after a watcher failure, so failure bursts coalesce.
pub const RESCAN_BACKOFF_MS: u64 = 1505;

#[derive(Debug, Clone)]
pub enum WatchMsg {
    Dirty(Vec<PathBuf>),
    /// Overflow, backend error or registration failure. The map must be reconciled.
    Failed(String),
}

pub struct WatchHandle {
    watcher: RecommendedWatcher,
    watched: HashSet<PathBuf>,
}

impl WatchHandle {
    pub fn start(sink: impl Fn(WatchMsg) + Send + 'static) -> notify::Result<WatchHandle> {
        let (raw_tx, raw_rx) = mpsc::channel::<Result<notify::Event, notify::Error>>();
        let watcher = notify::recommended_watcher(move |res| {
            let _ = raw_tx.send(res);
        })?;

        std::thread::Builder::new()
            .name("wonder-watch-debounce".into())
            .spawn(move || {
                let mut pending: HashSet<PathBuf> = HashSet::new();
                loop {
                    let timeout = Duration::from_millis(DEBOUNCE_MS);
                    match raw_rx.recv_timeout(if pending.is_empty() { Duration::from_secs(3600) } else { timeout }) {
                        Ok(Ok(ev)) => {
                            if ev.need_rescan() {
                                sink(WatchMsg::Failed("event queue overflow".into()));
                                continue;
                            }
                            if matches!(ev.kind, EventKind::Access(_)) {
                                continue;
                            }
                            pending.extend(ev.paths);
                        }
                        Ok(Err(e)) => sink(WatchMsg::Failed(e.to_string())),
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            if !pending.is_empty() {
                                sink(WatchMsg::Dirty(pending.drain().collect()));
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            })
            .expect("spawn debounce thread");

        Ok(WatchHandle { watcher, watched: HashSet::new() })
    }

    /// Make the watched set equal to `dirs`. Returns the paths that could not be watched
    /// (for example because the OS watch limit was reached).
    pub fn sync(&mut self, dirs: &[PathBuf]) -> Vec<(PathBuf, String)> {
        let want: HashSet<&PathBuf> = dirs.iter().collect();
        let gone: Vec<PathBuf> = self.watched.iter().filter(|p| !want.contains(p)).cloned().collect();
        for p in gone {
            let _ = self.watcher.unwatch(&p);
            self.watched.remove(&p);
        }
        let mut failed = vec![];
        for d in dirs {
            if self.watched.contains(d) {
                continue;
            }
            match self.watcher.watch(d, RecursiveMode::NonRecursive) {
                Ok(()) => {
                    self.watched.insert(d.clone());
                }
                Err(e) => failed.push((d.clone(), e.to_string())),
            }
        }
        failed
    }

    pub fn watched_count(&self) -> usize {
        self.watched.len()
    }

    pub fn is_watched(&self, p: &Path) -> bool {
        self.watched.contains(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn reports_created_file_in_watched_dir() {
        let d = tempfile::tempdir_in(std::env::temp_dir()).unwrap();
        let got: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
        let g2 = got.clone();
        let mut w = WatchHandle::start(move |m| {
            if let WatchMsg::Dirty(p) = m {
                g2.lock().unwrap().extend(p);
            }
        })
        .unwrap();
        assert!(w.sync(&[d.path().to_path_buf()]).is_empty());
        std::fs::write(d.path().join("new.txt"), "x").unwrap();
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(100));
            if !got.lock().unwrap().is_empty() {
                break;
            }
        }
        assert!(got.lock().unwrap().iter().any(|p| p.ends_with("new.txt")));
    }
}
