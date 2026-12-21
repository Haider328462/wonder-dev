/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { UpdateCheckResult, UpdateInstallResult, UpdateProgressNotification } from '../common/wonder-protocol.js';
export type InstallKind = 'appimage' | 'unpacked' | 'unsupported';
export interface InstallTarget {
    kind: InstallKind;
    appImagePath?: string;
    installDir?: string;
    launcherPath?: string;
}
/** Strip a leading `v` and build metadata; keep prerelease tag for comparison. */
export declare function normalizeVersion(version: string): string;
/** Numeric semver comparison; prereleases sort before the matching release. */
export declare function compareVersions(a: string, b: string): number;
export declare function currentAppVersion(): string;
/**
 * Detect how this process was installed. Packaged builds run from an AppImage
 * (`APPIMAGE` is set by the runtime) or from an unpacked Electron directory next to
 * `resources/app.asar`; development runs from `node_modules/electron/dist` and cannot
 * replace itself.
 */
export declare function detectInstallTarget(): InstallTarget;
export declare class WonderUpdateService {
    protected readonly log: (message: string) => void;
    protected readonly onProgress: (event: UpdateProgressNotification) => void;
    protected installing: boolean;
    constructor(log: (message: string) => void, onProgress: (event: UpdateProgressNotification) => void);
    protected manifestUrl(): string;
    check(): Promise<UpdateCheckResult>;
    install(requestedVersion: string): Promise<UpdateInstallResult>;
}
//# sourceMappingURL=wonder-update-service.d.ts.map