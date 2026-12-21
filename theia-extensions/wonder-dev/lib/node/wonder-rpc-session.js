/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
/**
 * One RPC connection's view of the backend service. The object is installed as the target
 * of a Theia `RpcProxyFactory`; its public methods are callable by the frontend proxy, and
 * `client` is the reverse proxy used for push notifications.
 */
export class WonderRpcSession {
    constructor(service, client) {
        this.service = service;
        this.client = client;
    }
    attach(root, options) {
        return this.service.attach(root, options !== null && options !== void 0 ? options : {}, this.client);
    }
    detach(root) {
        return this.service.detach(root);
    }
    getStatus(root) {
        return this.service.getStatus(root, this.client);
    }
    graphView(root, focus, depth, hidden) {
        return this.service.graphView(root, this.client, focus, depth, hidden);
    }
    treeList(root, path) {
        return this.service.treeList(root, this.client, path);
    }
    search(root, query) {
        return this.service.search(root, this.client, query);
    }
    nodeGet(root, path) {
        return this.service.nodeGet(root, this.client, path);
    }
    ignoreExplain(root, path) {
        return this.service.ignoreExplain(root, this.client, path);
    }
    filePreview(root, path) {
        return this.service.filePreview(root, this.client, path);
    }
    changesList(root, limit) {
        return this.service.changesList(root, this.client, limit);
    }
    diagnosticsList(root, limit) {
        return this.service.diagnosticsList(root, this.client, limit);
    }
    exclusionsGet(root) {
        return this.service.exclusionsGet(root, this.client);
    }
    exportPreview(root) {
        return this.service.exportPreview(root, this.client);
    }
    exportSnapshot(root) {
        return this.service.exportSnapshot(root, this.client);
    }
    rescan(root) {
        return this.service.rescan(root, this.client);
    }
    codeInfo(root, path) {
        return this.service.codeInfo(root, this.client, path);
    }
    codeUsages(root, path, name) {
        return this.service.codeUsages(root, this.client, path, name);
    }
    codeFileImpact(root, path, direction, depth, limit) {
        return this.service.codeFileImpact(root, this.client, path, direction, depth, limit);
    }
    codeSymbolImpact(root, path, name, direction, depth, limit) {
        return this.service.codeSymbolImpact(root, this.client, path, name, direction, depth, limit);
    }
    codeEdges(root) {
        return this.service.codeEdges(root, this.client);
    }
    codeStats(root) {
        return this.service.codeStats(root, this.client);
    }
    semanticStatus(root) {
        return this.service.semanticStatus(root, this.client);
    }
    semanticQuery(root, kind, path, line, name) {
        return this.service.semanticQuery(root, this.client, kind, path, line, name);
    }
    resolutionDiagnostics(root) {
        return this.service.resolutionDiagnostics(root, this.client);
    }
    gitAvailability(root) {
        return this.service.gitAvailability(root, this.client);
    }
    gitStatus(root, includeUntracked, limit) {
        return this.service.gitStatus(root, this.client, includeUntracked, limit);
    }
    gitHistory(root, limit, maxFilesPerCommit, pathFilter) {
        return this.service.gitHistory(root, this.client, limit, maxFilesPerCommit, pathFilter);
    }
    gitCompare(root, base, target, limit) {
        return this.service.gitCompare(root, this.client, base, target, limit);
    }
    gitChangedSymbols(root, includeUntracked, limit) {
        return this.service.gitChangedSymbols(root, this.client, includeUntracked, limit);
    }
    gitChangeImpact(root, direction, depth, limit, includeUntracked) {
        return this.service.gitChangeImpact(root, this.client, direction, depth, limit, includeUntracked);
    }
    accountsList(root) {
        return this.service.accountsList(root, this.client);
    }
    accountsCurrent(root) {
        return this.service.accountsCurrent(root, this.client);
    }
    accountsCreate(root, request) {
        return this.service.accountsCreate(root, this.client, request);
    }
    accountsDelete(root, request) {
        return this.service.accountsDelete(root, this.client, request);
    }
    accountsSetDefault(root, request) {
        return this.service.accountsSetDefault(root, this.client, request);
    }
    accountsSwitch(root, request) {
        return this.service.accountsSwitch(root, this.client, request);
    }
    accountsStatus(root) {
        return this.service.accountsStatus(root, this.client);
    }
    restartEngine(root) {
        return this.service.restartEngine(root, this.client);
    }
    getEngineLogs(root) {
        return this.service.getEngineLogs(root, this.client);
    }
    updateCheck() {
        return this.service.updateCheck(this.client);
    }
    updateInstall(version) {
        return this.service.updateInstall(version, this.client);
    }
    dispose() {
        this.service.disconnectClient(this.client);
    }
}
//# sourceMappingURL=wonder-rpc-session.js.map