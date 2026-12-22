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
import * as fs from 'fs';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common';
import { WONDER_APP_VERSION, WonderError, WonderErrorCodes, toErrorPayload } from '../common/wonder-protocol.js';
import { resolveDaemonBinary, WonderDaemonClient } from './wonder-daemon-client.js';
import { WonderUpdateService } from './wonder-update-service.js';
const MAX_CONSECUTIVE_FAILURES = 5;
const MAX_LOG_ENTRIES = 500;
const IDLE_STOP_DELAY_MS = 15000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const EXPORT_TIMEOUT_MS = 60000;
function toWonderError(error) {
    if (error instanceof WonderError) {
        return error;
    }
    if (error instanceof Error) {
        return new WonderError(WonderErrorCodes.INTERNAL_ERROR, 'INTERNAL_ERROR', error.message);
    }
    return new WonderError(WonderErrorCodes.INTERNAL_ERROR, 'INTERNAL_ERROR', String(error));
}
function isFatalInitError(error) {
    return error.errorName === 'PROTOCOL_VERSION_MISMATCH'
        || error.errorName === 'WORKSPACE_INVALID'
        || error.code === WonderErrorCodes.PROTOCOL_VERSION_MISMATCH
        || error.code === WonderErrorCodes.WORKSPACE_INVALID;
}
/** Resolve and validate a workspace root to a canonical absolute directory. */
async function canonicalRoot(rawRoot) {
    if (!rawRoot || !rawRoot.trim()) {
        throw new WonderError(WonderErrorCodes.WORKSPACE_INVALID, 'WORKSPACE_INVALID', 'workspace root is empty', { root: rawRoot });
    }
    if (!rawRoot.startsWith('/')) {
        throw new WonderError(WonderErrorCodes.WORKSPACE_INVALID, 'WORKSPACE_INVALID', 'workspace root must be an absolute path', { root: rawRoot });
    }
    let real;
    try {
        real = await fs.promises.realpath(rawRoot);
    }
    catch (error) {
        throw new WonderError(WonderErrorCodes.WORKSPACE_INVALID, 'WORKSPACE_INVALID', `workspace root is not accessible: ${rawRoot}`, { root: rawRoot, cause: error instanceof Error ? error.message : String(error) });
    }
    try {
        const stat = await fs.promises.stat(real);
        if (!stat.isDirectory()) {
            throw new WonderError(WonderErrorCodes.WORKSPACE_INVALID, 'WORKSPACE_INVALID', `workspace root is not a directory: ${rawRoot}`, { root: rawRoot });
        }
    }
    catch (error) {
        if (error instanceof WonderError) {
            throw error;
        }
        throw new WonderError(WonderErrorCodes.WORKSPACE_INVALID, 'WORKSPACE_INVALID', `workspace root is not accessible: ${rawRoot}`, { root: rawRoot });
    }
    return real;
}
/**
 * Owns one engine daemon for one workspace root: lifecycle, restart backoff, cached status,
 * log ring buffer and fan-out of daemon notifications to connected frontend clients.
 */
class RootSession {
    constructor(root, logger, onDisposed) {
        this.root = root;
        this.logger = logger;
        this.onDisposed = onDisposed;
        this.state = 'stopped';
        this.restarts = 0;
        this.consecutiveFailures = 0;
        this.desiredRespectGitignore = true;
        this.stopRequested = false;
        this.disposed = false;
        this.subscribers = new Set();
        this.logs = [];
    }
    get subscriberCount() {
        return this.subscribers.size;
    }
    get currentState() {
        return this.state;
    }
    addSubscriber(client) {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
        this.subscribers.add(client);
    }
    removeSubscriber(client) {
        var _a, _b;
        if (!this.subscribers.delete(client)) {
            return;
        }
        if (this.subscribers.size === 0 && !this.disposed) {
            if (this.idleTimer) {
                clearTimeout(this.idleTimer);
            }
            this.idleTimer = setTimeout(() => {
                this.idleTimer = undefined;
                if (this.subscribers.size === 0) {
                    this.logger.info(`[wonder] no clients left for ${this.root}; stopping engine`);
                    void this.dispose();
                }
            }, IDLE_STOP_DELAY_MS);
            (_b = (_a = this.idleTimer).unref) === null || _b === void 0 ? void 0 : _b.call(_a);
        }
    }
    async configure(options) {
        var _a;
        const desired = (_a = options.respectGitignore) !== null && _a !== void 0 ? _a : true;
        if (desired === this.desiredRespectGitignore) {
            return;
        }
        this.desiredRespectGitignore = desired;
        if (this.state === 'ready' && this.daemon && this.startedRespectGitignore !== desired) {
            try {
                await this.restart();
            }
            catch (_b) {
                // The failure is recorded in session state and broadcast to clients.
            }
        }
    }
    getCachedStatus() {
        return this.status;
    }
    getLogs() {
        return [...this.logs];
    }
    /** Start the engine if it is not running. `force` retries fatal/failed/backoff states immediately. */
    async ensureStarted(force = false) {
        if (this.disposed || this.stopRequested) {
            throw this.unavailableError();
        }
        if (this.state === 'ready' && this.daemon) {
            return;
        }
        if (this.state === 'starting' && this.startPromise) {
            await this.startPromise;
            if (this.currentState === 'ready') {
                return;
            }
            throw this.unavailableError();
        }
        if (this.state === 'fatal' && !force) {
            throw this.unavailableError();
        }
        if (this.state === 'restarting' && !force) {
            throw this.unavailableError();
        }
        if (this.state === 'failed' && !force) {
            throw this.unavailableError();
        }
        if (force) {
            this.clearRestartTimer();
            if (this.state === 'failed') {
                this.consecutiveFailures = 0;
            }
        }
        await this.runStart();
    }
    runStart() {
        if (this.startPromise) {
            return this.startPromise;
        }
        const promise = this.doStart().finally(() => {
            if (this.startPromise === promise) {
                this.startPromise = undefined;
            }
        });
        this.startPromise = promise;
        return promise;
    }
    async doStart() {
        if (this.disposed || this.stopRequested) {
            throw this.unavailableError();
        }
        this.clearRestartTimer();
        let binaryPath;
        try {
            const binary = resolveDaemonBinary();
            binaryPath = binary.path;
        }
        catch (error) {
            const werr = new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', error instanceof Error ? error.message : String(error), { root: this.root });
            this.lastError = werr;
            this.appendLog('ERROR', werr.message);
            this.setState('failed', werr.message);
            throw werr;
        }
        this.setState('starting', 'Starting engine…');
        const client = new WonderDaemonClient({
            root: this.root,
            binaryPath,
            respectGitignore: this.desiredRespectGitignore,
            clientName: 'wonder-dev-ide',
            clientVersion: WONDER_APP_VERSION
        });
        this.startedRespectGitignore = this.desiredRespectGitignore;
        this.daemon = client;
        client.onLog = entry => this.appendLog(entry.level, entry.message);
        client.onNotification = (method, params) => this.handleNotification(method, params);
        client.onExit = info => this.handleExit(client, info);
        try {
            const init = await client.start();
            if (this.daemon !== client || this.disposed || this.stopRequested) {
                return;
            }
            this.status = init.initialStatus;
            this.lastError = undefined;
            this.consecutiveFailures = 0;
            this.setState('ready');
            this.logger.info(`[wonder] engine ready for ${this.root} (v${init.engineVersion}, generation ${init.initialStatus.generation})`);
            this.appendLog('INFO', `Engine ready (v${init.engineVersion}, protocol ${init.protocolVersion}) for ${this.root}`);
            this.broadcast('onStatusChanged', { root: this.root, status: init.initialStatus });
        }
        catch (error) {
            const werr = toWonderError(error);
            if (this.daemon === client) {
                this.daemon = undefined;
            }
            try {
                client.dispose();
            }
            catch (_a) {
                // ignore
            }
            if (this.disposed || this.stopRequested) {
                return;
            }
            this.lastError = werr;
            this.appendLog('ERROR', `Engine failed to start: ${werr.message}`);
            this.logger.error(`[wonder] engine failed to start for ${this.root}: ${werr.message}`);
            if (isFatalInitError(werr)) {
                this.setState('fatal', werr.message);
                throw werr;
            }
            this.scheduleRestart();
            throw werr;
        }
    }
    scheduleRestart() {
        var _a, _b, _c, _d;
        if (this.disposed || this.stopRequested) {
            return;
        }
        this.clearRestartTimer();
        this.consecutiveFailures++;
        if (this.consecutiveFailures > MAX_CONSECUTIVE_FAILURES) {
            this.setState('failed', (_b = (_a = this.lastError) === null || _a === void 0 ? void 0 : _a.message) !== null && _b !== void 0 ? _b : 'engine failed repeatedly');
            return;
        }
        const delay = Math.min(30000, 500 * Math.pow(2, this.consecutiveFailures - 1));
        const attempt = this.consecutiveFailures;
        this.setState('restarting', `Restarting engine (attempt ${attempt} of ${MAX_CONSECUTIVE_FAILURES}) in ${(delay / 1000).toFixed(1)}s`);
        this.restartTimer = setTimeout(() => {
            this.restartTimer = undefined;
            if (this.disposed || this.stopRequested) {
                return;
            }
            this.runStart().catch(() => {
                // doStart already scheduled the next attempt or recorded a fatal state.
            });
        }, delay);
        (_d = (_c = this.restartTimer).unref) === null || _d === void 0 ? void 0 : _d.call(_c);
    }
    handleExit(client, info) {
        if (this.daemon !== client) {
            return;
        }
        this.daemon = undefined;
        if (this.disposed || this.stopRequested) {
            this.setState('stopped');
            return;
        }
        if (this.state !== 'ready') {
            // Initialization failure is handled in doStart's catch block.
            return;
        }
        const description = `Engine process exited unexpectedly (${info.code !== null ? `code ${info.code}` : ''}${info.code !== null && info.signal ? ', ' : ''}${info.signal ? `signal ${info.signal}` : ''}${info.code === null && !info.signal ? 'unknown reason' : ''})`;
        const werr = new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', description, { code: info.code, signal: info.signal, root: this.root });
        this.lastError = werr;
        this.restarts++;
        this.appendLog('ERROR', description);
        this.logger.warn(`[wonder] ${description} for ${this.root}; scheduling restart`);
        this.scheduleRestart();
    }
    async restart() {
        if (this.disposed) {
            throw this.unavailableError();
        }
        this.clearRestartTimer();
        this.clearIdleTimer();
        this.consecutiveFailures = 0;
        this.stopRequested = false;
        const old = this.daemon;
        this.daemon = undefined;
        if (old) {
            try {
                await old.close();
            }
            catch (_a) {
                // ignore
            }
        }
        this.appendLog('INFO', 'Restarting engine on request');
        await this.runStart();
    }
    async stop() {
        this.stopRequested = true;
        this.clearRestartTimer();
        this.clearIdleTimer();
        const old = this.daemon;
        this.daemon = undefined;
        if (old) {
            try {
                await old.close();
            }
            catch (_a) {
                // ignore
            }
        }
        this.setState('stopped');
    }
    async dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        await this.stop();
        this.subscribers.clear();
        this.onDisposed();
    }
    clearRestartTimer() {
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = undefined;
        }
    }
    clearIdleTimer() {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
    }
    unavailableError() {
        if (this.lastError) {
            return new WonderError(this.lastError.code, this.lastError.errorName, this.lastError.message, this.lastError.data);
        }
        const detail = this.stateMessage ? `: ${this.stateMessage}` : '';
        return new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', `Wonder engine is not available (${this.state}) for ${this.root}${detail}`, { root: this.root, state: this.state });
    }
    setState(state, message) {
        this.state = state;
        this.stateMessage = message;
        this.broadcast('onEngineState', {
            root: this.root,
            state,
            message,
            restarts: this.restarts
        });
    }
    appendLog(level, message) {
        const entry = { atMs: Date.now(), level, message };
        this.logs.push(entry);
        if (this.logs.length > MAX_LOG_ENTRIES) {
            this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
        }
        this.broadcast('onEngineLog', Object.assign({ root: this.root }, entry));
    }
    broadcast(method, payload) {
        for (const client of this.subscribers) {
            try {
                const fn = client[method];
                if (typeof fn === 'function') {
                    const result = fn.call(client, payload);
                    if (result && typeof result.catch === 'function') {
                        result.catch(() => { });
                    }
                }
            }
            catch (_a) {
                // A closed proxy must never break the daemon fan-out.
            }
        }
    }
    handleNotification(method, params) {
        var _a, _b, _c, _d, _e;
        if (!params || typeof params !== 'object') {
            return;
        }
        switch (method) {
            case 'graph.changed': {
                const event = {
                    root: this.root,
                    generation: Number((_a = params.generation) !== null && _a !== void 0 ? _a : 0),
                    atMs: Number((_b = params.atMs) !== null && _b !== void 0 ? _b : 0),
                    reset: Boolean(params.reset),
                    addedCount: Number((_c = params.addedCount) !== null && _c !== void 0 ? _c : 0),
                    removedCount: Number((_d = params.removedCount) !== null && _d !== void 0 ? _d : 0),
                    renamedCount: Number((_e = params.renamedCount) !== null && _e !== void 0 ? _e : 0),
                    paths: params.paths
                };
                this.broadcast('onGraphChanged', event);
                break;
            }
            case 'status.changed': {
                const status = params;
                this.status = status;
                this.broadcast('onStatusChanged', { root: this.root, status });
                break;
            }
            case 'diagnostics.added': {
                const items = Array.isArray(params.items) ? params.items : [];
                for (const item of items) {
                    const level = typeof (item === null || item === void 0 ? void 0 : item.level) === 'string' ? item.level : 'info';
                    const message = typeof (item === null || item === void 0 ? void 0 : item.message) === 'string' ? item.message : '';
                    if (message) {
                        this.appendLog(level.toUpperCase(), message);
                    }
                }
                this.broadcast('onDiagnosticsAdded', { root: this.root, items });
                break;
            }
            default:
                break;
        }
    }
    async request(method, params, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
        await this.ensureStarted(false);
        const daemon = this.daemon;
        if (!daemon) {
            throw this.unavailableError();
        }
        try {
            return await daemon.request(method, params, timeoutMs);
        }
        catch (error) {
            const werr = toWonderError(error);
            if (werr.transport) {
                // A dead or wedged transport is restarted through the normal exit path.
                daemon.kill();
            }
            throw werr;
        }
    }
}
/**
 * Backend service behind the Theia RPC channel. Keeps one engine daemon per workspace root,
 * proxies queries, and forwards daemon notifications to every connected frontend client.
 */
let WonderBackendService = class WonderBackendService {
    constructor(logger) {
        this.logger = logger;
        this.sessions = new Map();
        this.updateClients = new Set();
        this.logger.info('[wonder] backend service initialized');
        this.updater = new WonderUpdateService(message => this.logger.info(`[wonder] ${message}`), event => this.broadcastUpdateProgress(event));
        this.startOrphanWatchdog();
    }
    /**
     * If the Electron main process dies uncleanly (SIGKILL, crash), this backend is
     * reparented to init/systemd but keeps running — along with every wonder-daemon
     * it spawned. Detect the reparenting and shut down so daemons see stdin EOF and
     * exit instead of lingering as orphans. Linux only: reads /proc/self/stat.
     */
    startOrphanWatchdog() {
        if (process.platform !== 'linux' || this.orphanWatchdog) {
            return;
        }
        const originalPpid = process.ppid;
        this.orphanWatchdog = setInterval(() => {
            let ppid;
            try {
                const stat = fs.readFileSync('/proc/self/stat', 'utf8');
                // Format: "pid (comm) state ppid ..." — comm may contain spaces/parens.
                ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
            }
            catch (_a) {
                return; // /proc unavailable; leave the watchdog armed but inert.
            }
            if (!Number.isFinite(ppid) || ppid === originalPpid) {
                return;
            }
            this.logger.warn(`[wonder] parent process ${originalPpid} is gone (reparented to ${ppid}); shutting down engine sessions`);
            if (this.orphanWatchdog) {
                clearInterval(this.orphanWatchdog);
                this.orphanWatchdog = undefined;
            }
            this.onStop();
            // Daemons also exit on stdin EOF once this process exits; the delay only
            // gives graceful `shutdown` RPCs a moment to complete.
            setTimeout(() => process.exit(0), 3000).unref();
        }, 5000);
        this.orphanWatchdog.unref();
    }
    onStop() {
        const sessions = [...this.sessions.values()];
        this.sessions.clear();
        void Promise.allSettled(sessions.map(session => session.dispose()));
    }
    async sessionFor(rawRoot, client, options, forceStart = false) {
        const root = await canonicalRoot(rawRoot);
        let session = this.sessions.get(root);
        if (!session) {
            const created = new RootSession(root, this.logger, () => {
                if (this.sessions.get(root) === created) {
                    this.sessions.delete(root);
                }
            });
            this.sessions.set(root, created);
            session = created;
        }
        session.addSubscriber(client);
        if (options) {
            await session.configure(options);
        }
        if (forceStart) {
            await session.ensureStarted(true);
        }
        return session;
    }
    async withResult(fn) {
        try {
            return { ok: true, value: await fn() };
        }
        catch (error) {
            return { ok: false, error: toErrorPayload(error) };
        }
    }
    /** Register a client connection for a workspace root and start indexing. */
    async attach(rawRoot, options, client) {
        return this.withResult(async () => {
            const session = await this.sessionFor(rawRoot, client, options !== null && options !== void 0 ? options : {});
            await session.ensureStarted(false);
            const status = await session.request('status.get', {});
            return Object.assign(Object.assign({}, status), { root: session.root });
        });
    }
    /** Stop the engine for a workspace root (workspace closed or switched). */
    async detach(rawRoot) {
        try {
            const root = await canonicalRoot(rawRoot);
            const session = this.sessions.get(root);
            if (session) {
                this.sessions.delete(root);
                await session.dispose();
            }
        }
        catch (_a) {
            // Detaching an invalid or already-gone root is a no-op.
        }
    }
    /** Called when a frontend RPC connection closes. */
    disconnectClient(client) {
        this.updateClients.delete(client);
        for (const session of this.sessions.values()) {
            session.removeSubscriber(client);
        }
    }
    broadcastUpdateProgress(event) {
        for (const client of this.updateClients) {
            try {
                client.onUpdateProgress(event);
            }
            catch (_a) {
                // A disconnected client must not break an update in progress.
            }
        }
    }
    /** Check the latest release manifest for a newer version. */
    async updateCheck(client) {
        this.updateClients.add(client);
        return this.withResult(() => this.updater.check());
    }
    /** Download, verify, stage and install the latest release, then restart the app. */
    async updateInstall(version, client) {
        this.updateClients.add(client);
        return this.withResult(() => this.updater.install(version));
    }
    async call(rawRoot, client, method, params, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
        return this.withResult(async () => {
            const session = await this.sessionFor(rawRoot, client);
            return session.request(method, params, timeoutMs);
        });
    }
    async getStatus(root, client) {
        return this.withResult(async () => {
            const session = await this.sessionFor(root, client);
            const status = await session.request('status.get', {});
            return Object.assign(Object.assign({}, status), { root: session.root });
        });
    }
    async graphView(root, client, focus, depth, hidden) {
        return this.call(root, client, 'graph.view', { focus, depth, hidden });
    }
    async treeList(root, client, path) {
        return this.call(root, client, 'tree.list', { path });
    }
    async search(root, client, query) {
        return this.call(root, client, 'search.query', { query });
    }
    async nodeGet(root, client, path) {
        return this.call(root, client, 'node.get', { path });
    }
    async ignoreExplain(root, client, path) {
        return this.call(root, client, 'ignore.explain', { path });
    }
    async filePreview(root, client, path) {
        return this.call(root, client, 'file.preview', { path });
    }
    async changesList(root, client, limit) {
        return this.call(root, client, 'changes.list', { limit });
    }
    async diagnosticsList(root, client, limit) {
        return this.call(root, client, 'diagnostics.list', { limit });
    }
    async exclusionsGet(root, client) {
        return this.call(root, client, 'exclusions.get', {});
    }
    async exportPreview(root, client) {
        return this.call(root, client, 'export.preview', {});
    }
    async exportSnapshot(root, client) {
        return this.call(root, client, 'export.snapshot', {}, EXPORT_TIMEOUT_MS);
    }
    async rescan(root, client) {
        return this.call(root, client, 'workspace.rescan', {});
    }
    async codeInfo(root, client, path) {
        return this.call(root, client, 'code.info', { path });
    }
    async codeUsages(root, client, path, name) {
        return this.call(root, client, 'code.usages', { path, name });
    }
    async codeFileImpact(root, client, path, direction, depth, limit) {
        return this.call(root, client, 'code.impact.file', { path, direction, depth, limit });
    }
    async codeSymbolImpact(root, client, path, name, direction, depth, limit) {
        return this.call(root, client, 'code.impact.symbol', { path, name, direction, depth, limit });
    }
    async codeEdges(root, client) {
        return this.call(root, client, 'code.edges', {});
    }
    async codeStats(root, client) {
        return this.call(root, client, 'code.stats', {});
    }
    async gitAvailability(root, client) {
        return this.call(root, client, 'git.availability', {});
    }
    async gitStatus(root, client, includeUntracked, limit) {
        return this.call(root, client, 'git.status', { includeUntracked, limit });
    }
    async gitHistory(root, client, limit, maxFilesPerCommit, pathFilter) {
        return this.call(root, client, 'git.history', { limit, maxFilesPerCommit, pathFilter });
    }
    async gitCompare(root, client, base, target, limit) {
        return this.call(root, client, 'git.compare', { base, target, limit });
    }
    async gitChangedSymbols(root, client, includeUntracked, limit) {
        return this.call(root, client, 'git.changed-symbols', { includeUntracked, limit });
    }
    async gitChangeImpact(root, client, direction, depth, limit, includeUntracked) {
        return this.call(root, client, 'git.change-impact', { direction, depth, limit, includeUntracked });
    }
    async accountsList(root, client) {
        return this.call(root, client, 'accounts.list', {});
    }
    async accountsCurrent(root, client) {
        return this.call(root, client, 'accounts.current', {});
    }
    async accountsCreate(root, client, request) {
        return this.call(root, client, 'accounts.create', request);
    }
    async accountsDelete(root, client, request) {
        return this.call(root, client, 'accounts.delete', request);
    }
    async accountsSetDefault(root, client, request) {
        return this.call(root, client, 'accounts.set-default', request);
    }
    async accountsSwitch(root, client, request) {
        return this.call(root, client, 'accounts.switch', request);
    }
    async accountsStatus(root, client) {
        return this.call(root, client, 'accounts.status', { workspaceRoot: root });
    }
    async semanticStatus(root, client) {
        return this.call(root, client, 'semantic.status', {});
    }
    async semanticQuery(root, client, kind, path, line, name) {
        // Language servers may need tens of seconds for a cold start; give the
        // first semantic query room without stalling unrelated RPCs.
        return this.call(root, client, 'semantic.query', { kind, path, line, name: name !== null && name !== void 0 ? name : null }, 90000);
    }
    async resolutionDiagnostics(root, client) {
        return this.call(root, client, 'resolution.diagnostics', {});
    }
    // ---- Software Intelligence Graph ----
    async sigOverview(root, client) {
        return this.call(root, client, 'sig.overview', {});
    }
    async sigFind(root, client, query, kind, limit) {
        return this.call(root, client, 'sig.find', { query, kind: kind !== null && kind !== void 0 ? kind : null, limit: limit !== null && limit !== void 0 ? limit : 50 });
    }
    async sigNode(root, client, reference) {
        return this.call(root, client, 'sig.node', { reference });
    }
    async sigContext(root, client, reference, hops = 2) {
        return this.call(root, client, 'sig.context', { reference, hops });
    }
    async sigDependencies(root, client, reference, depth = 2, limit = 200, includeLowConfidence = true) {
        return this.call(root, client, 'sig.dependencies', { reference, depth, limit, includeLowConfidence });
    }
    async sigReferences(root, client, reference, depth = 2, limit = 200, includeLowConfidence = true) {
        return this.call(root, client, 'sig.references', { reference, depth, limit, includeLowConfidence });
    }
    async sigImpact(root, client, reference, direction = 'dependents', depth = 2, limit = 200) {
        return this.call(root, client, 'sig.impact', { reference, direction, depth, limit });
    }
    async sigTrace(root, client, from, to, depth = 4) {
        return this.call(root, client, 'sig.trace', { from, to, depth });
    }
    async sigFeature(root, client, reference, hops = 2) {
        return this.call(root, client, 'sig.feature', { reference, hops });
    }
    async sigTests(root, client, reference, depth = 2, limit = 200) {
        return this.call(root, client, 'sig.tests', { reference, depth, limit });
    }
    async sigChanges(root, client, sinceGeneration = 0, limit = 500) {
        return this.call(root, client, 'sig.changes', { sinceGeneration, limit });
    }
    async sigVerify(root, client, commands = []) {
        return this.call(root, client, 'sig.verify', { commands }, 10 * 60000);
    }
    async sigUpdate(root, client) {
        return this.call(root, client, 'sig.update', {});
    }
    async sigEvidence(root, client, reference) {
        return this.call(root, client, 'sig.evidence', { reference });
    }
    async sigRuntimeRecord(root, client, events) {
        return this.call(root, client, 'sig.runtime.record', { events });
    }
    async sigDeclareNode(root, client, request) {
        return this.call(root, client, 'sig.declare.node', request);
    }
    async sigDeclareEdge(root, client, request) {
        return this.call(root, client, 'sig.declare.edge', request);
    }
    async sigExport(root, client) {
        return this.call(root, client, 'sig.export', {}, EXPORT_TIMEOUT_MS);
    }
    async sigCoverage(root, client) {
        return this.call(root, client, 'sig.coverage', {});
    }
    async sigHistory(root, client, limit = 200) {
        return this.call(root, client, 'sig.history', { limit });
    }
    async sigRuntimeDivergence(root, client) {
        return this.call(root, client, 'sig.runtime.divergence', {});
    }
    async restartEngine(rawRoot, client) {
        return this.withResult(async () => {
            const session = await this.sessionFor(rawRoot, client, undefined, false);
            await session.restart();
            const status = await session.request('status.get', {});
            return Object.assign(Object.assign({}, status), { root: session.root });
        });
    }
    async getEngineLogs(root, client) {
        return this.withResult(async () => {
            const session = await this.sessionFor(root, client);
            return session.getLogs();
        });
    }
    /** Number of live sessions (tests/diagnostics). */
    get sessionCount() {
        return this.sessions.size;
    }
};
WonderBackendService = __decorate([
    injectable(),
    __param(0, inject(ILogger))
], WonderBackendService);
export { WonderBackendService };
export { canonicalRoot };
//# sourceMappingURL=wonder-backend-service.js.map