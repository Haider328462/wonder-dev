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
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
var WonderSidebarWidget_1;
import * as React from '@theia/core/shared/react';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, codicon, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { WorkspaceCommands, WorkspaceService } from '@theia/workspace/lib/browser';
import { DAEMON_STATE_LABEL, freshnessDisplay } from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import { WonderCommands } from './wonder-commands.js';
import { fmtTime } from './wonder-graph-layout.js';
import { describeError, usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';
import { AccountsView, DEFAULT_SWITCH_OPTIONS, GitConfigView, useAccountsController } from './wonder-accounts-ui.js';
import { WonderSidebarService } from './wonder-sidebar-service.js';
import { WaIcon } from './wonder-ui-primitives.js';
const SIDEBAR_VIEWS = {
    overview: { tab: 'Overview', title: 'Overview', caption: 'Wonder project intelligence and actions', icon: 'dashboard' },
    accounts: { tab: 'Accounts', title: 'Accounts', caption: 'Git and GitHub accounts for this project', icon: 'account' },
    git: { tab: 'Git', title: 'Git configuration', caption: 'Identity, GitHub authentication and push preferences', icon: 'git-branch' }
};
const VIEW_ORDER = ['overview', 'accounts', 'git'];
/**
 * Unified Wonder left sidebar: a dedicated view switcher with Overview
 * (project intelligence), Accounts (Git/GitHub identities) and Git
 * configuration, sharing one accounts controller so state stays consistent.
 */
let WonderSidebarWidget = WonderSidebarWidget_1 = class WonderSidebarWidget extends ReactWidget {
    constructor(client, workspaceService, commandService, shell, terminal, sidebarService) {
        super();
        this.client = client;
        this.workspaceService = workspaceService;
        this.commandService = commandService;
        this.shell = shell;
        this.terminal = terminal;
        this.sidebarService = sidebarService;
        this.scrollOptions = undefined;
        this.id = WonderSidebarWidget_1.ID;
        this.title.label = 'Overview';
        this.title.caption = 'Wonder project overview';
        this.title.iconClass = codicon('graph');
        this.title.closable = false;
        this.addClass('wonder-sidebar-widget');
    }
    render() {
        return React.createElement(WonderSidebarHost, { widget: this });
    }
    onAfterAttach(msg) {
        super.onAfterAttach(msg);
        this.update();
    }
};
WonderSidebarWidget.ID = 'wonder-sidebar';
WonderSidebarWidget = WonderSidebarWidget_1 = __decorate([
    injectable(),
    __param(0, inject(WonderClientService)),
    __param(1, inject(WorkspaceService)),
    __param(2, inject(CommandService)),
    __param(3, inject(ApplicationShell)),
    __param(4, inject(TerminalService)),
    __param(5, inject(WonderSidebarService))
], WonderSidebarWidget);
export { WonderSidebarWidget };
const WonderSidebarHost = ({ widget }) => {
    const roots = useWorkspaceRoots(widget.workspaceService);
    const { root, pick } = usePickedRoot(roots);
    return (React.createElement(WonderSidebarPanel, { key: root !== null && root !== void 0 ? root : '__no_workspace__', widget: widget, root: root, roots: roots, onSelectRoot: pick }));
};
WonderSidebarHost.displayName = 'WonderSidebarHost';
const ViewSwitcher = ({ view, onChange }) => {
    const onKeyDown = (event) => {
        var _a;
        let nextIndex;
        const index = VIEW_ORDER.indexOf(view);
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
            nextIndex = (index + 1) % VIEW_ORDER.length;
        }
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
            nextIndex = (index - 1 + VIEW_ORDER.length) % VIEW_ORDER.length;
        }
        else if (event.key === 'Home') {
            nextIndex = 0;
        }
        else if (event.key === 'End') {
            nextIndex = VIEW_ORDER.length - 1;
        }
        if (nextIndex === undefined) {
            return;
        }
        event.preventDefault();
        const next = VIEW_ORDER[nextIndex];
        onChange(next);
        const buttons = event.currentTarget.querySelectorAll('[role="tab"]');
        (_a = buttons[nextIndex]) === null || _a === void 0 ? void 0 : _a.focus();
    };
    return (React.createElement("div", { className: "wa-view-tabs", role: "tablist", "aria-label": "Wonder sidebar views", onKeyDown: onKeyDown }, VIEW_ORDER.map(candidate => {
        const meta = SIDEBAR_VIEWS[candidate];
        const active = candidate === view;
        return (React.createElement("button", { key: candidate, type: "button", role: "tab", id: `wa-view-tab-${candidate}`, "aria-selected": active, "aria-controls": `wa-view-panel-${candidate}`, tabIndex: active ? 0 : -1, "data-wa-view": candidate, className: `wa-view-tab${active ? ' is-active' : ''}`, title: meta.caption, onClick: () => onChange(candidate) },
            React.createElement(WaIcon, { name: meta.icon, className: "wa-view-tab-icon" }),
            React.createElement("span", { className: "wa-view-tab-label" }, meta.tab)));
    })));
};
ViewSwitcher.displayName = 'ViewSwitcher';
const SidebarNoRoot = ({ icon, title, message, widget }) => (React.createElement("div", { className: "wa-empty-card wonder-sidebar-empty" },
    React.createElement("span", { className: "wa-empty-icon" },
        React.createElement(WaIcon, { name: icon })),
    React.createElement("strong", null, title),
    React.createElement("p", null, message),
    React.createElement("button", { type: "button", className: "wonder-btn wa-btn wa-btn-primary", onClick: () => {
            void widget.commandService.executeCommand(WorkspaceCommands.OPEN_FOLDER.id).catch(() => undefined);
        } }, "Open Folder\u2026")));
SidebarNoRoot.displayName = 'SidebarNoRoot';
const WonderSidebarPanel = ({ widget, root, roots, onSelectRoot }) => {
    const [view, setView] = React.useState(() => widget.sidebarService.getView());
    const [gitOptions, setGitOptions] = React.useState(DEFAULT_SWITCH_OPTIONS);
    React.useEffect(() => widget.sidebarService.onViewChanged(setView), [widget.sidebarService]);
    const changeView = React.useCallback((next) => {
        widget.sidebarService.setView(next);
    }, [widget.sidebarService]);
    React.useEffect(() => {
        const meta = SIDEBAR_VIEWS[view];
        if (widget.title.label !== meta.title) {
            widget.title.label = meta.title;
        }
        if (widget.title.caption !== meta.caption) {
            widget.title.caption = meta.caption;
        }
    }, [view, widget]);
    const controller = useAccountsController({
        client: widget.client,
        workspaceRoot: root,
        shell: widget.shell,
        terminal: widget.terminal
    });
    return (React.createElement("div", { className: "wonder-sidebar-root wa-shell" },
        React.createElement(ViewSwitcher, { view: view, onChange: changeView }),
        React.createElement("div", { className: "wa-sidebar-scroll", role: "tabpanel", id: `wa-view-panel-${view}`, "aria-labelledby": `wa-view-tab-${view}` },
            view === 'overview' && (root ? (React.createElement(OverviewView, { widget: widget, root: root, roots: roots, onSelectRoot: onSelectRoot })) : (React.createElement(SidebarNoRoot, { icon: "graph", title: "No folder open", message: "Open a folder to see project intelligence from the Wonder engine.", widget: widget }))),
            view === 'accounts' && (root ? (React.createElement(AccountsView, { controller: controller, options: gitOptions, onOpenGitConfig: () => changeView('git') })) : (React.createElement(SidebarNoRoot, { icon: "account", title: "No folder open", message: "Open a folder to manage Git and GitHub accounts for the project.", widget: widget }))),
            view === 'git' && (root ? (React.createElement(GitConfigView, { controller: controller, options: gitOptions, onOptionsChange: setGitOptions, onOpenAccounts: () => changeView('accounts') })) : (React.createElement(SidebarNoRoot, { icon: "git-branch", title: "No folder open", message: "Open a folder to configure Git identity, GitHub authentication and push preferences.", widget: widget }))))));
};
WonderSidebarPanel.displayName = 'WonderSidebarPanel';
const OverviewView = ({ widget, root, roots, onSelectRoot }) => {
    const { client, commandService } = widget;
    const [status, setStatus] = React.useState(undefined);
    const [statusError, setStatusError] = React.useState(null);
    const [exclusions, setExclusions] = React.useState(undefined);
    const [exclusionsError, setExclusionsError] = React.useState(null);
    const [diagnostics, setDiagnostics] = React.useState([]);
    const [diagMeta, setDiagMeta] = React.useState(null);
    const [diagnosticsError, setDiagnosticsError] = React.useState(null);
    const [changes, setChanges] = React.useState(undefined);
    const [changesError, setChangesError] = React.useState(null);
    const [resolution, setResolution] = React.useState(undefined);
    const [resolutionError, setResolutionError] = React.useState(null);
    const [engineState, setEngineState] = React.useState(null);
    const [loading, setLoading] = React.useState(false);
    const [reloadTick, setReloadTick] = React.useState(0);
    const canonRootRef = React.useRef(undefined);
    React.useEffect(() => {
        if (!root) {
            return undefined;
        }
        let cancelled = false;
        let changeTimer;
        const loadAll = async () => {
            setLoading(true);
            const results = await Promise.allSettled([
                client.getStatus(root),
                client.exclusionsGet(root),
                client.diagnosticsList(root, 6),
                client.changesList(root, 6),
                client.resolutionDiagnostics(root)
            ]);
            if (cancelled) {
                return;
            }
            const [statusResult, exclusionsResult, diagResult, changesResult, resolutionResult] = results;
            if (statusResult.status === 'fulfilled') {
                if (statusResult.value.root) {
                    canonRootRef.current = statusResult.value.root;
                }
                setStatus(statusResult.value);
                setStatusError(null);
            }
            else {
                setStatusError(describeError(statusResult.reason));
            }
            if (exclusionsResult.status === 'fulfilled') {
                setExclusions(exclusionsResult.value);
                setExclusionsError(null);
            }
            else {
                setExclusionsError(describeError(exclusionsResult.reason));
            }
            if (diagResult.status === 'fulfilled') {
                const value = diagResult.value;
                setDiagnostics(value.diagnostics);
                setDiagMeta({ watcherError: value.watcherError, engineError: value.engineError });
                setDiagnosticsError(null);
            }
            else {
                setDiagnosticsError(describeError(diagResult.reason));
            }
            if (changesResult.status === 'fulfilled') {
                setChanges(changesResult.value);
                setChangesError(null);
            }
            else {
                setChangesError(describeError(changesResult.reason));
            }
            if (resolutionResult.status === 'fulfilled') {
                setResolution(resolutionResult.value);
                setResolutionError(null);
            }
            else {
                setResolutionError(describeError(resolutionResult.reason));
            }
            setLoading(false);
        };
        const loadChanges = async () => {
            try {
                const value = await client.changesList(root, 6);
                if (!cancelled) {
                    setChanges(value);
                    setChangesError(null);
                }
            }
            catch (error) {
                if (!cancelled) {
                    setChangesError(describeError(error));
                }
            }
        };
        const loadDiagnostics = async () => {
            try {
                const value = await client.diagnosticsList(root, 6);
                if (!cancelled) {
                    setDiagnostics(value.diagnostics);
                    setDiagMeta({ watcherError: value.watcherError, engineError: value.engineError });
                    setDiagnosticsError(null);
                }
            }
            catch (error) {
                if (!cancelled) {
                    setDiagnosticsError(describeError(error));
                }
            }
        };
        const loadResolution = async () => {
            try {
                const value = await client.resolutionDiagnostics(root);
                if (!cancelled) {
                    setResolution(value);
                    setResolutionError(null);
                }
            }
            catch (error) {
                if (!cancelled) {
                    setResolutionError(describeError(error));
                }
            }
        };
        const loadExclusions = async () => {
            try {
                const value = await client.exclusionsGet(root);
                if (!cancelled) {
                    setExclusions(value);
                    setExclusionsError(null);
                }
            }
            catch (error) {
                if (!cancelled) {
                    setExclusionsError(describeError(error));
                }
            }
        };
        const scheduleChanges = () => {
            if (changeTimer !== undefined) {
                window.clearTimeout(changeTimer);
            }
            changeTimer = window.setTimeout(() => {
                changeTimer = undefined;
                void loadChanges();
            }, 250);
        };
        let lastGeneration;
        void loadAll();
        const expectedRoot = () => { var _a; return (_a = canonRootRef.current) !== null && _a !== void 0 ? _a : root; };
        const disposers = [
            client.onStatusChanged(event => {
                const expected = expectedRoot();
                if (expected && sameRoot(event.root, expected)) {
                    canonRootRef.current = event.root;
                    if (lastGeneration !== event.status.generation) {
                        lastGeneration = event.status.generation;
                        // A new scan can change exclusion metadata without remounting the view.
                        void loadExclusions();
                    }
                    setStatus(event.status);
                    setStatusError(null);
                }
            }),
            client.onGraphChanged(event => {
                const expected = expectedRoot();
                if (expected && sameRoot(event.root, expected)) {
                    scheduleChanges();
                }
            }),
            client.onDiagnosticsAdded(event => {
                const expected = expectedRoot();
                if (!expected || !sameRoot(event.root, expected)) {
                    return;
                }
                if (event.items.length > 0) {
                    setDiagnostics(current => [...event.items, ...current].slice(0, 6));
                    void loadDiagnostics();
                }
            }),
            client.onEngineState(event => {
                const expected = expectedRoot();
                if (expected && sameRoot(event.root, expected)) {
                    canonRootRef.current = event.root;
                    setEngineState(event);
                    if (event.state === 'ready') {
                        // Re-attach/restart can change exclusions, diagnostics, recent
                        // changes and resolution counters.
                        void loadExclusions();
                        void loadDiagnostics();
                        void loadChanges();
                        void loadResolution();
                    }
                }
            }),
            client.onConnectionLost(() => {
                setEngineState({
                    root,
                    state: 'failed',
                    message: 'Connection to the Wonder backend was lost.',
                    restarts: 0
                });
            })
        ];
        return () => {
            cancelled = true;
            if (changeTimer !== undefined) {
                window.clearTimeout(changeTimer);
            }
            for (const disposer of disposers) {
                disposer.dispose();
            }
        };
    }, [client, root, reloadTick]);
    const runCommand = (id) => {
        void commandService.executeCommand(id).catch(() => undefined);
    };
    const fresh = freshnessDisplay(status === null || status === void 0 ? void 0 : status.freshness);
    const segments = root.split('/').filter(Boolean);
    const projectName = segments.length > 0 ? segments[segments.length - 1] : root;
    const chipText = status ? `${fresh.glyph} ${fresh.text}` : loading ? 'Starting…' : statusError ? 'Unavailable' : 'Idle';
    const chipTone = status ? fresh.tone : statusError ? 'bad' : 'warn';
    return (React.createElement("div", { className: "wa-overview" },
        React.createElement("div", { className: "wonder-side-header wa-overview-head" },
            roots.length > 1 ? (React.createElement("select", { className: "wonder-select wonder-root-picker wa-select", value: root, "aria-label": "Workspace folder", title: root, onChange: event => onSelectRoot(event.target.value) }, roots.map(candidate => {
                var _a;
                return (React.createElement("option", { key: candidate, value: candidate }, (_a = candidate.split('/').filter(Boolean).pop()) !== null && _a !== void 0 ? _a : candidate));
            }))) : (React.createElement("span", { className: "wonder-side-project mono wa-project", title: root }, projectName)),
            React.createElement("span", { className: `wonder-chip wonder-chip-${chipTone} wa-status-chip` }, chipText)),
        engineState && engineState.state !== 'ready' && (React.createElement("p", { className: "wonder-muted wonder-side-note" },
            DAEMON_STATE_LABEL[engineState.state],
            engineState.message ? ` — ${engineState.message}` : '',
            engineState.restarts > 0 ? ` (restarts: ${engineState.restarts})` : '')),
        statusError && (React.createElement("div", { className: "wonder-card wonder-error-card wa-error-card" },
            React.createElement("p", { className: "wonder-error wonder-small" }, statusError),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost wa-btn wa-btn-ghost wa-btn-sm", onClick: () => setReloadTick(tick => tick + 1), disabled: loading }, loading ? 'Retrying…' : 'Retry'))),
        React.createElement("div", { className: "wonder-stats wa-stats" },
            React.createElement("div", { className: "wonder-stat wa-stat" },
                React.createElement("span", { className: "wonder-stat-value wa-stat-value" }, status ? status.nodes.toLocaleString() : '—'),
                React.createElement("span", { className: "wonder-muted wonder-small wa-stat-label" }, "Nodes")),
            React.createElement("div", { className: "wonder-stat wa-stat" },
                React.createElement("span", { className: "wonder-stat-value wa-stat-value" }, status ? status.excludedSeen.toLocaleString() : '—'),
                React.createElement("span", { className: "wonder-muted wonder-small wa-stat-label" }, "Excluded")),
            React.createElement("div", { className: "wonder-stat wa-stat" },
                React.createElement("span", { className: "wonder-stat-value wa-stat-value" }, status ? status.watchedDirs.toLocaleString() : '—'),
                React.createElement("span", { className: "wonder-muted wonder-small wa-stat-label" }, "Watched folders")),
            React.createElement("div", { className: "wonder-stat wa-stat" },
                React.createElement("span", { className: "wonder-stat-value wa-stat-value" }, status ? status.generation.toLocaleString() : '—'),
                React.createElement("span", { className: "wonder-muted wonder-small wa-stat-label" }, "Generation"))),
        React.createElement("div", { className: "wonder-side-actions wonder-actions-primary wa-actions-primary" },
            React.createElement("button", { type: "button", className: "wonder-btn wa-btn wa-btn-primary wa-block-btn", onClick: () => runCommand(WonderCommands.OPEN_GRAPH.id) },
                React.createElement(WaIcon, { name: "graph" }),
                React.createElement("span", null, "Open Wonder Graph"))),
        React.createElement("div", { className: "wonder-side-actions wa-actions-list" },
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost wa-btn wa-btn-quiet", onClick: () => runCommand(WonderCommands.RESCAN.id) },
                React.createElement(WaIcon, { name: "refresh" }),
                React.createElement("span", null, "Rescan")),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost wa-btn wa-btn-quiet", onClick: () => runCommand(WonderCommands.EXPORT_SNAPSHOT.id) },
                React.createElement(WaIcon, { name: "cloud-download" }),
                React.createElement("span", null, "Export Snapshot\u2026")),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost wa-btn wa-btn-quiet", onClick: () => runCommand(WonderCommands.EXPLAIN_EXCLUSION.id) },
                React.createElement(WaIcon, { name: "question" }),
                React.createElement("span", null, "Explain Exclusion\u2026")),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost wa-btn wa-btn-quiet", onClick: () => runCommand(WonderCommands.SHOW_DIAGNOSTICS.id) },
                React.createElement(WaIcon, { name: "output" }),
                React.createElement("span", null, "Show Diagnostics")),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost wa-btn wa-btn-quiet", onClick: () => runCommand(WonderCommands.RESTART_ENGINE.id) },
                React.createElement(WaIcon, { name: "debug-restart" }),
                React.createElement("span", null, "Restart Engine"))),
        exclusions && (React.createElement("div", { className: "wonder-section wa-section" },
            React.createElement("h3", { className: "wonder-side-subtitle wa-section-title" }, "Exclusions"),
            React.createElement("p", { className: "wonder-muted wonder-small wa-section-copy" },
                ".mapignore: ",
                exclusions.mapignore ? 'found' : 'none',
                " \u00B7 .gitignore:",
                ' ',
                exclusions.gitignore ? (exclusions.respectGitignore ? 'respected' : 'present (not applied)') : 'none',
                " \u00B7",
                ' ',
                exclusions.excludedSeen.toLocaleString(),
                " paths skipped in the last scan"))),
        exclusionsError && React.createElement("p", { className: "wonder-error wonder-small" }, exclusionsError),
        React.createElement("div", { className: "wonder-section wa-section" },
            React.createElement("h3", { className: "wonder-side-subtitle wa-section-title" }, "Resolution"),
            resolutionError ? (React.createElement("p", { className: "wonder-error wonder-small" }, resolutionError)) : resolution ? (React.createElement("p", { className: "wonder-muted wonder-small wa-section-copy" },
                resolution.features.length > 0
                    ? resolution.features.join(' · ')
                    : 'structural only',
                ' · ',
                "tsconfig ",
                resolution.tsconfigPaths,
                " \u00B7 exports ",
                resolution.packageExports,
                " \u00B7 cargo",
                ' ',
                resolution.cargoWorkspace,
                " \u00B7 unresolved local ",
                resolution.unresolvedLocal)) : (React.createElement("p", { className: "wonder-muted wonder-small" }, "Loading\u2026"))),
        React.createElement("div", { className: "wonder-section wa-section" },
            React.createElement("h3", { className: "wonder-side-subtitle wa-section-title" }, "Recent changes"),
            changesError ? (React.createElement("p", { className: "wonder-error wonder-small" }, changesError)) : changes && changes.changes.length > 0 ? (React.createElement("ul", { className: "wonder-list wa-list" }, changes.changes.slice(0, 6).map((change, index) => {
                var _a, _b, _c, _d;
                const parts = [];
                if (change.added.length > 0) {
                    parts.push(`+${change.added.length} added`);
                }
                if (change.removed.length > 0) {
                    parts.push(`−${change.removed.length} removed`);
                }
                if (change.renamed.length > 0) {
                    parts.push(`↔${change.renamed.length} moved`);
                }
                const sample = (_d = (_b = (_a = change.added[0]) !== null && _a !== void 0 ? _a : change.removed[0]) !== null && _b !== void 0 ? _b : (_c = change.renamed[0]) === null || _c === void 0 ? void 0 : _c[1]) !== null && _d !== void 0 ? _d : '';
                return (React.createElement("li", { key: `${change.generation}-${change.atMs}-${index}` },
                    React.createElement("span", { className: "wonder-muted" }, fmtTime(change.atMs)),
                    " ",
                    parts.join(', '),
                    ' ',
                    sample && React.createElement("code", { className: "wonder-code" }, sample)));
            }))) : (React.createElement("p", { className: "wonder-muted wonder-small" }, "No changes since the first scan."))),
        React.createElement("div", { className: "wonder-section wa-section" },
            React.createElement("h3", { className: "wonder-side-subtitle wa-section-title" }, "Diagnostics"),
            (diagMeta === null || diagMeta === void 0 ? void 0 : diagMeta.watcherError) && React.createElement("p", { className: "wonder-error wonder-small" }, diagMeta.watcherError),
            (diagMeta === null || diagMeta === void 0 ? void 0 : diagMeta.engineError) && React.createElement("p", { className: "wonder-error wonder-small" }, diagMeta.engineError),
            diagnosticsError ? (React.createElement("p", { className: "wonder-error wonder-small" }, diagnosticsError)) : diagnostics.length > 0 ? (React.createElement("ul", { className: "wonder-list wa-list" }, diagnostics.slice(0, 6).map((item, index) => (React.createElement("li", { key: `${item.atMs}-${index}` },
                React.createElement("span", { className: "wonder-muted" }, fmtTime(item.atMs)),
                ' ',
                React.createElement("span", { className: "wonder-tag" }, item.level),
                " ",
                item.message))))) : (React.createElement("p", { className: "wonder-muted wonder-small" }, "Nothing to report.")))));
};
OverviewView.displayName = 'OverviewView';
function sameRoot(a, b) {
    const trim = (value) => value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
    return trim(a) === trim(b);
}
//# sourceMappingURL=wonder-sidebar-widget.js.map