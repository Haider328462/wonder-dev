/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
export interface WonderLaunchState {
    pid: number;
    args: string[];
    cwd: string;
}
export declare function launchStatePath(): string;
/**
 * Records the arguments the desktop app was started with so the backend updater can
 * relaunch it with the same workspace and flags. Electron rewrites `/proc/<pid>/cmdline`
 * into a single process-title string, which loses argument boundaries.
 */
export declare class LaunchStateContribution implements ElectronMainApplicationContribution {
    onStart(_application: ElectronMainApplication): void;
}
//# sourceMappingURL=launch-state-contribution.d.ts.map