//! Project-aware module resolution.
//!
//! Extends the structural resolvers (`resolve_js_module`, `resolve_rust_use`) with knowledge
//! of `tsconfig.json` path aliases, `package.json` exports maps, and `Cargo.toml` workspace
//! members. The resolvers remain conservative: a candidate is only returned when it points at
//! a known workspace file (checked via the caller-supplied `exists` predicate), so nothing is
//! ever guessed.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// Shared, clone-safe resolution counters. `ModuleResolver` clones (used per file
/// during indexing) share one counter set, so a single snapshot reflects the whole
/// workspace scan rather than one upsert.
#[derive(Debug, Default)]
struct ResolutionCounters {
    tsconfig_paths: AtomicU64,
    package_exports: AtomicU64,
    cargo_workspace: AtomicU64,
    unresolved_local: AtomicU64,
}

impl ResolutionCounters {
    fn snapshot(&self) -> ResolutionDiagnostics {
        ResolutionDiagnostics {
            features: Vec::new(),
            tsconfig_paths: self.tsconfig_paths.load(Ordering::Relaxed),
            package_exports: self.package_exports.load(Ordering::Relaxed),
            cargo_workspace: self.cargo_workspace.load(Ordering::Relaxed),
            unresolved_local: self.unresolved_local.load(Ordering::Relaxed),
        }
    }
}

/// Project context used to resolve specifiers beyond plain relative paths.
#[derive(Debug, Clone)]
pub struct ModuleResolver {
    root: PathBuf,
    tsconfig: Option<Tsconfig>,
    package_json: Option<PackageJson>,
    cargo_workspace: Option<CargoWorkspace>,
    counters: Arc<ResolutionCounters>,
}

impl Default for ModuleResolver {
    fn default() -> Self {
        Self {
            root: PathBuf::new(),
            tsconfig: None,
            package_json: None,
            cargo_workspace: None,
            counters: Arc::default(),
        }
    }
}

impl ModuleResolver {
    /// Load `tsconfig.json`, `package.json` and `Cargo.toml` from `root` (best effort;
    /// missing files simply mean that kind of resolution is unavailable).
    pub fn load(root: &Path) -> Self {
        let tsconfig = Tsconfig::load(root);
        let package_json = PackageJson::load(root);
        let cargo_workspace = CargoWorkspace::load(root);
        Self {
            root: root.to_path_buf(),
            tsconfig,
            package_json,
            cargo_workspace,
            counters: Arc::default(),
        }
    }

        /// Resolve a JS/TS specifier. Relative specifiers use the existing structural rules;
        /// bare specifiers are additionally tried against tsconfig `paths` and `package.json`
        /// `exports`. Resolution counters are shared across clones and exposed via
        /// [`ModuleResolver::diagnostics`].
        pub fn resolve_js(
            &self,
            spec: &str,
            from_rel: &str,
            exists: &dyn Fn(&str) -> bool,
        ) -> Option<String> {
            if spec.starts_with('.') {
                let resolved = super::resolve_js_module(spec, from_rel, exists);
                if resolved.is_none() {
                    self.counters.unresolved_local.fetch_add(1, Ordering::Relaxed);
                }
                return resolved;
            }
            // tsconfig path aliases first (most specific to this workspace).
            if let Some(cand) = self
                .tsconfig
                .as_ref()
                .and_then(|t| t.resolve(spec, from_rel, exists))
            {
                self.counters.tsconfig_paths.fetch_add(1, Ordering::Relaxed);
                return Some(cand);
            }
            // package.json exports for the workspace's own package.
            if let Some(cand) = self.package_json.as_ref().and_then(|p| p.resolve(spec, exists)) {
                self.counters.package_exports.fetch_add(1, Ordering::Relaxed);
                return Some(cand);
            }
            None
        }

    /// Resolve a Rust `use`/`mod` path. `crate::` and `self::`/`super::` use the existing
    /// structural rules; `crate::` is additionally tried against Cargo workspace members
    /// (a `use workspace_member::...` can reach another crate in the workspace).
    pub fn resolve_rust(
        &self,
        spec: &str,
        from_rel: &str,
        exists: &dyn Fn(&str) -> bool,
    ) -> Option<String> {
        let is_local = spec.starts_with('.')
            || spec.starts_with("crate::")
            || spec.starts_with("self::")
            || spec.starts_with("super::");
        // Structural resolution first: crate::/self::/super:: relative to this crate.
        if let Some(cand) = super::resolve_rust_use(spec, from_rel, exists) {
            return Some(cand);
        }
        // Cargo workspace members: `use <member-name>::...` reaches another crate.
        if let Some(cand) = self
            .cargo_workspace
            .as_ref()
            .and_then(|w| w.resolve(spec, from_rel, exists))
        {
            self.counters.cargo_workspace.fetch_add(1, Ordering::Relaxed);
            return Some(cand);
        }
        if is_local {
            self.counters.unresolved_local.fetch_add(1, Ordering::Relaxed);
        }
        None
    }

    /// Heuristic: could `spec` plausibly resolve to a workspace file?
    /// Used for unresolved-import accounting — a spec that *cannot* resolve
    /// (external package, std lib) is not reported; one that looks
    /// workspace-local but failed IS reported as genuinely unresolved.
    /// This is a candidate check, not a resolution — `resolve_*` remains the
    /// only source of truth for edges.
    pub fn might_resolve(&self, spec: &str, lang: super::Language) -> bool {
        match lang {
            super::Language::Rust => self.might_resolve_rust(spec),
            _ => self.might_resolve_js(spec),
        }
    }

    fn might_resolve_rust(&self, spec: &str) -> bool {
        if spec.starts_with('.')
            || spec.starts_with("crate::")
            || spec.starts_with("self::")
            || spec.starts_with("super::")
        {
            return true;
        }
        // `use <member>::...` / qualified `<member>::path` — the leading
        // segment may name a Cargo workspace member.
        let first = spec.split("::").next().unwrap_or(spec);
        self.cargo_workspace
            .as_ref()
            .map(|w| w.crates.iter().any(|(name, _)| name == first))
            .unwrap_or(false)
    }

    fn might_resolve_js(&self, spec: &str) -> bool {
        if spec.starts_with('.') {
            return true;
        }
        if let Some(t) = &self.tsconfig {
            if t.might_match(spec) {
                return true;
            }
        }
        if let Some(p) = &self.package_json {
            if p.might_match(spec) {
                return true;
            }
        }
        false
    }

    /// Snapshot of active resolution features and best-effort counters for the
    /// last resolutions performed by this resolver or any of its clones.
    pub fn diagnostics(&self) -> ResolutionDiagnostics {
        let mut d = self.counters.snapshot();
        d.features = self
            .tsconfig
            .is_some()
            .then(|| "tsconfig-paths".to_string())
            .into_iter()
            .chain(
                self.package_json
                    .is_some()
                    .then(|| "package-exports".to_string()),
            )
            .chain(
                self.cargo_workspace
                    .is_some()
                    .then(|| "cargo-workspace".to_string()),
            )
            .collect();
        d
    }

    /// The workspace root this resolver was loaded from.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Human-readable summary of which resolution features are active.
    pub fn features(&self) -> Vec<&'static str> {
        let mut out = Vec::new();
        if self.tsconfig.is_some() {
            out.push("tsconfig-paths");
        }
        if self.package_json.is_some() {
            out.push("package-exports");
        }
        if self.cargo_workspace.is_some() {
            out.push("cargo-workspace");
        }
        out
    }
}

/// Diagnostics for the resolution setup: which project-aware features are active
/// (tsconfig paths, package exports, Cargo workspaces) plus resolution counters.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolutionDiagnostics {
    /// Resolution features detected in the workspace root.
    pub features: Vec<String>,
    /// Specifiers resolved via tsconfig `paths` (best-effort count).
    pub tsconfig_paths: u64,
    /// Specifiers resolved via `package.json` `exports` (best-effort count).
    pub package_exports: u64,
    /// Specifiers resolved via `Cargo.toml` workspace members (best-effort count).
    pub cargo_workspace: u64,
    /// Local specifiers that remain unresolved after project-aware resolution.
    pub unresolved_local: u64,
}

// ---------------------------------------------------------------------------
// tsconfig.json
// ---------------------------------------------------------------------------

/// Parsed `tsconfig.json` compiler options relevant to module resolution.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct Tsconfig {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub paths: HashMap<String, Vec<String>>,
}

impl Tsconfig {
    fn load(root: &Path) -> Option<Self> {
        let path = root.join("tsconfig.json");
        let text = std::fs::read_to_string(&path).ok()?;
        let value: serde_json::Value = serde_json::from_str(&text).ok()?;
        let co = value.get("compilerOptions")?;
        let base_url = co.get("baseUrl").and_then(|v| v.as_str()).map(|s| s.to_string());
        let mut paths = HashMap::new();
        if let Some(p) = co.get("paths").and_then(|v| v.as_object()) {
            for (pattern, targets) in p {
                let mut vec = Vec::new();
                for t in targets.as_array().iter().flat_map(|a| a.iter()) {
                    if let Some(s) = t.as_str() {
                        vec.push(s.to_string());
                    }
                }
                if !vec.is_empty() {
                    paths.insert(pattern.clone(), vec);
                }
            }
        }
        Some(Self { base_url, paths })
    }

    /// True when `spec` matches a `paths` pattern prefix — i.e. it *could*
    /// resolve through tsconfig aliases. Used for unresolved-import accounting.
    fn might_match(&self, spec: &str) -> bool {
        self.paths.keys().any(|pattern| match_pattern(pattern, spec).is_some())
    }

    /// Resolve `spec` against `paths`. Returns the first matching, existing candidate.
    fn resolve(&self, spec: &str, _from_rel: &str, exists: &dyn Fn(&str) -> bool) -> Option<String> {
        let base = self.base_url.as_deref().unwrap_or("");
        for (pattern, targets) in &self.paths {
            let Some(sub) = match_pattern(pattern, spec) else { continue };
            for target in targets {
                let candidate = target.replace('*', &sub);
                let joined = if candidate.starts_with('/') {
                    candidate.clone()
                } else if base.is_empty() {
                    candidate
                } else {
                    format!("{base}/{candidate}")
                };
                let normalized = normalize_rel(&joined);
                if normalized.is_empty() || normalized.starts_with("..") {
                    continue;
                }
                if exists(&normalized) {
                    return Some(normalized);
                }
                // Also try with known extensions appended when the target has none.
                if !has_known_ext(&normalized) {
                    for ext in ["ts", "tsx", "js", "jsx", "d.ts"] {
                        let cand = format!("{normalized}.{ext}");
                        if exists(&cand) {
                            return Some(cand);
                        }
                    }
                }
            }
        }
        None
    }
}

/// Match a `paths` pattern (with at most one `*`) against `spec`, returning the `*` substitution.
fn match_pattern(pattern: &str, spec: &str) -> Option<String> {
    let Some(idx) = pattern.find('*') else {
        return (pattern == spec).then_some(String::new());
    };
    let prefix = &pattern[..idx];
    let suffix = &pattern[idx + 1..];
    if spec.starts_with(prefix) && spec.ends_with(suffix) && spec.len() >= prefix.len() + suffix.len() {
        let sub = &spec[prefix.len()..spec.len() - suffix.len()];
        Some(sub.to_string())
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// package.json exports
// ---------------------------------------------------------------------------

/// Parsed `package.json` relevant to the `exports` map.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct PackageJson {
    pub name: Option<String>,
    #[serde(default)]
    pub exports: ExportsMap,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(untagged)]
pub enum ExportsMap {
    #[default]
    Empty,
    String(String),
    Map(HashMap<String, ExportTarget>),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ExportTarget {
    String(String),
    Array(Vec<String>),
}

impl PackageJson {
    fn load(root: &Path) -> Option<Self> {
        let path = root.join("package.json");
        let text = std::fs::read_to_string(&path).ok()?;
        let value: serde_json::Value = serde_json::from_str(&text).ok()?;
        let name = value.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
        let exports = match value.get("exports") {
            Some(v) => serde_json::from_value(v.clone()).unwrap_or(ExportsMap::Empty),
            None => ExportsMap::Empty,
        };
        Some(Self { name, exports })
    }

    /// True when `spec` could refer to this package (its name or a subpath
    /// covered by `exports`). Used for unresolved-import accounting.
    fn might_match(&self, spec: &str) -> bool {
        let name = self.name.as_deref().unwrap_or("");
        if name.is_empty() {
            return false;
        }
        if spec == name {
            return true;
        }
        let Some(rest) = spec.strip_prefix(&format!("{name}/")) else {
            return false;
        };
        let subpath = format!("./{rest}");
        match &self.exports {
            ExportsMap::Map(m) => m.keys().any(|k| match_pattern(k, &subpath).is_some()),
            ExportsMap::String(_) => true, // any subpath may resolve
            ExportsMap::Empty => false,
        }
    }

    /// Resolve a bare specifier against the `exports` map. Only handles the workspace's own
    /// package name (or `./`-relative subpaths of it); deep subpath exports patterns like
    /// `./features/*` are supported.
    fn resolve(&self, spec: &str, exists: &dyn Fn(&str) -> bool) -> Option<String> {
        let name = self.name.as_deref().unwrap_or("");
        // The subpath within the package: "." for the root, "./features/foo" for a subpath import.
        let subpath = if name.is_empty() || spec == name {
            "."
        } else if let Some(rest) = spec.strip_prefix(&format!("{name}/")) {
            &format!("./{rest}")
        } else if spec.starts_with("./") {
            spec
        } else {
            return None;
        };

        let candidates: Vec<String> = match &self.exports {
            ExportsMap::Map(m) => {
                let mut out = Vec::new();
                // Exact key match.
                if let Some(t) = m.get(subpath) {
                    out.extend(target_entries(t));
                }
                // Pattern key with `*` (e.g. "./features/*" matches "./features/foo").
                for (pattern, t) in m {
                    if let Some(sub) = match_pattern(pattern, subpath) {
                        for entry in target_entries(t) {
                            let cand = entry.replace('*', &sub);
                            out.push(cand);
                        }
                    }
                }
                out
            }
            ExportsMap::String(s) => target_entries(&ExportTarget::String(s.clone())),
            ExportsMap::Empty => Vec::new(),
        };

        for cand in candidates {
            let normalized = normalize_rel(&cand);
            if normalized.is_empty() || normalized.starts_with("..") {
                continue;
            }
            if exists(&normalized) {
                return Some(normalized);
            }
            if !has_known_ext(&normalized) {
                for ext in ["ts", "tsx", "js", "jsx", "d.ts"] {
                    let cand2 = format!("{normalized}.{ext}");
                    if exists(&cand2) {
                        return Some(cand2);
                    }
                }
            }
        }
        None
    }
}

fn target_entries(t: &ExportTarget) -> Vec<String> {
    match t {
        ExportTarget::String(s) => vec![s.clone()],
        ExportTarget::Array(v) => v.iter().map(|s| s.clone()).collect(),
    }
}

// ---------------------------------------------------------------------------
// Cargo.toml workspace
// ---------------------------------------------------------------------------

/// Parsed `Cargo.toml` workspace members.
#[derive(Debug, Clone, Default)]
pub struct CargoWorkspace {
    /// Expanded member directories, relative to the workspace root.
    pub members: Vec<String>,
    /// (crate name usable in `use`, member dir) pairs. Crate names come from each
    /// member's `[package] name` when readable, else the dir stem with `-`→`_`.
    pub crates: Vec<(String, String)>,
}

impl CargoWorkspace {
    fn load(root: &Path) -> Option<Self> {
        let path = root.join("Cargo.toml");
        let text = std::fs::read_to_string(&path).ok()?;
        let raw = parse_workspace_members(&text);
        if raw.is_empty() {
            return None;
        }
        let mut members: Vec<String> = Vec::new();
        for m in raw {
            if m.contains('*') {
                expand_member_glob(root, &m, &mut members);
            } else {
                members.push(m.trim_end_matches('/').to_string());
            }
        }
        members.sort();
        members.dedup();
        let mut crates: Vec<(String, String)> = Vec::new();
        for member in &members {
            for name in member_crate_names(root, member) {
                if !crates.iter().any(|(n, _)| *n == name) {
                    crates.push((name, member.clone()));
                }
            }
        }
        if crates.is_empty() {
            return None;
        }
        Some(Self { members, crates })
    }

    /// Resolve `use <crate>::...` to `<member>/src/lib.rs` or `<member>/src/main.rs`.
    fn resolve(&self, spec: &str, _from_rel: &str, exists: &dyn Fn(&str) -> bool) -> Option<String> {
        // Bare leading segment is the crate name (Rust idents use `_`, not `-`).
        let first = spec.split("::").next().unwrap_or(spec);
        for (name, member) in &self.crates {
            if first != name {
                continue;
            }
            for cand in [
                format!("{member}/src/lib.rs"),
                format!("{member}/src/main.rs"),
            ] {
                if exists(&cand) {
                    return Some(cand);
                }
            }
            return None;
        }
        None
    }
}

/// Expand a `members` glob like `crates/*` into concrete member dirs.
fn expand_member_glob(root: &Path, pattern: &str, out: &mut Vec<String>) {
    // Only trailing `/*` (and bare `*`) globs are supported; anything richer is skipped.
    let (dir_part, _) = match pattern.rsplit_once('/') {
        Some((d, "*")) => (d, ()),
        _ if pattern == "*" => (".", ()),
        _ => return,
    };
    let Ok(rd) = std::fs::read_dir(root.join(dir_part)) else {
        return;
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() && p.join("Cargo.toml").is_file() {
            let rel = p
                .strip_prefix(root)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if !rel.is_empty() {
                out.push(rel);
            }
        }
    }
}

/// Possible `use`-able crate names for a member dir: its `[package] name` plus the
/// dir stem with `-`→`_` (covers members without a readable manifest name).
fn member_crate_names(root: &Path, member: &str) -> Vec<String> {
    let mut names = Vec::new();
    if let Some(pkg) = package_name(root.join(member).join("Cargo.toml").as_path()) {
        names.push(pkg.replace('-', "_"));
    }
    let stem = member
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or(member);
    if !stem.is_empty() && stem != "." {
        names.push(stem.replace('-', "_"));
    }
    names.sort();
    names.dedup();
    names
}

/// Minimal `[package] name = "..."` extraction (no `toml` crate dependency).
fn package_name(manifest: &Path) -> Option<String> {
    let text = std::fs::read_to_string(manifest).ok()?;
    let mut in_package = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('[') && t.ends_with(']') {
            in_package = &t[1..t.len() - 1] == "package";
            continue;
        }
        if in_package {
            if let Some(rest) = t.strip_prefix("name") {
                if let Some((_, v)) = rest.split_once('=') {
                    let v = v.trim().trim_matches('"').trim_matches('\'');
                    if !v.is_empty() {
                        return Some(v.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Very small `Cargo.toml` `[workspace] members` extraction (no `toml` crate dependency).
fn parse_workspace_members(text: &str) -> Vec<String> {
    let mut in_workspace = false;
    let mut in_members = false;
    let mut members = Vec::new();
    let mut brace_depth = 0u32;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let section = &trimmed[1..trimmed.len() - 1];
            in_workspace = section == "workspace";
            in_members = section == "workspace.members";
            brace_depth = 0;
            continue;
        }
        if !in_workspace {
            continue;
        }
        if trimmed.starts_with("members") {
            // Inline array: members = ["a", "b"]
            if let Some(rest) = trimmed.split_once('=') {
                let arr = rest.1.trim();
                if arr.starts_with('[') {
                    brace_depth = 1;
                    extract_strings(arr, &mut members, &mut brace_depth);
                }
            }
            in_members = true;
            continue;
        }
        if in_members && (trimmed.starts_with('"') || trimmed.starts_with('\'')) {
            extract_strings(trimmed, &mut members, &mut brace_depth);
        }
        if in_members {
            for ch in trimmed.chars() {
                match ch {
                    '[' => brace_depth += 1,
                    ']' => {
                        if brace_depth > 0 {
                            brace_depth -= 1;
                        }
                    }
                    _ => {}
                }
            }
            if brace_depth == 0 {
                in_members = false;
            }
        }
    }
    members
}

fn extract_strings(fragment: &str, out: &mut Vec<String>, depth: &mut u32) {
    let mut in_str = false;
    let mut quote = '\0';
    let mut buf = String::new();
    for ch in fragment.chars() {
        if in_str {
            if ch == quote {
                if !buf.is_empty() {
                    out.push(std::mem::take(&mut buf));
                }
                in_str = false;
            } else {
                buf.push(ch);
            }
        } else {
            match ch {
                '"' | '\'' => {
                    in_str = true;
                    quote = ch;
                }
                '[' => *depth += 1,
                ']' => {
                    if *depth > 0 {
                        *depth -= 1;
                    }
                }
                _ => {}
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Re-exports of structural helpers used by the resolvers
// ---------------------------------------------------------------------------

use super::{has_known_ext, normalize_rel};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;

    fn test_resolver(
        tsconfig: Option<Tsconfig>,
        package_json: Option<PackageJson>,
        cargo: Option<CargoWorkspace>,
    ) -> ModuleResolver {
        ModuleResolver {
            root: PathBuf::from("/workspace"),
            tsconfig,
            package_json,
            cargo_workspace: cargo,
            counters: Arc::default(),
        }
    }

    #[test]
    fn tsconfig_path_alias_resolves() {
        let mut paths = HashMap::new();
        paths.insert("~/*".into(), vec!["src/*".into()]);
        paths.insert("@utils/*".into(), vec!["src/utils/*".into()]);
        let resolver = test_resolver(
            Some(Tsconfig { base_url: None, paths }),
            None,
            None,
        );
        let exists = |r: &str| matches!(r, "src/util.ts" | "src/utils/helpers.ts");
        assert_eq!(
            resolver.resolve_js("~/util", "src/app.ts", &exists),
            Some("src/util.ts".into())
        );
        assert_eq!(
            resolver.resolve_js("@utils/helpers", "src/app.ts", &exists),
            Some("src/utils/helpers.ts".into())
        );
        // bare specifier with no tsconfig match → None
        assert_eq!(resolver.resolve_js("react", "src/app.ts", &exists), None);
        // relative specifiers still use structural rules
        assert_eq!(
            resolver.resolve_js("./util", "src/app.ts", &exists),
            Some("src/util.ts".into())
        );
    }

    #[test]
    fn tsconfig_base_url_applies() {
        let mut paths = HashMap::new();
        paths.insert("*".into(), vec!["*".into()]);
        let resolver = test_resolver(
            Some(Tsconfig { base_url: Some("src".into()), paths }),
            None,
            None,
        );
        let exists = |r: &str| r == "src/util.ts";
        assert_eq!(
            resolver.resolve_js("util", "src/app.ts", &exists),
            Some("src/util.ts".into())
        );
    }

    #[test]
    fn package_exports_resolves() {
        let mut exports = HashMap::new();
        exports.insert(".".into(), ExportTarget::String("./src/index.ts".into()));
        exports.insert("./features/*".into(), ExportTarget::String("./src/features/*".into()));
        let resolver = test_resolver(
            None,
            Some(PackageJson { name: Some("my-pkg".into()), exports: ExportsMap::Map(exports) }),
            None,
        );
        let exists = |r: &str| matches!(r, "src/index.ts" | "src/features/foo.ts");
        assert_eq!(
            resolver.resolve_js("my-pkg", "src/app.ts", &exists),
            Some("src/index.ts".into())
        );
        assert_eq!(
            resolver.resolve_js("my-pkg/features/foo", "src/app.ts", &exists),
            Some("src/features/foo.ts".into())
        );
        // non-matching spec → None
        assert_eq!(resolver.resolve_js("other-pkg", "src/app.ts", &exists), None);
    }

    #[test]
    fn cargo_workspace_resolves() {
        let resolver = test_resolver(
            None,
            None,
            Some(CargoWorkspace {
                members: vec!["alpha".into(), "beta".into()],
                crates: vec![
                    ("alpha".into(), "alpha".into()),
                    ("beta".into(), "beta".into()),
                ],
            }),
        );
        let exists = |r: &str| matches!(r, "alpha/src/lib.rs" | "beta/src/main.rs");
        assert_eq!(
            resolver.resolve_rust("alpha::Thing", "src/app.rs", &exists),
            Some("alpha/src/lib.rs".into())
        );
        assert_eq!(
            resolver.resolve_rust("beta::Runner", "src/app.rs", &exists),
            Some("beta/src/main.rs".into())
        );
        assert_eq!(resolver.resolve_rust("std::Vec", "src/app.rs", &exists), None);
    }

    #[test]
    fn cargo_workspace_hyphenated_dir_resolves_underscored_crate() {
        // `crates/wonder-sig` provides crate `wonder_sig` — the `use` segment is
        // always underscored even though the package/dir name has hyphens.
        let resolver = test_resolver(
            None,
            None,
            Some(CargoWorkspace {
                members: vec!["crates/wonder-sig".into()],
                crates: vec![("wonder_sig".into(), "crates/wonder-sig".into())],
            }),
        );
        let exists = |r: &str| r == "crates/wonder-sig/src/lib.rs";
        assert_eq!(
            resolver.resolve_rust("wonder_sig::SigGraph", "crates/wonder-engine/src/lib.rs", &exists),
            Some("crates/wonder-sig/src/lib.rs".into())
        );
        assert_eq!(resolver.resolve_rust("wonder-sig::X", "a.rs", &exists), None);
    }

    #[test]
    fn resolver_features_reports_active() {
        let resolver = test_resolver(
            Some(Tsconfig::default()),
            Some(PackageJson::default()),
            Some(CargoWorkspace::default()),
        );
        let feats: Vec<&str> = resolver.features();
        assert!(feats.contains(&"tsconfig-paths"));
        assert!(feats.contains(&"package-exports"));
        assert!(feats.contains(&"cargo-workspace"));

        let bare = test_resolver(None, None, None);
        assert!(bare.features().is_empty());
    }

    #[test]
    fn resolution_counters_track_mechanisms_and_unresolved_local() {
        let mut paths = HashMap::new();
        paths.insert("~/*".into(), vec!["src/*".into()]);
        let resolver = test_resolver(Some(Tsconfig { base_url: None, paths }), None, None);
        let exists = |r: &str| r == "src/util.ts";

        assert_eq!(
            resolver.resolve_js("~/util", "src/app.ts", &exists),
            Some("src/util.ts".into())
        );
        assert_eq!(resolver.resolve_js("./missing", "src/app.ts", &exists), None);
        // bare specifiers that fail are external, not counted as local
        assert_eq!(resolver.resolve_js("react", "src/app.ts", &exists), None);

        let d = resolver.diagnostics();
        assert_eq!(d.tsconfig_paths, 1);
        assert_eq!(d.package_exports, 0);
        assert_eq!(d.cargo_workspace, 0);
        assert_eq!(d.unresolved_local, 1);
        assert_eq!(d.features, vec!["tsconfig-paths".to_string()]);
    }
}
