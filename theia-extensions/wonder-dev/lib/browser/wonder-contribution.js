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
import { inject, injectable } from '@theia/core/shared/inversify';
import { AbstractViewContribution, ApplicationShell, CommonMenus, open as openWithService, OpenerService, SingleTextInputDialog, StatusBar, StatusBarAlignment, WidgetManager } from '@theia/core/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { CommandRegistry, CommandService, MessageService } from '@theia/core/lib/common';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import URI from '@theia/core/lib/common/uri';
import { OutputChannelManager } from '@theia/output/lib/browser/output-channel';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { EditorManager } from '@theia/editor/lib/browser';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { freshnessDisplay, WONDER_APP_VERSION, WONDER_RELEASES_URL } from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import { WonderCommands } from './wonder-commands.js';
import { WonderGraphWidget } from './wonder-graph-widget.js';
import { WonderSidebarWidget } from './wonder-sidebar-widget.js';
import { WonderAccountsWidget } from './wonder-accounts-widget.js';
import { WonderSidebarService } from './wonder-sidebar-service.js';
import { describeError, readWorkspaceRoots, relativeToRoot } from './wonder-ui-utils.js';
export const WONDER_VIEW_CONTAINER_ID = 'wonder-container';
export const WONDER_OUTPUT_CHANNEL = 'Wonder Engine';
const WONDER_STATUS_BAR_ID = 'wonder.status';
const WONDER_ACCOUNTS_STATUS_BAR_ID = 'wonder.accounts';
const WONDER_UPDATE_STATUS_BAR_ID = 'wonder.update';
const AMBER_STATUS_COLOR = 'var(--theia-statusBar-warningForeground, #cca700)';
const UPDATE_CHECK_DELAY_MS = 4000;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/**
 * Left-sidebar view contribution. The widget itself lives in the `wonder-container` view
 * container created by the frontend module; this contribution makes the container part of
 * the default layout and registers the standard toggle command.
 */
let WonderViewContribution = class WonderViewContribution extends AbstractViewContribution {
    constructor() {
        super({
            viewContainerId: WONDER_VIEW_CONTAINER_ID,
            widgetId: WonderSidebarWidget.ID,
            widgetName: 'Wonder',
            defaultWidgetOptions: {
                area: 'left',
                rank: 250
            },
            toggleCommandId: 'wonder.toggleView'
        });
    }
    async initializeLayout() {
        await this.openView({ activate: false });
    }
};
WonderViewContribution = __decorate([
    injectable()
], WonderViewContribution);
export { WonderViewContribution };
/** Preferences exposed by Wonder Dev in the Settings UI. */
let WonderPreferenceContribution = class WonderPreferenceContribution {
    constructor() {
        this.schema = {
            scope: PreferenceScope.User,
            title: 'Wonder',
            properties: {
                'wonder.graph.autoOpen': {
                    type: 'boolean',
                    default: true,
                    description: 'Open the Wonder Graph tab automatically when a workspace is attached to the engine. A graph tab restored from the previous session layout is not affected by this setting.'
                },
                'wonder.engine.respectGitignore': {
                    type: 'boolean',
                    default: true,
                    description: 'Respect .gitignore files during project scans (in addition to .mapignore and built-in exclusions). Changing this re-attaches the engine for the open workspace.'
                }
            }
        };
    }
};
WonderPreferenceContribution = __decorate([
    injectable()
], WonderPreferenceContribution);
export { WonderPreferenceContribution };
function samePath(a, b) {
    const trim = (value) => value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
    return trim(a) === trim(b);
}
function stamp(atMs) {
    const date = new Date(atMs);
    const pad = (value, width = 2) => String(value).padStart(width, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}
/**
 * Main frontend contribution for Wonder Dev: workspace lifecycle (attach/detach the Rust engine
 * session for the open folder), status bar presence, the "Wonder Engine" output channel,
 * commands, menus, keybindings and preference handling.
 */
let WonderContribution = class WonderContribution {
    constructor() {
        /** Live engine sessions keyed by the canonical root reported by the backend. */
        this.sessions = new Map();
        /** Attach failures keyed by workspace root; cleared on the next successful attach. */
        this.attachErrors = new Map();
        this.syncChain = Promise.resolve();
        this.disposed = false;
        this.updateInstalling = false;
    }
    // ------------------------------------------------------------------
    // FrontendApplicationContribution
    // ------------------------------------------------------------------
    async onStart() {
        this.output = this.outputChannelManager.getChannel(WONDER_OUTPUT_CHANNEL);
        this.log('info', `Wonder Dev ${WONDER_APP_VERSION} workbench started`);
        this.client.onStatusChanged(event => {
            const session = this.sessionForEvent(event.root);
            if (!session) {
                return;
            }
            session.attachError = undefined;
            session.status = event.status;
            this.updateStatusBar();
        });
        this.client.onEngineState(event => {
            var _a;
            const session = this.sessionForEvent(event.root);
            if (!session) {
                return;
            }
            session.state = event;
            if (event.state === 'ready') {
                session.attachError = undefined;
            }
            const suffix = `${event.message ? `: ${event.message}` : ''}${event.restarts > 0 ? ` (restarts: ${event.restarts})` : ''}`;
            this.log(event.state === 'ready' ? 'info' : event.state === 'fatal' || event.state === 'failed' ? 'error' : 'info', `engine ${event.state} for ${session.rawRoot}${suffix}`);
            if (event.state === 'failed' || event.state === 'fatal') {
                session.attachError = (_a = event.message) !== null && _a !== void 0 ? _a : 'The Wonder engine is unavailable.';
            }
            this.updateStatusBar();
        });
        this.client.onEngineLog(event => {
            if (this.sessionForEvent(event.root) || this.sessions.size === 0) {
                this.log(event.level, event.message, event.atMs);
            }
        });
        this.client.onDiagnosticsAdded(event => {
            if (!this.sessionForEvent(event.root)) {
                return;
            }
            for (const item of event.items) {
                this.log(item.level, `[diagnostic] ${item.message}`, item.atMs);
            }
        });
        this.client.onConnectionLost(() => {
            this.log('error', 'Connection to the Wonder backend was lost.');
            for (const session of this.sessions.values()) {
                session.attachError = 'Connection to the Wonder backend was lost.';
            }
            for (const root of this.attachErrors.keys()) {
                this.attachErrors.set(root, 'Connection to the Wonder backend was lost.');
            }
            this.updateStatusBar();
        });
        this.preferences.onPreferenceChanged(change => {
            if (change.preferenceName === 'wonder.engine.respectGitignore') {
                void this.queueSync();
            }
        });
        this.client.onAccountsChanged(() => {
            void this.refreshAccountsStatusBar();
        });
        this.client.onUpdateProgress(event => {
            if (!this.updateInstalling) {
                return;
            }
            this.updateProgress = event;
            this.log(event.phase === 'error' ? 'error' : 'info', `update: ${event.message}`);
            void this.refreshUpdateStatusBar();
        });
        this.workspaceService.onWorkspaceChanged(() => {
            void this.queueSync();
            void this.refreshAccountsStatusBar();
        });
        this.workspaceService.onWorkspaceLocationChanged(() => {
            void this.queueSync();
            void this.refreshAccountsStatusBar();
        });
        // Never await `reachedState('ready')` inside `onStart`: the state becomes ready only
        // after all `onStart` handlers finish. The sync chain awaits it itself before touching
        // the shell or opening the graph tab.
        this.updateStatusBar();
        void this.queueSync().then(() => this.refreshAccountsStatusBar());
        this.scheduleUpdateChecks();
    }
    async onDidInitializeLayout() {
        // Older layouts could restore the separate Accounts panel. Fold it back
        // into the unified Wonder sidebar on the Accounts view.
        try {
            const legacy = this.widgetManager.tryGetWidget(WonderAccountsWidget.ID);
            if (legacy && legacy.isAttached) {
                this.sidebarService.setView('accounts');
                await this.shell.closeWidget(legacy.id);
                await this.wonderView.openView({ activate: true });
            }
        }
        catch (error) {
            this.log('warn', `Could not migrate legacy Accounts panel: ${describeError(error)}`);
        }
    }
    onStop() {
        this.disposed = true;
        if (this.updateCheckTimer !== undefined) {
            clearTimeout(this.updateCheckTimer);
            this.updateCheckTimer = undefined;
        }
        if (this.updateCheckInterval !== undefined) {
            clearInterval(this.updateCheckInterval);
            this.updateCheckInterval = undefined;
        }
        const roots = [...this.sessions.values()].map(session => session.rawRoot);
        this.sessions.clear();
        this.attachErrors.clear();
        for (const root of roots) {
            void this.client.detach(root);
        }
    }
    // ------------------------------------------------------------------
    // CommandContribution
    // ------------------------------------------------------------------
    registerCommands(commands) {
        const register = (command, handler) => {
            commands.registerCommand(command, { execute: handler });
        };
        register(WonderCommands.OPEN_GRAPH, () => this.openGraphCommand());
        register(WonderCommands.OPEN_GRAPH_TO_SIDE, () => this.openGraphToSideCommand());
        register(WonderCommands.RESCAN, () => this.rescanCommand());
        register(WonderCommands.EXPORT_SNAPSHOT, () => this.exportSnapshotCommand());
        register(WonderCommands.EXPLAIN_EXCLUSION, () => this.explainExclusionCommand());
        register(WonderCommands.SHOW_DIAGNOSTICS, () => this.showDiagnosticsCommand());
        register(WonderCommands.RESTART_ENGINE, () => this.restartEngineCommand());
        register(WonderCommands.REVEAL_IN_GRAPH, () => this.revealInGraphCommand());
        register(WonderCommands.FIT_GRAPH, () => this.graphActionCommand(widget => widget.fit(), 'fit the graph'));
        register(WonderCommands.TOGGLE_LAYOUT, () => this.graphActionCommand(widget => widget.toggleLayout(), 'toggle the graph layout'));
        register(WonderCommands.TOGGLE_TEXT_TREE, () => this.graphActionCommand(widget => widget.toggleTextTree(), 'toggle the text tree'));
        register(WonderCommands.FOCUS_SEARCH, () => this.graphActionCommand(widget => widget.focusSearch(), 'focus graph search'));
        register(WonderCommands.OPEN_ACCOUNTS, () => this.openAccountsCommand());
        register(WonderCommands.CHECK_FOR_UPDATES, () => this.checkForUpdatesCommand());
        register(WonderCommands.INSTALL_UPDATE, () => this.installUpdateCommand());
    }
    // ------------------------------------------------------------------
    // MenuContribution
    // ------------------------------------------------------------------
    registerMenus(menus) {
        const view = CommonMenus.VIEW_VIEWS;
        const entries = [
            { commandId: WonderCommands.OPEN_GRAPH.id, order: '1_wonder_open' },
            { commandId: WonderCommands.OPEN_GRAPH_TO_SIDE.id, order: '2_wonder_open_side' },
            { commandId: WonderCommands.RESCAN.id, order: '3_wonder_rescan' },
            { commandId: WonderCommands.EXPORT_SNAPSHOT.id, order: '4_wonder_export' },
            { commandId: WonderCommands.EXPLAIN_EXCLUSION.id, order: '5_wonder_explain' },
            { commandId: WonderCommands.SHOW_DIAGNOSTICS.id, order: '6_wonder_diagnostics' },
            { commandId: WonderCommands.RESTART_ENGINE.id, order: '7_wonder_restart' },
            { commandId: WonderCommands.REVEAL_IN_GRAPH.id, order: '8_wonder_reveal' },
            { commandId: WonderCommands.OPEN_ACCOUNTS.id, order: '9_wonder_accounts' },
            { commandId: WonderCommands.CHECK_FOR_UPDATES.id, order: '10_wonder_update' }
        ];
        for (const entry of entries) {
            menus.registerMenuAction(view, entry);
        }
    }
    // ------------------------------------------------------------------
    // KeybindingContribution
    // ------------------------------------------------------------------
    registerKeybindings(keybindings) {
        keybindings.registerKeybinding({
            command: WonderCommands.OPEN_GRAPH.id,
            keybinding: 'ctrl+alt+g'
        });
    }
    // ------------------------------------------------------------------
    // Output channel helpers
    // ------------------------------------------------------------------
    log(level, message, atMs = Date.now()) {
        var _a;
        const line = `[${stamp(atMs)}] [${level}] ${message}`;
        try {
            (_a = this.output) === null || _a === void 0 ? void 0 : _a.appendLine(line);
        }
        catch (_b) {
            // Output logging must never break engine handling.
        }
    }
    showOutput() {
        var _a;
        try {
            (_a = this.output) === null || _a === void 0 ? void 0 : _a.show({ preserveFocus: true });
        }
        catch (_b) {
            // The output widget may not be ready yet.
        }
    }
    notifyError(title, error) {
        const message = describeError(error);
        this.log('error', `${title}: ${message}`);
        void this.messageService.error(`Wonder: ${title}: ${message}`);
    }
    /**
     * Root that workspace-level commands (rescan, export, diagnostics…) should target: the
     * workspace root containing the active editor when there is one, otherwise the first root.
     */
    commandRoot() {
        var _a, _b, _c;
        const roots = readWorkspaceRoots(this.workspaceService);
        if (roots.length === 0) {
            void this.messageService.info('Wonder: open a folder first.');
            return undefined;
        }
        const uri = (_b = (_a = this.editorManager.currentEditor) === null || _a === void 0 ? void 0 : _a.getResourceUri()) !== null && _b !== void 0 ? _b : (_c = this.editorManager.activeEditor) === null || _c === void 0 ? void 0 : _c.getResourceUri();
        const fsPath = uri === null || uri === void 0 ? void 0 : uri.path.fsPath();
        if (fsPath) {
            for (const root of roots) {
                if (relativeToRoot(root, fsPath) !== undefined) {
                    return root;
                }
            }
        }
        return roots[0];
    }
    /** Session tracked for a canonical root reported by the backend, if any. */
    sessionForEvent(root) {
        for (const [key, session] of this.sessions) {
            if (samePath(key, root) || samePath(session.rawRoot, root)) {
                return session;
            }
        }
        return undefined;
    }
    /** Canonical session key for a workspace (raw) root, if attached. */
    sessionKeyFor(rawRoot) {
        for (const [key, session] of this.sessions) {
            if (samePath(session.rawRoot, rawRoot)) {
                return key;
            }
        }
        return undefined;
    }
    // ------------------------------------------------------------------
    // Workspace lifecycle
    // ------------------------------------------------------------------
    queueSync() {
        this.syncChain = this.syncChain
            .then(() => this.syncWorkspace())
            .catch(error => {
            this.log('error', `Workspace sync failed: ${describeError(error)}`);
        });
        return this.syncChain;
    }
    async syncWorkspace() {
        var _a;
        if (this.disposed) {
            return;
        }
        try {
            await this.workspaceService.ready;
        }
        catch (_b) {
            // Proceed with whatever roots are available.
        }
        await this.appState.reachedState('ready');
        if (this.disposed) {
            return;
        }
        const roots = readWorkspaceRoots(this.workspaceService);
        const desiredOptions = {
            respectGitignore: this.preferences.get('wonder.engine.respectGitignore', true)
        };
        // Detach sessions whose root left the workspace or whose options went stale.
        for (const [key, session] of [...this.sessions]) {
            const stillWanted = roots.some(root => samePath(root, session.rawRoot));
            const sameOptions = session.options.respectGitignore === desiredOptions.respectGitignore;
            if (stillWanted && sameOptions) {
                continue;
            }
            this.sessions.delete(key);
            this.attachErrors.delete(session.rawRoot);
            this.log('info', `Detaching workspace ${session.rawRoot}`);
            await this.client.detach(session.rawRoot);
        }
        // Attach every workspace root that does not have a live session yet.
        let attachedAny = false;
        for (const rawRoot of roots) {
            if (this.sessionKeyFor(rawRoot)) {
                continue;
            }
            this.log('info', `Attaching workspace ${rawRoot} (respectGitignore=${desiredOptions.respectGitignore})`);
            try {
                const status = await this.client.attach(rawRoot, desiredOptions);
                // If the workspace changed while attaching, drop this session; the queued sync handles the new set.
                const latest = readWorkspaceRoots(this.workspaceService);
                if (!latest.some(root => samePath(root, rawRoot))) {
                    this.log('info', `Workspace changed during attach; detaching ${rawRoot}`);
                    await this.client.detach(rawRoot);
                    continue;
                }
                const key = (_a = status.root) !== null && _a !== void 0 ? _a : rawRoot;
                this.sessions.set(key, {
                    rawRoot,
                    options: desiredOptions,
                    status,
                    state: undefined,
                    attachError: undefined
                });
                this.attachErrors.delete(rawRoot);
                attachedAny = true;
                this.log('info', `Engine ready for ${rawRoot}: ${status.nodes} nodes, ${status.edges} edges, generation ${status.generation}${status.restoredFromCache ? ' (restored from cache)' : ''}`);
            }
            catch (error) {
                const message = describeError(error);
                this.attachErrors.set(rawRoot, message);
                this.log('error', `Attach failed for ${rawRoot}: ${message}`);
                void this.messageService.error(`Wonder: could not start the engine for ${rawRoot}: ${message}`);
            }
        }
        // Auto-open runs only when a session was (re)attached: if the user closed the graph tab,
        // a later workspace sync must not bring it back.
        if (attachedAny) {
            this.updateStatusBar();
            await this.maybeAutoOpenGraph();
        }
        else {
            this.updateStatusBar();
        }
    }
    async maybeAutoOpenGraph() {
        let autoOpen = true;
        try {
            autoOpen = this.preferences.get('wonder.graph.autoOpen', true);
        }
        catch (_a) {
            autoOpen = true;
        }
        if (!autoOpen) {
            return;
        }
        const widget = await this.widgetManager.getOrCreateWidget(WonderGraphWidget.ID);
        if (!widget.isAttached) {
            await this.getOrOpenGraph(true, false);
        }
        this.updateStatusBar();
    }
    async getOrOpenGraph(activate, toSide) {
        const widget = await this.widgetManager.getOrCreateWidget(WonderGraphWidget.ID);
        if (!widget.isAttached) {
            const options = { area: 'main' };
            if (toSide) {
                const ref = this.shell.currentWidget;
                if (ref && ref !== widget && this.shell.getAreaFor(ref) === 'main') {
                    options.mode = 'open-to-right';
                    options.ref = ref;
                }
            }
            await this.shell.addWidget(widget, options);
        }
        if (activate) {
            await this.shell.activateWidget(WonderGraphWidget.ID);
        }
        return widget;
    }
    // ------------------------------------------------------------------
    // Status bar
    // ------------------------------------------------------------------
    updateStatusBar() {
        var _a, _b;
        const roots = readWorkspaceRoots(this.workspaceService);
        // Representative session: the first workspace root that has one, else the first session.
        let representative;
        for (const root of roots) {
            for (const [key, session] of this.sessions) {
                if (samePath(session.rawRoot, root)) {
                    representative = { key, session };
                    break;
                }
            }
            if (representative) {
                break;
            }
        }
        if (!representative) {
            for (const [key, session] of this.sessions) {
                representative = { key, session };
                break;
            }
        }
        const sessionCount = this.sessions.size;
        const rootSuffix = sessionCount > 1 ? ` · ${sessionCount} projects` : '';
        let entry;
        if (roots.length === 0) {
            entry = {
                text: '$(type-hierarchy) Wonder',
                alignment: StatusBarAlignment.LEFT,
                priority: 100,
                command: WonderCommands.OPEN_GRAPH.id,
                tooltip: 'Wonder Dev — open a folder to build its project map'
            };
        }
        else if (!(representative === null || representative === void 0 ? void 0 : representative.session.status)) {
            const firstError = (_a = representative === null || representative === void 0 ? void 0 : representative.session.attachError) !== null && _a !== void 0 ? _a : this.attachErrors.values().next().value;
            if (firstError) {
                entry = {
                    text: '$(error) Wonder: engine unavailable',
                    alignment: StatusBarAlignment.LEFT,
                    priority: 100,
                    command: WonderCommands.OPEN_GRAPH.id,
                    tooltip: `Wonder Dev — ${firstError}\nClick to open the graph and retry or restart the engine.`
                };
            }
            else {
                const stateText = (representative === null || representative === void 0 ? void 0 : representative.session.state) && representative.session.state.state !== 'ready'
                    ? `Wonder: ${representative.session.state.state}…`
                    : 'Wonder: starting…';
                entry = {
                    text: `$(loading~spin) ${stateText}`,
                    alignment: StatusBarAlignment.LEFT,
                    priority: 100,
                    command: WonderCommands.OPEN_GRAPH.id,
                    tooltip: 'Wonder Dev — starting the project-intelligence engine'
                };
            }
        }
        else {
            const status = representative.session.status;
            const fresh = freshnessDisplay(status.freshness);
            const tooltip = [
                `Wonder Dev — ${fresh.text}${rootSuffix}`,
                `${status.nodes.toLocaleString()} nodes, ${status.edges.toLocaleString()} edges, generation ${status.generation} (${representative.session.rawRoot})`,
                `${status.watchedDirs.toLocaleString()} watched folders, ${status.excludedSeen.toLocaleString()} excluded`,
                status.watcherError ? `Watcher: ${status.watcherError}` : undefined,
                status.engineError ? `Engine: ${status.engineError}` : undefined,
                ((_b = representative.session.state) === null || _b === void 0 ? void 0 : _b.message) ? `Engine state: ${representative.session.state.message}` : undefined,
                ...this.sessionSummaries(representative.session.rawRoot).map(line => `Also: ${line}`),
                'Click to open the Wonder Graph.'
            ].filter((line) => typeof line === 'string').join('\n');
            entry = {
                text: `$(${fresh.codicon}) Wonder: ${fresh.text}${rootSuffix}`,
                alignment: StatusBarAlignment.LEFT,
                priority: 100,
                command: WonderCommands.OPEN_GRAPH.id,
                tooltip
            };
        }
        try {
            void this.statusBar.setElement(WONDER_STATUS_BAR_ID, entry).catch(() => undefined);
        }
        catch (_c) {
            // Status bar updates are best-effort during shutdown.
        }
    }
    /** Status bar item showing which GitHub identity this project commits and pushes as. */
    async refreshAccountsStatusBar() {
        var _a, _b;
        const roots = readWorkspaceRoots(this.workspaceService);
        if (roots.length === 0) {
            try {
                await this.statusBar.removeElement(WONDER_ACCOUNTS_STATUS_BAR_ID);
            }
            catch (_c) {
                // Best effort during shutdown.
            }
            return;
        }
        const root = roots[0];
        let status;
        try {
            status = await this.client.accountsStatus(root);
        }
        catch (_d) {
            // Engine not ready yet; the next attach/account event refreshes it.
            return;
        }
        if (this.disposed) {
            return;
        }
        const label = (name, email) => {
            var _a;
            if (name && email) {
                return `${name} <${email}>`;
            }
            return (_a = email !== null && email !== void 0 ? email : name) !== null && _a !== void 0 ? _a : 'not configured';
        };
        const push = status.pushAccount;
        const tooltip = [
            `Wonder Dev — accounts for ${root}`,
            `Commits as: ${label(status.commitName, status.commitEmail)}`,
            status.ghAvailable
                ? `gh active account: ${(_a = status.ghActiveAccount) !== null && _a !== void 0 ? _a : 'none'}${status.ghSignedInAccounts.length > 0 ? ` (signed in: ${status.ghSignedInAccounts.join(', ')})` : ''}`
                : 'gh active account: gh CLI not available',
            status.repoPushAccount
                ? `This repo pushes as: ${status.repoPushAccount} (per-project credentials)`
                : `This repo pushes as: ${push !== null && push !== void 0 ? push : 'unknown'} (gh active account)`,
            ...status.warnings,
            'Click to open Accounts.'
        ].join('\n');
        let entry;
        if (status.mismatch) {
            entry = {
                text: `$(warning) Commits as ${(_b = status.expectedAccount) !== null && _b !== void 0 ? _b : label(status.commitName, status.commitEmail)}, pushes as ${push !== null && push !== void 0 ? push : 'unknown'}`,
                alignment: StatusBarAlignment.LEFT,
                priority: 99,
                color: AMBER_STATUS_COLOR,
                command: WonderCommands.OPEN_ACCOUNTS.id,
                tooltip
            };
        }
        else {
            entry = {
                text: push ? `$(account) GitHub: ${push}` : '$(account) GitHub: none',
                alignment: StatusBarAlignment.LEFT,
                priority: 99,
                command: WonderCommands.OPEN_ACCOUNTS.id,
                tooltip
            };
        }
        try {
            await this.statusBar.setElement(WONDER_ACCOUNTS_STATUS_BAR_ID, entry);
        }
        catch (_e) {
            // Status bar updates are best-effort during shutdown.
        }
    }
    /** One-line freshness summary per attached root (except `skip`), for the status-bar tooltip. */
    sessionSummaries(skip) {
        var _a;
        const lines = [];
        for (const session of this.sessions.values()) {
            if (skip !== undefined && samePath(session.rawRoot, skip)) {
                continue;
            }
            const name = (_a = session.rawRoot.split('/').filter(Boolean).pop()) !== null && _a !== void 0 ? _a : session.rawRoot;
            if (session.status) {
                lines.push(`${name}: ${freshnessDisplay(session.status.freshness).text}, ${session.status.nodes.toLocaleString()} nodes`);
            }
            else if (session.attachError) {
                lines.push(`${name}: unavailable — ${session.attachError}`);
            }
            else {
                lines.push(`${name}: starting`);
            }
        }
        return lines;
    }
    // ------------------------------------------------------------------
    // Commands
    // ------------------------------------------------------------------
    async openGraphCommand() {
        try {
            await this.getOrOpenGraph(true, false);
        }
        catch (error) {
            this.notifyError('Could not open the Wonder Graph', error);
        }
    }
    async openGraphToSideCommand() {
        try {
            const ref = this.shell.currentWidget;
            // Always open a fresh graph instance beside the current widget so the command
            // genuinely splits the main area rather than merely activating an existing tab.
            const sideWidget = new WonderGraphWidget(this.client, this.workspaceService, this.themeService, this.editorManager, this.messageService, this.commands);
            sideWidget.id = `wonder-graph-side-${Date.now()}`;
            const options = { area: 'main', mode: 'open-to-right', ref };
            await this.shell.addWidget(sideWidget, options);
            await this.shell.activateWidget(sideWidget.id);
        }
        catch (error) {
            this.notifyError('Could not open the Wonder Graph', error);
        }
    }
    async graphActionCommand(action, label) {
        try {
            const widget = await this.getOrOpenGraph(true, false);
            action(widget);
        }
        catch (error) {
            this.notifyError(`Could not ${label}`, error);
        }
    }
    async openAccountsCommand() {
        try {
            this.sidebarService.setView('accounts');
            await this.wonderView.openView({ activate: true });
        }
        catch (error) {
            this.notifyError('Could not open Accounts panel', error);
        }
    }
    // ------------------------------------------------------------------
    // Application updates
    // ------------------------------------------------------------------
    scheduleUpdateChecks() {
        this.updateCheckTimer = setTimeout(() => {
            this.updateCheckTimer = undefined;
            void this.checkForUpdates(false);
        }, UPDATE_CHECK_DELAY_MS);
        this.updateCheckInterval = setInterval(() => {
            void this.checkForUpdates(false);
        }, UPDATE_CHECK_INTERVAL_MS);
    }
    async checkForUpdatesCommand() {
        await this.checkForUpdates(true);
    }
    async checkForUpdates(manual) {
        if (this.disposed || this.updateInstalling) {
            return;
        }
        if (manual) {
            void this.messageService.info('Wonder: checking for updates…');
        }
        try {
            const result = await this.client.updateCheck();
            if (this.disposed) {
                return;
            }
            this.updateInfo = result;
            if (result.error) {
                this.log('warn', `update check failed: ${result.error}`);
                if (manual) {
                    void this.messageService.warn(`Wonder: could not check for updates: ${result.error}`);
                }
                await this.refreshUpdateStatusBar();
                return;
            }
            const latest = result.latestVersion;
            if (result.updateAvailable && latest) {
                this.log('info', `update available: ${latest} (current ${result.currentVersion})`);
                if (manual || this.updateNotifiedVersion !== latest) {
                    this.updateNotifiedVersion = latest;
                    void this.notifyUpdateAvailable(result);
                }
            }
            else if (manual) {
                void this.messageService.info(`Wonder: you are on the latest version (${result.currentVersion}).`);
            }
            await this.refreshUpdateStatusBar();
        }
        catch (error) {
            if (manual) {
                this.notifyError('Update check failed', error);
            }
            else {
                this.log('warn', `update check failed: ${describeError(error)}`);
            }
        }
    }
    async notifyUpdateAvailable(result) {
        const latest = result.latestVersion;
        if (!latest) {
            return;
        }
        const actionLabel = result.canInstall ? 'Update' : 'Release Notes';
        const action = await this.messageService.info(`Wonder Dev ${latest} is available (you have ${result.currentVersion}).`, { timeout: 0 }, actionLabel, 'Later');
        if (action === actionLabel) {
            if (result.canInstall) {
                void this.installUpdateCommand();
            }
            else {
                await this.openReleasePage(result.releaseUrl);
            }
        }
    }
    async openReleasePage(url) {
        try {
            await openWithService(this.openerService, new URI(url || WONDER_RELEASES_URL));
        }
        catch (_a) {
            try {
                window.open(url || WONDER_RELEASES_URL, '_blank', 'noopener,noreferrer');
            }
            catch (_b) {
                // Opening the release page is best-effort.
            }
        }
    }
    async refreshUpdateStatusBar() {
        var _a, _b, _c;
        try {
            if (this.updateInstalling) {
                const progress = this.updateProgress;
                const percent = progress === null || progress === void 0 ? void 0 : progress.percent;
                const text = percent !== undefined
                    ? `$(sync~spin) Wonder: updating ${(_a = progress === null || progress === void 0 ? void 0 : progress.version) !== null && _a !== void 0 ? _a : ''}… ${percent}%`
                    : `$(sync~spin) Wonder: ${(_b = progress === null || progress === void 0 ? void 0 : progress.message) !== null && _b !== void 0 ? _b : 'updating…'}`;
                await this.statusBar.setElement(WONDER_UPDATE_STATUS_BAR_ID, {
                    text,
                    alignment: StatusBarAlignment.LEFT,
                    priority: 98,
                    tooltip: (_c = progress === null || progress === void 0 ? void 0 : progress.message) !== null && _c !== void 0 ? _c : 'Wonder Dev update in progress'
                });
                return;
            }
            const info = this.updateInfo;
            if ((info === null || info === void 0 ? void 0 : info.updateAvailable) && info.latestVersion) {
                await this.statusBar.setElement(WONDER_UPDATE_STATUS_BAR_ID, {
                    text: `$(cloud-download) Update ${info.latestVersion}`,
                    alignment: StatusBarAlignment.LEFT,
                    priority: 98,
                    color: AMBER_STATUS_COLOR,
                    command: info.canInstall ? WonderCommands.INSTALL_UPDATE.id : WonderCommands.CHECK_FOR_UPDATES.id,
                    tooltip: [
                        `Wonder Dev ${info.latestVersion} is available (you have ${info.currentVersion}).`,
                        info.canInstall
                            ? 'Click to update and restart.'
                            : 'Click to open the release page and download the new version.'
                    ].join('\n')
                });
            }
            else {
                await this.statusBar.removeElement(WONDER_UPDATE_STATUS_BAR_ID);
            }
        }
        catch (_d) {
            // Status bar updates are best-effort during shutdown.
        }
    }
    async installUpdateCommand() {
        if (this.updateInstalling) {
            void this.messageService.info('Wonder: an update is already being installed.');
            return;
        }
        let info = this.updateInfo;
        if (!info || !info.updateAvailable || !info.latestVersion) {
            await this.checkForUpdates(true);
            info = this.updateInfo;
        }
        if (!info || !info.updateAvailable || !info.latestVersion) {
            if (info && !info.error) {
                void this.messageService.info(`Wonder: you are already on the latest version (${info.currentVersion}).`);
            }
            return;
        }
        if (!info.canInstall) {
            const action = await this.messageService.warn(`Wonder Dev ${info.latestVersion} is available, but this build cannot update itself automatically.`, { timeout: 0 }, 'Open Release Page');
            if (action === 'Open Release Page') {
                await this.openReleasePage(info.releaseUrl);
            }
            return;
        }
        const version = info.latestVersion;
        this.updateInstalling = true;
        this.updateProgress = {
            phase: 'downloading',
            version,
            percent: 0,
            message: `Downloading Wonder Dev ${version}…`
        };
        this.log('info', `starting update to ${version}`);
        void this.refreshUpdateStatusBar();
        try {
            const result = await this.client.updateInstall(version);
            this.log('info', result.message);
            this.updateProgress = { phase: 'restarting', version, message: result.message };
            void this.refreshUpdateStatusBar();
            void this.messageService.info(result.message, { timeout: 0 });
            // If the restart helper fails and the app is still alive, allow retrying.
            setTimeout(() => {
                if (!this.disposed && this.updateInstalling) {
                    this.updateInstalling = false;
                    this.updateProgress = undefined;
                    this.log('warn', 'update restart did not complete; resetting update state');
                    void this.refreshUpdateStatusBar();
                }
            }, 30000);
        }
        catch (error) {
            this.updateInstalling = false;
            this.updateProgress = undefined;
            this.notifyError('Update failed', error);
            await this.refreshUpdateStatusBar();
        }
    }
    async rescanCommand() {
        const root = this.commandRoot();
        if (!root) {
            return;
        }
        try {
            const result = await this.client.rescan(root);
            if (result.accepted) {
                this.log('info', `Rescan requested for ${root}`);
                void this.messageService.info('Wonder: rescan started.');
            }
            else {
                this.log('warn', `Rescan was not accepted for ${root}`);
                void this.messageService.warn('Wonder: the engine did not accept the rescan request.');
            }
        }
        catch (error) {
            this.notifyError('Rescan failed', error);
        }
    }
    async exportSnapshotCommand() {
        var _a;
        const root = this.commandRoot();
        if (!root) {
            return;
        }
        try {
            const preview = await this.client.exportPreview(root);
            const file = preview.files[0];
            const defaultName = (_a = file === null || file === void 0 ? void 0 : file.name) !== null && _a !== void 0 ? _a : 'wonder-map.json';
            let folder;
            try {
                folder = await this.fileService.resolve(URI.fromFilePath(root));
            }
            catch (_b) {
                folder = undefined;
            }
            const target = await this.fileDialogService.showSaveDialog({
                title: 'Export Wonder Graph Snapshot',
                saveLabel: 'Export',
                inputValue: defaultName,
                filters: { 'Wonder snapshot (JSON)': ['json'] }
            }, folder);
            if (!target) {
                return;
            }
            this.log('info', `Exporting snapshot to ${target.path.fsPath()}`);
            const snapshot = await this.client.exportSnapshot(root);
            const json = `${JSON.stringify(snapshot, null, 2)}\n`;
            await this.fileService.write(target, json);
            this.log('info', `Exported ${snapshot.nodes.length} nodes (${snapshot.format} schema ${snapshot.schema}, generation ${snapshot.generation}) to ${target.path.fsPath()}`);
            void this.messageService.info(`Wonder: exported ${snapshot.nodes.length} nodes to ${target.path.fsPath()}.`);
        }
        catch (error) {
            this.notifyError('Export failed', error);
        }
    }
    async explainExclusionCommand() {
        const root = this.commandRoot();
        if (!root) {
            return;
        }
        const input = await new SingleTextInputDialog({
            title: 'Explain Path Exclusion',
            confirmButtonLabel: 'Explain',
            placeholder: 'Path relative to the workspace root, for example dist/bundle.js'
        }).open();
        const rel = typeof input === 'string' ? input.trim() : '';
        if (!rel) {
            return;
        }
        try {
            const result = await this.client.ignoreExplain(root, rel);
            const decision = result.decision;
            const verdict = decision.included ? 'included in the map' : 'excluded from the map';
            const line = `${result.path} is ${verdict} by ${decision.layer}: ${decision.detail}`;
            this.log('info', `Explain exclusion: ${line}`);
            this.showOutput();
            void this.messageService.info(`Wonder: ${line}`);
        }
        catch (error) {
            this.notifyError('Explain exclusion failed', error);
        }
    }
    async showDiagnosticsCommand() {
        var _a;
        const root = this.commandRoot();
        if (!root) {
            return;
        }
        try {
            const [status, diagnostics, exclusions] = await Promise.all([
                this.client.getStatus(root),
                this.client.diagnosticsList(root, 30),
                this.client.exclusionsGet(root)
            ]);
            const session = this.sessionForEvent((_a = status.root) !== null && _a !== void 0 ? _a : root);
            if (session) {
                session.status = status;
            }
            this.updateStatusBar();
            this.log('info', `--- Diagnostics for ${root} ---`);
            this.log('info', `Status: freshness=${status.freshness}, generation=${status.generation}, nodes=${status.nodes}, edges=${status.edges}, excluded=${status.excludedSeen}, watchedDirs=${status.watchedDirs}, busy=${status.busy}, restoredFromCache=${status.restoredFromCache}, lastReconcileMs=${status.lastReconcileMs}`);
            if (status.watcherError) {
                this.log('warn', `Watcher: ${status.watcherError}`);
            }
            if (status.engineError) {
                this.log('error', `Engine: ${status.engineError}`);
            }
            if (diagnostics.watcherError) {
                this.log('warn', `Diagnostics watcher error: ${diagnostics.watcherError}`);
            }
            if (diagnostics.engineError) {
                this.log('error', `Diagnostics engine error: ${diagnostics.engineError}`);
            }
            this.log('info', `Exclusions: builtinRev=${exclusions.builtinRev}, hard=[${exclusions.hard.join(', ')}], soft=[${exclusions.soft.join(', ')}], mapignore=${exclusions.mapignore}, gitignore=${exclusions.gitignore}, respectGitignore=${exclusions.respectGitignore}, excludedSeen=${exclusions.excludedSeen}`);
            if (diagnostics.diagnostics.length === 0) {
                this.log('info', 'No diagnostics recorded.');
            }
            else {
                for (const item of diagnostics.diagnostics) {
                    this.log(item.level, `[diagnostic] ${item.message}`, item.atMs);
                }
            }
            const logs = await this.client.getEngineLogs(root);
            if (logs.length > 0) {
                this.log('info', `--- Engine log (${logs.length} most recent entries) ---`);
                for (const entry of logs) {
                    this.log(entry.level, `[engine] ${entry.message}`, entry.atMs);
                }
            }
            this.showOutput();
        }
        catch (error) {
            this.notifyError('Could not collect diagnostics', error);
        }
    }
    async restartEngineCommand() {
        var _a, _b, _c;
        const root = this.commandRoot();
        if (!root) {
            return;
        }
        this.log('info', `Restarting the Wonder engine for ${root}`);
        const existing = this.sessionForEvent(root);
        if (existing) {
            existing.status = undefined;
            existing.attachError = undefined;
        }
        this.updateStatusBar();
        try {
            const status = await this.client.restartEngine(root);
            const key = (_a = status.root) !== null && _a !== void 0 ? _a : root;
            const session = (_b = this.sessions.get(key)) !== null && _b !== void 0 ? _b : { rawRoot: root, options: (_c = existing === null || existing === void 0 ? void 0 : existing.options) !== null && _c !== void 0 ? _c : { respectGitignore: this.preferences.get('wonder.engine.respectGitignore', true) } };
            session.status = status;
            session.attachError = undefined;
            this.sessions.set(key, session);
            this.attachErrors.delete(root);
            this.log('info', `Engine restarted: ${status.nodes} nodes, generation ${status.generation}`);
            this.updateStatusBar();
            void this.messageService.info('Wonder: engine restarted.');
        }
        catch (error) {
            this.attachErrors.set(root, describeError(error));
            this.updateStatusBar();
            this.notifyError('Restart failed', error);
        }
    }
    async revealInGraphCommand() {
        var _a;
        const editor = (_a = this.editorManager.currentEditor) !== null && _a !== void 0 ? _a : this.editorManager.activeEditor;
        const uri = editor === null || editor === void 0 ? void 0 : editor.getResourceUri();
        if (!uri) {
            void this.messageService.info('Wonder: open a file in the editor to reveal it in the graph.');
            return;
        }
        const fsPath = uri.path.fsPath();
        const roots = readWorkspaceRoots(this.workspaceService);
        let target;
        for (const root of roots) {
            const rel = relativeToRoot(root, fsPath);
            if (rel !== undefined) {
                target = { root, rel };
                break;
            }
        }
        if (!target) {
            void this.messageService.warn(`Wonder: ${fsPath} is outside the open workspace folder.`);
            return;
        }
        try {
            const widget = await this.getOrOpenGraph(true, false);
            widget.revealInRoot(target.root, target.rel);
        }
        catch (error) {
            this.notifyError('Could not reveal the file in the Wonder Graph', error);
        }
    }
};
__decorate([
    inject(WonderClientService)
], WonderContribution.prototype, "client", void 0);
__decorate([
    inject(WorkspaceService)
], WonderContribution.prototype, "workspaceService", void 0);
__decorate([
    inject(WidgetManager)
], WonderContribution.prototype, "widgetManager", void 0);
__decorate([
    inject(ApplicationShell)
], WonderContribution.prototype, "shell", void 0);
__decorate([
    inject(CommandRegistry)
], WonderContribution.prototype, "commandRegistry", void 0);
__decorate([
    inject(CommandService)
], WonderContribution.prototype, "commands", void 0);
__decorate([
    inject(MessageService)
], WonderContribution.prototype, "messageService", void 0);
__decorate([
    inject(OutputChannelManager)
], WonderContribution.prototype, "outputChannelManager", void 0);
__decorate([
    inject(StatusBar)
], WonderContribution.prototype, "statusBar", void 0);
__decorate([
    inject(FrontendApplicationStateService)
], WonderContribution.prototype, "appState", void 0);
__decorate([
    inject(PreferenceService)
], WonderContribution.prototype, "preferences", void 0);
__decorate([
    inject(FileDialogService)
], WonderContribution.prototype, "fileDialogService", void 0);
__decorate([
    inject(FileService)
], WonderContribution.prototype, "fileService", void 0);
__decorate([
    inject(EditorManager)
], WonderContribution.prototype, "editorManager", void 0);
__decorate([
    inject(ThemeService)
], WonderContribution.prototype, "themeService", void 0);
__decorate([
    inject(OpenerService)
], WonderContribution.prototype, "openerService", void 0);
__decorate([
    inject(WonderSidebarService)
], WonderContribution.prototype, "sidebarService", void 0);
__decorate([
    inject(WonderViewContribution)
], WonderContribution.prototype, "wonderView", void 0);
WonderContribution = __decorate([
    injectable()
], WonderContribution);
export { WonderContribution };
//# sourceMappingURL=wonder-contribution.js.map