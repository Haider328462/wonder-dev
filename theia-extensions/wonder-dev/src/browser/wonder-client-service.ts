/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common';
import { RemoteConnectionProvider, ServiceConnectionProvider } from '@theia/core/lib/browser/messaging';
import {
    ChangesDto,
    CodeEdgesDto,
    CodeInfoDto,
    CodeStatsDto,
    CodeUsagesDto,
    DiagnosticsAddedNotification,
    DiagnosticsDto,
    EngineLogEntry,
    EngineLogNotification,
    EngineStateNotification,
    ExplainDto,
    ExportPreviewDto,
    ExportSnapshotDto,
    ExclusionsDto,
    FileImpactDto,
    fromErrorPayload,
    GitAvailabilityDto,
    GitChangeImpactDto,
    GitChangedSymbolsDto,
    GitCompareDto,
    GitStatusDto,
    GraphChangedNotification,
    GraphViewDto,
    HistoryEntryDto,
    InitOptions,
    AccountCurrentResult,
    AccountDto,
    AccountCreateRequest,
    AccountDeleteRequest,
    AccountSetDefaultRequest,
    AccountSwitchRequest,
    AccountSwitchResult,
    AccountRepoStatus,
    AccountListResult,
    NodeResultDto,
    PreviewDto,
    ResolutionDiagnosticsDto,
    RescanDto,
    SearchDto,
    SemanticAnswerDto,
    SemanticQueryKind,
    SemanticStatusDto,
    SigContextResultDto,
    SigEvidenceReportDto,
    SigImpactReportDto,
    SigNodeDto,
    SigOverviewDto,
    SigPathResultDto,
    SigTraversalResultDto,
    StatusChangedNotification,
    StatusDto,
    SymbolImpactDto,
    TreeDto,
    UpdateCheckResult,
    UpdateInstallResult,
    UpdateProgressNotification,
    WonderError,
    WonderErrorCodes,
    WonderFrontendClient,
    WonderResult,
    WonderRpcServer,
    WONDER_RPC_PATH
} from '../common/wonder-protocol.js';

/**
 * Frontend access point to the Wonder engine. Talks to the Theia backend exclusively through
 * the workbench RPC channel (no HTTP, no ports) and re-emits engine push notifications.
 */
@injectable()
export class WonderClientService {
    protected proxy: (WonderRpcServer & { onDidCloseConnection?: Event<void> }) | undefined;

    protected readonly onStatusChangedEmitter = new Emitter<StatusChangedNotification>();
    readonly onStatusChanged: Event<StatusChangedNotification> = this.onStatusChangedEmitter.event;

    protected readonly onGraphChangedEmitter = new Emitter<GraphChangedNotification>();
    readonly onGraphChanged: Event<GraphChangedNotification> = this.onGraphChangedEmitter.event;

    protected readonly onDiagnosticsAddedEmitter = new Emitter<DiagnosticsAddedNotification>();
    readonly onDiagnosticsAdded: Event<DiagnosticsAddedNotification> = this.onDiagnosticsAddedEmitter.event;

    protected readonly onEngineLogEmitter = new Emitter<EngineLogNotification>();
    readonly onEngineLog: Event<EngineLogNotification> = this.onEngineLogEmitter.event;

    protected readonly onEngineStateEmitter = new Emitter<EngineStateNotification>();
    readonly onEngineState: Event<EngineStateNotification> = this.onEngineStateEmitter.event;

    protected readonly onUpdateProgressEmitter = new Emitter<UpdateProgressNotification>();
    readonly onUpdateProgress: Event<UpdateProgressNotification> = this.onUpdateProgressEmitter.event;

    protected readonly onConnectionLostEmitter = new Emitter<void>();
    readonly onConnectionLost: Event<void> = this.onConnectionLostEmitter.event;

    protected readonly onAccountsChangedEmitter = new Emitter<void>();
    /** Fired by the Accounts panel after a switch/default change so the status bar can refresh. */
    readonly onAccountsChanged: Event<void> = this.onAccountsChangedEmitter.event;

    fireAccountsChanged(): void {
        this.onAccountsChangedEmitter.fire();
    }

    constructor(@inject(RemoteConnectionProvider) protected readonly connectionProvider: ServiceConnectionProvider) { }

    protected getProxy(): WonderRpcServer & { onDidCloseConnection?: Event<void> } {
        if (!this.proxy) {
            const target: WonderFrontendClient = {
                onGraphChanged: event => this.onGraphChangedEmitter.fire(event),
                onStatusChanged: event => this.onStatusChangedEmitter.fire(event),
                onDiagnosticsAdded: event => this.onDiagnosticsAddedEmitter.fire(event),
                onEngineLog: event => this.onEngineLogEmitter.fire(event),
                onEngineState: event => this.onEngineStateEmitter.fire(event),
                onUpdateProgress: event => this.onUpdateProgressEmitter.fire(event)
            };
            const proxy = this.connectionProvider.createProxy<WonderRpcServer>(WONDER_RPC_PATH, target) as WonderRpcServer & { onDidCloseConnection?: Event<void> };
            if (proxy.onDidCloseConnection) {
                proxy.onDidCloseConnection(() => this.onConnectionLostEmitter.fire());
            }
            this.proxy = proxy;
        }
        return this.proxy;
    }

    protected withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new WonderError(
                WonderErrorCodes.REQUEST_TIMEOUT,
                'REQUEST_TIMEOUT',
                `The Wonder engine did not answer "${label}" within ${Math.round(ms / 1000)}s`,
                { label, timeoutMs: ms }
            )), ms);
        });
        return Promise.race([promise, timeout]).finally(() => {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        });
    }

    protected async invoke<T>(label: string, call: (proxy: WonderRpcServer) => Promise<WonderResult<T>>, timeoutMs = 30_000): Promise<T> {
        const proxy = this.getProxy();
        let result: WonderResult<T>;
        try {
            result = await this.withTimeout(call(proxy), timeoutMs, label);
        } catch (error) {
            if (error instanceof WonderError) {
                throw error;
            }
            throw new WonderError(
                WonderErrorCodes.ENGINE_UNAVAILABLE,
                'ENGINE_UNAVAILABLE',
                `Could not reach the Wonder backend while running "${label}": ${error instanceof Error ? error.message : String(error)}`,
                undefined,
                true
            );
        }
        if (!result || typeof result !== 'object' || !('ok' in result)) {
            throw new WonderError(WonderErrorCodes.INTERNAL_ERROR, 'INTERNAL_ERROR', `Unexpected response from the Wonder backend while running "${label}"`);
        }
        if (!result.ok) {
            throw fromErrorPayload(result.error);
        }
        return result.value;
    }

    attach(root: string, options: InitOptions = {}): Promise<StatusDto> {
        return this.invoke('attach', proxy => proxy.attach(root, options), 45_000);
    }

    async detach(root: string): Promise<void> {
        try {
            await this.withTimeout(this.getProxy().detach(root), 10_000, 'detach');
        } catch {
            // The backend drops sessions when the RPC connection closes anyway.
        }
    }

    getStatus(root: string): Promise<StatusDto> {
        return this.invoke('status', proxy => proxy.getStatus(root), 20_000);
    }

    graphView(root: string, focus: string, depth: number, hidden: boolean): Promise<GraphViewDto> {
        return this.invoke('graph', proxy => proxy.graphView(root, focus, depth, hidden), 30_000);
    }

    treeList(root: string, path: string): Promise<TreeDto> {
        return this.invoke('tree', proxy => proxy.treeList(root, path), 20_000);
    }

    search(root: string, query: string): Promise<SearchDto> {
        return this.invoke('search', proxy => proxy.search(root, query), 20_000);
    }

    nodeGet(root: string, path: string): Promise<NodeResultDto> {
        return this.invoke('node', proxy => proxy.nodeGet(root, path), 20_000);
    }

    ignoreExplain(root: string, path: string): Promise<ExplainDto> {
        return this.invoke('explain', proxy => proxy.ignoreExplain(root, path), 20_000);
    }

    filePreview(root: string, path: string): Promise<PreviewDto> {
        return this.invoke('preview', proxy => proxy.filePreview(root, path), 20_000);
    }

    changesList(root: string, limit = 20): Promise<ChangesDto> {
        return this.invoke('changes', proxy => proxy.changesList(root, limit), 20_000);
    }

    diagnosticsList(root: string, limit = 50): Promise<DiagnosticsDto> {
        return this.invoke('diagnostics', proxy => proxy.diagnosticsList(root, limit), 20_000);
    }

    exclusionsGet(root: string): Promise<ExclusionsDto> {
        return this.invoke('exclusions', proxy => proxy.exclusionsGet(root), 20_000);
    }

    exportPreview(root: string): Promise<ExportPreviewDto> {
        return this.invoke('export preview', proxy => proxy.exportPreview(root), 20_000);
    }

    exportSnapshot(root: string): Promise<ExportSnapshotDto> {
        return this.invoke('export snapshot', proxy => proxy.exportSnapshot(root), 90_000);
    }

    rescan(root: string): Promise<RescanDto> {
        return this.invoke('rescan', proxy => proxy.rescan(root), 20_000);
    }

    codeInfo(root: string, path: string): Promise<CodeInfoDto> {
        return this.invoke('code info', proxy => proxy.codeInfo(root, path), 20_000);
    }

    codeUsages(root: string, path: string, name: string): Promise<CodeUsagesDto> {
        return this.invoke('code usages', proxy => proxy.codeUsages(root, path, name), 20_000);
    }

    codeEdges(root: string): Promise<CodeEdgesDto> {
        return this.invoke('code edges', proxy => proxy.codeEdges(root), 30_000);
    }

    codeStats(root: string): Promise<CodeStatsDto> {
        return this.invoke('code stats', proxy => proxy.codeStats(root), 15_000);
    }

    codeFileImpact(root: string, path: string, direction: string, depth: number, limit: number): Promise<FileImpactDto> {
        return this.invoke('code file impact', proxy => proxy.codeFileImpact(root, path, direction, depth, limit), 30_000);
    }

    codeSymbolImpact(root: string, path: string, name: string, direction: string, depth: number, limit: number): Promise<SymbolImpactDto> {
        return this.invoke('code symbol impact', proxy => proxy.codeSymbolImpact(root, path, name, direction, depth, limit), 30_000);
    }

    gitAvailability(root: string): Promise<GitAvailabilityDto> {
        return this.invoke('git availability', proxy => proxy.gitAvailability(root), 15_000);
    }

    gitStatus(root: string, includeUntracked: boolean, limit: number): Promise<GitStatusDto> {
        return this.invoke('git status', proxy => proxy.gitStatus(root, includeUntracked, limit), 30_000);
    }

    gitHistory(root: string, limit: number, maxFilesPerCommit: number, pathFilter: string | null): Promise<HistoryEntryDto[]> {
        return this.invoke('git history', proxy => proxy.gitHistory(root, limit, maxFilesPerCommit, pathFilter), 30_000);
    }

    gitCompare(root: string, base: string, target: string, limit: number): Promise<GitCompareDto> {
        return this.invoke('git compare', proxy => proxy.gitCompare(root, base, target, limit), 30_000);
    }

    gitChangedSymbols(root: string, includeUntracked: boolean, limit: number): Promise<GitChangedSymbolsDto> {
        return this.invoke('git changed symbols', proxy => proxy.gitChangedSymbols(root, includeUntracked, limit), 30_000);
    }

    gitChangeImpact(root: string, direction: string, depth: number, limit: number, includeUntracked: boolean): Promise<GitChangeImpactDto> {
        return this.invoke('git change impact', proxy => proxy.gitChangeImpact(root, direction, depth, limit, includeUntracked), 30_000);
    }

    accountsList(root: string): Promise<AccountListResult> {
        return this.invoke('accounts list', proxy => proxy.accountsList(root), 15_000);
    }

    accountsCurrent(root: string): Promise<AccountCurrentResult> {
        return this.invoke('accounts current', proxy => proxy.accountsCurrent(root), 15_000);
    }

    accountsCreate(root: string, request: AccountCreateRequest): Promise<AccountDto> {
        return this.invoke('accounts create', proxy => proxy.accountsCreate(root, request), 15_000);
    }

    accountsDelete(root: string, request: AccountDeleteRequest): Promise<{ ok: boolean }> {
        return this.invoke('accounts delete', proxy => proxy.accountsDelete(root, request), 15_000);
    }

    accountsSetDefault(root: string, request: AccountSetDefaultRequest): Promise<{ ok: boolean }> {
        return this.invoke('accounts set-default', proxy => proxy.accountsSetDefault(root, request), 15_000);
    }

    accountsSwitch(root: string, request: AccountSwitchRequest): Promise<AccountSwitchResult> {
        return this.invoke('accounts switch', proxy => proxy.accountsSwitch(root, request), 30_000);
    }

    accountsStatus(root: string): Promise<AccountRepoStatus> {
        return this.invoke('accounts status', proxy => proxy.accountsStatus(root), 15_000);
    }

    semanticStatus(root: string): Promise<SemanticStatusDto> {
        return this.invoke('semantic status', proxy => proxy.semanticStatus(root), 20_000);
    }

    semanticQuery(root: string, kind: SemanticQueryKind, path: string, line: number, name?: string): Promise<SemanticAnswerDto> {
        return this.invoke(`semantic ${kind}`, proxy => proxy.semanticQuery(root, kind, path, line, name), 95_000);
    }

    resolutionDiagnostics(root: string): Promise<ResolutionDiagnosticsDto> {
        return this.invoke('resolution diagnostics', proxy => proxy.resolutionDiagnostics(root), 20_000);
    }

    sigOverview(root: string): Promise<SigOverviewDto> {
        return this.invoke('sig overview', proxy => proxy.sigOverview(root), 20_000);
    }

    sigFind(root: string, query: string, kind?: string, limit = 50): Promise<SigNodeDto[]> {
        return this.invoke('sig find', proxy => proxy.sigFind(root, query, kind, limit), 20_000);
    }

    sigNode(root: string, reference: string): Promise<SigNodeDto> {
        return this.invoke('sig node', proxy => proxy.sigNode(root, reference), 20_000);
    }

    sigContext(root: string, reference: string, hops = 2): Promise<SigContextResultDto> {
        return this.invoke('sig context', proxy => proxy.sigContext(root, reference, hops), 30_000);
    }

    sigDependencies(root: string, reference: string, depth = 2, limit = 200, includeLowConfidence = true): Promise<SigTraversalResultDto> {
        return this.invoke('sig dependencies', proxy => proxy.sigDependencies(root, reference, depth, limit, includeLowConfidence), 30_000);
    }

    sigReferences(root: string, reference: string, depth = 2, limit = 200, includeLowConfidence = true): Promise<SigTraversalResultDto> {
        return this.invoke('sig references', proxy => proxy.sigReferences(root, reference, depth, limit, includeLowConfidence), 30_000);
    }

    sigImpact(root: string, reference: string, direction = 'dependents', depth = 2, limit = 200): Promise<SigImpactReportDto> {
        return this.invoke('sig impact', proxy => proxy.sigImpact(root, reference, direction, depth, limit), 30_000);
    }

    sigTrace(root: string, from: string, to: string, depth = 4): Promise<SigPathResultDto> {
        return this.invoke('sig trace', proxy => proxy.sigTrace(root, from, to, depth), 30_000);
    }

    sigFeature(root: string, reference: string, hops = 2): Promise<SigContextResultDto> {
        return this.invoke('sig feature', proxy => proxy.sigFeature(root, reference, hops), 30_000);
    }

    sigTests(root: string, reference: string, depth = 2, limit = 200): Promise<SigTraversalResultDto> {
        return this.invoke('sig tests', proxy => proxy.sigTests(root, reference, depth, limit), 30_000);
    }

    sigChanges(root: string, sinceGeneration = 0, limit = 500): Promise<unknown> {
        return this.invoke('sig changes', proxy => proxy.sigChanges(root, sinceGeneration, limit), 30_000);
    }

    sigVerify(root: string, commands: unknown[] = []): Promise<unknown> {
        return this.invoke('sig verify', proxy => proxy.sigVerify(root, commands), 10 * 60_000);
    }

    sigUpdate(root: string): Promise<RescanDto> {
        return this.invoke('sig update', proxy => proxy.sigUpdate(root), 20_000);
    }

    sigEvidence(root: string, reference: string): Promise<SigEvidenceReportDto> {
        return this.invoke('sig evidence', proxy => proxy.sigEvidence(root, reference), 30_000);
    }

    sigRuntimeRecord(root: string, events: unknown[]): Promise<unknown> {
        return this.invoke('sig runtime record', proxy => proxy.sigRuntimeRecord(root, events), 30_000);
    }

    sigDeclareNode(root: string, request: unknown): Promise<string> {
        return this.invoke('sig declare node', proxy => proxy.sigDeclareNode(root, request), 20_000);
    }

    sigDeclareEdge(root: string, request: unknown): Promise<boolean> {
        return this.invoke('sig declare edge', proxy => proxy.sigDeclareEdge(root, request), 20_000);
    }

    sigExport(root: string): Promise<unknown> {
        return this.invoke('sig export', proxy => proxy.sigExport(root), 90_000);
    }

    sigCoverage(root: string): Promise<unknown> {
        return this.invoke('sig coverage', proxy => proxy.sigCoverage(root), 15_000);
    }

    sigHistory(root: string, limit = 200): Promise<unknown> {
        return this.invoke('sig history', proxy => proxy.sigHistory(root, limit), 15_000);
    }

    sigRuntimeDivergence(root: string): Promise<unknown> {
        return this.invoke('sig runtime divergence', proxy => proxy.sigRuntimeDivergence(root), 15_000);
    }

    restartEngine(root: string): Promise<StatusDto> {
        return this.invoke('restart engine', proxy => proxy.restartEngine(root), 45_000);
    }

    getEngineLogs(root: string): Promise<EngineLogEntry[]> {
        return this.invoke('engine logs', proxy => proxy.getEngineLogs(root), 15_000);
    }

    updateCheck(): Promise<UpdateCheckResult> {
        return this.invoke('update check', proxy => proxy.updateCheck(), 25_000);
    }

    updateInstall(version: string): Promise<UpdateInstallResult> {
        return this.invoke('update install', proxy => proxy.updateInstall(version), 15 * 60_000);
    }
}
