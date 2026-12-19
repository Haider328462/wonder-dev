/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
    EngineLogEntry,
    InitResult,
    WonderError,
    WonderErrorCodes,
    errorCodeName,
    WONDER_PROTOCOL_VERSION
} from '../common/wonder-protocol.js';

const MAX_HEADER_BYTES = 8 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export interface DaemonBinaryLocation {
    path: string;
    source: string;
}

/**
 * Locate the `wonder-daemon` executable:
 * 1. `WONDER_DAEMON_PATH` environment override
 * 2. packaged resource next to the Electron app (`resources/bin/wonder-daemon`)
 * 3. development builds of the sibling `wonder-dev` Cargo workspace
 */
export function resolveDaemonBinary(): DaemonBinaryLocation {
    const override = process.env.WONDER_DAEMON_PATH;
    if (override && override.trim().length > 0) {
        const resolved = path.resolve(override.trim());
        if (isExecutableFile(resolved)) {
            return { path: resolved, source: 'WONDER_DAEMON_PATH' };
        }
        throw new Error(`WONDER_DAEMON_PATH points to a missing or non-executable file: ${resolved}`);
    }

    const searched: string[] = [];
    const tryCandidate = (candidate: string, source: string): DaemonBinaryLocation | undefined => {
        const resolved = path.resolve(candidate);
        if (!searched.includes(resolved)) {
            searched.push(resolved);
        }
        return isExecutableFile(resolved) ? { path: resolved, source } : undefined;
    };

    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resourcesPath) {
        const packaged = tryCandidate(path.join(resourcesPath, 'bin', 'wonder-daemon'), 'packaged resources');
        if (packaged) {
            return packaged;
        }
    }

    // The backend runs in a forked Node process where `process.resourcesPath` may be absent.
    // Resolve relative to the executable and its ancestors instead.
    try {
        const execDir = path.dirname(process.execPath);
        const nextToExecutable = tryCandidate(path.join(execDir, 'resources', 'bin', 'wonder-daemon'), 'packaged resources (executable)');
        if (nextToExecutable) {
            return nextToExecutable;
        }
    } catch {
        // process.execPath is always available; ignore defensively.
    }

    const roots = new Set<string>();
    const addAncestors = (start: string | undefined): void => {
        if (!start) {
            return;
        }
        let current = path.resolve(start);
        for (let i = 0; i < 7; i++) {
            if (roots.has(current)) {
                break;
            }
            roots.add(current);
            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }
    };
    addAncestors(process.cwd());
    try {
        addAncestors(path.dirname(new URL(import.meta.url).pathname));
    } catch {
        // import.meta.url is always available in ESM; ignore defensively.
    }

    for (const root of roots) {
        // Packaged layouts: `<app>/resources/bin` or a resources directory found by walking up.
        const packaged = tryCandidate(path.join(root, 'resources', 'bin', 'wonder-daemon'), 'packaged resources (ancestor)')
            ?? tryCandidate(path.join(root, 'bin', 'wonder-daemon'), 'packaged resources (ancestor)');
        if (packaged) {
            return packaged;
        }
        for (const profile of ['release', 'debug']) {
            const sibling = tryCandidate(path.join(root, 'wonder-dev', 'target', profile, 'wonder-daemon'), `dev (${profile})`);
            if (sibling) {
                return sibling;
            }
            const direct = tryCandidate(path.join(root, 'target', profile, 'wonder-daemon'), `dev (${profile})`);
            if (direct) {
                return direct;
            }
        }
    }

    throw new Error(
        'wonder-daemon executable was not found. Build it with `cargo build --release -p wonder-daemon` in wonder-dev, ' +
        'or set WONDER_DAEMON_PATH. Searched: ' + searched.join(', ')
    );
}

function isExecutableFile(candidate: string): boolean {
    try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) {
            return false;
        }
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

export interface DaemonExitInfo {
    code: number | null;
    signal: NodeJS.Signals | null;
    intentional: boolean;
}

export interface DaemonClientOptions {
    root: string;
    binaryPath: string;
    respectGitignore: boolean;
    clientName: string;
    clientVersion: string;
}

interface PendingRequest {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
    method: string;
}

/** Incremental parser for `Content-Length` framed JSON-RPC messages. */
class FrameReader {
    private buffer: Buffer = Buffer.alloc(0);

    constructor(
        private readonly onMessage: (message: any) => void,
        private readonly onProtocolError: (message: string) => void
    ) { }

    push(chunk: Buffer): void {
        if (this.failed) {
            return;
        }
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
        for (; ;) {
            const crlf = this.buffer.indexOf('\r\n\r\n');
            const lf = this.buffer.indexOf('\n\n');
            let headerEnd = -1;
            let separatorLength = 0;
            if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
                headerEnd = crlf;
                separatorLength = 4;
            } else if (lf >= 0) {
                headerEnd = lf;
                separatorLength = 2;
            }
            if (headerEnd < 0) {
                if (this.buffer.length > MAX_HEADER_BYTES) {
                    this.fail(`frame header exceeds ${MAX_HEADER_BYTES} bytes`);
                }
                return;
            }
            if (headerEnd > MAX_HEADER_BYTES) {
                this.fail(`frame header exceeds ${MAX_HEADER_BYTES} bytes`);
                return;
            }
            const headerText = this.buffer.subarray(0, headerEnd).toString('utf8');
            let contentLength: number | undefined;
            for (const rawLine of headerText.split(/\r?\n/)) {
                const line = rawLine.trim();
                if (!line) {
                    continue;
                }
                const colon = line.indexOf(':');
                if (colon <= 0) {
                    this.fail('malformed frame header line');
                    return;
                }
                const name = line.slice(0, colon).trim().toLowerCase();
                const value = line.slice(colon + 1).trim();
                if (name === 'content-length') {
                    if (!/^\d+$/.test(value)) {
                        this.fail('invalid Content-Length');
                        return;
                    }
                    const parsed = Number(value);
                    if (!Number.isSafeInteger(parsed) || parsed > MAX_FRAME_BYTES) {
                        this.fail(`Content-Length ${value} exceeds the ${MAX_FRAME_BYTES}-byte limit`);
                        return;
                    }
                    if (contentLength !== undefined && contentLength !== parsed) {
                        this.fail('conflicting Content-Length headers');
                        return;
                    }
                    contentLength = parsed;
                }
            }
            if (contentLength === undefined) {
                this.fail('missing Content-Length header');
                return;
            }
            const bodyStart = headerEnd + separatorLength;
            if (this.buffer.length < bodyStart + contentLength) {
                return;
            }
            const body = this.buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
            this.buffer = this.buffer.subarray(bodyStart + contentLength);
            let parsed: any;
            try {
                parsed = JSON.parse(body);
            } catch {
                this.fail('frame body is not valid JSON');
                return;
            }
            this.onMessage(parsed);
            if (this.failed) {
                return;
            }
        }
    }

    private failed = false;

    private fail(message: string): void {
        if (this.failed) {
            return;
        }
        this.failed = true;
        this.onProtocolError(message);
    }
}

/**
 * Owns one `wonder-daemon` child process and speaks framed JSON-RPC 2.0 over its
 * stdin/stdout. No shell is involved; stdout carries protocol frames only and stderr is
 * surfaced as structured log lines.
 */
export class WonderDaemonClient {
    protected child: ChildProcessWithoutNullStreams | undefined;
    protected nextId = 1;
    protected readonly pending = new Map<number, PendingRequest>();
    protected exited = false;
    protected intentional = false;
    protected listenersEnabled = true;
    protected stderrBuffer = '';
    protected readonly reader: FrameReader;
    protected exitPromise: Promise<void>;
    protected resolveExit!: () => void;
    protected lastProtocolError: string | undefined;

    onNotification: ((method: string, params: any) => void) | undefined;
    onLog: ((entry: EngineLogEntry) => void) | undefined;
    onExit: ((info: DaemonExitInfo) => void) | undefined;

    constructor(protected readonly options: DaemonClientOptions) {
        this.reader = new FrameReader(
            message => this.handleMessage(message),
            message => this.handleProtocolError(message)
        );
        this.exitPromise = new Promise<void>(resolve => {
            this.resolveExit = resolve;
        });
    }

    get pid(): number | undefined {
        return this.child?.pid;
    }

    get isRunning(): boolean {
        return !!this.child && !this.exited;
    }

    /** Spawn the daemon and complete the `initialize` handshake. */
    start(): Promise<InitResult> {
        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = (error: Error): void => {
                if (!settled) {
                    settled = true;
                    reject(error);
                }
            };

            let child: ChildProcessWithoutNullStreams;
            try {
                child = spawn(this.options.binaryPath, [], {
                    cwd: this.options.root,
                    shell: false,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true,
                    env: { ...process.env }
                });
            } catch (error) {
                fail(new WonderError(
                    WonderErrorCodes.ENGINE_UNAVAILABLE,
                    'ENGINE_UNAVAILABLE',
                    `could not start wonder-daemon: ${error instanceof Error ? error.message : String(error)}`
                ));
                return;
            }
            this.child = child;

            child.on('error', error => {
                this.emitLog('ERROR', `engine process error: ${error.message}`);
                this.handleProcessExit(null, null);
                fail(new WonderError(
                    WonderErrorCodes.ENGINE_UNAVAILABLE,
                    'ENGINE_UNAVAILABLE',
                    `could not start wonder-daemon (${this.options.binaryPath}): ${error.message}`,
                    undefined,
                    true
                ));
            });

            child.on('exit', (code, signal) => {
                if (this.listenersEnabled) {
                    fail(new WonderError(
                        WonderErrorCodes.ENGINE_UNAVAILABLE,
                        'ENGINE_UNAVAILABLE',
                        this.exitDescription(code, signal),
                        { code, signal },
                        true
                    ));
                }
                this.handleProcessExit(code, signal);
            });

            child.stdout.on('data', (chunk: Buffer) => {
                this.reader.push(chunk);
            });
            child.stdout.on('error', () => { /* surfaced through process exit */ });
            child.stdin.on('error', () => { /* EPIPE is surfaced through pending request rejection */ });
            child.stderr.on('data', (chunk: Buffer) => {
                this.consumeStderr(chunk);
            });

            const initParams = {
                protocolVersion: WONDER_PROTOCOL_VERSION,
                client: { name: this.options.clientName, version: this.options.clientVersion },
                workspace: { root: this.options.root },
                options: { respectGitignore: this.options.respectGitignore }
            };
            this.request<InitResult>('initialize', initParams, 30_000).then(
                result => {
                    if (!settled) {
                        settled = true;
                        resolve(result);
                    }
                },
                error => {
                    if (this.lastProtocolError && error instanceof WonderError) {
                        fail(new WonderError(
                            WonderErrorCodes.ENGINE_UNAVAILABLE,
                            'ENGINE_UNAVAILABLE',
                            `engine protocol error: ${this.lastProtocolError}`,
                            undefined,
                            true
                        ));
                    } else {
                        fail(error);
                    }
                }
            );
        });
    }

    /** Send a JSON-RPC request and await its result. */
    request<T = unknown>(method: string, params: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            if (!this.child || this.exited) {
                reject(new WonderError(
                    WonderErrorCodes.ENGINE_UNAVAILABLE,
                    'ENGINE_UNAVAILABLE',
                    'engine process is not running',
                    undefined,
                    true
                ));
                return;
            }
            const stdin = this.child.stdin;
            if (!stdin || stdin.destroyed || !stdin.writable) {
                reject(new WonderError(
                    WonderErrorCodes.ENGINE_UNAVAILABLE,
                    'ENGINE_UNAVAILABLE',
                    'engine input stream is closed',
                    undefined,
                    true
                ));
                return;
            }
            const id = this.nextId++;
            const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }), 'utf8');
            const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
            if (body.length > MAX_FRAME_BYTES) {
                reject(new WonderError(
                    WonderErrorCodes.TOO_LARGE,
                    'TOO_LARGE',
                    `request exceeds the ${MAX_FRAME_BYTES}-byte frame limit`
                ));
                return;
            }
            const timer = setTimeout(() => {
                if (this.pending.delete(id)) {
                    reject(new WonderError(
                        WonderErrorCodes.REQUEST_TIMEOUT,
                        'REQUEST_TIMEOUT',
                        `engine request "${method}" timed out after ${timeoutMs} ms`,
                        { method, timeoutMs },
                        true
                    ));
                }
            }, timeoutMs);
            this.pending.set(id, { resolve: resolve as (value: any) => void, reject, timer, method });
            try {
                stdin.write(header);
                stdin.write(body);
            } catch (error) {
                const pending = this.pending.get(id);
                if (pending) {
                    this.pending.delete(id);
                    clearTimeout(pending.timer);
                }
                reject(new WonderError(
                    WonderErrorCodes.ENGINE_UNAVAILABLE,
                    'ENGINE_UNAVAILABLE',
                    `could not write to engine: ${error instanceof Error ? error.message : String(error)}`,
                    undefined,
                    true
                ));
            }
        });
    }

    /** Ask the daemon to shut down, then escalate to SIGTERM/SIGKILL if it does not exit. */
    async close(): Promise<void> {
        if (!this.child || this.exited) {
            this.intentional = true;
            return;
        }
        this.intentional = true;
        try {
            await this.request('shutdown', {}, 1000);
        } catch {
            // Fall through to closing stdin and signals.
        }
        if (await this.waitForExit(700)) {
            return;
        }
        try {
            this.child.stdin.end();
        } catch {
            // ignore
        }
        if (await this.waitForExit(500)) {
            return;
        }
        try {
            this.child.kill('SIGTERM');
        } catch {
            // ignore
        }
        if (await this.waitForExit(800)) {
            return;
        }
        try {
            this.child.kill('SIGKILL');
        } catch {
            // ignore
        }
        await this.waitForExit(500);
    }

    /** Terminate a wedged process; the exit handler (and restart logic) still fires. */
    kill(): void {
        if (!this.child || this.exited) {
            return;
        }
        try {
            this.child.kill('SIGTERM');
        } catch {
            // ignore
        }
        const child = this.child;
        setTimeout(() => {
            if (!this.exited && this.child === child) {
                try {
                    child.kill('SIGKILL');
                } catch {
                    // ignore
                }
            }
        }, 1200).unref?.();
    }

    /** Kill without invoking lifecycle handlers (used after a failed start). */
    dispose(): void {
        this.listenersEnabled = false;
        this.intentional = true;
        this.rejectAllPending('engine client was disposed');
        if (this.child && !this.exited) {
            try {
                this.child.kill('SIGKILL');
            } catch {
                // ignore
            }
        }
    }

    protected async waitForExit(timeoutMs: number): Promise<boolean> {
        if (this.exited) {
            return true;
        }
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), timeoutMs);
        });
        try {
            return await Promise.race([this.exitPromise.then(() => true), timeout]);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }

    protected handleMessage(message: any): void {
        if (!message || typeof message !== 'object') {
            return;
        }
        if (typeof message.method === 'string') {
            if (this.listenersEnabled) {
                try {
                    this.onNotification?.(message.method, message.params ?? {});
                } catch {
                    // Listener failures must not break framing.
                }
            }
            return;
        }
        if (message.id === undefined || message.id === null) {
            return;
        }
        const pending = this.pending.get(message.id);
        if (!pending) {
            return;
        }
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) {
            pending.reject(this.toRpcError(message.error));
        } else {
            pending.resolve(message.result);
        }
    }

    protected toRpcError(error: any): WonderError {
        const code = typeof error.code === 'number' ? error.code : WonderErrorCodes.INTERNAL_ERROR;
        const message = typeof error.message === 'string' ? error.message : 'engine error';
        const data = error.data;
        let name = errorCodeName(code);
        if (data && typeof data === 'object' && typeof data.code === 'string') {
            name = data.code;
        }
        const transport = code === WonderErrorCodes.NOT_INITIALIZED || false;
        return new WonderError(code, name, message, data, transport);
    }

    protected handleProtocolError(message: string): void {
        this.lastProtocolError = message;
        this.emitLog('ERROR', `engine framing error: ${message}`);
        // A framing failure means the stream cannot be trusted; kill the daemon so it restarts.
        const error = new WonderError(
            WonderErrorCodes.ENGINE_UNAVAILABLE,
            'ENGINE_UNAVAILABLE',
            `engine protocol error: ${message}`,
            undefined,
            true
        );
        for (const [id, pending] of this.pending) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.kill();
    }

    protected handleProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
        if (this.exited) {
            return;
        }
        this.exited = true;
        this.flushStderr();
        this.resolveExit();
        const message = this.exitDescription(code, signal);
        for (const [id, pending] of this.pending) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(new WonderError(
                WonderErrorCodes.ENGINE_UNAVAILABLE,
                'ENGINE_UNAVAILABLE',
                message,
                { code, signal },
                true
            ));
        }
        if (this.listenersEnabled) {
            try {
                this.onExit?.({ code, signal, intentional: this.intentional });
            } catch {
                // ignore listener failures
            }
        }
    }

    protected exitDescription(code: number | null, signal: NodeJS.Signals | null): string {
        const parts: string[] = [];
        if (code !== null) {
            parts.push(`exit code ${code}`);
        }
        if (signal) {
            parts.push(`signal ${signal}`);
        }
        return `engine process exited${parts.length ? ` (${parts.join(', ')})` : ''}`;
    }

    protected rejectAllPending(message: string): void {
        for (const [id, pending] of this.pending) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(new WonderError(
                WonderErrorCodes.ENGINE_UNAVAILABLE,
                'ENGINE_UNAVAILABLE',
                message,
                undefined,
                true
            ));
        }
    }

    protected consumeStderr(chunk: Buffer): void {
        this.stderrBuffer += chunk.toString('utf8');
        let index: number;
        while ((index = this.stderrBuffer.indexOf('\n')) >= 0) {
            const line = this.stderrBuffer.slice(0, index).replace(/\r$/, '');
            this.stderrBuffer = this.stderrBuffer.slice(index + 1);
            if (line.length > 0) {
                this.emitLogLine(line);
            }
        }
        if (this.stderrBuffer.length > 64 * 1024) {
            this.stderrBuffer = this.stderrBuffer.slice(-32 * 1024);
        }
    }

    protected flushStderr(): void {
        if (this.stderrBuffer.trim().length > 0) {
            this.emitLogLine(this.stderrBuffer.trim());
        }
        this.stderrBuffer = '';
    }

    protected emitLogLine(line: string): void {
        const match = /^(TRACE|DEBUG|INFO|WARN|ERROR)\s+(.*)$/.exec(line);
        if (match) {
            this.emitLog(match[1], match[2]);
        } else {
            this.emitLog('INFO', line);
        }
    }

    protected emitLog(level: string, message: string): void {
        if (!this.listenersEnabled) {
            return;
        }
        try {
            this.onLog?.({ atMs: Date.now(), level, message });
        } catch {
            // ignore
        }
    }
}
