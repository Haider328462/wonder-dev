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
import { BrowserWindow } from '@theia/core/electron-shared/electron';
import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';

/**
 * Supplies the window icon on Linux. AppImage builds do not embed an executable icon, so the
 * window must be given one explicitly. The first existing candidate wins; when the extension is
 * bundled into the application backend the first path is the packaged `resources/` folder.
 */
@injectable()
export class IconContribution implements ElectronMainApplicationContribution {
    onStart(application: ElectronMainApplication): void {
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
            } catch {
                // Existing windows may be in a state where the icon cannot be replaced.
            }
        }
    }

    protected resolveIcon(): string | undefined {
        const candidates = [
            // Bundled into applications/electron/lib/backend: dev and packaged layouts.
            path.join(import.meta.dirname, '../../resources/icons/WindowIcon/512-512.png'),
            // Loaded directly from theia-extensions/wonder-dev/lib/electron-main.
            path.join(import.meta.dirname, '../../../../applications/electron/resources/icons/WindowIcon/512-512.png'),
            // Packaged application resources (asar) as a last resort.
            path.join(process.resourcesPath ?? '', 'app.asar', 'resources', 'icons', 'WindowIcon', '512-512.png'),
            path.join(process.resourcesPath ?? '', 'icon.png')
        ];
        for (const candidate of candidates) {
            try {
                if (candidate && fs.existsSync(candidate)) {
                    return candidate;
                }
            } catch {
                // Keep looking.
            }
        }
        return undefined;
    }
}
