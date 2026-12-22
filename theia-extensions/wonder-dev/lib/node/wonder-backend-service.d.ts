/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { ILogger } from '@theia/core/lib/common';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { DaemonState, EngineLogEntry, InitOptions, StatusDto, UpdateCheckResult, UpdateInstallResult, UpdateProgressNotification, WonderError, WonderFrontendClient, WonderResult } from '../common/wonder-protocol.js';
import { DaemonExitInfo, WonderDaemonClient } from './wonder-daemon-client.js';
import { WonderUpdateService } from './wonder-update-service.js';
/** Resolve and validate a workspace root to a canonical absolute directory. */
declare function canonicalRoot(rawRoot: string): Promise<string>;
/**
 * Owns one engine daemon for one workspace root: lifecycle, restart backoff, cached status,
 * log ring buffer and fan-out of daemon notifications to connected frontend clients.
 */
declare class RootSession {
    readonly root: string;
    protected readonly logger: ILogger;
    protected readonly onDisposed: () => void;
    protected daemon: WonderDaemonClient | undefined;
    protected state: DaemonState;
    protected stateMessage: string | undefined;
    protected status: StatusDto | undefined;
    protected lastError: WonderError | undefined;
    protected restarts: number;
    protected consecutiveFailures: number;
    protected desiredRespectGitignore: boolean;
    protected startedRespectGitignore: boolean | undefined;
    protected stopRequested: boolean;
    protected disposed: boolean;
    protected startPromise: Promise<void> | undefined;
    protected restartTimer: NodeJS.Timeout | undefined;
    protected idleTimer: NodeJS.Timeout | undefined;
    protected readonly subscribers: Set<WonderFrontendClient>;
    protected readonly logs: EngineLogEntry[];
    constructor(root: string, logger: ILogger, onDisposed: () => void);
    get subscriberCount(): number;
    get currentState(): DaemonState;
    addSubscriber(client: WonderFrontendClient): void;
    removeSubscriber(client: WonderFrontendClient): void;
    configure(options: InitOptions): Promise<void>;
    getCachedStatus(): StatusDto | undefined;
    getLogs(): EngineLogEntry[];
    /** Start the engine if it is not running. `force` retries fatal/failed/backoff states immediately. */
    ensureStarted(force?: boolean): Promise<void>;
    protected runStart(): Promise<void>;
    protected doStart(): Promise<void>;
    protected scheduleRestart(): void;
    protected handleExit(client: WonderDaemonClient, info: DaemonExitInfo): void;
    restart(): Promise<void>;
    stop(): Promise<void>;
    dispose(): Promise<void>;
    protected clearRestartTimer(): void;
    protected clearIdleTimer(): void;
    protected unavailableError(): WonderError;
    protected setState(state: DaemonState, message?: string): void;
    protected appendLog(level: string, message: string): void;
    protected broadcast(method: keyof WonderFrontendClient, payload: unknown): void;
    protected handleNotification(method: string, params: any): void;
    request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
}
/**
 * Backend service behind the Theia RPC channel. Keeps one engine daemon per workspace root,
 * proxies queries, and forwards daemon notifications to every connected frontend client.
 */
export declare class WonderBackendService implements BackendApplicationContribution {
    protected readonly logger: ILogger;
    protected readonly sessions: Map<string, RootSession>;
    protected readonly updateClients: Set<WonderFrontendClient>;
    protected readonly updater: WonderUpdateService;
    protected orphanWatchdog: NodeJS.Timeout | undefined;
    constructor(logger: ILogger);
    /**
     * If the Electron main process dies uncleanly (SIGKILL, crash), this backend is
     * reparented to init/systemd but keeps running — along with every wonder-daemon
     * it spawned. Detect the reparenting and shut down so daemons see stdin EOF and
     * exit instead of lingering as orphans. Linux only: reads /proc/self/stat.
     */
    protected startOrphanWatchdog(): void;
    onStop(): void;
    protected sessionFor(rawRoot: string, client: WonderFrontendClient, options?: InitOptions, forceStart?: boolean): Promise<RootSession>;
    protected withResult<T>(fn: () => Promise<T>): Promise<WonderResult<T>>;
    /** Register a client connection for a workspace root and start indexing. */
    attach(rawRoot: string, options: InitOptions, client: WonderFrontendClient): Promise<WonderResult<StatusDto>>;
    /** Stop the engine for a workspace root (workspace closed or switched). */
    detach(rawRoot: string): Promise<void>;
    /** Called when a frontend RPC connection closes. */
    disconnectClient(client: WonderFrontendClient): void;
    protected broadcastUpdateProgress(event: UpdateProgressNotification): void;
    /** Check the latest release manifest for a newer version. */
    updateCheck(client: WonderFrontendClient): Promise<WonderResult<UpdateCheckResult>>;
    /** Download, verify, stage and install the latest release, then restart the app. */
    updateInstall(version: string, client: WonderFrontendClient): Promise<WonderResult<UpdateInstallResult>>;
    protected call<T>(rawRoot: string, client: WonderFrontendClient, method: string, params: unknown, timeoutMs?: number): Promise<WonderResult<T>>;
    getStatus(root: string, client: WonderFrontendClient): Promise<WonderResult<StatusDto>>;
    graphView(root: string, client: WonderFrontendClient, focus: string, depth: number, hidden: boolean): Promise<WonderResult<import('../common/wonder-protocol.js').GraphViewDto>>;
    treeList(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').TreeDto>>;
    search(root: string, client: WonderFrontendClient, query: string): Promise<WonderResult<import('../common/wonder-protocol.js').SearchDto>>;
    nodeGet(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').NodeResultDto>>;
    ignoreExplain(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').ExplainDto>>;
    filePreview(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').PreviewDto>>;
    changesList(root: string, client: WonderFrontendClient, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').ChangesDto>>;
    diagnosticsList(root: string, client: WonderFrontendClient, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').DiagnosticsDto>>;
    exclusionsGet(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').ExclusionsDto>>;
    exportPreview(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').ExportPreviewDto>>;
    exportSnapshot(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').ExportSnapshotDto>>;
    rescan(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').RescanDto>>;
    codeInfo(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').CodeInfoDto>>;
    codeUsages(root: string, client: WonderFrontendClient, path: string, name: string): Promise<WonderResult<import('../common/wonder-protocol.js').CodeUsagesDto>>;
    codeFileImpact(root: string, client: WonderFrontendClient, path: string, direction: string, depth: number, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').FileImpactDto>>;
    codeSymbolImpact(root: string, client: WonderFrontendClient, path: string, name: string, direction: string, depth: number, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').SymbolImpactDto>>;
    codeEdges(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').CodeEdgesDto>>;
    codeStats(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').CodeStatsDto>>;
    gitAvailability(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').GitAvailabilityDto>>;
    gitStatus(root: string, client: WonderFrontendClient, includeUntracked: boolean, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').GitStatusDto>>;
    gitHistory(root: string, client: WonderFrontendClient, limit: number, maxFilesPerCommit: number, pathFilter: string | null): Promise<WonderResult<import('../common/wonder-protocol.js').HistoryEntryDto[]>>;
    gitCompare(root: string, client: WonderFrontendClient, base: string, target: string, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').GitCompareDto>>;
    gitChangedSymbols(root: string, client: WonderFrontendClient, includeUntracked: boolean, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').GitChangedSymbolsDto>>;
    gitChangeImpact(root: string, client: WonderFrontendClient, direction: string, depth: number, limit: number, includeUntracked: boolean): Promise<WonderResult<import('../common/wonder-protocol.js').GitChangeImpactDto>>;
    accountsList(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').AccountListResult>>;
    accountsCurrent(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').AccountCurrentResult>>;
    accountsCreate(root: string, client: WonderFrontendClient, request: import('../common/wonder-protocol.js').AccountCreateRequest): Promise<WonderResult<import('../common/wonder-protocol.js').AccountDto>>;
    accountsDelete(root: string, client: WonderFrontendClient, request: import('../common/wonder-protocol.js').AccountDeleteRequest): Promise<WonderResult<{
        ok: boolean;
    }>>;
    accountsSetDefault(root: string, client: WonderFrontendClient, request: import('../common/wonder-protocol.js').AccountSetDefaultRequest): Promise<WonderResult<{
        ok: boolean;
    }>>;
    accountsSwitch(root: string, client: WonderFrontendClient, request: import('../common/wonder-protocol.js').AccountSwitchRequest): Promise<WonderResult<import('../common/wonder-protocol.js').AccountSwitchResult>>;
    accountsStatus(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').AccountRepoStatus>>;
    semanticStatus(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').SemanticStatusDto>>;
    semanticQuery(root: string, client: WonderFrontendClient, kind: string, path: string, line: number, name?: string): Promise<WonderResult<import('../common/wonder-protocol.js').SemanticAnswerDto>>;
    resolutionDiagnostics(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').ResolutionDiagnosticsDto>>;
    sigOverview(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').SigOverviewDto>>;
    sigFind(root: string, client: WonderFrontendClient, query: string, kind?: string, limit?: number): Promise<WonderResult<import('../common/wonder-protocol.js').SigNodeDto[]>>;
    sigNode(root: string, client: WonderFrontendClient, reference: string): Promise<WonderResult<import('../common/wonder-protocol.js').SigNodeDto>>;
    sigContext(root: string, client: WonderFrontendClient, reference: string, hops?: number): Promise<WonderResult<import('../common/wonder-protocol.js').SigContextResultDto>>;
    sigDependencies(root: string, client: WonderFrontendClient, reference: string, depth?: number, limit?: number, includeLowConfidence?: boolean): Promise<WonderResult<import('../common/wonder-protocol.js').SigTraversalResultDto>>;
    sigReferences(root: string, client: WonderFrontendClient, reference: string, depth?: number, limit?: number, includeLowConfidence?: boolean): Promise<WonderResult<import('../common/wonder-protocol.js').SigTraversalResultDto>>;
    sigImpact(root: string, client: WonderFrontendClient, reference: string, direction?: string, depth?: number, limit?: number): Promise<WonderResult<import('../common/wonder-protocol.js').SigImpactReportDto>>;
    sigTrace(root: string, client: WonderFrontendClient, from: string, to: string, depth?: number): Promise<WonderResult<import('../common/wonder-protocol.js').SigPathResultDto>>;
    sigFeature(root: string, client: WonderFrontendClient, reference: string, hops?: number): Promise<WonderResult<import('../common/wonder-protocol.js').SigContextResultDto>>;
    sigTests(root: string, client: WonderFrontendClient, reference: string, depth?: number, limit?: number): Promise<WonderResult<import('../common/wonder-protocol.js').SigTraversalResultDto>>;
    sigChanges(root: string, client: WonderFrontendClient, sinceGeneration?: number, limit?: number): Promise<WonderResult<unknown>>;
    sigVerify(root: string, client: WonderFrontendClient, commands?: unknown[]): Promise<WonderResult<unknown>>;
    sigUpdate(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').RescanDto>>;
    sigEvidence(root: string, client: WonderFrontendClient, reference: string): Promise<WonderResult<import('../common/wonder-protocol.js').SigEvidenceReportDto>>;
    sigRuntimeRecord(root: string, client: WonderFrontendClient, events: unknown[]): Promise<WonderResult<unknown>>;
    sigDeclareNode(root: string, client: WonderFrontendClient, request: unknown): Promise<WonderResult<string>>;
    sigDeclareEdge(root: string, client: WonderFrontendClient, request: unknown): Promise<WonderResult<boolean>>;
    sigExport(root: string, client: WonderFrontendClient): Promise<WonderResult<unknown>>;
    sigCoverage(root: string, client: WonderFrontendClient): Promise<WonderResult<unknown>>;
    sigHistory(root: string, client: WonderFrontendClient, limit?: number): Promise<WonderResult<unknown>>;
    sigRuntimeDivergence(root: string, client: WonderFrontendClient): Promise<WonderResult<unknown>>;
    restartEngine(rawRoot: string, client: WonderFrontendClient): Promise<WonderResult<StatusDto>>;
    getEngineLogs(root: string, client: WonderFrontendClient): Promise<WonderResult<EngineLogEntry[]>>;
    /** Number of live sessions (tests/diagnostics). */
    get sessionCount(): number;
}
export { canonicalRoot };
//# sourceMappingURL=wonder-backend-service.d.ts.map