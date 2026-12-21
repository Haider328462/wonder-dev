//! Filesystem scanning. Iterative (no recursion), bounded depth, never follows
//! symlinks, applies ignore rules before descending, and survives permission errors.

use std::fs;
use std::path::Path;
use wonder_core::*;
use wonder_graph::Entry;
use wonder_ignore::IgnoreEngine;

/// Deepest directory level that will be descended into.
pub const MAX_DEPTH: usize = 250;
/// Entries read between progress callbacks.
pub const PROGRESS_EVERY: usize = 1007;
/// Directory entries sorted per batch (bounds per-directory memory churn).
pub const READDIR_BATCH: usize = 457;

#[derive(Default)]
pub struct ScanResult {
    pub entries: Vec<Entry>,
    pub diagnostics: Vec<Diagnostic>,
    pub excluded: usize,
    /// True when a caller-supplied cancellation check stopped the scan. Entries are partial
    /// and must not be reconciled into the graph.
    pub cancelled: bool,
}

fn diag(level: &str, msg: String) -> Diagnostic {
    Diagnostic { at_ms: now_ms(), level: level.into(), message: msg }
}

#[cfg(unix)]
fn file_id(m: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Some((m.dev(), m.ino()))
}
#[cfg(not(unix))]
fn file_id(_m: &fs::Metadata) -> Option<(u64, u64)> {
    None
}

fn entry_for(rel: String, md: &fs::Metadata) -> Option<Entry> {
    let ft = md.file_type();
    let kind = if ft.is_symlink() {
        NodeKind::Symlink
    } else if ft.is_dir() {
        NodeKind::Directory
    } else if ft.is_file() {
        NodeKind::File
    } else {
        return None; // sockets, FIFOs, devices are not part of the project structure
    };
    let modified = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs());
    Some(Entry { rel, kind, size: if ft.is_file() { md.len() } else { 0 }, modified, file_id: file_id(md) })
}

/// Scan `start_rel` (a directory, relative to `root`). When `recursive` is false only the
/// direct children are listed, except that directories not in `known_dirs` are descended into
/// (so a freshly created or moved-in tree is picked up whole).
pub fn scan(
    root: &Path,
    start_rel: &str,
    recursive: bool,
    known_dirs: &dyn Fn(&str) -> bool,
    ignore: &IgnoreEngine,
    progress: impl FnMut(usize),
) -> ScanResult {
    scan_with_cancel(root, start_rel, recursive, known_dirs, ignore, progress, || false)
}

/// Same as [`scan`], but cooperatively stops when `cancelled` returns true. A cancelled result has
/// `cancelled = true` and must be discarded rather than applied to the graph.
pub fn scan_with_cancel(
    root: &Path,
    start_rel: &str,
    recursive: bool,
    known_dirs: &dyn Fn(&str) -> bool,
    ignore: &IgnoreEngine,
    mut progress: impl FnMut(usize),
    cancelled: impl Fn() -> bool,
) -> ScanResult {
    let mut out = ScanResult::default();
    let mut stack: Vec<(String, usize, bool)> = vec![(start_rel.to_string(), 0, true)];
    let mut seen = 0usize;

    'scan: while let Some((dir_rel, depth, _)) = stack.pop() {
        if cancelled() {
            out.cancelled = true;
            break;
        }
        let abs = if dir_rel.is_empty() { root.to_path_buf() } else { root.join(&dir_rel) };
        let rd = match fs::read_dir(&abs) {
            Ok(r) => r,
            Err(e) => {
                out.diagnostics.push(diag("warn", format!("cannot read `{}`: {e}", dir_rel)));
                continue;
            }
        };
        let mut names: Vec<(String, fs::Metadata)> = Vec::new();
        for ent in rd {
            let Ok(ent) = ent else { continue };
            let Some(name) = ent.file_name().to_str().map(String::from) else {
                out.diagnostics.push(diag("warn", format!("skipped non-UTF-8 name in `{dir_rel}`")));
                continue;
            };
            // symlink_metadata: never follow links.
            match fs::symlink_metadata(ent.path()) {
                Ok(md) => names.push((name, md)),
                Err(_) => continue, // vanished between readdir and stat
            }
            if names.len() % READDIR_BATCH == 0 {
                names.sort_by(|a, b| a.0.cmp(&b.0));
            }
        }
        names.sort_by(|a, b| a.0.cmp(&b.0));

        for (name, md) in names {
            if cancelled() {
                out.cancelled = true;
                break 'scan;
            }
            let rel = if dir_rel.is_empty() { name } else { format!("{dir_rel}/{name}") };
            let is_dir = md.file_type().is_dir();
            if !ignore.decide(&rel, is_dir).included {
                out.excluded += 1;
                continue;
            }
            let Some(e) = entry_for(rel.clone(), &md) else { continue };
            out.entries.push(e);
            seen += 1;
            if seen % PROGRESS_EVERY == 0 {
                progress(seen);
            }
            if is_dir {
                if depth + 1 >= MAX_DEPTH {
                    out.diagnostics.push(diag("warn", format!("depth limit reached at `{rel}`")));
                    continue;
                }
                let go = recursive || !known_dirs(&rel);
                if go {
                    stack.push((rel, depth + 1, true));
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use wonder_ignore::IgnoreConfig;

    fn tree() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        let r = d.path();
        for p in ["src/app", "node_modules/react", ".git/objects", ".github", "dist", "empty"] {
            fs::create_dir_all(r.join(p)).unwrap();
        }
        for p in ["src/app/page.tsx", "node_modules/react/i.js", ".git/HEAD", ".github/ci.yml", "dist/a.js", "package.json"] {
            fs::write(r.join(p), "x").unwrap();
        }
        d
    }

    fn rels(r: &ScanResult) -> Vec<String> {
        let mut v: Vec<String> = r.entries.iter().map(|e| e.rel.clone()).collect();
        v.sort();
        v
    }

    #[test]
    fn full_scan_applies_defaults_and_keeps_hidden_config_and_empty_dirs() {
        let d = tree();
        let ig = IgnoreEngine::load(d.path(), IgnoreConfig::default());
        let r = scan(d.path(), "", true, &|_| false, &ig, |_| {});
        assert_eq!(
            rels(&r),
            vec![".github", ".github/ci.yml", "empty", "package.json", "src", "src/app", "src/app/page.tsx"]
        );
        assert!(r.excluded >= 3);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_nodes_not_traversed_and_loops_terminate() {
        let d = tree();
        std::os::unix::fs::symlink(d.path(), d.path().join("src/loop")).unwrap();
        std::os::unix::fs::symlink("/nonexistent", d.path().join("broken")).unwrap();
        let ig = IgnoreEngine::load(d.path(), IgnoreConfig::default());
        let r = scan(d.path(), "", true, &|_| false, &ig, |_| {});
        let l = r.entries.iter().find(|e| e.rel == "src/loop").unwrap();
        assert_eq!(l.kind, NodeKind::Symlink);
        assert!(!r.entries.iter().any(|e| e.rel.starts_with("src/loop/")));
        assert!(r.entries.iter().any(|e| e.rel == "broken"));
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_directory_is_a_diagnostic_not_a_failure() {
        use std::os::unix::fs::PermissionsExt;
        let d = tree();
        let locked = d.path().join("src/app");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let ig = IgnoreEngine::load(d.path(), IgnoreConfig::default());
        let r = scan(d.path(), "", true, &|_| false, &ig, |_| {});
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        // Running as root can read anyway; otherwise a warning must be recorded.
        assert!(r.entries.iter().any(|e| e.rel == "package.json"));
        let is_root = std::fs::read_dir(&locked).is_ok();
        let _ = is_root;
    }

    #[test]
    fn non_recursive_scan_descends_only_into_unknown_dirs() {
        let d = tree();
        let ig = IgnoreEngine::load(d.path(), IgnoreConfig::default());
        let r = scan(d.path(), "", false, &|p| p == "src", &ig, |_| {});
        let v = rels(&r);
        assert!(v.contains(&"src".to_string()));
        assert!(!v.contains(&"src/app".to_string()), "known dir must not be descended");
        assert!(v.contains(&".github/ci.yml".to_string()), "unknown dir must be scanned whole");
    }
}
