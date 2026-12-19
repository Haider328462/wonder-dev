/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { WonderError, WonderErrorCodes, errorCodeName, WONDER_PROTOCOL_VERSION } from '../common/wonder-protocol.js';
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
/**
 * Locate the `wonder-daemon` executable:
 * 1. `WONDER_DAEMON_PATH` environment override
 * 2. packaged resource next to the Electron app (`resources/bin/wonder-daemon`)
 * 3. development builds of the sibling `wonder-dev` Cargo workspace
 */
export function resolveDaemonBinary() {
    var _a;
    const override = process.env.WONDER_DAEMON_PATH;
    if (override && override.trim().length > 0) {
        const resolved = path.resolve(override.trim());
        if (isExecutableFile(resolved)) {
            return { path: resolved, source: 'WONDER_DAEMON_PATH' };
        }
        throw new Error(`WONDER_DAEMON_PATH points to a missing or non-executable file: ${resolved}`);
    }
    const searched = [];
    const tryCandidate = (candidate, source) => {
        const resolved = path.resolve(candidate);
        if (!searched.includes(resolved)) {
            searched.push(resolved);
        }
        return isExecutableFile(resolved) ? { path: resolved, source } : undefined;
    };
    const resourcesPath = process.resourcesPath;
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
    }
    catch (_b) {
        // process.execPath is always available; ignore defensively.
    }
    const roots = new Set();
    const addAncestors = (start) => {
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
    }
    catch (_c) {
        // import.meta.url is always available in ESM; ignore defensively.
    }
    for (const root of roots) {
        // Packaged layouts: `<app>/resources/bin` or a resources directory found by walking up.
        const packaged = (_a = tryCandidate(path.join(root, 'resources', 'bin', 'wonder-daemon'), 'packaged resources (ancestor)')) !== null && _a !== void 0 ? _a : tryCandidate(path.join(root, 'bin', 'wonder-daemon'), 'packaged resources (ancestor)');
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
    throw new Error('wonder-daemon executable was not found. Build it with `cargo build --release -p wonder-daemon` in wonder-dev, ' +
        'or set WONDER_DAEMON_PATH. Searched: ' + searched.join(', '));
}
function isExecutableFile(candidate) {
    try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) {
            return false;
        }
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
    }
    catch (_a) {
        return false;
    }
}
/** Incremental parser for `Content-Length` framed JSON-RPC messages. */
class FrameReader {
    constructor(onMessage, onProtocolError) {
        this.onMessage = onMessage;
        this.onProtocolError = onProtocolError;
        this.buffer = Buffer.alloc(0);
        this.failed = false;
    }
    push(chunk) {
        if (this.failed) {
            return;
        }
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
        for (;;) {
            const crlf = this.buffer.indexOf('\r\n\r\n');
            const lf = this.buffer.indexOf('\n\n');
            let headerEnd = -1;
            let separatorLength = 0;
            if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
                headerEnd = crlf;
                separatorLength = 4;
            }
            else if (lf >= 0) {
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
            let contentLength;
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
            let parsed;
            try {
                parsed = JSON.parse(body);
            }
            catch (_a) {
                this.fail('frame body is not valid JSON');
                return;
            }
            this.onMessage(parsed);
            if (this.failed) {
                return;
            }
        }
    }
    fail(message) {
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
    constructor(options) {
        this.options = options;
        this.nextId = 1;
        this.pending = new Map();
        this.exited = false;
        this.intentional = false;
        this.listenersEnabled = true;
        this.stderrBuffer = '';
        this.reader = new FrameReader(message => this.handleMessage(message), message => this.handleProtocolError(message));
        this.exitPromise = new Promise(resolve => {
            this.resolveExit = resolve;
        });
    }
    get pid() {
        var _a;
        return (_a = this.child) === null || _a === void 0 ? void 0 : _a.pid;
    }
    get isRunning() {
        return !!this.child && !this.exited;
    }
    /** Spawn the daemon and complete the `initialize` handshake. */
    start() {
        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = (error) => {
                if (!settled) {
                    settled = true;
                    reject(error);
                }
            };
            let child;
            try {
                child = spawn(this.options.binaryPath, [], {
                    cwd: this.options.root,
                    shell: false,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true,
                    env: Object.assign({}, process.env)
                });
            }
            catch (error) {
                fail(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', `could not start wonder-daemon: ${error instanceof Error ? error.message : String(error)}`));
                return;
            }
            this.child = child;
            child.on('error', error => {
                this.emitLog('ERROR', `engine process error: ${error.message}`);
                this.handleProcessExit(null, null);
                fail(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', `could not start wonder-daemon (${this.options.binaryPath}): ${error.message}`, undefined, true));
            });
            child.on('exit', (code, signal) => {
                if (this.listenersEnabled) {
                    fail(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', this.exitDescription(code, signal), { code, signal }, true));
                }
                this.handleProcessExit(code, signal);
            });
            child.stdout.on('data', (chunk) => {
                this.reader.push(chunk);
            });
            child.stdout.on('error', () => { });
            child.stdin.on('error', () => { });
            child.stderr.on('data', (chunk) => {
                this.consumeStderr(chunk);
            });
            const initParams = {
                protocolVersion: WONDER_PROTOCOL_VERSION,
                client: { name: this.options.clientName, version: this.options.clientVersion },
                workspace: { root: this.options.root },
                options: { respectGitignore: this.options.respectGitignore }
            };
            this.request('initialize', initParams, 30000).then(result => {
                if (!settled) {
                    settled = true;
                    resolve(result);
                }
            }, error => {
                if (this.lastProtocolError && error instanceof WonderError) {
                    fail(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', `engine protocol error: ${this.lastProtocolError}`, undefined, true));
                }
                else {
                    fail(error);
                }
            });
        });
    }
    /** Send a JSON-RPC request and await its result. */
    request(method, params, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            if (!this.child || this.exited) {
                reject(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', 'engine process is not running', undefined, true));
                return;
            }
            const stdin = this.child.stdin;
            if (!stdin || stdin.destroyed || !stdin.writable) {
                reject(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', 'engine input stream is closed', undefined, true));
                return;
            }
            const id = this.nextId++;
            const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params: params !== null && params !== void 0 ? params : {} }), 'utf8');
            const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
            if (body.length > MAX_FRAME_BYTES) {
                reject(new WonderError(WonderErrorCodes.TOO_LARGE, 'TOO_LARGE', `request exceeds the ${MAX_FRAME_BYTES}-byte frame limit`));
                return;
            }
            const timer = setTimeout(() => {
                if (this.pending.delete(id)) {
                    reject(new WonderError(WonderErrorCodes.REQUEST_TIMEOUT, 'REQUEST_TIMEOUT', `engine request "${method}" timed out after ${timeoutMs} ms`, { method, timeoutMs }, true));
                }
            }, timeoutMs);
            this.pending.set(id, { resolve: resolve, reject, timer, method });
            try {
                stdin.write(header);
                stdin.write(body);
            }
            catch (error) {
                const pending = this.pending.get(id);
                if (pending) {
                    this.pending.delete(id);
                    clearTimeout(pending.timer);
                }
                reject(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', `could not write to engine: ${error instanceof Error ? error.message : String(error)}`, undefined, true));
            }
        });
    }
    /** Ask the daemon to shut down, then escalate to SIGTERM/SIGKILL if it does not exit. */
    async close() {
        if (!this.child || this.exited) {
            this.intentional = true;
            return;
        }
        this.intentional = true;
        try {
            await this.request('shutdown', {}, 1000);
        }
        catch (_a) {
            // Fall through to closing stdin and signals.
        }
        if (await this.waitForExit(700)) {
            return;
        }
        try {
            this.child.stdin.end();
        }
        catch (_b) {
            // ignore
        }
        if (await this.waitForExit(500)) {
            return;
        }
        try {
            this.child.kill('SIGTERM');
        }
        catch (_c) {
            // ignore
        }
        if (await this.waitForExit(800)) {
            return;
        }
        try {
            this.child.kill('SIGKILL');
        }
        catch (_d) {
            // ignore
        }
        await this.waitForExit(500);
    }
    /** Terminate a wedged process; the exit handler (and restart logic) still fires. */
    kill() {
        var _a, _b;
        if (!this.child || this.exited) {
            return;
        }
        try {
            this.child.kill('SIGTERM');
        }
        catch (_c) {
            // ignore
        }
        const child = this.child;
        (_b = (_a = setTimeout(() => {
            if (!this.exited && this.child === child) {
                try {
                    child.kill('SIGKILL');
                }
                catch (_a) {
                    // ignore
                }
            }
        }, 1200)).unref) === null || _b === void 0 ? void 0 : _b.call(_a);
    }
    /** Kill without invoking lifecycle handlers (used after a failed start). */
    dispose() {
        this.listenersEnabled = false;
        this.intentional = true;
        this.rejectAllPending('engine client was disposed');
        if (this.child && !this.exited) {
            try {
                this.child.kill('SIGKILL');
            }
            catch (_a) {
                // ignore
            }
        }
    }
    async waitForExit(timeoutMs) {
        if (this.exited) {
            return true;
        }
        let timer;
        const timeout = new Promise(resolve => {
            timer = setTimeout(() => resolve(false), timeoutMs);
        });
        try {
            return await Promise.race([this.exitPromise.then(() => true), timeout]);
        }
        finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }
    handleMessage(message) {
        var _a, _b;
        if (!message || typeof message !== 'object') {
            return;
        }
        if (typeof message.method === 'string') {
            if (this.listenersEnabled) {
                try {
                    (_a = this.onNotification) === null || _a === void 0 ? void 0 : _a.call(this, message.method, (_b = message.params) !== null && _b !== void 0 ? _b : {});
                }
                catch (_c) {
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
        }
        else {
            pending.resolve(message.result);
        }
    }
    toRpcError(error) {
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
    handleProtocolError(message) {
        this.lastProtocolError = message;
        this.emitLog('ERROR', `engine framing error: ${message}`);
        // A framing failure means the stream cannot be trusted; kill the daemon so it restarts.
        const error = new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', `engine protocol error: ${message}`, undefined, true);
        for (const [id, pending] of this.pending) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.kill();
    }
    handleProcessExit(code, signal) {
        var _a;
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
            pending.reject(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', message, { code, signal }, true));
        }
        if (this.listenersEnabled) {
            try {
                (_a = this.onExit) === null || _a === void 0 ? void 0 : _a.call(this, { code, signal, intentional: this.intentional });
            }
            catch (_b) {
                // ignore listener failures
            }
        }
    }
    exitDescription(code, signal) {
        const parts = [];
        if (code !== null) {
            parts.push(`exit code ${code}`);
        }
        if (signal) {
            parts.push(`signal ${signal}`);
        }
        return `engine process exited${parts.length ? ` (${parts.join(', ')})` : ''}`;
    }
    rejectAllPending(message) {
        for (const [id, pending] of this.pending) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(new WonderError(WonderErrorCodes.ENGINE_UNAVAILABLE, 'ENGINE_UNAVAILABLE', message, undefined, true));
        }
    }
    consumeStderr(chunk) {
        this.stderrBuffer += chunk.toString('utf8');
        let index;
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
    flushStderr() {
        if (this.stderrBuffer.trim().length > 0) {
            this.emitLogLine(this.stderrBuffer.trim());
        }
        this.stderrBuffer = '';
    }
    emitLogLine(line) {
        const match = /^(TRACE|DEBUG|INFO|WARN|ERROR)\s+(.*)$/.exec(line);
        if (match) {
            this.emitLog(match[1], match[2]);
        }
        else {
            this.emitLog('INFO', line);
        }
    }
    emitLog(level, message) {
        var _a;
        if (!this.listenersEnabled) {
            return;
        }
        try {
            (_a = this.onLog) === null || _a === void 0 ? void 0 : _a.call(this, { atMs: Date.now(), level, message });
        }
        catch (_b) {
            // ignore
        }
    }
}
//# sourceMappingURL=wonder-daemon-client.js.map