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
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
export function launchStatePath() {
    return path.join(os.homedir(), '.cache', 'wonder-dev', 'launch.json');
}
/**
 * Records the arguments the desktop app was started with so the backend updater can
 * relaunch it with the same workspace and flags. Electron rewrites `/proc/<pid>/cmdline`
 * into a single process-title string, which loses argument boundaries.
 */
let LaunchStateContribution = class LaunchStateContribution {
    onStart(_application) {
        try {
            const file = launchStatePath();
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const state = {
                pid: process.pid,
                args: process.argv.slice(1),
                cwd: process.cwd()
            };
            fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
        }
        catch (_a) {
            // Relaunch argument preservation is best-effort; the updater falls back to defaults.
        }
    }
};
LaunchStateContribution = __decorate([
    injectable()
], LaunchStateContribution);
export { LaunchStateContribution };
//# sourceMappingURL=launch-state-contribution.js.map