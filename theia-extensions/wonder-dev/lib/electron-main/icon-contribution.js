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
import { BrowserWindow } from '@theia/core/electron-shared/electron';
/**
 * Supplies the window icon on Linux. AppImage builds do not embed an executable icon, so the
 * window must be given one explicitly. The first existing candidate wins; when the extension is
 * bundled into the application backend the first path is the packaged `resources/` folder.
 */
let IconContribution = class IconContribution {
    onStart(application) {
        if (os.platform() !== 'linux') {
            return;
        }
        const icon = this.resolveIcon();
        if (!icon) {
            return;
        }
        const windowOptions = application.config.electron.windowOptions;
        if (windowOptions && windowOptions.icon === undefined) {
            windowOptions.icon = icon;
        }
        for (const window of BrowserWindow.getAllWindows()) {
            try {
                window.setIcon(icon);
            }
            catch (_a) {
                // Existing windows may be in a state where the icon cannot be replaced.
            }
        }
    }
    resolveIcon() {
        var _a, _b;
        const candidates = [
            // Bundled into applications/electron/lib/backend: dev and packaged layouts.
            path.join(import.meta.dirname, '../../resources/icons/WindowIcon/512-512.png'),
            // Loaded directly from theia-extensions/wonder-dev/lib/electron-main.
            path.join(import.meta.dirname, '../../../../applications/electron/resources/icons/WindowIcon/512-512.png'),
            // Packaged application resources (asar) as a last resort.
            path.join((_a = process.resourcesPath) !== null && _a !== void 0 ? _a : '', 'app.asar', 'resources', 'icons', 'WindowIcon', '512-512.png'),
            path.join((_b = process.resourcesPath) !== null && _b !== void 0 ? _b : '', 'icon.png')
        ];
        for (const candidate of candidates) {
            try {
                if (candidate && fs.existsSync(candidate)) {
                    return candidate;
                }
            }
            catch (_c) {
                // Keep looking.
            }
        }
        return undefined;
    }
};
IconContribution = __decorate([
    injectable()
], IconContribution);
export { IconContribution };
//# sourceMappingURL=icon-contribution.js.map