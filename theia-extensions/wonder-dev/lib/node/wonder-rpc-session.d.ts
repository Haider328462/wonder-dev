/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { ChangesDto, CodeEdgesDto, CodeInfoDto, CodeStatsDto, CodeUsagesDto, DiagnosticsDto, EngineLogEntry, ExplainDto, ExportPreviewDto, ExportSnapshotDto, ExclusionsDto, FileImpactDto, GitAvailabilityDto, GitChangeImpactDto, GitChangedSymbolsDto, GitCompareDto, GitStatusDto, HistoryEntryDto, GraphViewDto, InitOptions, AccountCurrentResult, AccountDto, AccountCreateRequest, AccountDeleteRequest, AccountSetDefaultRequest, AccountSwitchRequest, AccountSwitchResult, AccountRepoStatus, AccountListResult, NodeResultDto, PreviewDto, ResolutionDiagnosticsDto, RescanDto, SearchDto, SemanticAnswerDto, SemanticQueryKind, SemanticStatusDto, StatusDto, SymbolImpactDto, TreeDto, UpdateCheckResult, UpdateInstallResult, WonderFrontendClient, WonderResult } from '../common/wonder-protocol.js';
import { WonderBackendService } from './wonder-backend-service.js';
/**
 * One RPC connection's view of the backend service. The object is installed as the target
 * of a Theia `RpcProxyFactory`; its public methods are callable by the frontend proxy, and
 * `client` is the reverse proxy used for push notifications.
 */
export declare class WonderRpcSession {
    protected readonly service: WonderBackendService;
    protected readonly client: WonderFrontendClient;
    constructor(service: WonderBackendService, client: WonderFrontendClient);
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
    codeFileImpact(root: string, path: string, direction: string, depth: number, limit: number): Promise<WonderResult<FileImpactDto>>;
    codeSymbolImpact(root: string, path: string, name: string, direction: string, depth: number, limit: number): Promise<WonderResult<SymbolImpactDto>>;
    codeEdges(root: string): Promise<WonderResult<CodeEdgesDto>>;
    codeStats(root: string): Promise<WonderResult<CodeStatsDto>>;
    semanticStatus(root: string): Promise<WonderResult<SemanticStatusDto>>;
    semanticQuery(root: string, kind: SemanticQueryKind, path: string, line: number, name?: string): Promise<WonderResult<SemanticAnswerDto>>;
    resolutionDiagnostics(root: string): Promise<WonderResult<ResolutionDiagnosticsDto>>;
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
    restartEngine(root: string): Promise<WonderResult<StatusDto>>;
    getEngineLogs(root: string): Promise<WonderResult<EngineLogEntry[]>>;
    updateCheck(): Promise<WonderResult<UpdateCheckResult>>;
    updateInstall(version: string): Promise<WonderResult<UpdateInstallResult>>;
    dispose(): void;
}
//# sourceMappingURL=wonder-rpc-session.d.ts.map