# wonder-bench

Repeatable benchmark harness for Wonder Dev 0.8.1. It measures cold engine
indexing, code-index setup, repeated symbol-usage queries, per-file incremental
updates, full `UsageIndex` rebuilds, service-level usage queries and Git change
intelligence on synthetic fixtures and on a real repository.

The harness is a normal workspace crate (`cargo build --release -p wonder-bench`)
and produces a JSON report with schema `wonder-dev-bench-v1`.

## Commands

```sh
cd wonder-dev

# Synthetic 2 000-file fixture
cargo run --release -p wonder-bench -- synthetic --files 2000 \
    --workdir /tmp/opencode/wonder-bench --out /tmp/opencode/bench-2k.json

# Synthetic 10 000-file fixture
cargo run --release -p wonder-bench -- synthetic --files 10000 \
    --workdir /tmp/opencode/wonder-bench --out /tmp/opencode/bench-10k.json

# Existing repository or directory (read-only; nothing is written inside the root)
cargo run --release -p wonder-bench -- real \
    --root /mnt/Data/Projects/wonder-dev-suite/wonder-ide \
    --workdir /tmp/opencode/wonder-bench --out /tmp/opencode/bench-real.json
```

`wonder-bench --help` lists all options:

| Option | Default | Meaning |
|--------|---------|---------|
| `--files <n>` | 2000 | Synthetic fixture size (minimum 10) |
| `--root <path>` | — | Root for `real` mode (required) |
| `--workdir <dir>` | `<temp>/wonder-bench` | Scratch/work directory |
| `--out <file>` | — | Write JSON report to this file (also printed to stdout) |
| `--initial-repeats <n>` | 3 | Cold engine initial-indexing repeats |
| `--query-rounds <n>` | 5 | Rounds over the distinct usage-query set |
| `--query-limit <n>` | 200 | Maximum distinct usage queries |
| `--incremental-count <n>` | 20 | Single-file incremental updates to time |
| `--rebuild-repeats <n>` | 3 | Full `UsageIndex` rebuilds to time |
| `--service-query-rounds <n>` | 3 | Rounds of service-level `code_usages` |
| `--git-repeats <n>` | 5 | Repeats for each Git metric |
| `--cleanup` | off | Remove generated synthetic fixture after the run |

## Fixture models

- **`synthetic`**: deterministic TypeScript files arranged in directories of
  100 files (`n / 100` directories), with roughly three import edges per file
  (a chain plus deterministic cross-file edges and periodic named/star
  re-exports). The fixture is initialised as a fresh local Git repository, all
  files are committed, and five tracked files are modified before measurement so
  Git status, changed symbols and change impact have real work to do. Fixture
  files and the Git repository are created *outside* all timed sections.
- **`real`**: an existing repository/directory scanned read-only using the
  engine's own ignore rules. Nothing is created or modified inside the root.
  The real-repository report used in this milestone is the `wonder-ide`
  checkout as-is; its pre-existing uncommitted template deletions/untracked
  extension files are reflected honestly in the Git metrics (see below).

All engine runs redirect graph caches to an isolated temporary `XDG_CACHE_HOME`
so cold initial indexing does not reuse a user cache and repeated runs do not
pollute the user's cache.

## Measured sections

- **Engine cold initial indexing**: full `Engine` attach/initial scan and graph
  construction, three fresh runs; reports median/p95/min/max and per-run graph
  node/edge counts.
- **Code index initial build (parse + incremental upsert)**: parse all supported
  source files and build `UsageIndex`, three repeats. Combined with the
  `wonder-code` diagnostics counter, this also proves that the initial build
  performs one full usage rebuild and per-file incremental updates for the
  remaining files.
- **Repeated usage queries**: 200 deterministic, evenly spaced exported-symbol
  `find_usages` queries per round across 5 rounds (1 000 samples for synthetic
  fixtures; 28 distinct queries × 5 rounds = 140 samples for the real fixture),
  reporting per-call timing and misses.
- **Incremental file update (parse + upsert)**: 20 single-file modifications
  applied one at a time to an already-initialised index, timing parse plus
  per-file `UsageIndex` update. Diagnostic snapshots before/after confirm that
  `incremental_usage_updates` increases by 20 while `full_usage_rebuilds`
  remains 1.
- **Full `UsageIndex` rebuild**: three explicit `rebuild_usage_index()` calls,
  timing the fallback path. `full_usage_rebuilds` increments from 1 to 4.
- **Service usage queries**: service-level `WonderService::code_usages` over
  50 distinct symbols × 3 rounds (150 samples; 28 × 3 = 84 for real).
- **Git intelligence**: status, changed-symbol extraction, change impact
  (dependents and dependencies) and dependencies traversal, five repeats each,
  plus changed-file/changed-symbol counts.

## JSON report (`wonder-dev-bench-v1`)

Top-level keys:

- `schema`: `"wonder-dev-bench-v1"`
- `generatedAtUnixSeconds`
- `commandLine`: exact argv used
- `environment`: OS, kernel, CPU model, logical cores, total memory, `rustc`
  version, `git` version, build profile
- `fixture`: kind, root, description, generated file count / changed count for
  synthetic fixtures
- `engine`: `initialIndexingCold`, `initialRuns` (with idle state, graph nodes,
  graph edges)
- `code`: file/byte/symbol/query counts, `usageInitialBuildFullAndIncremental`,
  `repeatedUsageQueryPerCall`, `incrementalFileUpdateParseAndUpsert`,
  `fullUsageIndexRebuild`, diagnostics snapshots, edge/unresolved counts
- `serviceUsageQueries`: distinct query count, rounds, errors, per-call timing
- `git`: availability/version, repo root/branch/HEAD, changed files, timings for
  `status`, `changedSymbols`, `changeImpactDependents`,
  `changeImpactDependencies`, and result counts

Every timing object contains `samples`, `medianMs`, `p95Ms`, `minMs`, `maxMs`
and raw `valuesMs`.

## Environment used for the 0.8.1 measurements

| Field | Value |
|-------|-------|
| OS | Ubuntu 26.04.1 LTS |
| Kernel | 7.0.0-48-generic |
| CPU | AMD Ryzen 5 3500U with Radeon Vega Mobile Gfx |
| Logical cores | 8 |
| RAM | 13,418,824 KiB |
| Rust | rustc 1.100.1 (20ddd0171 2026-11-25) |
| Git | 2.53.0 |
| Profile | release (`cargo build --release -p wonder-bench`) |

## Results (actual 0.8.1 run, medians)

### Fixtures

| Fixture | Analysed source files | Source bytes | Symbols | Resolved code edges | Unresolved local imports | Graph nodes / edges |
|---------|----------------------:|-------------:|--------:|--------------------:|-------------------------:|--------------------:|
| Synthetic 2 000 | 2 000 | 904 497 | 6 005 | 5 999 | 0 | 2 022 / 2 021 |
| Synthetic 10 000 | 10 000 | 4 655 206 | 30 005 | 29 999 | 0 | 10 102 / 10 101 |
| Real (`wonder-ide`) | 41 | 406 474 | 213 | 35 | 10 | 189 / 188 |

### Timings (ms unless noted)

| Metric | Synthetic 2k | Synthetic 10k | Real `wonder-ide` |
|--------|-------------:|--------------:|------------------:|
| Engine cold initial indexing | 823.22 | 14 588.98 | 252.79 |
| Code initial build (parse + upsert) | 901.67 | 20 222.87 | 219.19 |
| Repeated usage query (per call) | 0.3486 | 5.2144 | 0.003365 |
| Incremental file update (parse + upsert) | 0.3229 | 0.4716 | 1.8093 |
| Full `UsageIndex` rebuild | 40.01 | 324.32 | 2.0622 |
| Service usage query (per call) | 0.5308 | 5.2725 | 0.003565 |
| Git status | 13.00 | 33.99 | 10.46 |
| Git changed symbols | 27.10 | 149.44 | 11.11 |
| Git change impact (dependents) | 26.82 | 145.37 | 10.85 |
| Git change impact (dependencies) | 27.57 | 127.56 | 11.01 |

Query sample counts/misses: 1 000 samples with 0 misses for 2k/10k (200 distinct
× 5 rounds) and 140 samples with 0 misses for real (28 distinct × 5 rounds).
Service query samples: 150 (2k/10k) and 84 (real), 0 errors.

Incremental counters: initial build `fullUsageRebuilds=1` with
`incrementalUsageUpdates=1999` (2k), `9999` (10k), `40` (real). After 20
single-file updates: `fullUsageRebuilds=1` and updates `2019` / `10019` / `60`.
After three full rebuilds: `fullUsageRebuilds=4`, incremental count unchanged.

Git result counts: synthetic fixtures had 5 changed files, 5 changed-symbol
entries, 20 defined symbols across 32 referenced files; dependents impact
66 files/74 symbols, dependencies 60 files/74 symbols. The real `wonder-ide`
checkout had 80 pre-existing working-tree changes (mostly deleted template files
and an untracked extension directory), 79 changed-symbol entries but 0 defined
symbols because those deletions have no current definitions; the repo was not
modified to make this number look better. Its dependents impact covered 79
files/0 symbols, dependencies 81 files/0 symbols.

No historical before/after comparison is claimed in this table: 0.8.1 measured
the harness on the current build only. (The older 0.6.0 timing table in
`wonder-ide/docs/wonder-dev.md` is historical and was measured with different
methodology.)

## Interpretation and limitations

- These are wall-clock timings on one laptop-class machine with background OS
  activity; medians are more stable than individual runs, and raw samples are
  included in each JSON report.
- The synthetic fixtures model simple TypeScript modules and imports, not
  real-world type systems, dynamic imports, language servers or huge generated
  files.
- The real fixture is a repository checkout as-is, including its pre-existing
  working-tree changes; it is not a clean checkout.
- Benchmark results depend on filesystem cache state; engine runs use an
  isolated temporary `XDG_CACHE_HOME` to keep cold indexing repeatable.
- No network access, external services or package installation are required.
