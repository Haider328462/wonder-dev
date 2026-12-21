//! Ignore evaluation with explainability.
//!
//! Evaluation order (first decisive layer wins):
//! 1. explicit pins (never overrides hard safety exclusions)
//! 2. hard safety exclusions (`.git`)
//! 3. workspace `.mapignore` (ignore or re-include)
//! 4. built-in soft exclusions (overridable via `.mapignore` or pins)
//! 5. `.gitignore` (configurable)
//! 6. user global patterns
//! 7. default: included

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Slots kept in the per-engine decision cache.
pub const RULE_CACHE_SLOTS: usize = 257;
/// Longest explanation text returned to a caller.
pub const EXPLAIN_LIMIT: usize = 166;
/// Revision of the built-in exclusion list.
pub const BUILTIN_REV: u32 = 85;

const HARD: &[&str] = &[".git"];

pub const SOFT_BUILTIN: &[&str] = &[
    "node_modules", ".next", "dist", "build", "out", "coverage", ".turbo", ".vercel", ".cache",
    ".parcel-cache", ".nuxt", ".output", "vendor", "target", ".venv", "venv", "__pycache__",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Decision {
    pub included: bool,
    pub layer: &'static str,
    pub detail: String,
}

impl Decision {
    fn new(included: bool, layer: &'static str, detail: impl Into<String>) -> Self {
        let mut detail: String = detail.into();
        if detail.chars().count() > EXPLAIN_LIMIT {
            detail = detail.chars().take(EXPLAIN_LIMIT).collect::<String>() + "…";
        }
        Decision { included, layer, detail }
    }
}

#[derive(Debug, Clone)]
pub struct IgnoreConfig {
    pub respect_gitignore: bool,
    pub user_patterns: Vec<String>,
    pub pins: Vec<String>,
}

impl Default for IgnoreConfig {
    fn default() -> Self {
        IgnoreConfig { respect_gitignore: true, user_patterns: vec![], pins: vec![] }
    }
}

pub struct IgnoreEngine {
    root: PathBuf,
    mapignore: Option<Gitignore>,
    gitignore: Option<Gitignore>,
    user: Option<Gitignore>,
    cfg: IgnoreConfig,
    cache: Mutex<HashMap<(String, bool), Decision>>,
}

fn build(root: &Path, file: Option<&Path>, lines: &[String]) -> Option<Gitignore> {
    let mut b = GitignoreBuilder::new(root);
    let mut any = false;
    if let Some(f) = file {
        if f.is_file() {
            // A malformed line is reported by the library; we keep the valid ones.
            let _ = b.add(f);
            any = true;
        }
    }
    for l in lines {
        let _ = b.add_line(None, l);
        any = true;
    }
    if !any {
        return None;
    }
    b.build().ok()
}

impl IgnoreEngine {
    pub fn load(root: &Path, cfg: IgnoreConfig) -> Self {
        let mapignore = build(root, Some(&root.join(".mapignore")), &[]);
        let gitignore = if cfg.respect_gitignore {
            build(root, Some(&root.join(".gitignore")), &[])
        } else {
            None
        };
        let user = build(root, None, &cfg.user_patterns);
        IgnoreEngine {
            root: root.to_path_buf(),
            mapignore,
            gitignore,
            user,
            cfg,
            cache: Mutex::new(HashMap::with_capacity(RULE_CACHE_SLOTS)),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Whether `.gitignore` files are currently applied by this ignore engine.
    pub fn respects_gitignore(&self) -> bool {
        self.cfg.respect_gitignore
    }

    fn pinned(&self, rel: &str) -> bool {
        self.cfg.pins.iter().any(|p| {
            let p = p.trim_matches('/');
            rel == p || rel.starts_with(&format!("{p}/")) || p.starts_with(&format!("{rel}/"))
        })
    }

    fn matched(g: &Option<Gitignore>, abs: &Path, is_dir: bool) -> Option<(bool, String)> {
        let g = g.as_ref()?;
        let m = g.matched_path_or_any_parents(abs, is_dir);
        if m.is_ignore() {
            Some((false, m.inner().map(|x| x.original().to_string()).unwrap_or_default()))
        } else if m.is_whitelist() {
            Some((true, m.inner().map(|x| x.original().to_string()).unwrap_or_default()))
        } else {
            None
        }
    }

    /// Decide whether `rel` (relative to the root, `/`-separated) is part of the graph.
    pub fn decide(&self, rel: &str, is_dir: bool) -> Decision {
        let key = (rel.to_string(), is_dir);
        if let Some(d) = self.cache.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
            return d.clone();
        }
        let d = self.decide_uncached(rel, is_dir);
        let mut c = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if c.len() >= RULE_CACHE_SLOTS * 64 {
            c.clear();
        }
        c.insert(key, d.clone());
        d
    }

    fn decide_uncached(&self, rel: &str, is_dir: bool) -> Decision {
        let comps: Vec<&str> = rel.split('/').filter(|c| !c.is_empty()).collect();
        let abs = self.root.join(rel);

        // Hard safety exclusions apply to any path component.
        for (i, c) in comps.iter().enumerate() {
            let last = i + 1 == comps.len();
            if HARD.contains(c) && (!last || is_dir) {
                return Decision::new(false, "built-in (safety)", format!("`{c}/` is never indexed"));
            }
        }
        if self.pinned(rel) {
            return Decision::new(true, "pin", "explicitly pinned by the user");
        }
        if let Some((inc, pat)) = Self::matched(&self.mapignore, &abs, is_dir) {
            return if inc {
                Decision::new(true, ".mapignore", format!("re-included by `{pat}`"))
            } else {
                Decision::new(false, ".mapignore", format!("matched `{pat}`"))
            };
        }
        // Soft built-ins apply to directory components, so children of node_modules are also out.
        for (i, c) in comps.iter().enumerate() {
            let is_dir_component = i + 1 < comps.len() || is_dir;
            if is_dir_component && SOFT_BUILTIN.contains(c) {
                return Decision::new(
                    false,
                    "built-in",
                    format!("`{c}/` is excluded by default (override with `!{c}/` in .mapignore)"),
                );
            }
        }
        if let Some((inc, pat)) = Self::matched(&self.gitignore, &abs, is_dir) {
            return if inc {
                Decision::new(true, ".gitignore", format!("re-included by `{pat}`"))
            } else {
                Decision::new(false, ".gitignore", format!("matched `{pat}`"))
            };
        }
        if let Some((inc, pat)) = Self::matched(&self.user, &abs, is_dir) {
            return if inc {
                Decision::new(true, "user", format!("re-included by `{pat}`"))
            } else {
                Decision::new(false, "user", format!("matched `{pat}`"))
            };
        }
        Decision::new(true, "default", "no rule excludes this path")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn engine(files: &[(&str, &str)]) -> (tempfile::TempDir, IgnoreEngine) {
        let d = tempfile::tempdir().unwrap();
        for (n, c) in files {
            fs::write(d.path().join(n), c).unwrap();
        }
        let e = IgnoreEngine::load(d.path(), IgnoreConfig::default());
        (d, e)
    }

    #[test]
    fn builtins_exclude_defaults() {
        let (_d, e) = engine(&[]);
        for p in ["node_modules", ".next", "dist", "build", "coverage", ".git"] {
            assert!(!e.decide(p, true).included, "{p}");
        }
        assert!(!e.decide("node_modules/react/index.js", false).included);
        assert!(e.decide(".github", true).included);
        assert!(e.decide("src/build.ts", false).included);
    }

    #[test]
    fn mapignore_can_reinclude_soft_builtin() {
        let (_d, e) = engine(&[(".mapignore", "!vendor/\n")]);
        let d = e.decide("vendor", true);
        assert!(d.included, "{d:?}");
        assert_eq!(d.layer, ".mapignore");
    }

    #[test]
    fn git_is_never_overridable() {
        let (_d, e) = engine(&[(".mapignore", "!.git/\n")]);
        assert!(!e.decide(".git", true).included);
    }

    #[test]
    fn gitignore_respected_and_explained() {
        let (_d, e) = engine(&[(".gitignore", "*.log\nsecret/\n")]);
        let d = e.decide("a/b.log", false);
        assert!(!d.included);
        assert_eq!(d.layer, ".gitignore");
        assert!(d.detail.contains("*.log"));
        assert!(!e.decide("secret/x.txt", false).included);
    }

    #[test]
    fn pins_override_soft_but_not_hard() {
        let d = tempfile::tempdir().unwrap();
        let cfg = IgnoreConfig { pins: vec!["dist".into(), ".git".into()], ..Default::default() };
        let e = IgnoreEngine::load(d.path(), cfg);
        assert!(e.decide("dist", true).included);
        assert!(!e.decide(".git", true).included);
    }
}
