/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import {
    ChangesDto,
    CodeEdgesDto,
    CodeInfoDto,
    CodeStatsDto,
    CodeUsagesDto,
    DiagnosticsDto,
    EngineLogEntry,
    ExplainDto,
    ExportPreviewDto,
    ExportSnapshotDto,
    ExclusionsDto,
    FileImpactDto,
    GitAvailabilityDto,
    GitChangeImpactDto,
    GitChangedSymbolsDto,
    GitCompareDto,
    GitStatusDto,
    HistoryEntryDto,
    GraphViewDto,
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
    StatusDto,
    SymbolImpactDto,
    TreeDto,
    UpdateCheckResult,
    UpdateInstallResult,
    WonderFrontendClient,
    WonderResult
} from '../common/wonder-protocol.js';
import { WonderBackendService } from './wonder-backend-service.js';

/**
 * One RPC connection's view of the backend service. The object is installed as the target
 * of a Theia `RpcProxyFactory`; its public methods are callable by the frontend proxy, and
 * `client` is the reverse proxy used for push notifications.
 */
export class WonderRpcSession {
    constructor(
        protected readonly service: WonderBackendService,
        protected readonly client: WonderFrontendClient
    ) { }

    attach(root: string, options: InitOptions): Promise<WonderResult<StatusDto>> {
        return this.service.attach(root, options ?? {}, this.client);
    }

    detach(root: string): Promise<void> {
        return this.service.detach(root);
    }

    getStatus(root: string): Promise<WonderResult<StatusDto>> {
        return this.service.getStatus(root, this.client);
    }

    graphView(root: string, focus: string, depth: number, hidden: boolean): Promise<WonderResult<GraphViewDto>> {
        return this.service.graphView(root, this.client, focus, depth, hidden);
    }

    treeList(root: string, path: string): Promise<WonderResult<TreeDto>> {
        return this.service.treeList(root, this.client, path);
    }

    search(root: string, query: string): Promise<WonderResult<SearchDto>> {
        return this.service.search(root, this.client, query);
    }

    nodeGet(root: string, path: string): Promise<WonderResult<NodeResultDto>> {
        return this.service.nodeGet(root, this.client, path);
    }

    ignoreExplain(root: string, path: string): Promise<WonderResult<ExplainDto>> {
        return this.service.ignoreExplain(root, this.client, path);
    }

    filePreview(root: string, path: string): Promise<WonderResult<PreviewDto>> {
        return this.service.filePreview(root, this.client, path);
    }

    changesList(root: string, limit: number): Promise<WonderResult<ChangesDto>> {
        return this.service.changesList(root, this.client, limit);
    }

    diagnosticsList(root: string, limit: number): Promise<WonderResult<DiagnosticsDto>> {
        return this.service.diagnosticsList(root, this.client, limit);
    }

    exclusionsGet(root: string): Promise<WonderResult<ExclusionsDto>> {
        return this.service.exclusionsGet(root, this.client);
    }

    exportPreview(root: string): Promise<WonderResult<ExportPreviewDto>> {
        return this.service.exportPreview(root, this.client);
    }

    exportSnapshot(root: string): Promise<WonderResult<ExportSnapshotDto>> {
        return this.service.exportSnapshot(root, this.client);
    }

    rescan(root: string): Promise<WonderResult<RescanDto>> {
        return this.service.rescan(root, this.client);
    }

    codeInfo(root: string, path: string): Promise<WonderResult<CodeInfoDto>> {
        return this.service.codeInfo(root, this.client, path);
    }

    codeUsages(root: string, path: string, name: string): Promise<WonderResult<CodeUsagesDto>> {
        return this.service.codeUsages(root, this.client, path, name);
    }

    codeFileImpact(root: string, path: string, direction: string, depth: number, limit: number): Promise<WonderResult<FileImpactDto>> {
        return this.service.codeFileImpact(root, this.client, path, direction, depth, limit);
    }

    codeSymbolImpact(root: string, path: string, name: string, direction: string, depth: number, limit: number): Promise<WonderResult<SymbolImpactDto>> {
        return this.service.codeSymbolImpact(root, this.client, path, name, direction, depth, limit);
    }

    codeEdges(root: string): Promise<WonderResult<CodeEdgesDto>> {
        return this.service.codeEdges(root, this.client);
    }

    codeStats(root: string): Promise<WonderResult<CodeStatsDto>> {
        return this.service.codeStats(root, this.client);
    }

    semanticStatus(root: string): Promise<WonderResult<SemanticStatusDto>> {
        return this.service.semanticStatus(root, this.client);
    }

    semanticQuery(root: string, kind: SemanticQueryKind, path: string, line: number, name?: string): Promise<WonderResult<SemanticAnswerDto>> {
        return this.service.semanticQuery(root, this.client, kind, path, line, name);
    }

    resolutionDiagnostics(root: string): Promise<WonderResult<ResolutionDiagnosticsDto>> {
        return this.service.resolutionDiagnostics(root, this.client);
    }

    sigOverview(root: string): Promise<WonderResult<SigOverviewDto>> {
        return this.service.sigOverview(root, this.client);
    }

    sigFind(root: string, query: string, kind?: string, limit?: number): Promise<WonderResult<SigNodeDto[]>> {
        return this.service.sigFind(root, this.client, query, kind, limit);
    }

    sigNode(root: string, reference: string): Promise<WonderResult<SigNodeDto>> {
        return this.service.sigNode(root, this.client, reference);
    }

    sigContext(root: string, reference: string, hops?: number): Promise<WonderResult<SigContextResultDto>> {
        return this.service.sigContext(root, this.client, reference, hops);
    }

    sigDependencies(root: string, reference: string, depth?: number, limit?: number, includeLowConfidence?: boolean): Promise<WonderResult<SigTraversalResultDto>> {
        return this.service.sigDependencies(root, this.client, reference, depth, limit, includeLowConfidence);
    }

    sigReferences(root: string, reference: string, depth?: number, limit?: number, includeLowConfidence?: boolean): Promise<WonderResult<SigTraversalResultDto>> {
        return this.service.sigReferences(root, this.client, reference, depth, limit, includeLowConfidence);
    }

    sigImpact(root: string, reference: string, direction?: string, depth?: number, limit?: number): Promise<WonderResult<SigImpactReportDto>> {
        return this.service.sigImpact(root, this.client, reference, direction, depth, limit);
    }

    sigTrace(root: string, from: string, to: string, depth?: number): Promise<WonderResult<SigPathResultDto>> {
        return this.service.sigTrace(root, this.client, from, to, depth);
    }

    sigFeature(root: string, reference: string, hops?: number): Promise<WonderResult<SigContextResultDto>> {
        return this.service.sigFeature(root, this.client, reference, hops);
    }

    sigTests(root: string, reference: string, depth?: number, limit?: number): Promise<WonderResult<SigTraversalResultDto>> {
        return this.service.sigTests(root, this.client, reference, depth, limit);
    }

    sigChanges(root: string, sinceGeneration?: number, limit?: number): Promise<WonderResult<unknown>> {
        return this.service.sigChanges(root, this.client, sinceGeneration, limit);
    }

    sigVerify(root: string, commands?: unknown[]): Promise<WonderResult<unknown>> {
        return this.service.sigVerify(root, this.client, commands);
    }

    sigUpdate(root: string): Promise<WonderResult<RescanDto>> {
        return this.service.sigUpdate(root, this.client);
    }

    sigEvidence(root: string, reference: string): Promise<WonderResult<SigEvidenceReportDto>> {
        return this.service.sigEvidence(root, this.client, reference);
    }

    sigRuntimeRecord(root: string, events: unknown[]): Promise<WonderResult<unknown>> {
        return this.service.sigRuntimeRecord(root, this.client, events);
    }

    sigDeclareNode(root: string, request: unknown): Promise<WonderResult<string>> {
        return this.service.sigDeclareNode(root, this.client, request);
    }

    sigDeclareEdge(root: string, request: unknown): Promise<WonderResult<boolean>> {
        return this.service.sigDeclareEdge(root, this.client, request);
    }

    sigExport(root: string): Promise<WonderResult<unknown>> {
        return this.service.sigExport(root, this.client);
    }

    sigCoverage(root: string): Promise<WonderResult<unknown>> {
        return this.service.sigCoverage(root, this.client);
    }

    sigHistory(root: string, limit?: number): Promise<WonderResult<unknown>> {
        return this.service.sigHistory(root, this.client, limit);
    }

    sigRuntimeDivergence(root: string): Promise<WonderResult<unknown>> {
        return this.service.sigRuntimeDivergence(root, this.client);
    }

    gitAvailability(root: string): Promise<WonderResult<GitAvailabilityDto>> {
        return this.service.gitAvailability(root, this.client);
    }

    gitStatus(root: string, includeUntracked: boolean, limit: number): Promise<WonderResult<GitStatusDto>> {
        return this.service.gitStatus(root, this.client, includeUntracked, limit);
    }

    gitHistory(root: string, limit: number, maxFilesPerCommit: number, pathFilter: string | null): Promise<WonderResult<HistoryEntryDto[]>> {
        return this.service.gitHistory(root, this.client, limit, maxFilesPerCommit, pathFilter);
    }

    gitCompare(root: string, base: string, target: string, limit: number): Promise<WonderResult<GitCompareDto>> {
        return this.service.gitCompare(root, this.client, base, target, limit);
    }

    gitChangedSymbols(root: string, includeUntracked: boolean, limit: number): Promise<WonderResult<GitChangedSymbolsDto>> {
        return this.service.gitChangedSymbols(root, this.client, includeUntracked, limit);
    }

    gitChangeImpact(root: string, direction: string, depth: number, limit: number, includeUntracked: boolean): Promise<WonderResult<GitChangeImpactDto>> {
        return this.service.gitChangeImpact(root, this.client, direction, depth, limit, includeUntracked);
    }

    accountsList(root: string): Promise<WonderResult<AccountListResult>> {
        return this.service.accountsList(root, this.client);
    }

    accountsCurrent(root: string): Promise<WonderResult<AccountCurrentResult>> {
        return this.service.accountsCurrent(root, this.client);
    }

    accountsCreate(root: string, request: AccountCreateRequest): Promise<WonderResult<AccountDto>> {
        return this.service.accountsCreate(root, this.client, request);
    }

    accountsDelete(root: string, request: AccountDeleteRequest): Promise<WonderResult<{ ok: boolean }>> {
        return this.service.accountsDelete(root, this.client, request);
    }

    accountsSetDefault(root: string, request: AccountSetDefaultRequest): Promise<WonderResult<{ ok: boolean }>> {
        return this.service.accountsSetDefault(root, this.client, request);
    }

    accountsSwitch(root: string, request: AccountSwitchRequest): Promise<WonderResult<AccountSwitchResult>> {
        return this.service.accountsSwitch(root, this.client, request);
    }

    accountsStatus(root: string): Promise<WonderResult<AccountRepoStatus>> {
        return this.service.accountsStatus(root, this.client);
    }

    restartEngine(root: string): Promise<WonderResult<StatusDto>> {
        return this.service.restartEngine(root, this.client);
    }

    getEngineLogs(root: string): Promise<WonderResult<EngineLogEntry[]>> {
        return this.service.getEngineLogs(root, this.client);
    }

    updateCheck(): Promise<WonderResult<UpdateCheckResult>> {
        return this.service.updateCheck(this.client);
    }

    updateInstall(version: string): Promise<WonderResult<UpdateInstallResult>> {
        return this.service.updateInstall(version, this.client);
    }

    dispose(): void {
        this.service.disconnectClient(this.client);
    }
}
