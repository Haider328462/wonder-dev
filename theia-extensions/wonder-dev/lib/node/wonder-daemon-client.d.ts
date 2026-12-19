/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { ChildProcessWithoutNullStreams } from 'child_process';
import { EngineLogEntry, InitResult, WonderError } from '../common/wonder-protocol.js';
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
export declare function resolveDaemonBinary(): DaemonBinaryLocation;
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
declare class FrameReader {
    private readonly onMessage;
    private readonly onProtocolError;
    private buffer;
    constructor(onMessage: (message: any) => void, onProtocolError: (message: string) => void);
    push(chunk: Buffer): void;
    private failed;
    private fail;
}
/**
 * Owns one `wonder-daemon` child process and speaks framed JSON-RPC 2.0 over its
 * stdin/stdout. No shell is involved; stdout carries protocol frames only and stderr is
 * surfaced as structured log lines.
 */
export declare class WonderDaemonClient {
    protected readonly options: DaemonClientOptions;
    protected child: ChildProcessWithoutNullStreams | undefined;
    protected nextId: number;
    protected readonly pending: Map<number, PendingRequest>;
    protected exited: boolean;
    protected intentional: boolean;
    protected listenersEnabled: boolean;
    protected stderrBuffer: string;
    protected readonly reader: FrameReader;
    protected exitPromise: Promise<void>;
    protected resolveExit: () => void;
    protected lastProtocolError: string | undefined;
    onNotification: ((method: string, params: any) => void) | undefined;
    onLog: ((entry: EngineLogEntry) => void) | undefined;
    onExit: ((info: DaemonExitInfo) => void) | undefined;
    constructor(options: DaemonClientOptions);
    get pid(): number | undefined;
    get isRunning(): boolean;
    /** Spawn the daemon and complete the `initialize` handshake. */
    start(): Promise<InitResult>;
    /** Send a JSON-RPC request and await its result. */
    request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
    /** Ask the daemon to shut down, then escalate to SIGTERM/SIGKILL if it does not exit. */
    close(): Promise<void>;
    /** Terminate a wedged process; the exit handler (and restart logic) still fires. */
    kill(): void;
    /** Kill without invoking lifecycle handlers (used after a failed start). */
    dispose(): void;
    protected waitForExit(timeoutMs: number): Promise<boolean>;
    protected handleMessage(message: any): void;
    protected toRpcError(error: any): WonderError;
    protected handleProtocolError(message: string): void;
    protected handleProcessExit(code: number | null, signal: NodeJS.Signals | null): void;
    protected exitDescription(code: number | null, signal: NodeJS.Signals | null): string;
    protected rejectAllPending(message: string): void;
    protected consumeStderr(chunk: Buffer): void;
    protected flushStderr(): void;
    protected emitLogLine(line: string): void;
    protected emitLog(level: string, message: string): void;
}
export {};
//# sourceMappingURL=wonder-daemon-client.d.ts.map