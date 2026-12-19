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
import { ReactWidget } from '@theia/core/lib/browser';
import { CommandService, MessageService } from '@theia/core/lib/common';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { EditorManager } from '@theia/editor/lib/browser';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { WonderClientService } from './wonder-client-service.js';
export interface WonderGraphController {
    fit(): void;
    toggleLayout(): void;
    toggleTextTree(): void;
    focusSearch(): void;
    revealPath(rel: string): void;
    revealInRoot(root: string, rel: string): void;
    refresh(): void;
}
export declare class WonderGraphWidget extends ReactWidget {
    readonly client: WonderClientService;
    readonly workspaceService: WorkspaceService;
    readonly themeService: ThemeService;
    readonly editorManager: EditorManager;
    readonly messageService: MessageService;
    readonly commandService: CommandService;
    static readonly ID = "wonder-graph";
    private controller;
    private pendingReveal;
    constructor(client: WonderClientService, workspaceService: WorkspaceService, themeService: ThemeService, editorManager: EditorManager, messageService: MessageService, commandService: CommandService);
    protected render(): React.ReactNode;
    onAfterAttach(msg: Message): void;
    registerController(controller: WonderGraphController): () => void;
    takePendingReveal(): {
        root: string;
        rel: string;
    } | null;
    fit(): void;
    toggleLayout(): void;
    toggleTextTree(): void;
    focusSearch(): void;
    revealPath(rel: string): void;
    refresh(): void;
    revealInRoot(root: string, rel: string): void;
}
//# sourceMappingURL=wonder-graph-widget.d.ts.map