/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
/**
 * Wire contract between the Wonder Dev IDE integration (Theia backend/frontend) and the
 * headless Rust engine daemon (`wonder-daemon`).
 *
 * The DTO shapes mirror the serde definitions in `wonder-service` / `wonder-daemon`
 * (camelCase JSON, node IDs as decimal strings, freshness as snake_case).
 */
export declare const WONDER_RPC_PATH = "/services/wonder-engine";
export declare const WONDER_PROTOCOL_VERSION = 1;
export declare const WONDER_PRODUCT_NAME = "Wonder Dev";
export declare const WONDER_APP_VERSION = "0.3.1";
export declare const WONDER_UPDATE_MANIFEST_URL = "https://github.com/Haider328462/wonder-dev/releases/latest/download/latest.json";
export declare const WONDER_RELEASES_URL = "https://github.com/Haider328462/wonder-dev/releases/latest";
/** Stable application error codes used by the daemon (see `wonder-rpc`). */
export declare const WonderErrorCodes: {
    readonly PARSE_ERROR: -32700;
    readonly INVALID_REQUEST: -32600;
    readonly METHOD_NOT_FOUND: -32601;
    readonly INVALID_PARAMS: -32602;
    readonly INTERNAL_ERROR: -32603;
    readonly NOT_INITIALIZED: -32001;
    readonly WORKSPACE_INVALID: -32002;
    readonly PATH_INVALID: -32003;
    readonly NODE_NOT_FOUND: -32004;
    readonly EXCLUDED_FROM_MAP: -32005;
    readonly FILE_NOT_FOUND: -32006;
    readonly NOT_A_REGULAR_FILE: -32007;
    readonly TOO_LARGE: -32008;
    readonly ENGINE_UNAVAILABLE: -32009;
    readonly PROTOCOL_VERSION_MISMATCH: -32010;
    readonly ENGINE_PANIC: -32011;
    readonly UNSUPPORTED_OPERATION: -32012;
    readonly REQUEST_TIMEOUT: -32099;
};
export declare function errorCodeName(code: number): string;
/** Transport-neutral error used across the backend seam and in the frontend. */
export declare class WonderError extends Error {
    readonly code: number;
    readonly errorName: string;
    readonly data?: unknown;
    /** True when the failure indicates the daemon transport is no longer usable. */
    readonly transport: boolean;
    constructor(code: number, name: string, message: string, data?: unknown, transport?: boolean);
    toString(): string;
}
export interface WonderErrorPayload {
    code: number;
    name: string;
    message: string;
    data?: unknown;
}
export type WonderResult<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: WonderErrorPayload;
};
export declare function toErrorPayload(error: unknown): WonderErrorPayload;
export declare function fromErrorPayload(payload: WonderErrorPayload): WonderError;
export type NodeKind = 'workspace' | 'directory' | 'file' | 'symlink' | 'virtual';
export type Freshness = 'indexing' | 'up_to_date' | 'updating' | 'reconciliation_required' | 'watcher_degraded' | 'error';
export interface NodeDto {
    id: string;
    kind: NodeKind;
    relPath: string;
    name: string;
    parent: string | null;
    ext: string | null;
    size: number;
    modified: number | null;
    lastSeenGen: number;
    metadataVersion: number;
    seed: number;
}
export interface EdgeDto {
    from: string;
    to: string;
    kind: string;
}
export interface GraphViewDto {
    ipcVersion: number;
    generation: number;
    focus: string;
    nodes: NodeDto[];
    edges: EdgeDto[];
    childCounts: Record<string, number>;
    truncated: boolean;
}
export interface ChildDto {
    id: string;
    name: string;
    rel: string;
    kind: NodeKind;
    children: number;
    size: number;
}
export interface TreeDto {
    path: string;
    children: ChildDto[];
}
export interface SearchHitDto {
    id: string;
    name: string;
    rel: string;
    kind: NodeKind;
}
export interface SearchDto {
    hits: SearchHitDto[];
}
export interface DecisionDto {
    included: boolean;
    layer: string;
    detail: string;
}
export interface NodeResultDto {
    node: NodeDto;
    childCount: number;
    decision: DecisionDto;
}
export interface ExplainDto {
    path: string;
    decision: DecisionDto;
}
export interface PreviewDto {
    path: string;
    size: number;
    truncated: boolean;
    binary?: boolean;
    text?: string;
}
export interface ChangeSetDto {
    generation: number;
    atMs: number;
    added: string[];
    removed: string[];
    renamed: [string, string][];
}
export interface ChangesDto {
    changes: ChangeSetDto[];
}
export interface DiagnosticDto {
    atMs: number;
    level: string;
    message: string;
}
export interface DiagnosticsDto {
    diagnostics: DiagnosticDto[];
    watcherError: string | null;
    engineError: string | null;
    freshness: Freshness;
}
export interface ExclusionsDto {
    builtinRev: number;
    hard: string[];
    soft: string[];
    mapignore: boolean;
    gitignore: boolean;
    respectGitignore: boolean;
    excludedSeen: number;
}
export interface ExportFileDto {
    name: string;
    bytes: number;
    nodes: number;
}
export interface ExportPreviewDto {
    files: ExportFileDto[];
    writesIntoProject: boolean;
    note: string;
}
export interface ExportNodeDto {
    path: string;
    kind: NodeKind;
    size: number;
    modified: number | null;
}
export interface ExportSnapshotDto {
    format: string;
    schema: number;
    exportedAtMs: number;
    rootName: string;
    generation: number;
    nodes: ExportNodeDto[];
}
export interface RescanDto {
    accepted: boolean;
}
export type ImportKind = 'import' | 'export-from' | 'require' | 'dynamic-import' | 'use' | 'mod';
export interface ImportBindingDto {
    /** Name visible from this file (alias for imports, exported name for export-from). */
    local: string;
    /** `named` | `default` | `namespace` */
    kind: string;
    /** Name in the source module (`undefined` for default/namespace). */
    imported?: string;
}
export interface ImportSpecDto {
    /** Raw module specifier as written (`./foo`, `crate::bar`, `react`). */
    spec: string;
    kind: ImportKind | string;
    /** Local names bound by this import (best effort, may be empty). */
    names: string[];
    /** Precise local↔source bindings for symbol resolution. */
    bindings?: ImportBindingDto[];
    /** 1-based line of the statement. */
    line: number;
    /** Resolved workspace-relative path, or absent for external/unresolved. */
    resolved?: string;
}
export interface ExportItemDto {
    name: string;
    /** `named` | `default` | `star` | `declaration` */
    kind: string;
    /** For `export { a as b }`: local name `a` behind exported `b`. */
    local?: string;
    line: number;
}
export interface SymbolItemDto {
    name: string;
    kind: string;
    line: number;
    endLine?: number;
    exported: boolean;
}
export interface RefItemDto {
    name: string;
    line: number;
    /** `call` | `member` | `member-call` | `plain` | `type` | `path` */
    kind: string;
    /** Object identifier for member refs (`u` in `u.api()`). */
    via?: string;
}
export interface CodeInfoDto {
    imports: ImportSpecDto[];
    exports: ExportItemDto[];
    symbols: SymbolItemDto[];
    /** Workspace-relative paths of files that import this file. */
    dependents: string[];
}
export interface CodeEdgeDto {
    from: string;
    to: string;
}
export interface CodeEdgesDto {
    edges: CodeEdgeDto[];
    truncated: boolean;
}
export interface CodeStatsDto {
    analysedFiles: number;
    unresolvedLocalImports: number;
    totalEdges: number;
}
export type ImpactDirection = 'dependents' | 'dependencies';
export interface FileImpactItemDto {
    /** Workspace-relative path of the affected file. */
    file: string;
    /** BFS depth: 1 = directly connected to the root file. */
    depth: number;
    /** File containing the import statement that forms this hop's edge. */
    edgeFile: string;
    /** Raw specifier of that import (`./foo`, `crate::bar`). */
    viaSpec: string;
    /** Import kind (`import` | `export-from` | `use` | `mod` | ...). */
    viaKind: string;
    /** 1-based line of the import statement inside `edgeFile`. */
    viaLine: number;
    /** Human-readable chain from the root to this file, one entry per hop. */
    path: string[];
}
export interface FileImpactDto {
    root: string;
    /** `dependents` = files that (transitively) import `root`; `dependencies` = files `root` imports. */
    direction: ImpactDirection;
    items: FileImpactItemDto[];
    /** Total reachable files before the result cap. */
    total: number;
    /** True when the result list hit the per-query cap. */
    truncated: boolean;
    /** Deepest BFS level actually explored. */
    maxDepthReached: number;
}
export interface SymbolImpactItemDto {
    file: string;
    /** Usage site: the referenced name as written. Dependency hop: the resolved target symbol name. */
    name: string;
    /** Usage site line, or the definition line for dependency hops. */
    line: number;
    /** Reference kind (`call` | `member` | ...) or `depends-on`. */
    kind: string;
    via: UsageVia;
    /** True for name-level guesses (namespace/star/glob), never for binding-resolved matches. */
    estimated: boolean;
    /** BFS depth: 1 = directly connected to the queried symbol. */
    depth: number;
    /** For usage hops: the top-level symbol enclosing the reference — the symbol actually affected. */
    affectedSymbol: string | null;
    affectedKind: string | null;
    affectedLine: number;
    /** Human-readable chain of `file::symbol` hops from the query root. */
    path: string[];
}
export interface SymbolImpactDto {
    root: string;
    name: string;
    /** `dependents` = usages of the symbol; `dependencies` = symbols the definition references. */
    direction: ImpactDirection;
    items: SymbolImpactItemDto[];
    total: number;
    truncated: boolean;
    /** Symbols expanded during traversal (bounded by MAX_IMPACT_EXPANSIONS). */
    expansions: number;
}
export type GitChangeType = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type-change' | 'unmerged' | 'unknown';
export interface GitChangeDto {
    path: string;
    oldPath: string | null;
    changeType: GitChangeType;
    staged: boolean;
    unstaged: boolean;
    untracked: boolean;
    conflicted: boolean;
    ignored: boolean;
}
export interface GitStatusDto {
    repoRoot: string;
    workspaceRel: string;
    branch: string | null;
    detachedHead: boolean;
    headCommit: string | null;
    dirty: boolean;
    changes: GitChangeDto[];
    stagedCount: number;
    untrackedCount: number;
    conflictedCount: number;
}
export interface GitCommitDto {
    id: string;
    shortId: string;
    subject: string;
    message: string;
    authorName: string;
    authorEmail: string;
    committerName: string;
    committerEmail: string;
    timestamp: number;
    parents: string[];
    fileCount: number;
}
export interface HistoryEntryDto {
    commit: GitCommitDto;
    files: GitChangeDto[];
}
export interface GitCompareDto {
    base: string;
    target: string;
    changes: GitChangeDto[];
    truncated: boolean;
}
export interface GitReferencedSymbolDto {
    symbol: string;
    referencingFiles: string[];
}
export interface GitChangedSymbolDto {
    file: string;
    changeType: string;
    staged: boolean;
    unstaged: boolean;
    untracked: boolean;
    defined: string[];
    referencedBy: GitReferencedSymbolDto[];
    exportsChanged: boolean;
    importsChanged: boolean;
    note: string | null;
}
export interface GitChangedSymbolsDto {
    repoRoot: string;
    branch: string | null;
    headCommit: string | null;
    changedSymbols: GitChangedSymbolDto[];
    total: number;
    truncated: boolean;
}
export interface GitAffectedFileDto {
    file: string;
    depth: number;
    changeType: string;
    via: string;
    viaSpec: string;
    viaLine: number;
    path: string[];
    estimated: boolean;
}
export interface GitAffectedSymbolDto {
    file: string;
    line: number;
    symbol: string;
    changeFile: string;
    via: string;
    estimated: boolean;
    affectedSymbol: string;
}
export interface GitChangeImpactDto {
    repoRoot: string;
    branch: string | null;
    headCommit: string | null;
    direction: string;
    affectedFiles: GitAffectedFileDto[];
    affectedSymbols: GitAffectedSymbolDto[];
    totalFiles: number;
    totalSymbols: number;
    truncatedFiles: boolean;
}
export interface GitAvailabilityDto {
    available: boolean;
    reason: string | null;
    version: string | null;
}
export interface AccountDto {
    id: string;
    name: string;
    gitName: string;
    gitEmail: string;
    githubUsername: string | null;
    isDefault: boolean;
    createdAt: number;
}
export interface AccountCreateRequest {
    name: string;
    gitName: string;
    gitEmail: string;
    githubUsername?: string | null;
    isDefault?: boolean;
}
export interface AccountSwitchRequest {
    accountId: string;
    applyGitLocal?: boolean;
    applyGitGlobal?: boolean;
    /** Run `gh auth switch` so pushes and `gh pr` follow this GitHub account (on by default). */
    applyGithubLogin?: boolean;
    /** Write a repo-local credential helper so this project always pushes as the account. */
    applyRepoCredentials?: boolean;
    workspaceRoot?: string | null;
}
export interface AccountSwitchResult {
    accountId: string;
    name: string;
    gitWrittenLocal: boolean;
    gitWrittenGlobal: boolean;
    repoCredentialsWritten: boolean;
    githubLoginSwitched: boolean;
    githubActiveAccount: string | null;
    githubNeedsSignin: string | null;
    warnings: string[];
}
export type AccountListResult = AccountDto[];
export interface AccountDeleteRequest {
    accountId: string;
}
export interface AccountSetDefaultRequest {
    accountId: string;
}
export type AccountCurrentResult = AccountDto | null;
/** Snapshot of the identity configuration for a workspace. */
export interface AccountRepoStatus {
    workspaceRoot: string;
    commitName: string | null;
    commitEmail: string | null;
    ghAvailable: boolean;
    ghActiveAccount: string | null;
    ghSignedInAccounts: string[];
    /** Account this repo pushes as from repo-local settings; null when it inherits gh. */
    repoPushAccount: string | null;
    /** Effective push account: repoPushAccount when set, else the active gh account. */
    pushAccount: string | null;
    /** GitHub username of the stored account whose email matches the commit email. */
    expectedAccount: string | null;
    /** True when commits are made as one GitHub account but pushes authenticate as another. */
    mismatch: boolean;
    warnings: string[];
}
export type UsageVia = 'sameFile' | 'import' | 'reexport' | 'namespace' | 'star' | 'glob';
export interface SymbolUsageDto {
    file: string;
    line: number;
    name: string;
    /** `call` | `member` | `member-call` | `plain` | `type` | `path` */
    kind: string;
    via: UsageVia;
    /** True for name-level guesses (namespace/star), not binding-resolved. */
    estimated: boolean;
}
export interface CodeUsagesDto {
    path: string;
    name: string;
    usages: SymbolUsageDto[];
    total: number;
    truncated: boolean;
}
export type SemanticQueryKind = 'definition' | 'references' | 'hover' | 'calls';
export type SemanticResolutionStatus = 'resolved' | 'ambiguous' | 'unresolved' | 'unavailable';
export type SemanticConfidence = 'confirmed' | 'estimated';
export interface SemanticLocationDto {
    /** Workspace-relative path. */
    path: string;
    /** 1-based line. */
    line: number;
    /** 0-based UTF-16 column when known. */
    character?: number | null;
    name?: string | null;
    /** `lsp-typescript` | `lsp-rust-analyzer` | `tree-sitter` | `none`. */
    backend: string;
}
export interface SemanticAnswerDto {
    backend: string;
    status: SemanticResolutionStatus;
    confidence: SemanticConfidence;
    targets: SemanticLocationDto[];
    /** Hover text / type signature / server detail. */
    detail?: string | null;
    truncated: boolean;
}
export interface SemanticBackendStateDto {
    /** `typescript` | `rust`. */
    language: string;
    command?: string | null;
    /** `idle` | `starting` | `ready` | `error` | `restarting`. */
    state: string;
    detail?: string | null;
}
export interface SemanticStatusDto {
    backends: SemanticBackendStateDto[];
    anyReady: boolean;
    fallback: string;
}
export interface ResolutionDiagnosticsDto {
    /** Active resolution features: tsconfig-paths | package-exports | cargo-workspace. */
    features: string[];
    /** Specifiers resolved via tsconfig `paths`. */
    tsconfigPaths: number;
    /** Specifiers resolved via `package.json` `exports`. */
    packageExports: number;
    /** Specifiers resolved via `Cargo.toml` workspace members. */
    cargoWorkspace: number;
    /** Local specifiers unresolved after project-aware resolution. */
    unresolvedLocal: number;
}
export interface StatusDto {
    ipcVersion: number;
    rootName: string;
    /**
     * Canonical workspace root (realpath) as known to the backend. Populated on RPC responses
     * that return a StatusDto; absent inside engine-originated payloads. Lets the frontend match
     * notifications to sessions even when the workspace path contains symlinks.
     */
    root?: string;
    freshness: Freshness;
    generation: number;
    nodes: number;
    edges: number;
    excludedSeen: number;
    watchedDirs: number;
    watcherError: string | null;
    engineError?: string | null;
    lastReconcileMs: number;
    restoredFromCache: boolean;
    busy: boolean;
}
export interface InitOptions {
    respectGitignore?: boolean;
}
export interface InitResult {
    protocolVersion: number;
    engineVersion: string;
    platform: string;
    capabilities: string[];
    initialStatus: StatusDto;
}
export type DaemonState = 'starting' | 'ready' | 'restarting' | 'failed' | 'fatal' | 'stopped';
export interface GraphChangedNotification {
    root: string;
    generation: number;
    atMs: number;
    reset: boolean;
    addedCount: number;
    removedCount: number;
    renamedCount: number;
    paths?: {
        added: string[];
        removed: string[];
        renamed: [string, string][];
    };
}
export interface StatusChangedNotification {
    root: string;
    status: StatusDto;
}
export interface DiagnosticsAddedNotification {
    root: string;
    items: DiagnosticDto[];
}
export interface EngineLogEntry {
    atMs: number;
    level: string;
    message: string;
}
export interface EngineLogNotification extends EngineLogEntry {
    root: string;
}
export interface EngineStateNotification {
    root: string;
    state: DaemonState;
    message?: string;
    restarts: number;
}
export interface UpdateAssetDto {
    /** Direct download URL for the platform asset (AppImage on Linux). */
    url: string;
    /** Lowercase hex SHA-256 of the asset; required before an install is started. */
    sha256?: string;
    size?: number;
}
export interface UpdateManifestDto {
    version: string;
    releaseNotes?: string;
    releaseUrl?: string;
    publishedAt?: string;
    /** Keyed by platform tag, e.g. `linux-x64`. */
    assets?: Record<string, UpdateAssetDto>;
}
export interface UpdateCheckResult {
    currentVersion: string;
    latestVersion: string | null;
    updateAvailable: boolean;
    /** True when this build can download and swap itself (installed AppImage or unpacked app). */
    canInstall: boolean;
    releaseUrl?: string;
    releaseNotes?: string;
    publishedAt?: string;
    checkedAt: number;
    error?: string;
}
export type UpdatePhase = 'checking' | 'downloading' | 'verifying' | 'extracting' | 'installing' | 'restarting' | 'done' | 'error';
export interface UpdateProgressNotification {
    phase: UpdatePhase;
    message: string;
    version?: string;
    percent?: number;
}
export interface UpdateInstallResult {
    version: string;
    restarting: boolean;
    message: string;
}
export type SigConfidence = 'unknown' | 'historical' | 'inferred' | 'observed' | 'verified';
export type SigNodeKind = 'file' | 'symbol' | 'feature' | 'endpoint' | 'dataStore' | 'service' | 'event' | 'custom';
export type SigEdgeKind = 'contains' | 'imports' | 'reexports' | 'exports' | 'calls' | 'references' | 'dependsOn' | 'tests' | 'implements' | 'extends' | 'usesData' | 'triggers' | 'runtimeCalls' | 'observedWith' | 'declared' | 'related';
export type SigEdgeLayer = 'structural' | 'usage' | 'semantic' | 'runtime' | 'manual';
export interface SigEvidenceDto {
    source: string;
    detail: string;
    atMs?: number;
}
export interface SigNodeDto {
    id: string;
    kind: SigNodeKind;
    name: string;
    relPath?: string;
    symbolKind?: string;
    line?: number;
    endLine?: number;
    exported: boolean;
    isTest: boolean;
    confidence: SigConfidence;
    provenance: string;
    firstSeenGen: number;
    lastSeenGen: number;
    meta?: unknown;
}
export interface SigEdgeDto {
    from: string;
    to: string;
    kind: SigEdgeKind;
    layer: SigEdgeLayer;
    confidence: SigConfidence;
    score: number;
    provenance: string;
    evidence: SigEvidenceDto[];
    via?: string;
    observedCount: number;
    firstMs?: number;
    lastMs?: number;
    firstSeenGen: number;
    lastSeenGen: number;
}
export interface SigStatsDto {
    nodes: number;
    edges: number;
    files: number;
    symbols: number;
    features: number;
    services: number;
    events: number;
    endpoints: number;
    dataStores: number;
    tests: number;
    unresolvedImports: number;
    runtimeEdges: number;
    generation: number;
    fsGeneration: number;
    truncatedEdges: boolean;
}
export interface SigOverviewDto {
    rootName: string;
    revision: number;
    fsGeneration: number;
    graphGeneration: number;
    freshness: Freshness;
    stats: SigStatsDto;
    stale: boolean;
    limitations: string[];
}
export interface SigTraversalItemDto {
    nodeId: string;
    kind: SigNodeKind;
    name: string;
    relPath?: string;
    depth: number;
    score: number;
    path: string[];
    edgeKinds: SigEdgeKind[];
}
export interface SigTraversalResultDto {
    direction: string;
    seeds: string[];
    items: SigTraversalItemDto[];
    total: number;
    truncated: boolean;
    expansions: number;
    maxDepthReached: number;
    revision: number;
    limitations: string[];
}
export interface SigImpactItemDto {
    nodeId: string;
    kind: SigNodeKind;
    name: string;
    relPath?: string;
    symbolKind?: string;
    isTest: boolean;
    depth: number;
    score: number;
    minConfidence: SigConfidence;
    path: string[];
    edgeKinds: SigEdgeKind[];
}
export interface SigRiskDto {
    score: number;
    level: 'low' | 'medium' | 'high';
    factors: string[];
}
export interface SigImpactReportDto {
    seeds: string[];
    direction: string;
    items: SigImpactItemDto[];
    affectedFiles: string[];
    affectedSymbols: string[];
    relatedTests: SigImpactItemDto[];
    untestedFiles: string[];
    risk: SigRiskDto;
    total: number;
    truncated: boolean;
    revision: number;
    fsGeneration: number;
    limitations: string[];
}
export interface SigContextResultDto {
    center: string;
    hops: number;
    nodes: SigNodeDto[];
    edges: SigEdgeDto[];
    truncated: boolean;
    revision: number;
    limitations: string[];
}
export interface SigPathResultDto {
    from: string;
    to: string;
    steps: string[];
    found: boolean;
    depth: number;
    revision: number;
}
export interface SigEvidenceReportDto {
    subject: string;
    node?: SigNodeDto;
    edges: SigEdgeDto[];
    revision: number;
}
/**
 * Methods the backend invokes on the frontend target (through the RPC proxy). Names start
 * with `on` so Theia's `RpcProxyFactory` treats them as notifications.
 */
export interface WonderFrontendClient {
    onGraphChanged(event: GraphChangedNotification): void;
    onStatusChanged(event: StatusChangedNotification): void;
    onDiagnosticsAdded(event: DiagnosticsAddedNotification): void;
    onEngineLog(event: EngineLogNotification): void;
    onEngineState(event: EngineStateNotification): void;
    onUpdateProgress(event: UpdateProgressNotification): void;
}
/**
 * Theia RPC service exposed by the backend. Every method takes the workspace root as its
 * first argument and returns a `WonderResult` so engine errors cross the RPC boundary with
 * their stable code and name intact.
 */
export interface WonderRpcServer {
    attach(root: string, options: InitOptions): Promise<WonderResult<StatusDto>>;
    detach(root: string): Promise<void>;
    getStatus(root: string): Promise<WonderResult<StatusDto>>;
    graphView(root: string, focus: string, depth: number, hidden: boolean): Promise<WonderResult<GraphViewDto>>;
    treeList(root: string, path: string): Promise<WonderResult<TreeDto>>;
    search(root: string, query: string): Promise<WonderResult<SearchDto>>;
    nodeGet(root: string, path: string): Promise<WonderResult<NodeResultDto>>;
    ignoreExplain(root: string, path: string): Promise<WonderResult<ExplainDto>>;
    filePreview(root: string, path: string): Promise<WonderResult<PreviewDto>>;
    changesList(root: string, limit: number): Promise<WonderResult<ChangesDto>>;
    diagnosticsList(root: string, limit: number): Promise<WonderResult<DiagnosticsDto>>;
    exclusionsGet(root: string): Promise<WonderResult<ExclusionsDto>>;
    exportPreview(root: string): Promise<WonderResult<ExportPreviewDto>>;
    exportSnapshot(root: string): Promise<WonderResult<ExportSnapshotDto>>;
    rescan(root: string): Promise<WonderResult<RescanDto>>;
    codeInfo(root: string, path: string): Promise<WonderResult<CodeInfoDto>>;
    codeUsages(root: string, path: string, name: string): Promise<WonderResult<CodeUsagesDto>>;
    codeEdges(root: string): Promise<WonderResult<CodeEdgesDto>>;
    codeStats(root: string): Promise<WonderResult<CodeStatsDto>>;
    codeFileImpact(root: string, path: string, direction: string, depth: number, limit: number): Promise<WonderResult<FileImpactDto>>;
    codeSymbolImpact(root: string, path: string, name: string, direction: string, depth: number, limit: number): Promise<WonderResult<SymbolImpactDto>>;
    restartEngine(root: string): Promise<WonderResult<StatusDto>>;
    getEngineLogs(root: string): Promise<WonderResult<EngineLogEntry[]>>;
    gitAvailability(root: string): Promise<WonderResult<GitAvailabilityDto>>;
    gitStatus(root: string, includeUntracked: boolean, limit: number): Promise<WonderResult<GitStatusDto>>;
    gitHistory(root: string, limit: number, maxFilesPerCommit: number, pathFilter: string | null): Promise<WonderResult<HistoryEntryDto[]>>;
    gitCompare(root: string, base: string, target: string, limit: number): Promise<WonderResult<GitCompareDto>>;
    gitChangedSymbols(root: string, includeUntracked: boolean, limit: number): Promise<WonderResult<GitChangedSymbolsDto>>;
    gitChangeImpact(root: string, direction: string, depth: number, limit: number, includeUntracked: boolean): Promise<WonderResult<GitChangeImpactDto>>;
    accountsList(root: string): Promise<WonderResult<AccountListResult>>;
    accountsCurrent(root: string): Promise<WonderResult<AccountCurrentResult>>;
    accountsCreate(root: string, request: AccountCreateRequest): Promise<WonderResult<AccountDto>>;
    accountsDelete(root: string, request: AccountDeleteRequest): Promise<WonderResult<{
        ok: boolean;
    }>>;
    accountsSetDefault(root: string, request: AccountSetDefaultRequest): Promise<WonderResult<{
        ok: boolean;
    }>>;
    accountsSwitch(root: string, request: AccountSwitchRequest): Promise<WonderResult<AccountSwitchResult>>;
    accountsStatus(root: string): Promise<WonderResult<AccountRepoStatus>>;
    semanticStatus(root: string): Promise<WonderResult<SemanticStatusDto>>;
    semanticQuery(root: string, kind: SemanticQueryKind, path: string, line: number, name?: string): Promise<WonderResult<SemanticAnswerDto>>;
    resolutionDiagnostics(root: string): Promise<WonderResult<ResolutionDiagnosticsDto>>;
    sigOverview(root: string): Promise<WonderResult<SigOverviewDto>>;
    sigFind(root: string, query: string, kind?: string, limit?: number): Promise<WonderResult<SigNodeDto[]>>;
    sigNode(root: string, reference: string): Promise<WonderResult<SigNodeDto>>;
    sigContext(root: string, reference: string, hops?: number): Promise<WonderResult<SigContextResultDto>>;
    sigDependencies(root: string, reference: string, depth?: number, limit?: number, includeLowConfidence?: boolean): Promise<WonderResult<SigTraversalResultDto>>;
    sigReferences(root: string, reference: string, depth?: number, limit?: number, includeLowConfidence?: boolean): Promise<WonderResult<SigTraversalResultDto>>;
    sigImpact(root: string, reference: string, direction?: string, depth?: number, limit?: number): Promise<WonderResult<SigImpactReportDto>>;
    sigTrace(root: string, from: string, to: string, depth?: number): Promise<WonderResult<SigPathResultDto>>;
    sigFeature(root: string, reference: string, hops?: number): Promise<WonderResult<SigContextResultDto>>;
    sigTests(root: string, reference: string, depth?: number, limit?: number): Promise<WonderResult<SigTraversalResultDto>>;
    sigChanges(root: string, sinceGeneration?: number, limit?: number): Promise<WonderResult<unknown>>;
    sigVerify(root: string, commands?: unknown[]): Promise<WonderResult<unknown>>;
    sigUpdate(root: string): Promise<WonderResult<RescanDto>>;
    sigEvidence(root: string, reference: string): Promise<WonderResult<SigEvidenceReportDto>>;
    sigRuntimeRecord(root: string, events: unknown[]): Promise<WonderResult<unknown>>;
    sigDeclareNode(root: string, request: unknown): Promise<WonderResult<string>>;
    sigDeclareEdge(root: string, request: unknown): Promise<WonderResult<boolean>>;
    sigExport(root: string): Promise<WonderResult<unknown>>;
    sigCoverage(root: string): Promise<WonderResult<unknown>>;
    sigHistory(root: string, limit?: number): Promise<WonderResult<unknown>>;
    sigRuntimeDivergence(root: string): Promise<WonderResult<unknown>>;
    updateCheck(): Promise<WonderResult<UpdateCheckResult>>;
    updateInstall(version: string): Promise<WonderResult<UpdateInstallResult>>;
}
export type LayoutMode = 'tree' | 'radial';
export interface FreshnessDisplay {
    glyph: string;
    text: string;
    tone: 'ok' | 'warn' | 'bad';
    codicon: string;
}
export declare const FRESHNESS_DISPLAY: Record<Freshness, FreshnessDisplay>;
export declare function freshnessDisplay(freshness: Freshness | undefined): FreshnessDisplay;
export declare const DAEMON_STATE_LABEL: Record<DaemonState, string>;
//# sourceMappingURL=wonder-protocol.d.ts.map