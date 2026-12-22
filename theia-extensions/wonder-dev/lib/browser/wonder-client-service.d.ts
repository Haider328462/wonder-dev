/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { Emitter, Event } from '@theia/core/lib/common';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging';
import { ChangesDto, CodeEdgesDto, CodeInfoDto, CodeStatsDto, CodeUsagesDto, DiagnosticsAddedNotification, DiagnosticsDto, EngineLogEntry, EngineLogNotification, EngineStateNotification, ExplainDto, ExportPreviewDto, ExportSnapshotDto, ExclusionsDto, FileImpactDto, GitAvailabilityDto, GitChangeImpactDto, GitChangedSymbolsDto, GitCompareDto, GitStatusDto, GraphChangedNotification, GraphViewDto, HistoryEntryDto, InitOptions, AccountCurrentResult, AccountDto, AccountCreateRequest, AccountDeleteRequest, AccountSetDefaultRequest, AccountSwitchRequest, AccountSwitchResult, AccountRepoStatus, AccountListResult, NodeResultDto, PreviewDto, ResolutionDiagnosticsDto, RescanDto, SearchDto, SemanticAnswerDto, SemanticQueryKind, SemanticStatusDto, SigContextResultDto, SigEvidenceReportDto, SigImpactReportDto, SigNodeDto, SigOverviewDto, SigPathResultDto, SigTraversalResultDto, StatusChangedNotification, StatusDto, SymbolImpactDto, TreeDto, UpdateCheckResult, UpdateInstallResult, UpdateProgressNotification, WonderResult, WonderRpcServer } from '../common/wonder-protocol.js';
/**
 * Frontend access point to the Wonder engine. Talks to the Theia backend exclusively through
 * the workbench RPC channel (no HTTP, no ports) and re-emits engine push notifications.
 */
export declare class WonderClientService {
    protected readonly connectionProvider: ServiceConnectionProvider;
    protected proxy: (WonderRpcServer & {
        onDidCloseConnection?: Event<void>;
    }) | undefined;
    protected readonly onStatusChangedEmitter: Emitter<StatusChangedNotification>;
    readonly onStatusChanged: Event<StatusChangedNotification>;
    protected readonly onGraphChangedEmitter: Emitter<GraphChangedNotification>;
    readonly onGraphChanged: Event<GraphChangedNotification>;
    protected readonly onDiagnosticsAddedEmitter: Emitter<DiagnosticsAddedNotification>;
    readonly onDiagnosticsAdded: Event<DiagnosticsAddedNotification>;
    protected readonly onEngineLogEmitter: Emitter<EngineLogNotification>;
    readonly onEngineLog: Event<EngineLogNotification>;
    protected readonly onEngineStateEmitter: Emitter<EngineStateNotification>;
    readonly onEngineState: Event<EngineStateNotification>;
    protected readonly onUpdateProgressEmitter: Emitter<UpdateProgressNotification>;
    readonly onUpdateProgress: Event<UpdateProgressNotification>;
    protected readonly onConnectionLostEmitter: Emitter<void>;
    readonly onConnectionLost: Event<void>;
    protected readonly onAccountsChangedEmitter: Emitter<void>;
    /** Fired by the Accounts panel after a switch/default change so the status bar can refresh. */
    readonly onAccountsChanged: Event<void>;
    fireAccountsChanged(): void;
    constructor(connectionProvider: ServiceConnectionProvider);
    protected getProxy(): WonderRpcServer & {
        onDidCloseConnection?: Event<void>;
    };
    protected withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T>;
    protected invoke<T>(label: string, call: (proxy: WonderRpcServer) => Promise<WonderResult<T>>, timeoutMs?: number): Promise<T>;
    attach(root: string, options?: InitOptions): Promise<StatusDto>;
    detach(root: string): Promise<void>;
    getStatus(root: string): Promise<StatusDto>;
    graphView(root: string, focus: string, depth: number, hidden: boolean): Promise<GraphViewDto>;
    treeList(root: string, path: string): Promise<TreeDto>;
    search(root: string, query: string): Promise<SearchDto>;
    nodeGet(root: string, path: string): Promise<NodeResultDto>;
    ignoreExplain(root: string, path: string): Promise<ExplainDto>;
    filePreview(root: string, path: string): Promise<PreviewDto>;
    changesList(root: string, limit?: number): Promise<ChangesDto>;
    diagnosticsList(root: string, limit?: number): Promise<DiagnosticsDto>;
    exclusionsGet(root: string): Promise<ExclusionsDto>;
    exportPreview(root: string): Promise<ExportPreviewDto>;
    exportSnapshot(root: string): Promise<ExportSnapshotDto>;
    rescan(root: string): Promise<RescanDto>;
    codeInfo(root: string, path: string): Promise<CodeInfoDto>;
    codeUsages(root: string, path: string, name: string): Promise<CodeUsagesDto>;
    codeEdges(root: string): Promise<CodeEdgesDto>;
    codeStats(root: string): Promise<CodeStatsDto>;
    codeFileImpact(root: string, path: string, direction: string, depth: number, limit: number): Promise<FileImpactDto>;
    codeSymbolImpact(root: string, path: string, name: string, direction: string, depth: number, limit: number): Promise<SymbolImpactDto>;
    gitAvailability(root: string): Promise<GitAvailabilityDto>;
    gitStatus(root: string, includeUntracked: boolean, limit: number): Promise<GitStatusDto>;
    gitHistory(root: string, limit: number, maxFilesPerCommit: number, pathFilter: string | null): Promise<HistoryEntryDto[]>;
    gitCompare(root: string, base: string, target: string, limit: number): Promise<GitCompareDto>;
    gitChangedSymbols(root: string, includeUntracked: boolean, limit: number): Promise<GitChangedSymbolsDto>;
    gitChangeImpact(root: string, direction: string, depth: number, limit: number, includeUntracked: boolean): Promise<GitChangeImpactDto>;
    accountsList(root: string): Promise<AccountListResult>;
    accountsCurrent(root: string): Promise<AccountCurrentResult>;
    accountsCreate(root: string, request: AccountCreateRequest): Promise<AccountDto>;
    accountsDelete(root: string, request: AccountDeleteRequest): Promise<{
        ok: boolean;
    }>;
    accountsSetDefault(root: string, request: AccountSetDefaultRequest): Promise<{
        ok: boolean;
    }>;
    accountsSwitch(root: string, request: AccountSwitchRequest): Promise<AccountSwitchResult>;
    accountsStatus(root: string): Promise<AccountRepoStatus>;
    semanticStatus(root: string): Promise<SemanticStatusDto>;
    semanticQuery(root: string, kind: SemanticQueryKind, path: string, line: number, name?: string): Promise<SemanticAnswerDto>;
    resolutionDiagnostics(root: string): Promise<ResolutionDiagnosticsDto>;
    sigOverview(root: string): Promise<SigOverviewDto>;
    sigFind(root: string, query: string, kind?: string, limit?: number): Promise<SigNodeDto[]>;
    sigNode(root: string, reference: string): Promise<SigNodeDto>;
    sigContext(root: string, reference: string, hops?: number): Promise<SigContextResultDto>;
    sigDependencies(root: string, reference: string, depth?: number, limit?: number, includeLowConfidence?: boolean): Promise<SigTraversalResultDto>;
    sigReferences(root: string, reference: string, depth?: number, limit?: number, includeLowConfidence?: boolean): Promise<SigTraversalResultDto>;
    sigImpact(root: string, reference: string, direction?: string, depth?: number, limit?: number): Promise<SigImpactReportDto>;
    sigTrace(root: string, from: string, to: string, depth?: number): Promise<SigPathResultDto>;
    sigFeature(root: string, reference: string, hops?: number): Promise<SigContextResultDto>;
    sigTests(root: string, reference: string, depth?: number, limit?: number): Promise<SigTraversalResultDto>;
    sigChanges(root: string, sinceGeneration?: number, limit?: number): Promise<unknown>;
    sigVerify(root: string, commands?: unknown[]): Promise<unknown>;
    sigUpdate(root: string): Promise<RescanDto>;
    sigEvidence(root: string, reference: string): Promise<SigEvidenceReportDto>;
    sigRuntimeRecord(root: string, events: unknown[]): Promise<unknown>;
    sigDeclareNode(root: string, request: unknown): Promise<string>;
    sigDeclareEdge(root: string, request: unknown): Promise<boolean>;
    sigExport(root: string): Promise<unknown>;
    sigCoverage(root: string): Promise<unknown>;
    sigHistory(root: string, limit?: number): Promise<unknown>;
    sigRuntimeDivergence(root: string): Promise<unknown>;
    restartEngine(root: string): Promise<StatusDto>;
    getEngineLogs(root: string): Promise<EngineLogEntry[]>;
    updateCheck(): Promise<UpdateCheckResult>;
    updateInstall(version: string): Promise<UpdateInstallResult>;
}
//# sourceMappingURL=wonder-client-service.d.ts.map