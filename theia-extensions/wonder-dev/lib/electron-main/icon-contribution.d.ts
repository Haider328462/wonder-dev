/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
/**
 * Supplies the window icon on Linux. AppImage builds do not embed an executable icon, so the
 * window must be given one explicitly. The first existing candidate wins; when the extension is
 * bundled into the application backend the first path is the packaged `resources/` folder.
 */
export declare class IconContribution implements ElectronMainApplicationContribution {
    onStart(application: ElectronMainApplication): void;
    protected resolveIcon(): string | undefined;
}
//# sourceMappingURL=icon-contribution.d.ts.map