/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
/**
 * Wire contract between the Wonder Dev IDE integration (Theia backend/frontend) and the
 * headless Rust engine daemon (`wonder-daemon`).
 *
 * The DTO shapes mirror the serde definitions in `wonder-service` / `wonder-daemon`
 * (camelCase JSON, node IDs as decimal strings, freshness as snake_case).
 */
export const WONDER_RPC_PATH = '/services/wonder-engine';
export const WONDER_PROTOCOL_VERSION = 1;
export const WONDER_PRODUCT_NAME = 'Wonder Dev';
export const WONDER_APP_VERSION = '0.3.0';
export const WONDER_UPDATE_MANIFEST_URL = 'https://github.com/Haider328462/wonder-dev/releases/latest/download/latest.json';
export const WONDER_RELEASES_URL = 'https://github.com/Haider328462/wonder-dev/releases/latest';
/** Stable application error codes used by the daemon (see `wonder-rpc`). */
export const WonderErrorCodes = {
    PARSE_ERROR: -32700,
    INVALID_REQUEST: -32600,
    METHOD_NOT_FOUND: -32601,
    INVALID_PARAMS: -32602,
    INTERNAL_ERROR: -32603,
    NOT_INITIALIZED: -32001,
    WORKSPACE_INVALID: -32002,
    PATH_INVALID: -32003,
    NODE_NOT_FOUND: -32004,
    EXCLUDED_FROM_MAP: -32005,
    FILE_NOT_FOUND: -32006,
    NOT_A_REGULAR_FILE: -32007,
    TOO_LARGE: -32008,
    ENGINE_UNAVAILABLE: -32009,
    PROTOCOL_VERSION_MISMATCH: -32010,
    ENGINE_PANIC: -32011,
    UNSUPPORTED_OPERATION: -32012,
    REQUEST_TIMEOUT: -32099
};
const ERROR_NAMES = {
    [-32700]: 'PARSE_ERROR',
    [-32600]: 'INVALID_REQUEST',
    [-32601]: 'METHOD_NOT_FOUND',
    [-32602]: 'INVALID_PARAMS',
    [-32603]: 'INTERNAL_ERROR',
    [-32001]: 'NOT_INITIALIZED',
    [-32002]: 'WORKSPACE_INVALID',
    [-32003]: 'PATH_INVALID',
    [-32004]: 'NODE_NOT_FOUND',
    [-32005]: 'EXCLUDED_FROM_MAP',
    [-32006]: 'FILE_NOT_FOUND',
    [-32007]: 'NOT_A_REGULAR_FILE',
    [-32008]: 'TOO_LARGE',
    [-32009]: 'ENGINE_UNAVAILABLE',
    [-32010]: 'PROTOCOL_VERSION_MISMATCH',
    [-32011]: 'ENGINE_PANIC',
    [-32012]: 'UNSUPPORTED_OPERATION',
    [-32099]: 'REQUEST_TIMEOUT'
};
export function errorCodeName(code) {
    var _a;
    return (_a = ERROR_NAMES[code]) !== null && _a !== void 0 ? _a : 'ERROR';
}
/** Transport-neutral error used across the backend seam and in the frontend. */
export class WonderError extends Error {
    constructor(code, name, message, data, transport = false) {
        super(message);
        this.name = name || errorCodeName(code);
        this.code = code;
        this.errorName = this.name;
        this.data = data;
        this.transport = transport;
    }
    toString() {
        return `${this.errorName} (${this.code}): ${this.message}`;
    }
}
export function toErrorPayload(error) {
    if (error instanceof WonderError) {
        return { code: error.code, name: error.errorName, message: error.message, data: error.data };
    }
    if (error instanceof Error) {
        return { code: WonderErrorCodes.INTERNAL_ERROR, name: 'INTERNAL_ERROR', message: error.message };
    }
    return { code: WonderErrorCodes.INTERNAL_ERROR, name: 'INTERNAL_ERROR', message: String(error) };
}
export function fromErrorPayload(payload) {
    return new WonderError(payload.code, payload.name, payload.message, payload.data);
}
export const FRESHNESS_DISPLAY = {
    indexing: { glyph: '◌', text: 'Indexing…', tone: 'warn', codicon: 'loading~spin' },
    up_to_date: { glyph: '●', text: 'Up to date', tone: 'ok', codicon: 'check' },
    updating: { glyph: '↻', text: 'Updating…', tone: 'warn', codicon: 'sync~spin' },
    reconciliation_required: { glyph: '⚠', text: 'Reconciliation required', tone: 'warn', codicon: 'warning' },
    watcher_degraded: { glyph: '▲', text: 'Watcher degraded — periodic rescans only', tone: 'warn', codicon: 'warning' },
    error: { glyph: '✕', text: 'Error', tone: 'bad', codicon: 'error' }
};
export function freshnessDisplay(freshness) {
    return (freshness && FRESHNESS_DISPLAY[freshness]) || FRESHNESS_DISPLAY.error;
}
export const DAEMON_STATE_LABEL = {
    starting: 'Starting engine…',
    ready: 'Engine ready',
    restarting: 'Restarting engine…',
    failed: 'Engine failed',
    fatal: 'Engine unavailable',
    stopped: 'Engine stopped'
};
//# sourceMappingURL=wonder-protocol.js.map