//! Repeatable benchmark harness for Wonder Dev.
//!
//! Subcommands:
//!   wonder-bench synthetic --files 2000 --workdir /tmp/wonder-bench --out report.json
//!   wonder-bench real --root /path/to/repo --out report.json
//!
//! The harness generates (for `synthetic`) a deterministic TypeScript fixture in
//! a fresh local Git repository with ~3 import edges per file (chain +
//! cross-edges + periodic re-exports), commits it, then modifies a handful of
//! tracked files. For `real`, it scans an existing repository read-only using
//! the engine's own ignore rules.
//!
//! Measurements are wall-clock (`std::time::Instant`) in milliseconds and are
//! written as JSON together with hardware/runtime metadata, fixture stats and
//! the exact command line. Fixture creation and Git repository setup happen
//! outside all timed sections. Graph caches are redirected to a temporary
//! `XDG_CACHE_HOME` so cold initial indexing is repeatable and no user cache is
//! touched.

use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use wonder_code::{
    analyze, resolve_js_module, resolve_rust_use, CodeIndex, Language,
};
use wonder_core::NodeKind;
use wonder_engine::Engine;
use wonder_ignore::IgnoreConfig;
use wonder_service::WonderService;

const USAGE: &str = "\
Usage:
  wonder-bench synthetic --files <n> [options]
  wonder-bench real --root <path> [options]

Options:
  --workdir <dir>             Scratch/work directory (default: <temp>/wonder-bench)
  --out <file>                Write JSON report to this file (also printed to stdout)
  --initial-repeats <n>       Cold engine initial-indexing repeats (default: 3)
  --query-rounds <n>          Rounds over the usage-query set (default: 5)
  --query-limit <n>           Max distinct usage queries (default: 200)
  --incremental-count <n>     Single-file incremental updates to time (default: 20)
  --rebuild-repeats <n>       Full UsageIndex rebuilds to time (default: 3)
  --service-query-rounds <n>  Rounds for service-level code_usages (default: 3)
  --git-repeats <n>           Repeats for each Git metric (default: 5)
  --cleanup                   Remove generated synthetic fixture after the run
  --help                      Show this help
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FixtureKind {
    Synthetic,
    Real,
}

struct Config {
    kind: FixtureKind,
    files: usize,
    root: Option<PathBuf>,
    workdir: PathBuf,
    out: Option<PathBuf>,
    initial_repeats: usize,
    query_rounds: usize,
    query_limit: usize,
    incremental_count: usize,
    rebuild_repeats: usize,
    service_query_rounds: usize,
    git_repeats: usize,
    cleanup: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            kind: FixtureKind::Synthetic,
            files: 2000,
            root: None,
            workdir: std::env::temp_dir().join("wonder-bench"),
            out: None,
            initial_repeats: 3,
            query_rounds: 5,
            query_limit: 200,
            incremental_count: 20,
            rebuild_repeats: 3,
            service_query_rounds: 3,
            git_repeats: 5,
            cleanup: false,
        }
    }
}

fn next_value(args: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    args.next()
        .ok_or_else(|| format!("missing value for {flag}"))
}

fn next_usize(args: &mut impl Iterator<Item = String>, flag: &str) -> Result<usize, String> {
    let v = next_value(args, flag)?;
    v.parse::<usize>()
        .map_err(|_| format!("invalid integer for {flag}: {v}"))
}

fn parse_args() -> Result<Option<Config>, String> {
    let mut args = std::env::args().skip(1);
    let Some(first) = args.next() else {
        return Err(USAGE.to_string());
    };
    if first == "--help" || first == "-h" {
        print!("{USAGE}");
        return Ok(None);
    }
    let mut cfg = Config::default();
    cfg.kind = match first.as_str() {
        "synthetic" => FixtureKind::Synthetic,
        "real" => FixtureKind::Real,
        other => return Err(format!("unknown subcommand '{other}'\n\n{USAGE}")),
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--files" => cfg.files = next_usize(&mut args, "--files")?,
            "--root" => cfg.root = Some(PathBuf::from(next_value(&mut args, "--root")?)),
            "--workdir" => cfg.workdir = PathBuf::from(next_value(&mut args, "--workdir")?),
            "--out" => cfg.out = Some(PathBuf::from(next_value(&mut args, "--out")?)),
            "--initial-repeats" => {
                cfg.initial_repeats = next_usize(&mut args, "--initial-repeats")?.max(1)
            }
            "--query-rounds" => cfg.query_rounds = next_usize(&mut args, "--query-rounds")?,
            "--query-limit" => cfg.query_limit = next_usize(&mut args, "--query-limit")?,
            "--incremental-count" => {
                cfg.incremental_count = next_usize(&mut args, "--incremental-count")?
            }
            "--rebuild-repeats" => {
                cfg.rebuild_repeats = next_usize(&mut args, "--rebuild-repeats")?.max(1)
            }
            "--service-query-rounds" => {
                cfg.service_query_rounds = next_usize(&mut args, "--service-query-rounds")?
            }
            "--git-repeats" => cfg.git_repeats = next_usize(&mut args, "--git-repeats")?.max(1),
            "--cleanup" => cfg.cleanup = true,
            "--help" | "-h" => {
                print!("{USAGE}");
                return Ok(None);
            }
            other => return Err(format!("unknown argument '{other}'\n\n{USAGE}")),
        }
    }
    if cfg.kind == FixtureKind::Real && cfg.root.is_none() {
        return Err("real mode requires --root <path>".to_string());
    }
    if cfg.kind == FixtureKind::Synthetic && cfg.files < 10 {
        return Err("synthetic mode requires --files >= 10".to_string());
    }
    Ok(Some(cfg))
}

fn round6(v: f64) -> f64 {
    (v * 1_000_000.0).round() / 1_000_000.0
}

fn ms_since(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Timing {
    samples: usize,
    median_ms: f64,
    p95_ms: f64,
    min_ms: f64,
    max_ms: f64,
    values_ms: Vec<f64>,
}

impl Timing {
    fn from_ms(mut values: Vec<f64>) -> Self {
        if values.is_empty() {
            return Timing {
                samples: 0,
                median_ms: 0.0,
                p95_ms: 0.0,
                min_ms: 0.0,
                max_ms: 0.0,
                values_ms: Vec::new(),
            };
        }
        for v in &mut values {
            *v = round6(*v);
        }
        let mut sorted = values.clone();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let n = sorted.len();
        let median = if n % 2 == 1 {
            sorted[n / 2]
        } else {
            (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0
        };
        let p95_idx = (((n as f64 - 1.0) * 0.95).round() as usize).min(n - 1);
        Timing {
            samples: n,
            median_ms: round6(median),
            p95_ms: sorted[p95_idx],
            min_ms: sorted[0],
            max_ms: sorted[n - 1],
            values_ms: values,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvironmentInfo {
    os: String,
    kernel: String,
    cpu_model: String,
    logical_cores: usize,
    memory_total_kib: u64,
    rustc_version: String,
    git_version: String,
    build_profile: String,
}

fn read_trim(path: &str) -> Option<String> {
    fs::read_to_string(path).ok().map(|s| s.trim().to_string())
}

fn command_stdout(program: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn collect_environment() -> EnvironmentInfo {
    let os = read_trim("/etc/os-release")
        .and_then(|text| {
            text.lines()
                .find(|l| l.starts_with("PRETTY_NAME="))
                .map(|l| {
                    l.trim_start_matches("PRETTY_NAME=")
                        .trim_matches('"')
                        .to_string()
                })
        })
        .unwrap_or_else(|| "unknown".to_string());
    let kernel = read_trim("/proc/sys/kernel/osrelease").unwrap_or_else(|| "unknown".to_string());
    let cpu_model = read_trim("/proc/cpuinfo")
        .and_then(|text| {
            text.lines()
                .find(|l| l.starts_with("model name"))
                .and_then(|l| l.split_once(':'))
                .map(|(_, v)| v.trim().to_string())
        })
        .unwrap_or_else(|| "unknown".to_string());
    let logical_cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(0);
    let memory_total_kib = read_trim("/proc/meminfo")
        .and_then(|text| {
            text.lines().find(|l| l.starts_with("MemTotal:")).and_then(|l| {
                l.split_whitespace()
                    .nth(1)
                    .and_then(|v| v.parse::<u64>().ok())
            })
        })
        .unwrap_or(0);
    let rustc_version =
        command_stdout("rustc", &["--version"]).unwrap_or_else(|| "unknown".to_string());
    let git_version =
        command_stdout("git", &["--version"]).unwrap_or_else(|| "unknown".to_string());
    let build_profile = if cfg!(debug_assertions) {
        "debug".to_string()
    } else {
        "release".to_string()
    };
    EnvironmentInfo {
        os,
        kernel,
        cpu_model,
        logical_cores,
        memory_total_kib,
        rustc_version,
        git_version,
        build_profile,
    }
}

// ---------------------------------------------------------------------------
// Synthetic fixture generation
// ---------------------------------------------------------------------------

const DIR_SIZE: usize = 100;

fn file_rel(i: usize) -> String {
    format!("src/g{}/file_{}.ts", i / DIR_SIZE, i)
}

fn rel_import(from_rel: &str, to_rel: &str) -> String {
    let from_parts: Vec<&str> = from_rel.split('/').collect();
    let to_parts: Vec<&str> = to_rel.split('/').collect();
    let from_dir = &from_parts[..from_parts.len().saturating_sub(1)];
    let to_dir = &to_parts[..to_parts.len().saturating_sub(1)];
    let mut common = 0usize;
    while common < from_dir.len()
        && common < to_dir.len()
        && from_dir[common] == to_dir[common]
    {
        common += 1;
    }
    let mut parts: Vec<String> = Vec::new();
    for _ in 0..(from_dir.len() - common) {
        parts.push("..".to_string());
    }
    for p in &to_dir[common..] {
        parts.push((*p).to_string());
    }
    let stem = to_parts
        .last()
        .copied()
        .unwrap_or("file")
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or("file");
    parts.push(stem.to_string());
    let joined = parts.join("/");
    if joined.starts_with('.') {
        joined
    } else {
        format!("./{joined}")
    }
}

fn target_indices(i: usize, n: usize) -> Vec<usize> {
    let mut out: Vec<usize> = Vec::with_capacity(3);
    if i > 0 {
        out.push(i - 1);
    }
    let mut a = (i.wrapping_mul(7).wrapping_add(3)) % n;
    while a == i || out.contains(&a) {
        a = (a + 1) % n;
    }
    out.push(a);
    let mut b = (i.wrapping_mul(13).wrapping_add(11)) % n;
    while b == i || out.contains(&b) {
        b = (b + 1) % n;
    }
    out.push(b);
    out
}

fn synthetic_source(i: usize, n: usize) -> String {
    let rel = file_rel(i);
    let targets = target_indices(i, n);
    let mut src = String::new();
    for &t in &targets {
        let target_rel = file_rel(t);
        src.push_str(&format!(
            "import {{ fn_{t}, val_{t} }} from '{}';\n",
            rel_import(&rel, &target_rel)
        ));
    }
    src.push_str(&format!("export const val_{i} = {i};\n"));
    let extra_exprs: Vec<String> = targets
        .iter()
        .map(|t| format!("fn_{t}(x) + val_{t}"))
        .collect();
    src.push_str(&format!(
        "export function fn_{i}(x: number): number {{ return x + val_{i} + {}; }}\n",
        extra_exprs.join(" + ")
    ));
    let use_exprs: Vec<String> = targets
        .iter()
        .map(|t| format!("fn_{t}(x) + val_{t}"))
        .collect();
    src.push_str(&format!(
        "export function use_{i}(x: number): number {{ return fn_{i}(x) + {}; }}\n",
        use_exprs.join(" + ")
    ));
    if i > 0 && i % 25 == 0 {
        src.push_str(&format!(
            "export {{ fn_{} as alias_{i} }} from '{}';\n",
            i - 1,
            rel_import(&rel, &file_rel(i - 1))
        ));
    }
    if i > 0 && i % 50 == 0 {
        src.push_str(&format!(
            "export * from '{}';\n",
            rel_import(&rel, &file_rel(i - 1))
        ));
    }
    src
}

fn run_git(root: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .map_err(|e| format!("failed to run git {args:?}: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

struct PreparedFixture {
    root: PathBuf,
    kind: &'static str,
    description: String,
    generated_files: Option<usize>,
    generated_bytes: Option<u64>,
    changed_files_after_commit: Option<usize>,
    git_head: Option<String>,
}

fn prepare_synthetic(cfg: &Config) -> Result<PreparedFixture, String> {
    let n = cfg.files;
    let root = cfg.workdir.join(format!("synthetic-{n}"));
    if root.exists() {
        fs::remove_dir_all(&root)
            .map_err(|e| format!("failed to clear {}: {e}", root.display()))?;
    }
    fs::create_dir_all(root.join("src"))
        .map_err(|e| format!("failed to create fixture: {e}"))?;
    let mut total_bytes = 0u64;
    let mut written: Vec<String> = Vec::with_capacity(n);
    for i in 0..n {
        let rel = file_rel(i);
        let src = synthetic_source(i, n);
        let path = root.join(&rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create dir: {e}"))?;
        }
        fs::write(&path, src.as_bytes()).map_err(|e| format!("write {rel}: {e}"))?;
        total_bytes += src.len() as u64;
        written.push(rel);
    }
    run_git(&root, &["init", "-q", "-b", "main"])?;
    run_git(&root, &["add", "-A"])?;
    run_git(
        &root,
        &[
            "-c",
            "user.name=Wonder Bench",
            "-c",
            "user.email=bench@wonder.invalid",
            "commit",
            "-q",
            "-m",
            "bench fixture",
        ],
    )?;
    let head = run_git(&root, &["rev-parse", "HEAD"])
        .map(|s| s.trim().to_string())
        .ok();
    // Modify five tracked files so Git status / changed symbols / change impact
    // have real work to do.
    let changed_count = 5usize.min(n);
    let mut changed = 0usize;
    for j in 0..changed_count {
        let idx = ((j + 1) * n) / (changed_count + 1);
        let rel = &written[idx.min(n - 1)];
        let path = root.join(rel);
        let old_len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let addition = format!("\nexport const bench_changed_{idx} = {idx};\n");
        let mut content = fs::read_to_string(&path).map_err(|e| format!("read {rel}: {e}"))?;
        content.push_str(&addition);
        fs::write(&path, content.as_bytes()).map_err(|e| format!("write {rel}: {e}"))?;
        let new_len = fs::metadata(&path).map(|m| m.len()).unwrap_or(old_len);
        total_bytes = total_bytes.saturating_sub(old_len) + new_len;
        changed += 1;
    }
    Ok(PreparedFixture {
        root,
        kind: "synthetic",
        description: format!(
            "Synthetic TypeScript fixture: {n} files in {} directories (100 files/dir), ~3 import edges/file (chain + deterministic cross edges + periodic named/star re-exports); committed to a fresh local Git repo, then 5 tracked files modified.",
            (n + DIR_SIZE - 1) / DIR_SIZE
        ),
        generated_files: Some(n),
        generated_bytes: Some(total_bytes),
        changed_files_after_commit: Some(changed),
        git_head: head,
    })
}

fn prepare_real(cfg: &Config) -> Result<PreparedFixture, String> {
    let root = cfg
        .root
        .clone()
        .ok_or_else(|| "real mode requires --root".to_string())?;
    if !root.is_dir() {
        return Err(format!("--root is not a directory: {}", root.display()));
    }
    let canonical = fs::canonicalize(&root).unwrap_or(root);
    Ok(PreparedFixture {
        root: canonical,
        kind: "real",
        description: "Existing repository/directory scanned read-only using the engine's ignore rules; no files are created or modified inside the root.".to_string(),
        generated_files: None,
        generated_bytes: None,
        changed_files_after_commit: None,
        git_head: None,
    })
}

// ---------------------------------------------------------------------------
// CodeIndex benchmark
// ---------------------------------------------------------------------------

struct SourceFile {
    rel: String,
    lang: Language,
    src: String,
}

fn resolve_spec(rel: &str, lang: Language, spec: &str, exists: &HashSet<String>) -> Option<String> {
    let checker = |r: &str| exists.contains(r);
    match lang {
        Language::Rust => resolve_rust_use(spec, rel, &checker),
        _ => resolve_js_module(spec, rel, &checker),
    }
}

fn build_code_index(sources: &[SourceFile], exists: &HashSet<String>) -> (CodeIndex, f64) {
    let start = Instant::now();
    let mut idx = CodeIndex::default();
    for s in sources {
        let facts = analyze(s.lang, &s.src);
        let resolve = |spec: &str| resolve_spec(&s.rel, s.lang, spec, exists);
        idx.upsert(
            &s.rel,
            s.lang,
            facts,
            (s.src.len() as u64, 1),
            &resolve,
        );
    }
    let ms = ms_since(start);
    (idx, ms)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticsSnapshot {
    full_usage_rebuilds: u64,
    incremental_usage_updates: u64,
}

impl DiagnosticsSnapshot {
    fn from_index(idx: &CodeIndex) -> Self {
        let d = idx.usage_index_diagnostics();
        DiagnosticsSnapshot {
            full_usage_rebuilds: d.full_usage_rebuilds,
            incremental_usage_updates: d.incremental_usage_updates,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CodeMetrics {
    supported_files: usize,
    source_bytes: u64,
    total_symbols_indexed: usize,
    usage_queries_distinct: usize,
    usage_query_rounds: usize,
    usage_query_misses: usize,
    usage_initial_build_full_and_incremental: Timing,
    repeated_usage_query_per_call: Timing,
    incremental_file_update_parse_and_upsert: Timing,
    full_usage_index_rebuild: Timing,
    diagnostics_after_initial_build: DiagnosticsSnapshot,
    diagnostics_after_incremental_updates: DiagnosticsSnapshot,
    diagnostics_after_full_rebuilds: DiagnosticsSnapshot,
    code_index_total_edges: usize,
    code_index_unresolved_local_imports: usize,
    code_index_analysed_files: usize,
}

fn benchmark_code(sources: &[SourceFile], cfg: &Config) -> Result<CodeMetrics, String> {
    let exists: HashSet<String> = sources.iter().map(|s| s.rel.clone()).collect();
    let mut initial_values = Vec::with_capacity(cfg.initial_repeats);
    let mut built: Option<CodeIndex> = None;
    let repeats = cfg.initial_repeats.max(1);
    for _ in 0..repeats {
        let (idx, ms) = build_code_index(sources, &exists);
        initial_values.push(ms);
        built = Some(idx);
    }
    let mut idx = built.ok_or_else(|| "no source files were read".to_string())?;
    let diagnostics_after_initial_build = DiagnosticsSnapshot::from_index(&idx);

    let stats = idx.stats();
    let total_symbols_indexed: usize = sources
        .iter()
        .map(|s| idx.info(&s.rel).symbols.len())
        .sum();

    // Deterministic query set: one exported symbol from evenly-spaced files.
    let mut candidates: Vec<(String, String)> = Vec::new();
    for s in sources {
        let info = idx.info(&s.rel);
        if let Some(sym) = info
            .symbols
            .iter()
            .find(|sym| sym.exported)
            .or_else(|| info.symbols.first())
        {
            candidates.push((s.rel.clone(), sym.name.clone()));
        }
    }
    let want = cfg.query_limit.min(candidates.len());
    let mut queries: Vec<(String, String)> = Vec::new();
    if want > 0 {
        for k in 0..want {
            let pos = k * candidates.len() / want;
            queries.push(candidates[pos].clone());
        }
    }

    // Warmup, then timed rounds.
    for (rel, name) in &queries {
        let _ = idx.find_usages(rel, name);
    }
    let mut usage_values = Vec::new();
    let mut usage_misses = 0usize;
    for _ in 0..cfg.query_rounds {
        for (rel, name) in &queries {
            let start = Instant::now();
            let result = idx.find_usages(rel, name);
            let ms = ms_since(start);
            if result.is_none() {
                usage_misses += 1;
            }
            usage_values.push(ms);
        }
    }

    // Incremental updates: reparse + upsert one file at a time. The cache is
    // already initialized, so TreeSitterBackend applies per-file updates.
    let update_count = cfg.incremental_count.min(sources.len());
    let mut incremental_values = Vec::with_capacity(update_count);
    for u in 0..update_count {
        let pos = (u * sources.len()) / update_count.max(1);
        let s = &sources[pos.min(sources.len().saturating_sub(1))];
        let new_src = format!(
            "{}\nexport function benchUpdated_{u}(x: number): number {{ return x + {u}; }}\n",
            s.src
        );
        let start = Instant::now();
        let facts = analyze(s.lang, &new_src);
        let resolve = |spec: &str| resolve_spec(&s.rel, s.lang, spec, &exists);
        idx.upsert(
            &s.rel,
            s.lang,
            facts,
            (new_src.len() as u64, 1000 + u as u64),
            &resolve,
        );
        let ms = ms_since(start);
        incremental_values.push(ms);
    }
    let diagnostics_after_incremental_updates = DiagnosticsSnapshot::from_index(&idx);

    let mut rebuild_values = Vec::with_capacity(cfg.rebuild_repeats);
    for _ in 0..cfg.rebuild_repeats.max(1) {
        let start = Instant::now();
        idx.rebuild_usage_index();
        rebuild_values.push(ms_since(start));
    }
    let diagnostics_after_full_rebuilds = DiagnosticsSnapshot::from_index(&idx);

    let stats_after = idx.stats();
    let _ = stats;

    Ok(CodeMetrics {
        supported_files: sources.len(),
        source_bytes: sources.iter().map(|s| s.src.len() as u64).sum(),
        total_symbols_indexed,
        usage_queries_distinct: queries.len(),
        usage_query_rounds: cfg.query_rounds,
        usage_query_misses: usage_misses,
        usage_initial_build_full_and_incremental: Timing::from_ms(initial_values),
        repeated_usage_query_per_call: Timing::from_ms(usage_values),
        incremental_file_update_parse_and_upsert: Timing::from_ms(incremental_values),
        full_usage_index_rebuild: Timing::from_ms(rebuild_values),
        diagnostics_after_initial_build,
        diagnostics_after_incremental_updates,
        diagnostics_after_full_rebuilds,
        code_index_total_edges: stats_after.total_edges,
        code_index_unresolved_local_imports: stats_after.unresolved_local_imports,
        code_index_analysed_files: stats_after.analysed_files,
    })
}

// ---------------------------------------------------------------------------
// Engine / service benchmark
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct EngineRun {
    ms: f64,
    idle: bool,
    graph_nodes: usize,
    graph_edges: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServiceQueryMetrics {
    queries_distinct: usize,
    rounds: usize,
    errors: usize,
    per_call: Timing,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SemanticMetrics {
    /// Wall time of one `semantic.status` call (does not start servers).
    status_query: Timing,
    /// Per-language backend states observed before querying.
    backends: Vec<wonder_code::semantic::BackendState>,
    /// True when at least one language server reported `ready`.
    any_ready: bool,
    /// Fallback note returned by the engine.
    fallback: String,
    /// Candidate symbols selected for semantic queries.
    candidates: usize,
    /// Wall time of the very first semantic query, which includes
    /// language-server process spawn + `initialize` when cold.
    first_query_including_server_start_ms: Option<f64>,
    /// Per-call wall time for repeated `references` queries.
    repeated_query_per_call: Timing,
    /// Query rounds actually executed.
    rounds: usize,
    queries_attempted: usize,
    resolved: usize,
    ambiguous: usize,
    unresolved: usize,
    unavailable: usize,
    truncated_results: usize,
    errors: usize,
    /// Resident set size of the bench process after semantic queries.
    rss_kb_after_queries: Option<u64>,
    error: Option<String>,
}

fn rss_kb() -> Option<u64> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            return rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok());
        }
    }
    None
}

/// Benchmark the optional language-server semantic layer. When no semantic
/// backend is installed the section still reports honest `unavailable`
/// results instead of failing the whole benchmark.
fn benchmark_semantic(
    service: &WonderService,
    sources: &[SourceFile],
    rounds: usize,
) -> SemanticMetrics {
    use wonder_code::semantic::ResolutionStatus;

    let mut metrics = SemanticMetrics {
        status_query: Timing::from_ms(Vec::new()),
        backends: Vec::new(),
        any_ready: false,
        fallback: String::new(),
        candidates: 0,
        first_query_including_server_start_ms: None,
        repeated_query_per_call: Timing::from_ms(Vec::new()),
        rounds: 0,
        queries_attempted: 0,
        resolved: 0,
        ambiguous: 0,
        unresolved: 0,
        unavailable: 0,
        truncated_results: 0,
        errors: 0,
        rss_kb_after_queries: None,
        error: None,
    };

    let start = Instant::now();
    let status = service.semantic_status();
    metrics.status_query = Timing::from_ms(vec![ms_since(start)]);
    metrics.backends = status.backends.clone();
    metrics.any_ready = status.any_ready;
    metrics.fallback = status.fallback.clone();

    // Pick up to 12 exported symbols from supported files, spread across the
    // source set so queries exercise different modules.
    let mut candidates: Vec<(String, u32, String)> = Vec::new();
    let max_candidates = 12usize;
    for s in sources {
        if candidates.len() >= max_candidates {
            break;
        }
        if !matches!(
            s.lang,
            Language::TypeScript | Language::Tsx | Language::JavaScript | Language::Rust
        ) {
            continue;
        }
        if let Ok(info) = service.code_info(&s.rel) {
            if let Some(sym) = info
                .symbols
                .iter()
                .find(|sym| sym.exported)
                .or_else(|| info.symbols.first())
            {
                candidates.push((s.rel.clone(), sym.line, sym.name.clone()));
            }
        }
    }
    metrics.candidates = candidates.len();
    if candidates.is_empty() {
        return metrics;
    }

    // First query: includes language-server spawn + initialize when cold.
    let (rel, line, name) = &candidates[0];
    let start = Instant::now();
    match service.semantic_query("references", rel, *line, Some(name)) {
        Ok(answer) => {
            metrics.first_query_including_server_start_ms = Some(round6(ms_since(start)));
            match answer.status {
                ResolutionStatus::Resolved => metrics.resolved += 1,
                ResolutionStatus::Ambiguous => metrics.ambiguous += 1,
                ResolutionStatus::Unresolved => metrics.unresolved += 1,
                ResolutionStatus::Unavailable => metrics.unavailable += 1,
            }
            if answer.truncated {
                metrics.truncated_results += 1;
            }
        }
        Err(e) => {
            metrics.errors += 1;
            metrics.error = Some(format!("first semantic query failed: {e:?}"));
            return metrics;
        }
    }

    // Repeated queries over the remaining candidates.
    let rounds = rounds.max(1);
    let mut values = Vec::new();
    metrics.rounds = rounds;
    for round in 0..rounds {
        for (rel, line, name) in candidates.iter().skip(1) {
            let start = Instant::now();
            match service.semantic_query("references", rel, *line, Some(name)) {
                Ok(answer) => {
                    values.push(ms_since(start));
                    metrics.queries_attempted += 1;
                    match answer.status {
                        ResolutionStatus::Resolved => metrics.resolved += 1,
                        ResolutionStatus::Ambiguous => metrics.ambiguous += 1,
                        ResolutionStatus::Unresolved => metrics.unresolved += 1,
                        ResolutionStatus::Unavailable => metrics.unavailable += 1,
                    }
                    if answer.truncated {
                        metrics.truncated_results += 1;
                    }
                }
                Err(_) => metrics.errors += 1,
            }
            let _ = round;
        }
    }
    metrics.repeated_query_per_call = Timing::from_ms(values);
    metrics.rss_kb_after_queries = rss_kb();
    metrics
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GitMetrics {
    git_available: bool,
    git_version: Option<String>,
    error: Option<String>,
    repo_root: Option<String>,
    branch: Option<String>,
    head_commit: Option<String>,
    changed_files: usize,
    status: Option<Timing>,
    changed_symbols: Option<Timing>,
    changed_symbols_total: usize,
    changed_symbols_defined: usize,
    changed_symbols_referenced_files: usize,
    change_impact_dependents: Option<Timing>,
    change_impact_total_files: usize,
    change_impact_total_symbols: usize,
    change_impact_dependencies: Option<Timing>,
    change_impact_dependencies_total_files: usize,
    change_impact_dependencies_total_symbols: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FixtureReport {
    kind: &'static str,
    root: String,
    description: String,
    generated_files: Option<usize>,
    generated_bytes: Option<u64>,
    changed_files_after_commit: Option<usize>,
    git_head: Option<String>,
    engine_analysed_files: usize,
    engine_unresolved_local_imports: usize,
    engine_code_edges: usize,
    graph_nodes: usize,
    graph_edges: usize,
    source_files_read_for_code_bench: usize,
    source_bytes_read_for_code_bench: u64,
    source_files_skipped: usize,
    git_changed_files_observed: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    schema: &'static str,
    generated_at_unix_seconds: u64,
    command_line: Vec<String>,
    environment: EnvironmentInfo,
    fixture: FixtureReport,
    engine: EngineMetrics,
    code: CodeMetrics,
    service_usage_queries: ServiceQueryMetrics,
    semantic: SemanticMetrics,
    sig: SigMetrics,
    sig_query_refs: usize,
    git: GitMetrics,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineMetrics {
    initial_indexing_cold: Timing,
    initial_runs: Vec<EngineRun>,
}

fn collect_sources(engine: &Engine, root: &Path) -> (Vec<SourceFile>, usize) {
    let mut rels: Vec<String> = engine
        .state()
        .graph
        .all_nodes()
        .into_iter()
        .filter(|n| {
            n.kind == NodeKind::File && wonder_code::language_for_path(&n.rel_path).is_some()
        })
        .map(|n| n.rel_path.clone())
        .collect();
    rels.sort();
    rels.dedup();
    let mut sources = Vec::new();
    let mut skipped = 0usize;
    for rel in rels {
        let path = root.join(&rel);
        match fs::read(&path) {
            Ok(bytes) if bytes.len() as u64 <= wonder_code::MAX_ANALYSED_FILE_BYTES => {
                let Some(lang) = wonder_code::language_for_path(&rel) else {
                    continue;
                };
                let src = String::from_utf8_lossy(&bytes).into_owned();
                sources.push(SourceFile { rel, lang, src });
            }
            _ => skipped += 1,
        }
    }
    (sources, skipped)
}

fn time_service_queries(
    service: &WonderService,
    queries: &[(String, String)],
    rounds: usize,
) -> ServiceQueryMetrics {
    if queries.is_empty() || rounds == 0 {
        return ServiceQueryMetrics {
            queries_distinct: queries.len(),
            rounds,
            errors: 0,
            per_call: Timing::from_ms(Vec::new()),
        };
    }
    // Warmup one query so the usage index is definitely initialized.
    let _ = service.code_usages(&queries[0].0, &queries[0].1);
    let mut values = Vec::new();
    let mut errors = 0usize;
    for _ in 0..rounds {
        for (rel, name) in queries {
            let start = Instant::now();
            let res = service.code_usages(rel, name);
            let ms = ms_since(start);
            if res.is_err() {
                errors += 1;
            }
            values.push(ms);
        }
    }
    ServiceQueryMetrics {
        queries_distinct: queries.len(),
        rounds,
        errors,
        per_call: Timing::from_ms(values),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigOpMetric {
    op: &'static str,
    calls: usize,
    errors: usize,
    items_total: usize,
    timing: Timing,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigMetrics {
    nodes: usize,
    edges: usize,
    files: usize,
    symbols: usize,
    features: usize,
    tests: usize,
    unresolved_imports: usize,
    skipped_files: usize,
    truncated_files: usize,
    historical_edges: usize,
    coverage_notes: usize,
    ops: Vec<SigOpMetric>,
    rss_kb_after_queries: Option<u64>,
}

/// Deterministic SIG query set: one reference per sampled source file plus a
/// feature-level reference derived from a mid-file path. Measures per-call
/// latency for the SIG query surface an agent would actually use.
fn time_sig_queries(
    service: &WonderService,
    sources: &[SourceFile],
    rounds: usize,
) -> (SigMetrics, usize) {
    let overview = service.sig_overview();
    let coverage = service.sig_coverage();
    let stats = &overview.stats;
    let mut refs: Vec<String> = Vec::new();
    let want = 40usize.min(sources.len());
    if want > 0 {
        for k in 0..want {
            refs.push(sources[k * sources.len() / want].rel.clone());
        }
    }
    // Feature-level reference: first sampled file maps to its directory
    // feature node id.
    if let Some(rel) = refs.first() {
        let slug = wonder_sig::SigGraph::feature_for_path(rel);
        refs.push(wonder_sig::feature_node_id(&slug));
    }
    let rounds = rounds.max(1);
    let mut ops: Vec<SigOpMetric> = Vec::new();
    let mut push_op = |op: &'static str, calls: usize, errors: usize, items: usize, values: Vec<f64>| {
        ops.push(SigOpMetric {
            op,
            calls,
            errors,
            items_total: items,
            timing: Timing::from_ms(values),
        });
    };

    // overview + coverage are O(stats); time them too for completeness.
    let mut values = Vec::new();
    for _ in 0..rounds {
        let start = Instant::now();
        let _ = service.sig_overview();
        values.push(ms_since(start));
    }
    push_op("overview", rounds, 0, stats.nodes + stats.edges, values);

    let mut values = Vec::new();
    for _ in 0..rounds {
        let start = Instant::now();
        let _ = service.sig_coverage();
        values.push(ms_since(start));
    }
    push_op("coverage", rounds, 0, coverage.notes.len() + coverage.skipped_files.len(), values);

    let mut run_ref_op = |op: &'static str,
                          f: &mut dyn FnMut(&WonderService, &str) -> Result<usize, wonder_service::ServiceError>| {
        let mut values = Vec::new();
        let mut errors = 0usize;
        let mut items = 0usize;
        for _ in 0..rounds {
            for r in &refs {
                let start = Instant::now();
                match f(service, r) {
                    Ok(n) => items += n,
                    Err(_) => errors += 1,
                }
                values.push(ms_since(start));
            }
        }
        push_op(op, rounds * refs.len(), errors, items, values);
    };

    run_ref_op("find", &mut |svc, q| {
        Ok(svc.sig_find(q, None, 20).len())
    });
    run_ref_op("node", &mut |svc, r| {
        svc.sig_node(r).map(|_| 1)
    });
    run_ref_op("context", &mut |svc, r| {
        svc.sig_context(r, 2).map(|c| c.nodes.len() + c.edges.len())
    });
    run_ref_op("dependencies", &mut |svc, r| {
        svc.sig_dependencies(r, 3, 200, false).map(|t| t.items.len())
    });
    run_ref_op("references", &mut |svc, r| {
        svc.sig_references(r, 3, 200, false).map(|t| t.items.len())
    });
    run_ref_op("impact_both", &mut |svc, r| {
        svc.sig_impact(r, "both", 4, 300).map(|i| i.items.len())
    });
    run_ref_op("feature_context", &mut |svc, r| {
        svc.sig_feature(r, 2).map(|c| c.nodes.len() + c.edges.len())
    });
    run_ref_op("tests", &mut |svc, r| {
        svc.sig_tests(r, 4, 200).map(|t| t.items.len())
    });

    // export is a single full-graph serialization.
    let mut values = Vec::new();
    let mut errors = 0usize;
    for _ in 0..rounds.min(3) {
        let start = Instant::now();
        let v = service.sig_export();
        if v.is_null() {
            errors += 1;
        }
        values.push(ms_since(start));
    }
    push_op("export", values.len(), errors, 1, values);

    let metrics = SigMetrics {
        nodes: stats.nodes,
        edges: stats.edges,
        files: stats.files,
        symbols: stats.symbols,
        features: stats.features,
        tests: stats.tests,
        unresolved_imports: stats.unresolved_imports,
        skipped_files: stats.skipped_files,
        truncated_files: stats.truncated_files,
        historical_edges: stats.historical_edges,
        coverage_notes: coverage.notes.len(),
        ops,
        rss_kb_after_queries: rss_kb(),
    };
    (metrics, refs.len())
}

fn benchmark_git(service: &mut WonderService, cfg: &Config) -> GitMetrics {
    let avail = service.git_availability();
    let mut metrics = GitMetrics {
        git_available: avail.available,
        git_version: avail.version,
        error: None,
        repo_root: None,
        branch: None,
        head_commit: None,
        changed_files: 0,
        status: None,
        changed_symbols: None,
        changed_symbols_total: 0,
        changed_symbols_defined: 0,
        changed_symbols_referenced_files: 0,
        change_impact_dependents: None,
        change_impact_total_files: 0,
        change_impact_total_symbols: 0,
        change_impact_dependencies: None,
        change_impact_dependencies_total_files: 0,
        change_impact_dependencies_total_symbols: 0,
    };
    if !avail.available {
        metrics.error = Some(
            avail
                .reason
                .unwrap_or_else(|| "git is not available".to_string()),
        );
        return metrics;
    }
    let repeats = cfg.git_repeats.max(1);

    // Status
    let mut values = Vec::new();
    for _ in 0..repeats {
        let start = Instant::now();
        match service.git_status(true, 500) {
            Ok(status) => {
                let ms = ms_since(start);
                values.push(ms);
                metrics.repo_root = Some(status.repo_root.clone());
                metrics.branch = status.branch.clone();
                metrics.head_commit = status.head_commit.clone();
                metrics.changed_files = status.changes.len();
            }
            Err(e) => {
                metrics.error = Some(e.message.clone());
                return metrics;
            }
        }
    }
    metrics.status = Some(Timing::from_ms(values));

    // Changed symbols
    let mut values = Vec::new();
    for _ in 0..repeats {
        let start = Instant::now();
        match service.git_changed_symbols(true, 200) {
            Ok(res) => {
                let ms = ms_since(start);
                values.push(ms);
                metrics.changed_symbols_total = res.total;
                metrics.changed_symbols_defined = res
                    .changed_symbols
                    .iter()
                    .map(|c| c.defined.len())
                    .sum();
                metrics.changed_symbols_referenced_files = res
                    .changed_symbols
                    .iter()
                    .flat_map(|c| c.referenced_by.iter())
                    .map(|r| r.referencing_files.len())
                    .sum();
            }
            Err(e) => {
                metrics.error = Some(e.message.clone());
                break;
            }
        }
    }
    if !values.is_empty() {
        metrics.changed_symbols = Some(Timing::from_ms(values));
    }

    // Change impact (dependents)
    let mut values = Vec::new();
    for _ in 0..repeats {
        let start = Instant::now();
        match service.git_change_impact("dependents", 2, 100, true) {
            Ok(res) => {
                let ms = ms_since(start);
                values.push(ms);
                metrics.change_impact_total_files = res.total_files;
                metrics.change_impact_total_symbols = res.total_symbols;
            }
            Err(e) => {
                metrics.error = Some(e.message.clone());
                break;
            }
        }
    }
    if !values.is_empty() {
        metrics.change_impact_dependents = Some(Timing::from_ms(values));
    }

    // Change impact (dependencies)
    let mut values = Vec::new();
    for _ in 0..repeats {
        let start = Instant::now();
        match service.git_change_impact("dependencies", 2, 100, true) {
            Ok(res) => {
                let ms = ms_since(start);
                values.push(ms);
                metrics.change_impact_dependencies_total_files = res.total_files;
                metrics.change_impact_dependencies_total_symbols = res.total_symbols;
            }
            Err(e) => {
                metrics.error = Some(e.message.clone());
                break;
            }
        }
    }
    if !values.is_empty() {
        metrics.change_impact_dependencies = Some(Timing::from_ms(values));
    }

    metrics
}

fn run(cfg: Config) -> Result<Report, String> {
    fs::create_dir_all(&cfg.workdir)
        .map_err(|e| format!("failed to create workdir {}: {e}", cfg.workdir.display()))?;
    let fixture = match cfg.kind {
        FixtureKind::Synthetic => prepare_synthetic(&cfg)?,
        FixtureKind::Real => prepare_real(&cfg)?,
    };

    // Keep all engine graph caches isolated and cold per run.
    let cache_home = cfg.workdir.join("xdg-cache");
    let _ = fs::remove_dir_all(&cache_home);
    fs::create_dir_all(&cache_home).map_err(|e| format!("create cache dir: {e}"))?;
    std::env::set_var("XDG_CACHE_HOME", &cache_home);
    let wonder_cache_dir = cache_home.join("wonder-dev");

    // --- Engine initial indexing (cold, repeated) ---
    let mut initial_values = Vec::new();
    let mut initial_runs = Vec::new();
    for _ in 0..cfg.initial_repeats.max(1) {
        let _ = fs::remove_dir_all(&wonder_cache_dir);
        let start = Instant::now();
        let engine = Engine::open(&fixture.root, IgnoreConfig::default())
            .map_err(|e| format!("engine open failed: {e}"))?;
        let idle = engine.wait_idle(Duration::from_secs(900));
        let ms = ms_since(start);
        let status = engine.status();
        initial_values.push(ms);
        initial_runs.push(EngineRun {
            ms: round6(ms),
            idle,
            graph_nodes: status.nodes,
            graph_edges: status.edges,
        });
        if !idle {
            return Err("engine did not become idle within 900s".to_string());
        }
    }
    let engine_initial = EngineMetrics {
        initial_indexing_cold: Timing::from_ms(initial_values),
        initial_runs,
    };

    // Open one final engine for source collection, direct index benchmark and
    // service-level queries.
    let _ = fs::remove_dir_all(&wonder_cache_dir);
    let engine = Engine::open(&fixture.root, IgnoreConfig::default())
        .map_err(|e| format!("engine open failed: {e}"))?;
    if !engine.wait_idle(Duration::from_secs(900)) {
        return Err("engine did not become idle within 900s".to_string());
    }
    let status = engine.status();
    let graph_nodes = status.nodes;
    let graph_edges = status.edges;
    let (sources, skipped_sources) = collect_sources(&engine, &fixture.root);
    if sources.is_empty() {
        return Err("no supported source files were found in the fixture".to_string());
    }
    let source_files_read = sources.len();
    let source_bytes_read: u64 = sources.iter().map(|s| s.src.len() as u64).sum();
    let mut service = WonderService::new(engine);
    let service_stats = service.code_stats();

    // --- Direct CodeIndex benchmark ---
    let code = benchmark_code(&sources, &cfg)?;

    // --- Service-level usage queries (subset of deterministic query set) ---
    let mut query_candidates: Vec<(String, String)> = Vec::new();
    for s in &sources {
        let info = service.code_info(&s.rel).map(|i| i);
        if let Ok(info) = info {
            if let Some(sym) = info
                .symbols
                .iter()
                .find(|sym| sym.exported)
                .or_else(|| info.symbols.first())
            {
                query_candidates.push((s.rel.clone(), sym.name.clone()));
            }
        }
    }
    let service_query_want = 50usize.min(query_candidates.len());
    let mut service_queries = Vec::new();
    if service_query_want > 0 {
        for k in 0..service_query_want {
            let pos = k * query_candidates.len() / service_query_want;
            service_queries.push(query_candidates[pos].clone());
        }
    }
    let service_usage_queries =
        time_service_queries(&service, &service_queries, cfg.service_query_rounds);

    // --- Semantic (language-server) queries ---
    // Runs after the structural benchmarks; the first query may include a
    // cold language-server start and is timed separately.
    let semantic = benchmark_semantic(&service, &sources, cfg.service_query_rounds);

    // --- SIG query surface ---
    let (sig, sig_query_refs) = time_sig_queries(&service, &sources, cfg.service_query_rounds);

    // --- Git metrics ---
    let git = benchmark_git(&mut service, &cfg);

    let generated_at_unix_seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let report = Report {
        schema: "wonder-dev-bench-v2",
        generated_at_unix_seconds,
        command_line: std::env::args().collect(),
        environment: collect_environment(),
        fixture: FixtureReport {
            kind: fixture.kind,
            root: fixture.root.display().to_string(),
            description: fixture.description.clone(),
            generated_files: fixture.generated_files,
            generated_bytes: fixture.generated_bytes,
            changed_files_after_commit: fixture.changed_files_after_commit,
            git_head: fixture.git_head.clone(),
            engine_analysed_files: service_stats.analysed_files,
            engine_unresolved_local_imports: service_stats.unresolved_local_imports,
            engine_code_edges: service_stats.total_edges,
            graph_nodes,
            graph_edges,
            source_files_read_for_code_bench: source_files_read,
            source_bytes_read_for_code_bench: source_bytes_read,
            source_files_skipped: skipped_sources,
            git_changed_files_observed: git.changed_files,
        },
        engine: engine_initial,
        code,
        service_usage_queries,
        semantic,
        sig,
        sig_query_refs,
        git,
    };

    if cfg.kind == FixtureKind::Synthetic && cfg.cleanup {
        let _ = fs::remove_dir_all(&fixture.root);
    }
    Ok(report)
}

fn main() {
    let cfg = match parse_args() {
        Ok(Some(cfg)) => cfg,
        Ok(None) => return,
        Err(msg) => {
            eprintln!("{msg}");
            std::process::exit(2);
        }
    };
    let out_path = cfg.out.clone();
    match run(cfg) {
        Ok(report) => {
            let json = serde_json::to_string_pretty(&report).expect("serialize report");
            if let Some(path) = out_path {
                if let Some(parent) = path.parent() {
                    if !parent.as_os_str().is_empty() {
                        let _ = fs::create_dir_all(parent);
                    }
                }
                if let Err(e) = fs::write(&path, format!("{json}\n")) {
                    eprintln!("failed to write {}: {e}", path.display());
                    std::process::exit(1);
                }
            }
            println!("{json}");
        }
        Err(msg) => {
            eprintln!("wonder-bench error: {msg}");
            std::process::exit(1);
        }
    }
}
