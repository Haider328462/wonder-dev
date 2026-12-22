/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common';
import { RemoteConnectionProvider } from '@theia/core/lib/browser/messaging';
import { fromErrorPayload, WonderError, WonderErrorCodes, WONDER_RPC_PATH } from '../common/wonder-protocol.js';
/**
 * Frontend access point to the Wonder engine. Talks to the Theia backend exclusively through
 * the workbench RPC channel (no HTTP, no ports) and re-emits engine push notifications.
 */
let WonderClientService = class WonderClientService {
    fireAccountsChanged() {
        this.onAccountsChangedEmitter.fire();
    }
    constructor(connectionProvider) {
        this.connectionProvider = connectionProvider;
        this.onStatusChangedEmitter = new Emitter();
        this.onStatusChanged = this.onStatusChangedEmitter.event;
        this.onGraphChangedEmitter = new Emitter();
        this.onGraphChanged = this.onGraphChangedEmitter.event;
        this.onDiagnosticsAddedEmitter = new Emitter();
        this.onDiagnosticsAdded = this.onDiagnosticsAddedEmitter.event;
        this.onEngineLogEmitter = new Emitter();
        this.onEngineLog = this.onEngineLogEmitter.event;
        this.onEngineStateEmitter = new Emitter();
        this.onEngineState = this.onEngineStateEmitter.event;
        this.onUpdateProgressEmitter = new Emitter();
        this.onUpdateProgress = this.onUpdateProgressEmitter.event;
        this.onConnectionLostEmitter = new Emitter();
        this.onConnectionLost = this.onConnectionLostEmitter.event;
        this.onAccountsChangedEmitter = new Emitter();
        /** Fired by the Accounts panel after a switch/default change so the status bar can refresh. */
        this.onAccountsChanged = this.onAccountsChangedEmitter.event;
    }
    getProxy() {
        if (!this.proxy) {
            const target = {
                onGraphChanged: event => this.onGraphChangedEmitter.fire(event),
                onStatusChanged: event => this.onStatusChangedEmitter.fire(event),
                onDiagnosticsAdded: event => this.onDiagnosticsAddedEmitter.fire(event),
                onEngineLog: event => this.onEngineLogEmitter.fire(event),
                onEngineState: event => this.onEngineStateEmitter.fire(event),
                onUpdateProgress: event => this.onUpdateProgressEmitter.fire(event)
            };
            const proxy = this.connectionProvider.createProxy(WONDER_RPC_PATH, target);
            if (proxy.onDidCloseConnection) {
                proxy.onDidCloseConnection(() => this.onConnectionLostEmitter.fire());
            }
            this.proxy = proxy;
        }
        return this.proxy;
    }
    withTimeout(promise, ms, label) {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new WonderError(WonderErrorCodes.REQUEST_TIMEOUT, 'REQUEST_TIMEOUT', `The Wonder engine did not answer "${label}" within ${Math.round(ms / 1000)}s`, { label, timeoutMs: ms })), ms);
        });
        return Promise.race([promise, timeout]).finally(() => {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        });
    }
    async invoke(label, call, timeoutMs = 30000) {
        const proxy = this.getProxy();
        let result;
        try {
            result = await this.withTimeout(call(proxy), timeoutMs, label);
        }
        catch (error) {
            if (error instanceof WonderError) {
                throw error;
            }
            throw new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', `Could not reach the Wonder backend while running "${label}": ${error instanceof Error ? error.message : String(error)}`, undefined, true);
        }
        if (!result || typeof result !== 'object' || !('ok' in result)) {
            throw new WonderError(WonderErrorCodes.INTERNAL_ERROR, 'INTERNAL_ERROR', `Unexpected response from the Wonder backend while running "${label}"`);
        }
        if (!result.ok) {
            throw fromErrorPayload(result.error);
        }
        return result.value;
    }
    attach(root, options = {}) {
        return this.invoke('attach', proxy => proxy.attach(root, options), 45000);
    }
    async detach(root) {
        try {
            await this.withTimeout(this.getProxy().detach(root), 10000, 'detach');
        }
        catch (_a) {
            // The backend drops sessions when the RPC connection closes anyway.
        }
    }
    getStatus(root) {
        return this.invoke('status', proxy => proxy.getStatus(root), 20000);
    }
    graphView(root, focus, depth, hidden) {
        return this.invoke('graph', proxy => proxy.graphView(root, focus, depth, hidden), 30000);
    }
    treeList(root, path) {
        return this.invoke('tree', proxy => proxy.treeList(root, path), 20000);
    }
    search(root, query) {
        return this.invoke('search', proxy => proxy.search(root, query), 20000);
    }
    nodeGet(root, path) {
        return this.invoke('node', proxy => proxy.nodeGet(root, path), 20000);
    }
    ignoreExplain(root, path) {
        return this.invoke('explain', proxy => proxy.ignoreExplain(root, path), 20000);
    }
    filePreview(root, path) {
        return this.invoke('preview', proxy => proxy.filePreview(root, path), 20000);
    }
    changesList(root, limit = 20) {
        return this.invoke('changes', proxy => proxy.changesList(root, limit), 20000);
    }
    diagnosticsList(root, limit = 50) {
        return this.invoke('diagnostics', proxy => proxy.diagnosticsList(root, limit), 20000);
    }
    exclusionsGet(root) {
        return this.invoke('exclusions', proxy => proxy.exclusionsGet(root), 20000);
    }
    exportPreview(root) {
        return this.invoke('export preview', proxy => proxy.exportPreview(root), 20000);
    }
    exportSnapshot(root) {
        return this.invoke('export snapshot', proxy => proxy.exportSnapshot(root), 90000);
    }
    rescan(root) {
        return this.invoke('rescan', proxy => proxy.rescan(root), 20000);
    }
    codeInfo(root, path) {
        return this.invoke('code info', proxy => proxy.codeInfo(root, path), 20000);
    }
    codeUsages(root, path, name) {
        return this.invoke('code usages', proxy => proxy.codeUsages(root, path, name), 20000);
    }
    codeEdges(root) {
        return this.invoke('code edges', proxy => proxy.codeEdges(root), 30000);
    }
    codeStats(root) {
        return this.invoke('code stats', proxy => proxy.codeStats(root), 15000);
    }
    codeFileImpact(root, path, direction, depth, limit) {
        return this.invoke('code file impact', proxy => proxy.codeFileImpact(root, path, direction, depth, limit), 30000);
    }
    codeSymbolImpact(root, path, name, direction, depth, limit) {
        return this.invoke('code symbol impact', proxy => proxy.codeSymbolImpact(root, path, name, direction, depth, limit), 30000);
    }
    gitAvailability(root) {
        return this.invoke('git availability', proxy => proxy.gitAvailability(root), 15000);
    }
    gitStatus(root, includeUntracked, limit) {
        return this.invoke('git status', proxy => proxy.gitStatus(root, includeUntracked, limit), 30000);
    }
    gitHistory(root, limit, maxFilesPerCommit, pathFilter) {
        return this.invoke('git history', proxy => proxy.gitHistory(root, limit, maxFilesPerCommit, pathFilter), 30000);
    }
    gitCompare(root, base, target, limit) {
        return this.invoke('git compare', proxy => proxy.gitCompare(root, base, target, limit), 30000);
    }
    gitChangedSymbols(root, includeUntracked, limit) {
        return this.invoke('git changed symbols', proxy => proxy.gitChangedSymbols(root, includeUntracked, limit), 30000);
    }
    gitChangeImpact(root, direction, depth, limit, includeUntracked) {
        return this.invoke('git change impact', proxy => proxy.gitChangeImpact(root, direction, depth, limit, includeUntracked), 30000);
    }
    accountsList(root) {
        return this.invoke('accounts list', proxy => proxy.accountsList(root), 15000);
    }
    accountsCurrent(root) {
        return this.invoke('accounts current', proxy => proxy.accountsCurrent(root), 15000);
    }
    accountsCreate(root, request) {
        return this.invoke('accounts create', proxy => proxy.accountsCreate(root, request), 15000);
    }
    accountsDelete(root, request) {
        return this.invoke('accounts delete', proxy => proxy.accountsDelete(root, request), 15000);
    }
    accountsSetDefault(root, request) {
        return this.invoke('accounts set-default', proxy => proxy.accountsSetDefault(root, request), 15000);
    }
    accountsSwitch(root, request) {
        return this.invoke('accounts switch', proxy => proxy.accountsSwitch(root, request), 30000);
    }
    accountsStatus(root) {
        return this.invoke('accounts status', proxy => proxy.accountsStatus(root), 15000);
    }
    semanticStatus(root) {
        return this.invoke('semantic status', proxy => proxy.semanticStatus(root), 20000);
    }
    semanticQuery(root, kind, path, line, name) {
        return this.invoke(`semantic ${kind}`, proxy => proxy.semanticQuery(root, kind, path, line, name), 95000);
    }
    resolutionDiagnostics(root) {
        return this.invoke('resolution diagnostics', proxy => proxy.resolutionDiagnostics(root), 20000);
    }
    sigOverview(root) {
        return this.invoke('sig overview', proxy => proxy.sigOverview(root), 20000);
    }
    sigFind(root, query, kind, limit = 50) {
        return this.invoke('sig find', proxy => proxy.sigFind(root, query, kind, limit), 20000);
    }
    sigNode(root, reference) {
        return this.invoke('sig node', proxy => proxy.sigNode(root, reference), 20000);
    }
    sigContext(root, reference, hops = 2) {
        return this.invoke('sig context', proxy => proxy.sigContext(root, reference, hops), 30000);
    }
    sigDependencies(root, reference, depth = 2, limit = 200, includeLowConfidence = true) {
        return this.invoke('sig dependencies', proxy => proxy.sigDependencies(root, reference, depth, limit, includeLowConfidence), 30000);
    }
    sigReferences(root, reference, depth = 2, limit = 200, includeLowConfidence = true) {
        return this.invoke('sig references', proxy => proxy.sigReferences(root, reference, depth, limit, includeLowConfidence), 30000);
    }
    sigImpact(root, reference, direction = 'dependents', depth = 2, limit = 200) {
        return this.invoke('sig impact', proxy => proxy.sigImpact(root, reference, direction, depth, limit), 30000);
    }
    sigTrace(root, from, to, depth = 4) {
        return this.invoke('sig trace', proxy => proxy.sigTrace(root, from, to, depth), 30000);
    }
    sigFeature(root, reference, hops = 2) {
        return this.invoke('sig feature', proxy => proxy.sigFeature(root, reference, hops), 30000);
    }
    sigTests(root, reference, depth = 2, limit = 200) {
        return this.invoke('sig tests', proxy => proxy.sigTests(root, reference, depth, limit), 30000);
    }
    sigChanges(root, sinceGeneration = 0, limit = 500) {
        return this.invoke('sig changes', proxy => proxy.sigChanges(root, sinceGeneration, limit), 30000);
    }
    sigVerify(root, commands = []) {
        return this.invoke('sig verify', proxy => proxy.sigVerify(root, commands), 10 * 60000);
    }
    sigUpdate(root) {
        return this.invoke('sig update', proxy => proxy.sigUpdate(root), 20000);
    }
    sigEvidence(root, reference) {
        return this.invoke('sig evidence', proxy => proxy.sigEvidence(root, reference), 30000);
    }
    sigRuntimeRecord(root, events) {
        return this.invoke('sig runtime record', proxy => proxy.sigRuntimeRecord(root, events), 30000);
    }
    sigDeclareNode(root, request) {
        return this.invoke('sig declare node', proxy => proxy.sigDeclareNode(root, request), 20000);
    }
    sigDeclareEdge(root, request) {
        return this.invoke('sig declare edge', proxy => proxy.sigDeclareEdge(root, request), 20000);
    }
    sigExport(root) {
        return this.invoke('sig export', proxy => proxy.sigExport(root), 90000);
    }
    sigCoverage(root) {
        return this.invoke('sig coverage', proxy => proxy.sigCoverage(root), 15000);
    }
    sigHistory(root, limit = 200) {
        return this.invoke('sig history', proxy => proxy.sigHistory(root, limit), 15000);
    }
    sigRuntimeDivergence(root) {
        return this.invoke('sig runtime divergence', proxy => proxy.sigRuntimeDivergence(root), 15000);
    }
    restartEngine(root) {
        return this.invoke('restart engine', proxy => proxy.restartEngine(root), 45000);
    }
    getEngineLogs(root) {
        return this.invoke('engine logs', proxy => proxy.getEngineLogs(root), 15000);
    }
    updateCheck() {
        return this.invoke('update check', proxy => proxy.updateCheck(), 25000);
    }
    updateInstall(version) {
        return this.invoke('update install', proxy => proxy.updateInstall(version), 15 * 60000);
    }
};
WonderClientService = __decorate([
    injectable(),
    __param(0, inject(RemoteConnectionProvider))
], WonderClientService);
export { WonderClientService };
//# sourceMappingURL=wonder-client-service.js.map