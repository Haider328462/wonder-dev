/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import * as React from '@theia/core/shared/react';
import { Message } from '@theia/core/shared/@lumino/messaging';
import { ApplicationShell, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { WonderClientService } from './wonder-client-service.js';
import { WonderSidebarService } from './wonder-sidebar-service.js';
/**
 * Unified Wonder left sidebar: a dedicated view switcher with Overview
 * (project intelligence), Accounts (Git/GitHub identities) and Git
 * configuration, sharing one accounts controller so state stays consistent.
 */
export declare class WonderSidebarWidget extends ReactWidget {
    readonly client: WonderClientService;
    readonly workspaceService: WorkspaceService;
    readonly commandService: CommandService;
    readonly shell: ApplicationShell;
    readonly terminal: TerminalService;
    readonly sidebarService: WonderSidebarService;
    static readonly ID = "wonder-sidebar";
    constructor(client: WonderClientService, workspaceService: WorkspaceService, commandService: CommandService, shell: ApplicationShell, terminal: TerminalService, sidebarService: WonderSidebarService);
    protected render(): React.ReactNode;
    onAfterAttach(msg: Message): void;
}
//# sourceMappingURL=wonder-sidebar-widget.d.ts.map