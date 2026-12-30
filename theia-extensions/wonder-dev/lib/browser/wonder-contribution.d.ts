/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { AbstractViewContribution, ApplicationShell, FrontendApplicationContribution, KeybindingContribution, KeybindingRegistry, OpenerService, StatusBar, WidgetManager } from '@theia/core/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { CommandContribution, CommandRegistry, CommandService, MenuContribution, MenuModelRegistry, MessageService } from '@theia/core/lib/common';
import { PreferenceContribution, PreferenceSchema, PreferenceService } from '@theia/core/lib/common/preferences';
import { OutputChannel, OutputChannelManager } from '@theia/output/lib/browser/output-channel';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { EditorManager } from '@theia/editor/lib/browser';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { EngineStateNotification, InitOptions, StatusDto, UpdateCheckResult, UpdateProgressNotification } from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import { WonderGraphWidget } from './wonder-graph-widget.js';
import { WonderSidebarWidget } from './wonder-sidebar-widget.js';
import { WonderSidebarService } from './wonder-sidebar-service.js';
export declare const WONDER_VIEW_CONTAINER_ID = "wonder-container";
export declare const WONDER_OUTPUT_CHANNEL = "Wonder Engine";
/**
 * Left-sidebar view contribution. The widget itself lives in the `wonder-container` view
 * container created by the frontend module; this contribution makes the container part of
 * the default layout and registers the standard toggle command.
 */
export declare class WonderViewContribution extends AbstractViewContribution<WonderSidebarWidget> {
    constructor();
    initializeLayout(): Promise<void>;
}
/** Preferences exposed by Wonder Dev in the Settings UI. */
export declare class WonderPreferenceContribution implements PreferenceContribution {
    readonly schema: PreferenceSchema;
}
/** Per-root engine session state tracked by the contribution for the status bar and lifecycle. */
interface WonderSessionInfo {
    /** Workspace path as reported by WorkspaceService (may contain symlinks). */
    rawRoot: string;
    options: InitOptions;
    status?: StatusDto;
    state?: EngineStateNotification;
    attachError?: string;
}
/**
 * Main frontend contribution for Wonder Dev: workspace lifecycle (attach/detach the Rust engine
 * session for the open folder), status bar presence, the "Wonder Engine" output channel,
 * commands, menus, keybindings and preference handling.
 */
export declare class WonderContribution implements FrontendApplicationContribution, CommandContribution, MenuContribution, KeybindingContribution {
    protected readonly client: WonderClientService;
    protected readonly workspaceService: WorkspaceService;
    protected readonly widgetManager: WidgetManager;
    protected readonly shell: ApplicationShell;
    protected readonly commandRegistry: CommandRegistry;
    protected readonly commands: CommandService;
    protected readonly messageService: MessageService;
    protected readonly outputChannelManager: OutputChannelManager;
    protected readonly statusBar: StatusBar;
    protected readonly appState: FrontendApplicationStateService;
    protected readonly preferences: PreferenceService;
    protected readonly fileDialogService: FileDialogService;
    protected readonly fileService: FileService;
    protected readonly editorManager: EditorManager;
    protected readonly themeService: ThemeService;
    protected readonly openerService: OpenerService;
    protected readonly sidebarService: WonderSidebarService;
    protected readonly wonderView: WonderViewContribution;
    protected output: OutputChannel | undefined;
    /** Live engine sessions keyed by the canonical root reported by the backend. */
    protected readonly sessions: Map<string, WonderSessionInfo>;
    /** Attach failures keyed by workspace root; cleared on the next successful attach. */
    protected readonly attachErrors: Map<string, string>;
    protected syncChain: Promise<void>;
    protected disposed: boolean;
    protected updateInfo: UpdateCheckResult | undefined;
    protected updateInstalling: boolean;
    protected updateProgress: UpdateProgressNotification | undefined;
    protected updateNotifiedVersion: string | undefined;
    protected updateCheckTimer: ReturnType<typeof setTimeout> | undefined;
    protected updateCheckInterval: ReturnType<typeof setInterval> | undefined;
    onStart(): Promise<void>;
    onDidInitializeLayout(): Promise<void>;
    onStop(): void;
    registerCommands(commands: CommandRegistry): void;
    registerMenus(menus: MenuModelRegistry): void;
    registerKeybindings(keybindings: KeybindingRegistry): void;
    protected log(level: string, message: string, atMs?: number): void;
    protected showOutput(): void;
    protected notifyError(title: string, error: unknown): void;
    /**
     * Root that workspace-level commands (rescan, export, diagnostics…) should target: the
     * workspace root containing the active editor when there is one, otherwise the first root.
     */
    protected commandRoot(): string | undefined;
    /** Session tracked for a canonical root reported by the backend, if any. */
    protected sessionForEvent(root: string): WonderSessionInfo | undefined;
    /** Canonical session key for a workspace (raw) root, if attached. */
    protected sessionKeyFor(rawRoot: string): string | undefined;
    protected queueSync(): Promise<void>;
    protected syncWorkspace(): Promise<void>;
    protected maybeAutoOpenGraph(): Promise<void>;
    protected getOrOpenGraph(activate: boolean, toSide: boolean): Promise<WonderGraphWidget>;
    protected updateStatusBar(): void;
    /** Status bar item showing which GitHub identity this project commits and pushes as. */
    protected refreshAccountsStatusBar(): Promise<void>;
    /** One-line freshness summary per attached root (except `skip`), for the status-bar tooltip. */
    protected sessionSummaries(skip?: string): string[];
    protected openGraphCommand(): Promise<void>;
    protected openGraphToSideCommand(): Promise<void>;
    protected graphActionCommand(action: (widget: WonderGraphWidget) => void, label: string): Promise<void>;
    protected openAccountsCommand(): Promise<void>;
    protected scheduleUpdateChecks(): void;
    protected checkForUpdatesCommand(): Promise<void>;
    protected checkForUpdates(manual: boolean): Promise<void>;
    protected notifyUpdateAvailable(result: UpdateCheckResult): Promise<void>;
    protected openReleasePage(url?: string): Promise<void>;
    protected refreshUpdateStatusBar(): Promise<void>;
    protected installUpdateCommand(): Promise<void>;
    protected rescanCommand(): Promise<void>;
    protected exportSnapshotCommand(): Promise<void>;
    protected explainExclusionCommand(): Promise<void>;
    protected showDiagnosticsCommand(): Promise<void>;
    protected restartEngineCommand(): Promise<void>;
    protected revealInGraphCommand(): Promise<void>;
}
export {};
//# sourceMappingURL=wonder-contribution.d.ts.map