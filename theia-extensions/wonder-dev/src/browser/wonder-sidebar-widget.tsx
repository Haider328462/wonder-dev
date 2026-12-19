/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import * as React from '@theia/core/shared/react';
import { inject, injectable } from '@theia/core/shared/inversify';
import { Message } from '@theia/core/shared/@lumino/messaging';
import { codicon, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { WorkspaceCommands, WorkspaceService } from '@theia/workspace/lib/browser';
import {
    ChangesDto,
    DAEMON_STATE_LABEL,
    DiagnosticDto,
    DiagnosticsDto,
    EngineStateNotification,
    ExclusionsDto,
    freshnessDisplay,
    ResolutionDiagnosticsDto,
    StatusDto
} from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import { WonderCommands } from './wonder-commands.js';
import { fmtTime } from './wonder-graph-layout.js';
import { describeError, usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';

/**
 * Sidebar widget showing project-intelligence status, quick actions, exclusions, recent
 * changes and recent diagnostics. It shares the same backend session as the graph.
 */
@injectable()
export class WonderSidebarWidget extends ReactWidget {
    static readonly ID = 'wonder-sidebar';

    constructor(
        @inject(WonderClientService) readonly client: WonderClientService,
        @inject(WorkspaceService) readonly workspaceService: WorkspaceService,
        @inject(CommandService) readonly commandService: CommandService
    ) {
        super();
        this.scrollOptions = undefined;
        this.id = WonderSidebarWidget.ID;
        this.title.label = 'Overview';
        this.title.caption = 'Wonder project overview';
        this.title.iconClass = codicon('type-hierarchy');
        this.title.closable = false;
        this.addClass('wonder-sidebar-widget');
    }

    protected render(): React.ReactNode {
        return <WonderSidebarHost widget={this} />;
    }

    override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.update();
    }
}

const WonderSidebarHost: React.FC<{ widget: WonderSidebarWidget }> = ({ widget }) => {
    const roots = useWorkspaceRoots(widget.workspaceService);
    const { root, pick } = usePickedRoot(roots);
    return (
        <WonderSidebarPanel
            key={root ?? '__no_workspace__'}
            widget={widget}
            root={root}
            roots={roots}
            onSelectRoot={pick}
        />
    );
};
WonderSidebarHost.displayName = 'WonderSidebarHost';

const WonderSidebarPanel: React.FC<{ widget: WonderSidebarWidget; root: string | undefined; roots: string[]; onSelectRoot: (root: string) => void }> = ({ widget, root, roots, onSelectRoot }) => {
    const { client, commandService } = widget;
    const [status, setStatus] = React.useState<StatusDto | undefined>(undefined);
    const [statusError, setStatusError] = React.useState<string | null>(null);
    const [exclusions, setExclusions] = React.useState<ExclusionsDto | undefined>(undefined);
    const [exclusionsError, setExclusionsError] = React.useState<string | null>(null);
    const [diagnostics, setDiagnostics] = React.useState<DiagnosticDto[]>([]);
    const [diagMeta, setDiagMeta] = React.useState<{ watcherError: string | null; engineError: string | null } | null>(null);
    const [diagnosticsError, setDiagnosticsError] = React.useState<string | null>(null);
    const [changes, setChanges] = React.useState<ChangesDto | undefined>(undefined);
    const [changesError, setChangesError] = React.useState<string | null>(null);
    const [resolution, setResolution] = React.useState<ResolutionDiagnosticsDto | undefined>(undefined);
    const [resolutionError, setResolutionError] = React.useState<string | null>(null);
    const [engineState, setEngineState] = React.useState<EngineStateNotification | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [reloadTick, setReloadTick] = React.useState(0);
    const canonRootRef = React.useRef<string | undefined>(undefined);

    React.useEffect(() => {
        if (!root) {
            return undefined;
        }
        let cancelled = false;
        let changeTimer: number | undefined;

        const loadAll = async (): Promise<void> => {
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
            } else {
                setStatusError(describeError(statusResult.reason));
            }
            if (exclusionsResult.status === 'fulfilled') {
                setExclusions(exclusionsResult.value);
                setExclusionsError(null);
            } else {
                setExclusionsError(describeError(exclusionsResult.reason));
            }
            if (diagResult.status === 'fulfilled') {
                const value: DiagnosticsDto = diagResult.value;
                setDiagnostics(value.diagnostics);
                setDiagMeta({ watcherError: value.watcherError, engineError: value.engineError });
                setDiagnosticsError(null);
            } else {
                setDiagnosticsError(describeError(diagResult.reason));
            }
            if (changesResult.status === 'fulfilled') {
                setChanges(changesResult.value);
                setChangesError(null);
            } else {
                setChangesError(describeError(changesResult.reason));
            }
            if (resolutionResult.status === 'fulfilled') {
                setResolution(resolutionResult.value);
                setResolutionError(null);
            } else {
                setResolutionError(describeError(resolutionResult.reason));
            }
            setLoading(false);
        };

        const loadChanges = async (): Promise<void> => {
            try {
                const value = await client.changesList(root, 6);
                if (!cancelled) {
                    setChanges(value);
                    setChangesError(null);
                }
            } catch (error) {
                if (!cancelled) {
                    setChangesError(describeError(error));
                }
            }
        };

        const loadDiagnostics = async (): Promise<void> => {
            try {
                const value = await client.diagnosticsList(root, 6);
                if (!cancelled) {
                    setDiagnostics(value.diagnostics);
                    setDiagMeta({ watcherError: value.watcherError, engineError: value.engineError });
                    setDiagnosticsError(null);
                }
            } catch (error) {
                if (!cancelled) {
                    setDiagnosticsError(describeError(error));
                }
            }
        };

        const loadResolution = async (): Promise<void> => {
            try {
                const value = await client.resolutionDiagnostics(root);
                if (!cancelled) {
                    setResolution(value);
                    setResolutionError(null);
                }
            } catch (error) {
                if (!cancelled) {
                    setResolutionError(describeError(error));
                }
            }
        };

        const loadExclusions = async (): Promise<void> => {
            try {
                const value = await client.exclusionsGet(root);
                if (!cancelled) {
                    setExclusions(value);
                    setExclusionsError(null);
                }
            } catch (error) {
                if (!cancelled) {
                    setExclusionsError(describeError(error));
                }
            }
        };

        const scheduleChanges = (): void => {
            if (changeTimer !== undefined) {
                window.clearTimeout(changeTimer);
            }
            changeTimer = window.setTimeout(() => {
                changeTimer = undefined;
                void loadChanges();
            }, 250);
        };

        let lastGeneration: number | undefined;

        void loadAll();

        const expectedRoot = (): string | undefined => canonRootRef.current ?? root;

        const disposers: Array<{ dispose(): void }> = [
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

    const runCommand = (id: string): void => {
        void commandService.executeCommand(id).catch(() => undefined);
    };

    if (!root) {
        return (
            <div className="wonder-sidebar-root">
                <div className="wonder-sidebar-empty">
                    <p className="wonder-muted">Open a folder to see project intelligence from the Wonder engine.</p>
                    <button
                        type="button"
                        className="wonder-btn"
                        onClick={() => runCommand(WorkspaceCommands.OPEN_FOLDER.id)}
                    >
                        Open Folder…
                    </button>
                </div>
            </div>
        );
    }

    const fresh = freshnessDisplay(status?.freshness);
    const segments = root.split('/').filter(Boolean);
    const projectName = segments.length > 0 ? segments[segments.length - 1] : root;
    const chipText = status ? `${fresh.glyph} ${fresh.text}` : loading ? 'Starting…' : statusError ? 'Unavailable' : 'Idle';
    const chipTone = status ? fresh.tone : statusError ? 'bad' : 'warn';

    return (
        <div className="wonder-sidebar-root">
            <div className="wonder-side-header">
                {roots.length > 1 ? (
                    <select
                        className="wonder-select wonder-root-picker"
                        value={root}
                        aria-label="Workspace folder"
                        title={root}
                        onChange={event => onSelectRoot(event.target.value)}
                    >
                        {roots.map(candidate => (
                            <option key={candidate} value={candidate}>
                                {candidate.split('/').filter(Boolean).pop() ?? candidate}
                            </option>
                        ))}
                    </select>
                ) : (
                    <span className="wonder-side-project mono" title={root}>{projectName}</span>
                )}
                <span className={`wonder-chip wonder-chip-${chipTone}`}>{chipText}</span>
            </div>
            {engineState && engineState.state !== 'ready' && (
                <p className="wonder-muted wonder-side-note">
                    {DAEMON_STATE_LABEL[engineState.state]}
                    {engineState.message ? ` — ${engineState.message}` : ''}
                    {engineState.restarts > 0 ? ` (restarts: ${engineState.restarts})` : ''}
                </p>
            )}
            {statusError && (
                <div className="wonder-card wonder-error-card">
                    <p className="wonder-error wonder-small">{statusError}</p>
                    <button
                        type="button"
                        className="wonder-btn wonder-btn-ghost"
                        onClick={() => setReloadTick(tick => tick + 1)}
                        disabled={loading}
                    >
                        {loading ? 'Retrying…' : 'Retry'}
                    </button>
                </div>
            )}
            <div className="wonder-stats">
                <div className="wonder-stat">
                    <span className="wonder-stat-value">{status ? status.nodes.toLocaleString() : '—'}</span>
                    <span className="wonder-muted wonder-small">Nodes</span>
                </div>
                <div className="wonder-stat">
                    <span className="wonder-stat-value">{status ? status.excludedSeen.toLocaleString() : '—'}</span>
                    <span className="wonder-muted wonder-small">Excluded</span>
                </div>
                <div className="wonder-stat">
                    <span className="wonder-stat-value">{status ? status.watchedDirs.toLocaleString() : '—'}</span>
                    <span className="wonder-muted wonder-small">Watched folders</span>
                </div>
                <div className="wonder-stat">
                    <span className="wonder-stat-value">{status ? status.generation.toLocaleString() : '—'}</span>
                    <span className="wonder-muted wonder-small">Generation</span>
                </div>
            </div>
            <div className="wonder-side-actions wonder-actions-primary">
                <button type="button" className="wonder-btn" onClick={() => runCommand(WonderCommands.OPEN_GRAPH.id)}>
                    Open Wonder Graph
                </button>
            </div>
            <div className="wonder-side-actions">
                <button type="button" className="wonder-btn wonder-btn-ghost" onClick={() => runCommand(WonderCommands.RESCAN.id)}>
                    Rescan
                </button>
                <button type="button" className="wonder-btn wonder-btn-ghost" onClick={() => runCommand(WonderCommands.EXPORT_SNAPSHOT.id)}>
                    Export Snapshot…
                </button>
                <button type="button" className="wonder-btn wonder-btn-ghost" onClick={() => runCommand(WonderCommands.EXPLAIN_EXCLUSION.id)}>
                    Explain Exclusion…
                </button>
                <button type="button" className="wonder-btn wonder-btn-ghost" onClick={() => runCommand(WonderCommands.SHOW_DIAGNOSTICS.id)}>
                    Show Diagnostics
                </button>
                <button type="button" className="wonder-btn wonder-btn-ghost" onClick={() => runCommand(WonderCommands.RESTART_ENGINE.id)}>
                    Restart Engine
                </button>
            </div>
            {exclusions && (
                <div className="wonder-section">
                    <h3 className="wonder-side-subtitle">Exclusions</h3>
                    <p className="wonder-muted wonder-small">
                        .mapignore: {exclusions.mapignore ? 'found' : 'none'} · .gitignore:{' '}
                        {exclusions.gitignore ? (exclusions.respectGitignore ? 'respected' : 'present (not applied)') : 'none'} ·{' '}
                        {exclusions.excludedSeen.toLocaleString()} paths skipped in the last scan
                    </p>
                </div>
            )}
            {exclusionsError && <p className="wonder-error wonder-small">{exclusionsError}</p>}
            <div className="wonder-section">
                <h3 className="wonder-side-subtitle">Resolution</h3>
                {resolutionError ? (
                    <p className="wonder-error wonder-small">{resolutionError}</p>
                ) : resolution ? (
                    <p className="wonder-muted wonder-small">
                        {resolution.features.length > 0
                            ? resolution.features.join(' · ')
                            : 'structural only'}
                        {' · '}
                        tsconfig {resolution.tsconfigPaths} · exports {resolution.packageExports} · cargo{' '}
                        {resolution.cargoWorkspace} · unresolved local {resolution.unresolvedLocal}
                    </p>
                ) : (
                    <p className="wonder-muted wonder-small">Loading…</p>
                )}
            </div>
            <div className="wonder-section">
                <h3 className="wonder-side-subtitle">Recent changes</h3>
                {changesError ? (
                    <p className="wonder-error wonder-small">{changesError}</p>
                ) : changes && changes.changes.length > 0 ? (
                    <ul className="wonder-list">
                        {changes.changes.slice(0, 6).map((change, index) => {
                            const parts: string[] = [];
                            if (change.added.length > 0) {
                                parts.push(`+${change.added.length} added`);
                            }
                            if (change.removed.length > 0) {
                                parts.push(`−${change.removed.length} removed`);
                            }
                            if (change.renamed.length > 0) {
                                parts.push(`↔${change.renamed.length} moved`);
                            }
                            const sample = change.added[0] ?? change.removed[0] ?? change.renamed[0]?.[1] ?? '';
                            return (
                                <li key={`${change.generation}-${change.atMs}-${index}`}>
                                    <span className="wonder-muted">{fmtTime(change.atMs)}</span> {parts.join(', ')}{' '}
                                    {sample && <code className="wonder-code">{sample}</code>}
                                </li>
                            );
                        })}
                    </ul>
                ) : (
                    <p className="wonder-muted wonder-small">No changes since the first scan.</p>
                )}
            </div>
            <div className="wonder-section">
                <h3 className="wonder-side-subtitle">Diagnostics</h3>
                {diagMeta?.watcherError && <p className="wonder-error wonder-small">{diagMeta.watcherError}</p>}
                {diagMeta?.engineError && <p className="wonder-error wonder-small">{diagMeta.engineError}</p>}
                {diagnosticsError ? (
                    <p className="wonder-error wonder-small">{diagnosticsError}</p>
                ) : diagnostics.length > 0 ? (
                    <ul className="wonder-list">
                        {diagnostics.slice(0, 6).map((item, index) => (
                            <li key={`${item.atMs}-${index}`}>
                                <span className="wonder-muted">{fmtTime(item.atMs)}</span>{' '}
                                <span className="wonder-tag">{item.level}</span> {item.message}
                            </li>
                        ))}
                    </ul>
                ) : (
                    <p className="wonder-muted wonder-small">Nothing to report.</p>
                )}
            </div>
        </div>
    );
};
WonderSidebarPanel.displayName = 'WonderSidebarPanel';

function sameRoot(a: string, b: string): boolean {
    const trim = (value: string) => value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
    return trim(a) === trim(b);
}
