/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import * as fs from 'fs';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import {
    DaemonState,
    DiagnosticsAddedNotification,
    EngineLogEntry,
    EngineStateNotification,
    GraphChangedNotification,
    InitOptions,
    InitResult,
    StatusChangedNotification,
    StatusDto,
    UpdateCheckResult,
    UpdateInstallResult,
    UpdateProgressNotification,
    WONDER_APP_VERSION,
    WonderError,
    WonderErrorCodes,
    WonderFrontendClient,
    WonderResult,
    toErrorPayload
} from '../common/wonder-protocol.js';
import { EngineLogNotification } from '../common/wonder-protocol.js';
import { DaemonExitInfo, resolveDaemonBinary, WonderDaemonClient } from './wonder-daemon-client.js';
import { WonderUpdateService } from './wonder-update-service.js';

const MAX_CONSECUTIVE_FAILURES = 5;
const MAX_LOG_ENTRIES = 500;
const IDLE_STOP_DELAY_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const EXPORT_TIMEOUT_MS = 60_000;

function toWonderError(error: unknown): WonderError {
    if (error instanceof WonderError) {
        return error;
    }
    if (error instanceof Error) {
        return new WonderError(WonderErrorCodes.INTERNAL_ERROR, 'INTERNAL_ERROR', error.message);
    }
    return new WonderError(WonderErrorCodes.INTERNAL_ERROR, 'INTERNAL_ERROR', String(error));
}

function isFatalInitError(error: WonderError): boolean {
    return error.errorName === 'PROTOCOL_VERSION_MISMATCH'
        || error.errorName === 'WORKSPACE_INVALID'
        || error.code === WonderErrorCodes.PROTOCOL_VERSION_MISMATCH
        || error.code === WonderErrorCodes.WORKSPACE_INVALID;
}

/** Resolve and validate a workspace root to a canonical absolute directory. */
async function canonicalRoot(rawRoot: string): Promise<string> {
    if (!rawRoot || !rawRoot.trim()) {
        throw new WonderError(WonderErrorCodes.WORKSPACE_INVALID, 'WORKSPACE_INVALID', 'workspace root is empty', { root: rawRoot });
    }
    if (!rawRoot.startsWith('/')) {
        throw new WonderError(WonderErrorCodes.WORKSPACE_INVALID, 'WORKSPACE_INVALID', 'workspace root must be an absolute path', { root: rawRoot });
    }
    let real: string;
    try {
        real = await fs.promises.realpath(rawRoot);
    } catch (error) {
        throw new WonderError(
            WonderErrorCodes.WORKSPACE_INVALID,
            'WORKSPACE_INVALID',
            `workspace root is not accessible: ${rawRoot}`,
            { root: rawRoot, cause: error instanceof Error ? error.message : String(error) }
        );
    }
    try {
        const stat = await fs.promises.stat(real);
        if (!stat.isDirectory()) {
            throw new WonderError(WonderErrorCodes.WORKSPACE_INVALID, 'WORKSPACE_INVALID', `workspace root is not a directory: ${rawRoot}`, { root: rawRoot });
        }
    } catch (error) {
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
    protected daemon: WonderDaemonClient | undefined;
    protected state: DaemonState = 'stopped';
    protected stateMessage: string | undefined;
    protected status: StatusDto | undefined;
    protected lastError: WonderError | undefined;
    protected restarts = 0;
    protected consecutiveFailures = 0;
    protected desiredRespectGitignore = true;
    protected startedRespectGitignore: boolean | undefined;
    protected stopRequested = false;
    protected disposed = false;
    protected startPromise: Promise<void> | undefined;
    protected restartTimer: NodeJS.Timeout | undefined;
    protected idleTimer: NodeJS.Timeout | undefined;
    protected readonly subscribers = new Set<WonderFrontendClient>();
    protected readonly logs: EngineLogEntry[] = [];

    constructor(
        readonly root: string,
        protected readonly logger: ILogger,
        protected readonly onDisposed: () => void
    ) { }

    get subscriberCount(): number {
        return this.subscribers.size;
    }

    get currentState(): DaemonState {
        return this.state;
    }

    addSubscriber(client: WonderFrontendClient): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
        this.subscribers.add(client);
    }

    removeSubscriber(client: WonderFrontendClient): void {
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
            this.idleTimer.unref?.();
        }
    }

    async configure(options: InitOptions): Promise<void> {
        const desired = options.respectGitignore ?? true;
        if (desired === this.desiredRespectGitignore) {
            return;
        }
        this.desiredRespectGitignore = desired;
        if (this.state === 'ready' && this.daemon && this.startedRespectGitignore !== desired) {
            try {
                await this.restart();
            } catch {
                // The failure is recorded in session state and broadcast to clients.
            }
        }
    }

    getCachedStatus(): StatusDto | undefined {
        return this.status;
    }

    getLogs(): EngineLogEntry[] {
        return [...this.logs];
    }

    /** Start the engine if it is not running. `force` retries fatal/failed/backoff states immediately. */
    async ensureStarted(force = false): Promise<void> {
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

    protected runStart(): Promise<void> {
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

    protected async doStart(): Promise<void> {
        if (this.disposed || this.stopRequested) {
            throw this.unavailableError();
        }
        this.clearRestartTimer();
        let binaryPath: string;
        try {
            const binary = resolveDaemonBinary();
            binaryPath = binary.path;
        } catch (error) {
            const werr = new WonderError(
                WonderErrorCodes.ENGINE_UNAVAILABLE,
                'ENGINE_UNAVAILABLE',
                error instanceof Error ? error.message : String(error),
                { root: this.root }
            );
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
            const init: InitResult = await client.start();
            if (this.daemon !== client || this.disposed || this.stopRequested) {
                return;
            }
            this.status = init.initialStatus;
            this.lastError = undefined;
            this.consecutiveFailures = 0;
            this.setState('ready');
            this.logger.info(`[wonder] engine ready for ${this.root} (v${init.engineVersion}, generation ${init.initialStatus.generation})`);
            this.appendLog('INFO', `Engine ready (v${init.engineVersion}, protocol ${init.protocolVersion}) for ${this.root}`);
            this.broadcast('onStatusChanged', { root: this.root, status: init.initialStatus } satisfies StatusChangedNotification);
        } catch (error) {
            const werr = toWonderError(error);
            if (this.daemon === client) {
                this.daemon = undefined;
            }
            try {
                client.dispose();
            } catch {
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

    protected scheduleRestart(): void {
        if (this.disposed || this.stopRequested) {
            return;
        }
        this.clearRestartTimer();
        this.consecutiveFailures++;
        if (this.consecutiveFailures > MAX_CONSECUTIVE_FAILURES) {
            this.setState('failed', this.lastError?.message ?? 'engine failed repeatedly');
            return;
        }
        const delay = Math.min(30_000, 500 * Math.pow(2, this.consecutiveFailures - 1));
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
        this.restartTimer.unref?.();
    }

    protected handleExit(client: WonderDaemonClient, info: DaemonExitInfo): void {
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

    async restart(): Promise<void> {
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
            } catch {
                // ignore
            }
        }
        this.appendLog('INFO', 'Restarting engine on request');
        await this.runStart();
    }

    async stop(): Promise<void> {
        this.stopRequested = true;
        this.clearRestartTimer();
        this.clearIdleTimer();
        const old = this.daemon;
        this.daemon = undefined;
        if (old) {
            try {
                await old.close();
            } catch {
                // ignore
            }
        }
        this.setState('stopped');
    }

    async dispose(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        await this.stop();
        this.subscribers.clear();
        this.onDisposed();
    }

    protected clearRestartTimer(): void {
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = undefined;
        }
    }

    protected clearIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
    }

    protected unavailableError(): WonderError {
        if (this.lastError) {
            return new WonderError(this.lastError.code, this.lastError.errorName, this.lastError.message, this.lastError.data);
        }
        const detail = this.stateMessage ? `: ${this.stateMessage}` : '';
        return new WonderError(
            WonderErrorCodes.ENGINE_UNAVAILABLE,
            'ENGINE_UNAVAILABLE',
            `Wonder engine is not available (${this.state}) for ${this.root}${detail}`,
            { root: this.root, state: this.state }
        );
    }

    protected setState(state: DaemonState, message?: string): void {
        this.state = state;
        this.stateMessage = message;
        this.broadcast('onEngineState', {
            root: this.root,
            state,
            message,
            restarts: this.restarts
        } satisfies EngineStateNotification);
    }

    protected appendLog(level: string, message: string): void {
        const entry: EngineLogEntry = { atMs: Date.now(), level, message };
        this.logs.push(entry);
        if (this.logs.length > MAX_LOG_ENTRIES) {
            this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
        }
        this.broadcast('onEngineLog', { root: this.root, ...entry } satisfies EngineLogNotification);
    }

    protected broadcast(method: keyof WonderFrontendClient, payload: unknown): void {
        for (const client of this.subscribers) {
            try {
                const fn = (client as unknown as Record<string, (arg: unknown) => unknown>)[method];
                if (typeof fn === 'function') {
                    const result = fn.call(client, payload);
                    if (result && typeof (result as Promise<unknown>).catch === 'function') {
                        (result as Promise<unknown>).catch(() => { /* connection closed */ });
                    }
                }
            } catch {
                // A closed proxy must never break the daemon fan-out.
            }
        }
    }

    protected handleNotification(method: string, params: any): void {
        if (!params || typeof params !== 'object') {
            return;
        }
        switch (method) {
            case 'graph.changed': {
                const event: GraphChangedNotification = {
                    root: this.root,
                    generation: Number(params.generation ?? 0),
                    atMs: Number(params.atMs ?? 0),
                    reset: Boolean(params.reset),
                    addedCount: Number(params.addedCount ?? 0),
                    removedCount: Number(params.removedCount ?? 0),
                    renamedCount: Number(params.renamedCount ?? 0),
                    paths: params.paths
                };
                this.broadcast('onGraphChanged', event);
                break;
            }
            case 'status.changed': {
                const status = params as StatusDto;
                this.status = status;
                this.broadcast('onStatusChanged', { root: this.root, status } satisfies StatusChangedNotification);
                break;
            }
            case 'diagnostics.added': {
                const items = Array.isArray(params.items) ? params.items : [];
                for (const item of items) {
                    const level = typeof item?.level === 'string' ? item.level : 'info';
                    const message = typeof item?.message === 'string' ? item.message : '';
                    if (message) {
                        this.appendLog(level.toUpperCase(), message);
                    }
                }
                this.broadcast('onDiagnosticsAdded', { root: this.root, items } satisfies DiagnosticsAddedNotification);
                break;
            }
            default:
                break;
        }
    }

    async request<T>(method: string, params: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
        await this.ensureStarted(false);
        const daemon = this.daemon;
        if (!daemon) {
            throw this.unavailableError();
        }
        try {
            return await daemon.request<T>(method, params, timeoutMs);
        } catch (error) {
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
@injectable()
export class WonderBackendService implements BackendApplicationContribution {
    protected readonly sessions = new Map<string, RootSession>();
    protected readonly updateClients = new Set<WonderFrontendClient>();
    protected readonly updater: WonderUpdateService;
    protected orphanWatchdog: NodeJS.Timeout | undefined;

    constructor(@inject(ILogger) protected readonly logger: ILogger) {
        this.logger.info('[wonder] backend service initialized');
        this.updater = new WonderUpdateService(
            message => this.logger.info(`[wonder] ${message}`),
            event => this.broadcastUpdateProgress(event)
        );
        this.startOrphanWatchdog();
    }

    /**
     * If the Electron main process dies uncleanly (SIGKILL, crash), this backend is
     * reparented to init/systemd but keeps running — along with every wonder-daemon
     * it spawned. Detect the reparenting and shut down so daemons see stdin EOF and
     * exit instead of lingering as orphans. Linux only: reads /proc/self/stat.
     */
    protected startOrphanWatchdog(): void {
        if (process.platform !== 'linux' || this.orphanWatchdog) {
            return;
        }
        const originalPpid = process.ppid;
        this.orphanWatchdog = setInterval(() => {
            let ppid: number;
            try {
                const stat = fs.readFileSync('/proc/self/stat', 'utf8');
                // Format: "pid (comm) state ppid ..." — comm may contain spaces/parens.
                ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
            } catch {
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

    onStop(): void {
        const sessions = [...this.sessions.values()];
        this.sessions.clear();
        void Promise.allSettled(sessions.map(session => session.dispose()));
    }

    protected async sessionFor(rawRoot: string, client: WonderFrontendClient, options?: InitOptions, forceStart = false): Promise<RootSession> {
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

    protected async withResult<T>(fn: () => Promise<T>): Promise<WonderResult<T>> {
        try {
            return { ok: true, value: await fn() };
        } catch (error) {
            return { ok: false, error: toErrorPayload(error) };
        }
    }

    /** Register a client connection for a workspace root and start indexing. */
    async attach(rawRoot: string, options: InitOptions, client: WonderFrontendClient): Promise<WonderResult<StatusDto>> {
        return this.withResult(async () => {
            const session = await this.sessionFor(rawRoot, client, options ?? {});
            await session.ensureStarted(false);
            const status = await session.request<StatusDto>('status.get', {});
            return { ...status, root: session.root };
        });
    }

    /** Stop the engine for a workspace root (workspace closed or switched). */
    async detach(rawRoot: string): Promise<void> {
        try {
            const root = await canonicalRoot(rawRoot);
            const session = this.sessions.get(root);
            if (session) {
                this.sessions.delete(root);
                await session.dispose();
            }
        } catch {
            // Detaching an invalid or already-gone root is a no-op.
        }
    }

    /** Called when a frontend RPC connection closes. */
    disconnectClient(client: WonderFrontendClient): void {
        this.updateClients.delete(client);
        for (const session of this.sessions.values()) {
            session.removeSubscriber(client);
        }
    }

    protected broadcastUpdateProgress(event: UpdateProgressNotification): void {
        for (const client of this.updateClients) {
            try {
                client.onUpdateProgress(event);
            } catch {
                // A disconnected client must not break an update in progress.
            }
        }
    }

    /** Check the latest release manifest for a newer version. */
    async updateCheck(client: WonderFrontendClient): Promise<WonderResult<UpdateCheckResult>> {
        this.updateClients.add(client);
        return this.withResult(() => this.updater.check());
    }

    /** Download, verify, stage and install the latest release, then restart the app. */
    async updateInstall(version: string, client: WonderFrontendClient): Promise<WonderResult<UpdateInstallResult>> {
        this.updateClients.add(client);
        return this.withResult(() => this.updater.install(version));
    }

    protected async call<T>(rawRoot: string, client: WonderFrontendClient, method: string, params: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<WonderResult<T>> {
        return this.withResult(async () => {
            const session = await this.sessionFor(rawRoot, client);
            return session.request<T>(method, params, timeoutMs);
        });
    }

    async getStatus(root: string, client: WonderFrontendClient): Promise<WonderResult<StatusDto>> {
        return this.withResult(async () => {
            const session = await this.sessionFor(root, client);
            const status = await session.request<StatusDto>('status.get', {});
            return { ...status, root: session.root };
        });
    }

    async graphView(root: string, client: WonderFrontendClient, focus: string, depth: number, hidden: boolean): Promise<WonderResult<import('../common/wonder-protocol.js').GraphViewDto>> {
        return this.call(root, client, 'graph.view', { focus, depth, hidden });
    }

    async treeList(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').TreeDto>> {
        return this.call(root, client, 'tree.list', { path });
    }

    async search(root: string, client: WonderFrontendClient, query: string): Promise<WonderResult<import('../common/wonder-protocol.js').SearchDto>> {
        return this.call(root, client, 'search.query', { query });
    }

    async nodeGet(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').NodeResultDto>> {
        return this.call(root, client, 'node.get', { path });
    }

    async ignoreExplain(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').ExplainDto>> {
        return this.call(root, client, 'ignore.explain', { path });
    }

    async filePreview(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').PreviewDto>> {
        return this.call(root, client, 'file.preview', { path });
    }

    async changesList(root: string, client: WonderFrontendClient, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').ChangesDto>> {
        return this.call(root, client, 'changes.list', { limit });
    }

    async diagnosticsList(root: string, client: WonderFrontendClient, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').DiagnosticsDto>> {
        return this.call(root, client, 'diagnostics.list', { limit });
    }

    async exclusionsGet(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').ExclusionsDto>> {
        return this.call(root, client, 'exclusions.get', {});
    }

    async exportPreview(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').ExportPreviewDto>> {
        return this.call(root, client, 'export.preview', {});
    }

    async exportSnapshot(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').ExportSnapshotDto>> {
        return this.call(root, client, 'export.snapshot', {}, EXPORT_TIMEOUT_MS);
    }

    async rescan(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').RescanDto>> {
        return this.call(root, client, 'workspace.rescan', {});
    }

    async codeInfo(root: string, client: WonderFrontendClient, path: string): Promise<WonderResult<import('../common/wonder-protocol.js').CodeInfoDto>> {
        return this.call(root, client, 'code.info', { path });
    }

    async codeUsages(root: string, client: WonderFrontendClient, path: string, name: string): Promise<WonderResult<import('../common/wonder-protocol.js').CodeUsagesDto>> {
        return this.call(root, client, 'code.usages', { path, name });
    }

    async codeFileImpact(root: string, client: WonderFrontendClient, path: string, direction: string, depth: number, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').FileImpactDto>> {
        return this.call(root, client, 'code.impact.file', { path, direction, depth, limit });
    }

    async codeSymbolImpact(root: string, client: WonderFrontendClient, path: string, name: string, direction: string, depth: number, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').SymbolImpactDto>> {
        return this.call(root, client, 'code.impact.symbol', { path, name, direction, depth, limit });
    }

    async codeEdges(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').CodeEdgesDto>> {
        return this.call(root, client, 'code.edges', {});
    }

    async codeStats(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').CodeStatsDto>> {
        return this.call(root, client, 'code.stats', {});
    }

    async gitAvailability(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').GitAvailabilityDto>> {
        return this.call(root, client, 'git.availability', {});
    }

    async gitStatus(root: string, client: WonderFrontendClient, includeUntracked: boolean, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').GitStatusDto>> {
        return this.call(root, client, 'git.status', { includeUntracked, limit });
    }

    async gitHistory(root: string, client: WonderFrontendClient, limit: number, maxFilesPerCommit: number, pathFilter: string | null): Promise<WonderResult<import('../common/wonder-protocol.js').HistoryEntryDto[]>> {
        return this.call(root, client, 'git.history', { limit, maxFilesPerCommit, pathFilter });
    }

    async gitCompare(root: string, client: WonderFrontendClient, base: string, target: string, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').GitCompareDto>> {
        return this.call(root, client, 'git.compare', { base, target, limit });
    }

    async gitChangedSymbols(root: string, client: WonderFrontendClient, includeUntracked: boolean, limit: number): Promise<WonderResult<import('../common/wonder-protocol.js').GitChangedSymbolsDto>> {
        return this.call(root, client, 'git.changed-symbols', { includeUntracked, limit });
    }

    async gitChangeImpact(root: string, client: WonderFrontendClient, direction: string, depth: number, limit: number, includeUntracked: boolean): Promise<WonderResult<import('../common/wonder-protocol.js').GitChangeImpactDto>> {
        return this.call(root, client, 'git.change-impact', { direction, depth, limit, includeUntracked });
    }

    async accountsList(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').AccountListResult>> {
        return this.call(root, client, 'accounts.list', {});
    }

    async accountsCurrent(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').AccountCurrentResult>> {
        return this.call(root, client, 'accounts.current', {});
    }

    async accountsCreate(root: string, client: WonderFrontendClient, request: import('../common/wonder-protocol.js').AccountCreateRequest): Promise<WonderResult<import('../common/wonder-protocol.js').AccountDto>> {
        return this.call(root, client, 'accounts.create', request);
    }

    async accountsDelete(root: string, client: WonderFrontendClient, request: import('../common/wonder-protocol.js').AccountDeleteRequest): Promise<WonderResult<{ ok: boolean }>> {
        return this.call(root, client, 'accounts.delete', request);
    }

    async accountsSetDefault(root: string, client: WonderFrontendClient, request: import('../common/wonder-protocol.js').AccountSetDefaultRequest): Promise<WonderResult<{ ok: boolean }>> {
        return this.call(root, client, 'accounts.set-default', request);
    }

    async accountsSwitch(root: string, client: WonderFrontendClient, request: import('../common/wonder-protocol.js').AccountSwitchRequest): Promise<WonderResult<import('../common/wonder-protocol.js').AccountSwitchResult>> {
        return this.call(root, client, 'accounts.switch', request);
    }

    async accountsStatus(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').AccountRepoStatus>> {
        return this.call(root, client, 'accounts.status', { workspaceRoot: root });
    }

    async semanticStatus(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').SemanticStatusDto>> {
        return this.call(root, client, 'semantic.status', {});
    }

    async semanticQuery(root: string, client: WonderFrontendClient, kind: string, path: string, line: number, name?: string): Promise<WonderResult<import('../common/wonder-protocol.js').SemanticAnswerDto>> {
        // Language servers may need tens of seconds for a cold start; give the
        // first semantic query room without stalling unrelated RPCs.
        return this.call(root, client, 'semantic.query', { kind, path, line, name: name ?? null }, 90_000);
    }

    async resolutionDiagnostics(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').ResolutionDiagnosticsDto>> {
        return this.call(root, client, 'resolution.diagnostics', {});
    }

    // ---- Software Intelligence Graph ----

    async sigOverview(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').SigOverviewDto>> {
        return this.call(root, client, 'sig.overview', {});
    }

    async sigFind(root: string, client: WonderFrontendClient, query: string, kind?: string, limit?: number): Promise<WonderResult<import('../common/wonder-protocol.js').SigNodeDto[]>> {
        return this.call(root, client, 'sig.find', { query, kind: kind ?? null, limit: limit ?? 50 });
    }

    async sigNode(root: string, client: WonderFrontendClient, reference: string): Promise<WonderResult<import('../common/wonder-protocol.js').SigNodeDto>> {
        return this.call(root, client, 'sig.node', { reference });
    }

    async sigContext(root: string, client: WonderFrontendClient, reference: string, hops = 2): Promise<WonderResult<import('../common/wonder-protocol.js').SigContextResultDto>> {
        return this.call(root, client, 'sig.context', { reference, hops });
    }

    async sigDependencies(root: string, client: WonderFrontendClient, reference: string, depth = 2, limit = 200, includeLowConfidence = true): Promise<WonderResult<import('../common/wonder-protocol.js').SigTraversalResultDto>> {
        return this.call(root, client, 'sig.dependencies', { reference, depth, limit, includeLowConfidence });
    }

    async sigReferences(root: string, client: WonderFrontendClient, reference: string, depth = 2, limit = 200, includeLowConfidence = true): Promise<WonderResult<import('../common/wonder-protocol.js').SigTraversalResultDto>> {
        return this.call(root, client, 'sig.references', { reference, depth, limit, includeLowConfidence });
    }

    async sigImpact(root: string, client: WonderFrontendClient, reference: string, direction = 'dependents', depth = 2, limit = 200): Promise<WonderResult<import('../common/wonder-protocol.js').SigImpactReportDto>> {
        return this.call(root, client, 'sig.impact', { reference, direction, depth, limit });
    }

    async sigTrace(root: string, client: WonderFrontendClient, from: string, to: string, depth = 4): Promise<WonderResult<import('../common/wonder-protocol.js').SigPathResultDto>> {
        return this.call(root, client, 'sig.trace', { from, to, depth });
    }

    async sigFeature(root: string, client: WonderFrontendClient, reference: string, hops = 2): Promise<WonderResult<import('../common/wonder-protocol.js').SigContextResultDto>> {
        return this.call(root, client, 'sig.feature', { reference, hops });
    }

    async sigTests(root: string, client: WonderFrontendClient, reference: string, depth = 2, limit = 200): Promise<WonderResult<import('../common/wonder-protocol.js').SigTraversalResultDto>> {
        return this.call(root, client, 'sig.tests', { reference, depth, limit });
    }

    async sigChanges(root: string, client: WonderFrontendClient, sinceGeneration = 0, limit = 500): Promise<WonderResult<unknown>> {
        return this.call(root, client, 'sig.changes', { sinceGeneration, limit });
    }

    async sigVerify(root: string, client: WonderFrontendClient, commands: unknown[] = []): Promise<WonderResult<unknown>> {
        return this.call(root, client, 'sig.verify', { commands }, 10 * 60_000);
    }

    async sigUpdate(root: string, client: WonderFrontendClient): Promise<WonderResult<import('../common/wonder-protocol.js').RescanDto>> {
        return this.call(root, client, 'sig.update', {});
    }

    async sigEvidence(root: string, client: WonderFrontendClient, reference: string): Promise<WonderResult<import('../common/wonder-protocol.js').SigEvidenceReportDto>> {
        return this.call(root, client, 'sig.evidence', { reference });
    }

    async sigRuntimeRecord(root: string, client: WonderFrontendClient, events: unknown[]): Promise<WonderResult<unknown>> {
        return this.call(root, client, 'sig.runtime.record', { events });
    }

    async sigDeclareNode(root: string, client: WonderFrontendClient, request: unknown): Promise<WonderResult<string>> {
        return this.call(root, client, 'sig.declare.node', request);
    }

    async sigDeclareEdge(root: string, client: WonderFrontendClient, request: unknown): Promise<WonderResult<boolean>> {
        return this.call(root, client, 'sig.declare.edge', request);
    }

    async sigExport(root: string, client: WonderFrontendClient): Promise<WonderResult<unknown>> {
        return this.call(root, client, 'sig.export', {}, EXPORT_TIMEOUT_MS);
    }

    async sigCoverage(root: string, client: WonderFrontendClient): Promise<WonderResult<unknown>> {
        return this.call(root, client, 'sig.coverage', {});
    }

    async sigHistory(root: string, client: WonderFrontendClient, limit = 200): Promise<WonderResult<unknown>> {
        return this.call(root, client, 'sig.history', { limit });
    }

    async sigRuntimeDivergence(root: string, client: WonderFrontendClient): Promise<WonderResult<unknown>> {
        return this.call(root, client, 'sig.runtime.divergence', {});
    }

    async restartEngine(rawRoot: string, client: WonderFrontendClient): Promise<WonderResult<StatusDto>> {
        return this.withResult(async () => {
            const session = await this.sessionFor(rawRoot, client, undefined, false);
            await session.restart();
            const status = await session.request<StatusDto>('status.get', {});
            return { ...status, root: session.root };
        });
    }

    async getEngineLogs(root: string, client: WonderFrontendClient): Promise<WonderResult<EngineLogEntry[]>> {
        return this.withResult(async () => {
            const session = await this.sessionFor(root, client);
            return session.getLogs();
        });
    }

    /** Number of live sessions (tests/diagnostics). */
    get sessionCount(): number {
        return this.sessions.size;
    }
}

export { canonicalRoot };
