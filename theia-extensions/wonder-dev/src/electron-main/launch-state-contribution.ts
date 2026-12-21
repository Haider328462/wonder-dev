/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { injectable } from '@theia/core/shared/inversify';
import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';

export interface WonderLaunchState {
    pid: number;
    args: string[];
    cwd: string;
}

export function launchStatePath(): string {
    return path.join(os.homedir(), '.cache', 'wonder-dev', 'launch.json');
}

/**
 * Records the arguments the desktop app was started with so the backend updater can
 * relaunch it with the same workspace and flags. Electron rewrites `/proc/<pid>/cmdline`
 * into a single process-title string, which loses argument boundaries.
 */
@injectable()
export class LaunchStateContribution implements ElectronMainApplicationContribution {
    onStart(_application: ElectronMainApplication): void {
        try {
            const file = launchStatePath();
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const state: WonderLaunchState = {
                pid: process.pid,
                args: process.argv.slice(1),
                cwd: process.cwd()
            };
            fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
        } catch {
            // Relaunch argument preservation is best-effort; the updater falls back to defaults.
        }
    }
}
