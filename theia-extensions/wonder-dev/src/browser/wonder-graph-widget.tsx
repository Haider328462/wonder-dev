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
import { CommandService, MessageService } from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { EditorManager } from '@theia/editor/lib/browser';
import { WorkspaceCommands, WorkspaceService } from '@theia/workspace/lib/browser';
import { FileNavigatorCommands } from '@theia/navigator/lib/browser/file-navigator-commands';
import {
    CodeEdgeDto,
    CodeInfoDto,
    CodeStatsDto,
    CodeUsagesDto,
    DAEMON_STATE_LABEL,
    EngineStateNotification,
    FileImpactDto,
    FileImpactItemDto,
    freshnessDisplay,
    GitAvailabilityDto,
    GitChangeImpactDto,
    GitChangedSymbolDto,
    GitChangedSymbolsDto,
    GitStatusDto,
    GraphViewDto,
    ImpactDirection,
    LayoutMode,
    NodeResultDto,
    PreviewDto,
    SearchHitDto,
    SemanticAnswerDto,
    SemanticQueryKind,
    SemanticStatusDto,
    SigContextResultDto,
    SigEdgeDto,
    SigEvidenceReportDto,
    SigImpactReportDto,
    SigNodeDto,
    SigOverviewDto,
    SigTraversalResultDto,
    StatusDto,
    SymbolImpactDto,
    SymbolImpactItemDto,
    SymbolUsageDto,
    WonderError,
    WonderErrorCodes
} from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import {
    buildLayout,
    dirForHit,
    displayRel,
    fmtBytes,
    fmtDateTime,
    ForceSimulation,
    GraphLayout,
    hueFor,
    joinRoot,
    LayoutNode,
    neighborsOf,
    nodeRadius,
    parentRel
} from './wonder-graph-layout.js';
import { copyToClipboard, describeError, usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';

export interface WonderGraphController {
    fit(): void;
    toggleLayout(): void;
    toggleTextTree(): void;
    focusSearch(): void;
    revealPath(rel: string): void;
    revealInRoot(root: string, rel: string): void;
    refresh(): void;
}

interface PanelApi {
    fit(): void;
    toggleLayout(): void;
    toggleTextTree(): void;
    focusSearch(): void;
    revealPath(rel: string): void;
    refresh(): void;
}

interface CanvasTheme {
    ink: string;
    muted: string;
    edge: string;
    sel: string;
    dir: string;
}

interface HitRect {
    x: number;
    y: number;
    w: number;
    h: number;
    node: LayoutNode;
    /** Circle hit target used by the radial (Obsidian-style) view. */
    cx?: number;
    cy?: number;
    r?: number;
}

interface CodeEdgeHit {
    from: LayoutNode;
    to: LayoutNode;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
}

// measureText is surprisingly expensive at graph scale; labels repeat every
// frame, so cache widths keyed by the exact font + string being measured.
const labelWidthCache = new Map<string, number>();
function cachedMeasureText(ctx: CanvasRenderingContext2D, text: string): number {
    const key = `${ctx.font}|${text}`;
    let width = labelWidthCache.get(key);
    if (width === undefined) {
        width = ctx.measureText(text).width;
        if (labelWidthCache.size > 20000) {
            labelWidthCache.clear();
        }
        labelWidthCache.set(key, width);
    }
    return width;
}

interface DragState {
    pointerId: number;
    startX: number;
    startY: number;
    startTx: number;
    startTy: number;
    moved: boolean;
    /** Radial node drag: the node being moved and the grab offset in world space. */
    node?: LayoutNode;
    offsetX?: number;
    offsetY?: number;
}

interface ErrorInfo {
    message: string;
    name: string;
    code: number;
}

interface ViewTransform {
    k: number;
    tx: number;
    ty: number;
}

interface MetaState {
    id: string;
    loading: boolean;
    data?: NodeResultDto;
    error?: string;
}

interface PreviewState {
    id: string;
    loading: boolean;
    data?: PreviewDto;
    error?: string;
}

interface CodeInfoState {
    id: string;
    loading: boolean;
    data?: CodeInfoDto;
    error?: string;
}

interface UsageState {
    id: string;
    loading: boolean;
    data?: CodeUsagesDto;
    error?: string;
}

interface FileImpactState {
    id: string;
    direction: ImpactDirection;
    depth: number;
    loading: boolean;
    data?: FileImpactDto;
    error?: string;
}

interface SymbolImpactState {
    id: string;
    loading: boolean;
    data?: SymbolImpactDto;
    error?: string;
}

interface CodeGraphState {
    root: string;
    loading: boolean;
    edges: CodeEdgeDto[];
    truncated: boolean;
    stats: CodeStatsDto | null;
    error?: string;
}

interface SemQueryState {
    key: string;
    kind: SemanticQueryKind;
    loading: boolean;
    data?: SemanticAnswerDto;
    error?: string;
}

interface GitState {
    loading: boolean;
    availability?: GitAvailabilityDto;
    status?: GitStatusDto;
    error?: string;
}

type SigViewKind = 'context' | 'dependencies' | 'references' | 'impact' | 'tests' | 'feature' | 'evidence';

interface SigPanelState {
    kind: SigViewKind;
    reference: string;
    loading: boolean;
    data?: SigContextResultDto | SigTraversalResultDto | SigImpactReportDto | SigEvidenceReportDto;
    error?: string;
}

const SIG_VIEW_LABELS: Record<SigViewKind, string> = {
    context: 'Context',
    dependencies: 'Dependencies',
    references: 'References',
    impact: 'Impact',
    tests: 'Tests',
    feature: 'Feature',
    evidence: 'Evidence'
};

const DEPTH_OPTIONS: Array<{ value: number; label: string }> = [
    { value: 0, label: 'All depths' },
    { value: 1, label: 'Depth 1' },
    { value: 2, label: 'Depth 2' },
    { value: 3, label: 'Depth 3' },
    { value: 4, label: 'Depth 4' },
    { value: 8, label: 'Depth 8' }
];
const IMPACT_DEPTH_OPTIONS = [1, 2, 3, 4, 8];
const RELOAD_DEBOUNCE_MS = 150;
const SEARCH_DEBOUNCE_MS = 120;
const IMPACT_LIMIT = 100;

function errorInfo(error: unknown): ErrorInfo {
    if (error instanceof WonderError) {
        return { message: error.message, name: error.errorName, code: error.code };
    }
    return { message: describeError(error), name: 'ERROR', code: WonderErrorCodes.INTERNAL_ERROR };
}

function sameRoot(a: string, b: string): boolean {
    const trim = (value: string) => value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
    return trim(a) === trim(b);
}

function specHint(kind: string, spec: string): 'external' | 'unresolved' {
    const local = kind === 'use' || kind === 'mod'
        ? spec.startsWith('crate::') || spec.startsWith('self::') || spec.startsWith('super::')
        : spec.startsWith('.');
    return local ? 'unresolved' : 'external';
}

function readCssVariable(styles: CSSStyleDeclaration, name: string, fallback: string): string {
    const value = styles.getPropertyValue(name).trim();
    return value.length > 0 ? value : fallback;
}

function readCanvasTheme(themeService: ThemeService): CanvasTheme {
    const styles = window.getComputedStyle(document.body || document.documentElement);
    const dark = themeService.getCurrentTheme()?.type === 'dark';
    return {
        ink: readCssVariable(styles, '--theia-editor-foreground', dark ? '#e8ebf1' : '#15181e'),
        muted: readCssVariable(styles, '--theia-editor-foreground', dark ? '#a0a0a0' : '#666666'),
        edge: readCssVariable(styles, '--theia-editor-foreground', dark ? '#444444' : '#cccccc'),
        sel: readCssVariable(styles, '--theia-editor-selectionBackground', dark ? '#264f78' : '#007acc'),
        dir: readCssVariable(styles, '--theia-editor-foreground', dark ? '#888888' : '#444444')
    };
}

function computeFitTransform(layout: GraphLayout, mode: LayoutMode, width: number, height: number): ViewTransform {
    if (layout.nodes.length === 0) {
        return { k: 1, tx: 0, ty: 0 };
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const node of layout.nodes) {
        const approxW = Math.min(200, 36 + node.name.length * 7);
        const half = mode === 'radial' ? Math.max(nodeRadius(node) + 4, Math.min(96, 20 + node.name.length * 3.2)) : approxW;
        const left = mode === 'radial' ? node.x - half : node.x;
        const right = mode === 'radial' ? node.x + half : node.x + approxW;
        const topPad = mode === 'radial' ? nodeRadius(node) + 6 : 14;
        const bottomPad = mode === 'radial' ? nodeRadius(node) + 24 : 14;
        minX = Math.min(minX, left);
        maxX = Math.max(maxX, right);
        minY = Math.min(minY, node.y - topPad);
        maxY = Math.max(maxY, node.y + bottomPad);
    }
    const pad = 32;
    const contentW = Math.max(1, maxX - minX);
    const contentH = Math.max(1, maxY - minY);
    const k = Math.min(1.6, Math.max(0.18, Math.min((width - pad * 2) / contentW, (height - pad * 2) / contentH)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    return { k, tx: -cx * k, ty: -cy * k };
}

/** Convert a repo-root-relative Git path to a workspace-root-relative graph path when possible. */
function toWorkspaceRel(root: string, repoRoot: string, repoRelPath: string): string | null {
    const trim = (value: string) => value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
    const cleanRoot = trim(root);
    const cleanRepo = trim(repoRoot);
    if (cleanRoot === cleanRepo) {
        return repoRelPath;
    }
    if (cleanRoot.startsWith(`${cleanRepo}/`)) {
        const wsRel = cleanRoot.slice(cleanRepo.length + 1);
        if (repoRelPath === wsRel) {
            return '';
        }
        if (repoRelPath.startsWith(`${wsRel}/`)) {
            return repoRelPath.slice(wsRel.length + 1);
        }
        return null;
    }
    if (cleanRepo.startsWith(`${cleanRoot}/`)) {
        const repoRel = cleanRepo.slice(cleanRoot.length + 1);
        return repoRelPath ? `${repoRel}/${repoRelPath}` : repoRel;
    }
    return null;
}

function roundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    const radius = Math.min(r, h / 2, w / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
}

@injectable()
export class WonderGraphWidget extends ReactWidget {
    static readonly ID = 'wonder-graph';

    private controller: WonderGraphController | null = null;
    private pendingReveal: { root: string; rel: string } | null = null;

    constructor(
        @inject(WonderClientService) readonly client: WonderClientService,
        @inject(WorkspaceService) readonly workspaceService: WorkspaceService,
        @inject(ThemeService) readonly themeService: ThemeService,
        @inject(EditorManager) readonly editorManager: EditorManager,
        @inject(MessageService) readonly messageService: MessageService,
        @inject(CommandService) readonly commandService: CommandService
    ) {
        super();
        this.id = WonderGraphWidget.ID;
        this.title.label = 'Wonder Graph';
        this.title.caption = 'Wonder project graph';
        this.title.iconClass = codicon('type-hierarchy');
        this.title.closable = true;
        this.addClass('wonder-graph-widget');
    }

    protected render(): React.ReactNode {
        return <WonderGraphHost widget={this} />;
    }

    override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.update();
    }

    registerController(controller: WonderGraphController): () => void {
        this.controller = controller;
        return () => {
            if (this.controller === controller) {
                this.controller = null;
            }
        };
    }

    takePendingReveal(): { root: string; rel: string } | null {
        const pending = this.pendingReveal;
        this.pendingReveal = null;
        return pending;
    }

    fit(): void {
        this.controller?.fit();
    }

    toggleLayout(): void {
        this.controller?.toggleLayout();
    }

    toggleTextTree(): void {
        this.controller?.toggleTextTree();
    }

    focusSearch(): void {
        this.controller?.focusSearch();
    }

    revealPath(rel: string): void {
        this.controller?.revealPath(rel);
    }

    refresh(): void {
        this.controller?.refresh();
    }

    revealInRoot(root: string, rel: string): void {
        if (this.controller) {
            this.controller.revealInRoot(root, rel);
        } else {
            this.pendingReveal = { root, rel };
        }
    }
}

const WonderGraphHost: React.FC<{ widget: WonderGraphWidget }> = ({ widget }) => {
    const roots = useWorkspaceRoots(widget.workspaceService);
    const { root, pick } = usePickedRoot(roots);
    const panelApiRef = React.useRef<PanelApi | null>(null);
    const [revealTarget, setRevealTarget] = React.useState<{ root: string; rel: string; nonce: number } | null>(null);
    const applyReveal = React.useCallback(() => setRevealTarget(null), []);

    React.useEffect(() => {
        const controller: WonderGraphController = {
            fit: () => panelApiRef.current?.fit(),
            toggleLayout: () => panelApiRef.current?.toggleLayout(),
            toggleTextTree: () => panelApiRef.current?.toggleTextTree(),
            focusSearch: () => panelApiRef.current?.focusSearch(),
            revealPath: rel => panelApiRef.current?.revealPath(rel),
            refresh: () => panelApiRef.current?.refresh(),
            revealInRoot: (targetRoot, rel) => {
                const match = roots.find(candidate => sameRoot(candidate, targetRoot));
                if (!match) {
                    return;
                }
                pick(match);
                setRevealTarget({ root: match, rel, nonce: Date.now() });
            }
        };
        const dispose = widget.registerController(controller);
        const pending = widget.takePendingReveal();
        if (pending) {
            controller.revealInRoot(pending.root, pending.rel);
        }
        return dispose;
    }, [widget, roots, pick]);

    if (!root) {
        return <WonderGraphEmpty widget={widget} />;
    }
    return (
        <WonderGraphPanel
            key={root}
            widget={widget}
            root={root}
            roots={roots}
            onSelectRoot={pick}
            panelApiRef={panelApiRef}
            revealTarget={revealTarget}
            onRevealApplied={applyReveal}
        />
    );
};
WonderGraphHost.displayName = 'WonderGraphHost';

const WonderGraphEmpty: React.FC<{ widget: WonderGraphWidget }> = ({ widget }) => (
    <div className="wonder-graph-root">
        <div className="wonder-empty">
            <div className="wonder-empty-logo" aria-hidden="true" />
            <h2>Your project, as a living map</h2>
            <p>Open a folder to see its Wonder Graph. Use <strong>File → Open Folder…</strong> to get started.</p>
            <button
                type="button"
                className="wonder-btn"
                onClick={() => { void widget.commandService.executeCommand(WorkspaceCommands.OPEN_FOLDER.id).catch(() => undefined); }}
            >
                Open Folder…
            </button>
            <p className="wonder-muted">The map is derived from files on disk, cached outside your repository, and never written into the project.</p>
        </div>
        <div className="wonder-sr" aria-live="polite" />
    </div>
);
WonderGraphEmpty.displayName = 'WonderGraphEmpty';

interface WonderGraphPanelProps {
    widget: WonderGraphWidget;
    root: string;
    roots: string[];
    onSelectRoot: (root: string) => void;
    panelApiRef: React.RefObject<PanelApi | null>;
    revealTarget: { root: string; rel: string; nonce: number } | null;
    onRevealApplied: () => void;
}

const WonderGraphPanel: React.FC<WonderGraphPanelProps> = ({
    widget,
    root,
    roots,
    onSelectRoot,
    panelApiRef,
    revealTarget,
    onRevealApplied
}) => {
    const { client, themeService, editorManager, commandService, messageService } = widget;

    const [status, setStatus] = React.useState<StatusDto | undefined>(undefined);
    const [statusError, setStatusError] = React.useState<string | null>(null);
    const [statusTick, setStatusTick] = React.useState(0);
    const [engineState, setEngineState] = React.useState<EngineStateNotification | null>(null);

    const [view, setView] = React.useState<GraphViewDto | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [loadError, setLoadError] = React.useState<ErrorInfo | null>(null);
    const [reloadTick, setReloadTick] = React.useState(0);
    const [restarting, setRestarting] = React.useState(false);

    const [focus, setFocus] = React.useState('');
    const [depth, setDepth] = React.useState(0);
    const [layoutMode, setLayoutMode] = React.useState<LayoutMode>('tree');
    const [hidden, setHidden] = React.useState(false);
    const [textTree, setTextTree] = React.useState(false);
    const [selectedId, setSelectedId] = React.useState<string | undefined>(undefined);
    const [hoveredId, setHoveredId] = React.useState<string | null>(null);
    const [hoveredEdge, setHoveredEdge] = React.useState<{ from: string; to: string } | null>(null);

    const [query, setQuery] = React.useState('');
    const [hits, setHits] = React.useState<SearchHitDto[]>([]);
    const [hitsError, setHitsError] = React.useState<string | null>(null);
    const [searching, setSearching] = React.useState(false);
    const [showHits, setShowHits] = React.useState(false);

    const [liveMessage, setLiveMessage] = React.useState('');

    const [size, setSize] = React.useState({ w: 0, h: 0 });
    const [dragging, setDragging] = React.useState(false);
    const [themeTick, setThemeTick] = React.useState(0);

    const [meta, setMeta] = React.useState<MetaState | null>(null);
    const [preview, setPreview] = React.useState<PreviewState | null>(null);
    const [codeInfo, setCodeInfo] = React.useState<CodeInfoState | null>(null);
    const [usages, setUsages] = React.useState<Record<string, UsageState>>({});
    const [expandedSym, setExpandedSym] = React.useState<string | null>(null);
    const [expandedImpactSym, setExpandedImpactSym] = React.useState<string | null>(null);
    const [impactDirection, setImpactDirection] = React.useState<ImpactDirection>('dependents');
    const [impactDepth, setImpactDepth] = React.useState(2);
    const [fileImpact, setFileImpact] = React.useState<FileImpactState | null>(null);
    const [symbolImpact, setSymbolImpact] = React.useState<Record<string, SymbolImpactState>>({});

    const [showCodeLinks, setShowCodeLinks] = React.useState(false);
    const [codeGraph, setCodeGraph] = React.useState<CodeGraphState | null>(null);
    const codeGraphRequestedRef = React.useRef<string | null>(null);

    const [semStatus, setSemStatus] = React.useState<{ root: string; data?: SemanticStatusDto; error?: string } | null>(null);
    const [semStatusRetry, setSemStatusRetry] = React.useState(0);
    const [semQueries, setSemQueries] = React.useState<Record<string, SemQueryState>>({});
    const [semExpanded, setSemExpanded] = React.useState<string | null>(null);

    const [gitState, setGitState] = React.useState<GitState>({ loading: true });
    const [gitTick, setGitTick] = React.useState(0);
    const [changedSymbols, setChangedSymbols] = React.useState<{ loading: boolean; data?: GitChangedSymbolsDto; error?: string } | null>(null);
    const [gitImpactDirection, setGitImpactDirection] = React.useState<ImpactDirection>('dependents');
    const [gitImpactDepth, setGitImpactDepth] = React.useState(2);
    const [gitImpact, setGitImpact] = React.useState<{ loading: boolean; data?: GitChangeImpactDto; error?: string } | null>(null);

    const [sigOverview, setSigOverview] = React.useState<{ root: string; data?: SigOverviewDto; error?: string } | null>(null);
    const [sigRef, setSigRef] = React.useState('');
    const [sigPanel, setSigPanel] = React.useState<SigPanelState | null>(null);
    const [sigQuery, setSigQuery] = React.useState('');
    const [sigHits, setSigHits] = React.useState<SigNodeDto[]>([]);

    const canonicalRootRef = React.useRef<string | null>(null);
    const pendingSelectRef = React.useRef<{ id?: string; rel: string } | null>(null);
    const lastRevealNonceRef = React.useRef<number | null>(null);

    const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
    const stageRef = React.useRef<HTMLDivElement | null>(null);
    const tooltipRef = React.useRef<HTMLDivElement | null>(null);
    const searchInputRef = React.useRef<HTMLInputElement | null>(null);
    const viewRef = React.useRef<ViewTransform>({ k: 1, tx: 0, ty: 0 });
    const sizeRef = React.useRef(size);
    const hitsRef = React.useRef<HitRect[]>([]);
    const codeEdgeHitsRef = React.useRef<CodeEdgeHit[]>([]);
    const drawRef = React.useRef<() => void>(() => undefined);
    const dragRef = React.useRef<DragState | null>(null);
    const simRef = React.useRef<ForceSimulation | null>(null);
    const rafRef = React.useRef<number | null>(null);
    const hoveredIdRef = React.useRef<string | null>(null);
    const hoveredEdgeRef = React.useRef<{ from: string; to: string } | null>(null);
    const fitKeyRef = React.useRef('');

    sizeRef.current = size;
    hoveredIdRef.current = hoveredId;
    hoveredEdgeRef.current = hoveredEdge;

    const layout = React.useMemo<GraphLayout | null>(() => (view ? buildLayout(view, layoutMode) : null), [view, layoutMode]);

    // Radial view: attach an interactive force simulation to the settled layout so
    // nodes can be dragged (Obsidian-style) and the rest of the graph relaxes around them.
    React.useEffect(() => {
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        if (layout && layoutMode === 'radial') {
            simRef.current = new ForceSimulation(layout, 0);
        } else {
            simRef.current = null;
        }
        setHoveredId(null);
        setHoveredEdge(null);
        if (tooltipRef.current) {
            tooltipRef.current.style.display = 'none';
        }
    }, [layout, layoutMode]);

    React.useEffect(() => () => {
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        simRef.current?.stop();
    }, []);

    const selectedNode = layout && selectedId ? layout.byId.get(selectedId) ?? null : null;
    const hoveredNode = layout && hoveredId ? layout.byId.get(hoveredId) ?? null : null;
    const hoveredCodeEdge = hoveredEdge && codeGraph
        ? codeGraph.edges.find(edge => edge.from === hoveredEdge.from && edge.to === hoveredEdge.to) ?? null
        : null;
    const selectedRel = selectedNode?.relPath;
    const selectedFileRel = selectedNode && selectedNode.kind === 'file' ? selectedNode.relPath : null;
    const activeMeta = meta && meta.id === selectedId ? meta : null;
    const activePreview = preview && preview.id === selectedId ? preview : null;
    const activeCode = codeInfo && codeInfo.id === selectedId ? codeInfo : null;
    const activeFileImpact = fileImpact && fileImpact.id === selectedId && fileImpact.direction === impactDirection && fileImpact.depth === impactDepth ? fileImpact : null;
    const childCount = activeMeta?.data?.childCount ?? (selectedId && view ? view.childCounts[selectedId] : undefined);

    const gitStatus = gitState.status;
    const gitChangeKey = React.useMemo(
        () => gitStatus ? gitStatus.changes.map(c => `${c.path}:${c.changeType}:${c.staged ? 's' : ''}${c.unstaged ? 'u' : ''}${c.untracked ? 't' : ''}`).join('|') : '',
        [gitStatus]
    );
    const changedFileRels = React.useMemo(() => {
        const rels = new Set<string>();
        if (gitStatus) {
            for (const change of gitStatus.changes) {
                const rel = toWorkspaceRel(root, gitStatus.repoRoot, change.path);
                if (rel) {
                    rels.add(rel);
                }
            }
        }
        return rels;
    }, [root, gitStatus]);

    // ------------------------------------------------------------------
    // Engine status + push notifications
    // ------------------------------------------------------------------
    React.useEffect(() => {
        let cancelled = false;
        void client.getStatus(root).then(value => {
            if (cancelled) {
                return;
            }
            if (value.root) {
                canonicalRootRef.current = value.root;
            }
            setStatus(value);
            setStatusError(null);
        }).catch(error => {
            if (!cancelled) {
                setStatusError(describeError(error));
            }
        });
        return () => {
            cancelled = true;
        };
    }, [client, root, statusTick]);

    React.useEffect(() => {
        let reloadTimer: number | undefined;
        const scheduleReload = (): void => {
            if (reloadTimer !== undefined) {
                window.clearTimeout(reloadTimer);
            }
            reloadTimer = window.setTimeout(() => {
                reloadTimer = undefined;
                setReloadTick(tick => tick + 1);
            }, RELOAD_DEBOUNCE_MS);
        };
        const expectedRoot = (): string => canonicalRootRef.current ?? root;
        const refreshStatus = (): void => {
            void client.getStatus(root).then(value => {
                if (value.root) {
                    canonicalRootRef.current = value.root;
                }
                setStatus(value);
                setStatusError(null);
            }).catch(() => undefined);
        };
        const disposers: Array<{ dispose(): void }> = [
            client.onStatusChanged(event => {
                if (sameRoot(event.root, expectedRoot())) {
                    canonicalRootRef.current = event.root;
                    setStatus(event.status);
                    setStatusError(null);
                }
            }),
            client.onGraphChanged(event => {
                if (sameRoot(event.root, expectedRoot())) {
                    scheduleReload();
                }
            }),
            client.onEngineState(event => {
                if (sameRoot(event.root, expectedRoot())) {
                    canonicalRootRef.current = event.root;
                    setEngineState(event);
                    if (event.state === 'ready') {
                        scheduleReload();
                        refreshStatus();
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
            if (reloadTimer !== undefined) {
                window.clearTimeout(reloadTimer);
            }
            for (const disposer of disposers) {
                disposer.dispose();
            }
        };
    }, [client, root]);

    // ------------------------------------------------------------------
    // Graph loading
    // ------------------------------------------------------------------
    React.useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setLoadError(null);
        const requestedFocus = focus;
        void client.graphView(root, requestedFocus, depth, hidden).then(value => {
            if (cancelled) {
                return;
            }
            setView(value);
            setLoading(false);
            const pending = pendingSelectRef.current;
            if (pending) {
                const target = value.nodes.find(node => (pending.id !== undefined && node.id === pending.id) || node.relPath === pending.rel);
                if (target) {
                    setSelectedId(target.id);
                }
                pendingSelectRef.current = null;
            }
        }).catch(error => {
            if (cancelled) {
                return;
            }
            const info = errorInfo(error);
            if (requestedFocus && info.code === WonderErrorCodes.NODE_NOT_FOUND) {
                setLoading(false);
                setFocus('');
                return;
            }
            setLoading(false);
            setLoadError(info);
        });
        return () => {
            cancelled = true;
        };
    }, [client, root, focus, depth, hidden, reloadTick]);

    React.useEffect(() => {
        if (loading) {
            return;
        }
        if (!layout) {
            return;
        }
        if (selectedId && !layout.byId.has(selectedId)) {
            setSelectedId(undefined);
        }
    }, [layout, selectedId, loading]);

    // ------------------------------------------------------------------
    // Selection-bound data
    // ------------------------------------------------------------------
    React.useEffect(() => {
        setExpandedSym(null);
        setExpandedImpactSym(null);
        setSemExpanded(null);
        setSemStatusRetry(0);
        setSemQueries({});
        setUsages({});
        setSymbolImpact({});
        setFileImpact(null);
        setPreview(null);
        setSigPanel(null);
        setSigQuery('');
        setSigHits([]);
        setSigRef(selectedFileRel ?? '');
    }, [root, selectedId, selectedFileRel]);

    // SIG overview: revision + per-kind counts, refreshed with engine status.
    React.useEffect(() => {
        let cancelled = false;
        void client.sigOverview(root).then(data => {
            if (!cancelled) {
                setSigOverview({ root, data });
            }
        }).catch(error => {
            if (!cancelled) {
                setSigOverview({ root, error: describeError(error) });
            }
        });
        return () => {
            cancelled = true;
        };
    }, [client, root, statusTick]);

    // SIG node search (debounced) for the intelligence panel.
    React.useEffect(() => {
        const q = sigQuery.trim();
        if (q.length < 2) {
            setSigHits([]);
            return;
        }
        let cancelled = false;
        const timer = window.setTimeout(() => {
            void client.sigFind(root, q, undefined, 20).then(hits => {
                if (!cancelled) {
                    setSigHits(hits);
                }
            }).catch(() => {
                if (!cancelled) {
                    setSigHits([]);
                }
            });
        }, 200);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [client, root, sigQuery]);

    // Semantic backend status: refreshed on attach, manual refresh and engine
    // (re)start so crashed/restarted language servers are reflected honestly.
    // A failed fetch retries a few times — the status call can race engine
    // attach on first mount.
    React.useEffect(() => {
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        void client.semanticStatus(root).then(data => {
            if (!cancelled) {
                setSemStatus({ root, data });
            }
        }).catch(error => {
            if (!cancelled) {
                const message = error instanceof Error ? error.message : String(error);
                setSemStatus(prev => ({
                    root,
                    data: prev?.root === root ? prev.data : undefined,
                    error: message
                }));
                // Keep polling slowly until the status loads — the call can
                // race engine attach and must not stay blank forever. Bounded:
                // after ~1 minute of failures the error row stays visible.
                if (semStatusRetry < 15) {
                    timer = setTimeout(() => setSemStatusRetry(r => r + 1), 4000);
                }
            }
        });
        return () => {
            cancelled = true;
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        };
    }, [client, root, statusTick, engineState?.state, semStatusRetry]);

    React.useEffect(() => {
        if (!selectedNode) {
            setMeta(null);
            return;
        }
        const id = selectedNode.id;
        const rel = selectedNode.relPath;
        let cancelled = false;
        setMeta({ id, loading: true });
        void client.nodeGet(root, rel).then(data => {
            if (!cancelled) {
                setMeta({ id, loading: false, data });
            }
        }).catch(error => {
            if (!cancelled) {
                setMeta({ id, loading: false, error: describeError(error) });
            }
        });
        return () => {
            cancelled = true;
        };
    }, [client, root, selectedId, selectedRel]);

    React.useEffect(() => {
        if (!selectedId || !selectedFileRel) {
            return;
        }
        const id = selectedId;
        let cancelled = false;
        setCodeInfo({ id, loading: true });
        void client.codeInfo(root, selectedFileRel).then(data => {
            if (!cancelled) {
                setCodeInfo({ id, loading: false, data });
            }
        }).catch(error => {
            if (!cancelled) {
                setCodeInfo({ id, loading: false, error: describeError(error) });
            }
        });
        return () => {
            cancelled = true;
        };
    }, [client, root, selectedId, selectedFileRel]);

    React.useEffect(() => {
        setFileImpact(null);
        setExpandedImpactSym(null);
        setSymbolImpact({});
    }, [impactDirection, impactDepth]);

    // ------------------------------------------------------------------
    // Theme, sizing, wheel zoom
    // ------------------------------------------------------------------
    React.useEffect(() => {
        const disposer = themeService.onDidColorThemeChange(() => setThemeTick(tick => tick + 1));
        return () => disposer.dispose();
    }, [themeService]);

    React.useEffect(() => {
        const stage = stageRef.current;
        if (!stage) {
            return;
        }
        const update = (): void => {
            const rect = stage.getBoundingClientRect();
            const w = Math.max(1, Math.floor(rect.width));
            const h = Math.max(1, Math.floor(rect.height));
            setSize(prev => prev.w === w && prev.h === h ? prev : { w, h });
        };
        update();
        if (typeof ResizeObserver === 'undefined') {
            window.addEventListener('resize', update);
            return () => window.removeEventListener('resize', update);
        }
        const observer = new ResizeObserver(update);
        observer.observe(stage);
        return () => observer.disconnect();
    }, []);

    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const onWheel = (event: WheelEvent): void => {
            event.preventDefault();
            const rect = canvas.getBoundingClientRect();
            const px = event.clientX - rect.left;
            const py = event.clientY - rect.top;
            const old = viewRef.current;
            const factor = Math.exp(-event.deltaY * 0.0012);
            const k = Math.min(4, Math.max(0.15, old.k * factor));
            const w = sizeRef.current.w;
            const h = sizeRef.current.h;
            const wx = (px - w / 2 - old.tx) / old.k;
            const wy = (py - h / 2 - old.ty) / old.k;
            viewRef.current = { k, tx: px - w / 2 - wx * k, ty: py - h / 2 - wy * k };
            drawRef.current();
        };
        canvas.addEventListener('wheel', onWheel, { passive: false });
        return () => canvas.removeEventListener('wheel', onWheel);
    }, []);

    // ------------------------------------------------------------------
    // Canvas rendering
    // ------------------------------------------------------------------
    const layoutKey = `${root}|${focus}|${depth}|${layoutMode}|${hidden ? '1' : '0'}`;

    React.useEffect(() => {
        if (!layout || size.w <= 0 || size.h <= 0) {
            return;
        }
        if (fitKeyRef.current === layoutKey) {
            return;
        }
        fitKeyRef.current = layoutKey;
        viewRef.current = computeFitTransform(layout, layoutMode, size.w, size.h);
    }, [layout, layoutKey, layoutMode, size.w, size.h]);

    const draw = React.useCallback(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const w = size.w;
        const h = size.h;
        if (w <= 0 || h <= 0) {
            hitsRef.current = [];
            codeEdgeHitsRef.current = [];
            return;
        }
        const dpr = window.devicePixelRatio || 1;
        const pixelW = Math.round(w * dpr);
        const pixelH = Math.round(h * dpr);
        if (canvas.width !== pixelW || canvas.height !== pixelH) {
            canvas.width = pixelW;
            canvas.height = pixelH;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        if (!layout) {
            hitsRef.current = [];
            codeEdgeHitsRef.current = [];
            return;
        }
        const theme = readCanvasTheme(themeService);
        const dark = themeService.getCurrentTheme()?.type === 'dark';
        const camera = viewRef.current;
        const radial = layoutMode === 'radial';

        // Obsidian-style focus: hovering a node highlights it and its direct
        // neighbours and dims everything else. Hovering a code link highlights
        // that link and its two endpoint files.
        const hoverNode = hoveredId ? layout.byId.get(hoveredId) ?? null : null;
        const focusSet = hoverNode ? new Set<LayoutNode>([hoverNode, ...Array.from(neighborsOf(hoverNode))]) : null;
        const edgeFocus = hoveredEdge;
        const hasFocus = !!hoverNode || !!edgeFocus;
        const edgeEndpointIds = edgeFocus ? new Set<string>([edgeFocus.from, edgeFocus.to]) : null;
        const edgeHighlighted = (a: LayoutNode, b: LayoutNode): boolean => {
            if (edgeFocus) {
                return (edgeFocus.from === a.id && edgeFocus.to === b.id) || (edgeFocus.from === b.id && edgeFocus.to === a.id);
            }
            return !!hoverNode && (a === hoverNode || b === hoverNode);
        };

        ctx.save();
        ctx.translate(w / 2 + camera.tx, h / 2 + camera.ty);
        ctx.scale(camera.k, camera.k);

        // Viewport culling for the radial view: large graphs have thousands of
        // nodes but only a small window is ever visible, so skip anything well
        // outside the current view instead of drawing/hit-testing it all.
        let viewBounds: { x0: number; y0: number; x1: number; y1: number } | null = null;
        if (radial) {
            const margin = 140 / Math.max(camera.k, 0.01);
            viewBounds = {
                x0: (-w / 2 - camera.tx) / camera.k - margin,
                x1: (w / 2 - camera.tx) / camera.k + margin,
                y0: (-h / 2 - camera.ty) / camera.k - margin,
                y1: (h / 2 - camera.ty) / camera.k + margin
            };
        }
        const inView = (x: number, y: number): boolean =>
            !viewBounds || (x >= viewBounds.x0 && x <= viewBounds.x1 && y >= viewBounds.y0 && y <= viewBounds.y1);
        const edgeInView = (ax: number, ay: number, bx: number, by: number): boolean =>
            !viewBounds || inView(ax, ay) || inView(bx, by);

        // Containment edges
        ctx.lineCap = 'round';
        for (const node of layout.nodes) {
            const parent = node.parentNode;
            if (!parent) {
                continue;
            }
            if (viewBounds && !edgeInView(parent.x, parent.y, node.x, node.y)) {
                continue;
            }
            const highlighted = edgeHighlighted(parent, node);
            ctx.lineWidth = (highlighted ? 2.1 : radial ? 1.1 : 1.2) / camera.k;
            ctx.strokeStyle = highlighted ? theme.ink : theme.edge;
            ctx.globalAlpha = hasFocus ? (highlighted ? 0.9 : radial ? 0.12 : 0.16) : dark ? 0.55 : 0.65;
            ctx.beginPath();
            if (radial) {
                const dx = node.x - parent.x;
                const dy = node.y - parent.y;
                const dist = Math.sqrt(dx * dx + dy * dy) || 1;
                const pr = nodeRadius(parent) + 2;
                const nr = nodeRadius(node) + 2;
                ctx.moveTo(parent.x + (dx / dist) * pr, parent.y + (dy / dist) * pr);
                ctx.lineTo(node.x - (dx / dist) * nr, node.y - (dy / dist) * nr);
            } else {
                const px = parent.x + 86;
                const py = parent.y;
                const cx = node.x;
                const cy = node.y;
                ctx.moveTo(px, py);
                ctx.bezierCurveTo(px + 55, py, cx - 55, cy, cx, cy);
            }
            ctx.stroke();
        }
        ctx.globalAlpha = 1;

        // Optional code dependency links
        const edgeHits: CodeEdgeHit[] = [];
        if (showCodeLinks && codeGraph && codeGraph.edges.length > 0) {
            const byRel = new Map<string, LayoutNode>();
            for (const node of layout.nodes) {
                byRel.set(node.relPath, node);
            }
            ctx.save();
            ctx.lineCap = 'round';
            for (const edge of codeGraph.edges) {
                const from = byRel.get(edge.from);
                const to = byRel.get(edge.to);
                if (!from || !to || from === to) {
                    continue;
                }
                if (viewBounds && !edgeInView(from.x, from.y, to.x, to.y)) {
                    continue;
                }
                const highlighted = !!edgeFocus && edgeFocus.from === edge.from && edgeFocus.to === edge.to;
                const touchingHover = !!hoverNode && (from === hoverNode || to === hoverNode);
                const alpha = edgeFocus
                    ? (highlighted ? 1 : 0.14)
                    : hoverNode
                        ? (touchingHover ? 0.95 : 0.1)
                        : 0.72;
                ctx.strokeStyle = `rgba(99, 102, 241, ${alpha})`;
                ctx.fillStyle = `rgba(99, 102, 241, ${Math.min(1, alpha + 0.15)})`;
                ctx.lineWidth = (highlighted ? 2.6 : touchingHover ? 2 : 1.35) / camera.k;
                if (highlighted) {
                    ctx.setLineDash([]);
                } else {
                    ctx.setLineDash([4 / camera.k, 3.5 / camera.k]);
                }
                let x1 = from.x;
                let y1 = from.y;
                let x2 = to.x;
                let y2 = to.y;
                if (radial) {
                    const dx = x2 - x1;
                    const dy = y2 - y1;
                    const dist = Math.sqrt(dx * dx + dy * dy) || 1;
                    const ux = dx / dist;
                    const uy = dy / dist;
                    x1 += ux * (nodeRadius(from) + 2);
                    y1 += uy * (nodeRadius(from) + 2);
                    x2 -= ux * (nodeRadius(to) + 3);
                    y2 -= uy * (nodeRadius(to) + 3);
                    if (dist > nodeRadius(from) + nodeRadius(to) + 8) {
                        edgeHits.push({ from, to, x1, y1, x2, y2 });
                    }
                }
                ctx.beginPath();
                if (radial) {
                    ctx.moveTo(x1, y1);
                    ctx.lineTo(x2, y2);
                } else {
                    const fx = from.x + 86;
                    const fy = from.y;
                    const tx = to.x;
                    const ty = to.y;
                    x1 = fx;
                    y1 = fy;
                    x2 = tx;
                    y2 = ty;
                    ctx.moveTo(fx, fy);
                    ctx.bezierCurveTo(fx + 45, fy, tx - 45, ty, tx, ty);
                }
                ctx.stroke();
                // Arrowhead at the target end so dependency direction is obvious.
                const angle = Math.atan2(y2 - y1, x2 - x1);
                const head = (highlighted ? 9 : 6.5) / Math.max(0.45, Math.min(1.4, camera.k));
                ctx.setLineDash([]);
                ctx.beginPath();
                ctx.moveTo(x2, y2);
                ctx.lineTo(x2 - head * Math.cos(angle - 0.42), y2 - head * Math.sin(angle - 0.42));
                ctx.lineTo(x2 - head * Math.cos(angle + 0.42), y2 - head * Math.sin(angle + 0.42));
                ctx.closePath();
                ctx.fill();
            }
            ctx.restore();
        }
        codeEdgeHitsRef.current = edgeHits;

        // Nodes
        const maxLabelWidth = radial ? 150 : 170;
        const hits: HitRect[] = [];
        if (radial) {
            const radialLabels: Array<{ label: string; node: LayoutNode; selected: boolean; hovered: boolean; focused: boolean; r: number }> = [];
            for (const node of layout.nodes) {
                if (viewBounds && !inView(node.x, node.y)) {
                    continue;
                }
                const changed = node.kind === 'file' && changedFileRels.has(node.relPath);
                const selected = node.id === selectedId;
                const hovered = node.id === hoveredId;
                const focused = !hasFocus || (focusSet?.has(node) ?? false) || (edgeEndpointIds?.has(node.id) ?? false);
                const r = nodeRadius(node);
                ctx.globalAlpha = focused ? 1 : 0.16;
                // Soft halo for selected / hovered nodes.
                if (selected || hovered) {
                    ctx.beginPath();
                    ctx.arc(node.x, node.y, r + 4, 0, Math.PI * 2);
                    ctx.fillStyle = selected ? 'rgba(99, 102, 241, 0.22)' : dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)';
                    ctx.fill();
                }
                ctx.beginPath();
                ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
                if (changed) {
                    ctx.fillStyle = '#e3b341';
                } else if (node.kind === 'file') {
                    ctx.fillStyle = `hsl(${hueFor(node.ext)}, 65%, ${dark ? 56 : 45}%)`;
                } else if (node.kind === 'workspace') {
                    ctx.fillStyle = '#6366f1';
                } else {
                    ctx.fillStyle = dark ? '#8b95a8' : '#687387';
                }
                ctx.fill();
                ctx.lineWidth = (selected || hovered ? 2.4 : 1.1) / camera.k;
                ctx.strokeStyle = selected ? theme.sel : changed ? '#e3b341' : hovered ? theme.ink : dark ? 'rgba(255, 255, 255, 0.55)' : 'rgba(0, 0, 0, 0.4)';
                ctx.stroke();

                // Skip labels that would render below readable size — at fit
                // zoom on large graphs every node gets one, which is both a
                // smear of overlapping text and a per-frame measureText storm.
                // Selected/hovered labels always draw so focus stays legible.
                const labelReadable = 12 * camera.k >= 4 || selected || hovered;
                if (labelReadable) {
                    let label = node.name || '/';
                    ctx.font = selected || hovered
                        ? '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
                        : '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    if (cachedMeasureText(ctx, label) > maxLabelWidth) {
                        while (label.length > 1 && cachedMeasureText(ctx, `${label}…`) > maxLabelWidth) {
                            label = label.slice(0, -1);
                        }
                        label = `${label}…`;
                    }
                    radialLabels.push({ label, node, selected, hovered, focused, r });
                }
                const hitR = r + 4;
                hits.push({ x: node.x - hitR, y: node.y - hitR, w: hitR * 2, h: hitR * 2, node, cx: node.x, cy: node.y, r: hitR });
            }
            // Draw every radial label in a second pass (like Obsidian) so node
            // circles never cover a neighbour's name. Labels stay visible at
            // any zoom, dimming with their node during hover focus.
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            for (const item of radialLabels) {
                ctx.globalAlpha = item.focused ? 1 : 0.16;
                ctx.font = item.selected || item.hovered
                    ? '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
                    : '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                const ly = item.node.y + item.r + 4;
                ctx.lineWidth = 3 / camera.k;
                ctx.strokeStyle = dark ? 'rgba(18, 20, 26, 0.82)' : 'rgba(255, 255, 255, 0.85)';
                ctx.strokeText(item.label, item.node.x, ly);
                ctx.fillStyle = theme.ink;
                ctx.fillText(item.label, item.node.x, ly);
            }
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.globalAlpha = 1;
        } else {
            ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
            ctx.textBaseline = 'middle';
            for (const node of layout.nodes) {
                const changed = node.kind === 'file' && changedFileRels.has(node.relPath);
                const selected = node.id === selectedId;
                const hovered = node.id === hoveredId;
                const focused = !hasFocus || (focusSet?.has(node) ?? false) || (edgeEndpointIds?.has(node.id) ?? false);
                ctx.globalAlpha = focused ? 1 : 0.24;
                let label = node.name || '/';
                let textWidth = ctx.measureText(label).width;
                if (textWidth > maxLabelWidth) {
                    while (label.length > 1 && ctx.measureText(`${label}…`).width > maxLabelWidth) {
                        label = label.slice(0, -1);
                    }
                    label = `${label}…`;
                    textWidth = ctx.measureText(label).width;
                }
                const padX = 10;
                const iconSpace = 9;
                const pillW = textWidth + padX * 2 + iconSpace;
                const pillH = 21;
                const rx = node.x;
                const ry = node.y - pillH / 2;
                if (node.kind === 'file') {
                    ctx.fillStyle = `hsla(${hueFor(node.ext)}, 65%, ${dark ? 55 : 45}%, ${hovered || selected ? 0.4 : 0.26})`;
                } else if (node.kind === 'workspace') {
                    ctx.fillStyle = 'rgba(99, 102, 241, 0.20)';
                } else {
                    ctx.fillStyle = dark ? 'rgba(160, 170, 190, 0.16)' : 'rgba(40, 50, 70, 0.09)';
                }
                roundedRectPath(ctx, rx, ry, pillW, pillH, 5);
                ctx.fill();
                ctx.lineWidth = (selected ? 2 : changed ? 2 : hovered ? 1.8 : 1) / camera.k;
                ctx.strokeStyle = selected ? theme.sel : changed ? '#e3b341' : hovered ? theme.ink : theme.edge;
                ctx.stroke();

                ctx.beginPath();
                ctx.arc(rx + padX, node.y, 3, 0, Math.PI * 2);
                ctx.fillStyle = changed
                    ? '#e3b341'
                    : node.kind === 'file'
                        ? `hsl(${hueFor(node.ext)}, 65%, 55%)`
                        : theme.muted;
                ctx.fill();

                ctx.fillStyle = theme.ink;
                ctx.fillText(label, rx + padX + iconSpace, node.y);
                hits.push({ x: rx, y: ry, w: pillW, h: pillH, node });
            }
            ctx.globalAlpha = 1;
        }
        hitsRef.current = hits;
        ctx.restore();
    }, [themeService, layout, layoutMode, size.w, size.h, selectedId, showCodeLinks, codeGraph, themeTick, changedFileRels, hoveredId, hoveredEdge]);

    React.useEffect(() => {
        drawRef.current = draw;
        draw();
    }, [draw]);

    // ------------------------------------------------------------------
    // Actions
    // ------------------------------------------------------------------
    const openAbsolute = React.useCallback((absPath: string, line?: number): void => {
        const uri = URI.fromFilePath(absPath);
        const options = line && line > 0
            ? {
                selection: { start: { line: line - 1, character: 0 }, end: { line: line - 1, character: 0 } },
                revealOption: 'center' as const
            }
            : undefined;
        void editorManager.open(uri, options).catch(error => {
            const message = `Could not open ${absPath}: ${describeError(error)}`;
            setLiveMessage(message);
            void messageService.error(message);
        });
    }, [editorManager, messageService]);

    const openEditorAt = React.useCallback((rel: string, line?: number): void => {
        openAbsolute(joinRoot(root, rel), line);
    }, [openAbsolute, root]);

    const activateNode = React.useCallback((node: LayoutNode): void => {
        if (node.kind === 'file' || node.kind === 'symlink') {
            openEditorAt(node.relPath);
        } else {
            setFocus(node.relPath);
            setSelectedId(node.id);
        }
    }, [openEditorAt]);

    const revealInExplorer = (rel: string): void => {
        void commandService.executeCommand(FileNavigatorCommands.REVEAL_IN_NAVIGATOR.id, URI.fromFilePath(joinRoot(root, rel))).catch(() => undefined);
    };

    const copyPath = (rel: string): void => {
        const abs = joinRoot(root, rel);
        void copyToClipboard(abs).then(ok => {
            setLiveMessage(ok ? `Copied ${abs}` : 'Could not copy the path to the clipboard.');
        });
    };

    const restartEngine = async (): Promise<void> => {
        if (restarting) {
            return;
        }
        setRestarting(true);
        setLoadError(null);
        try {
            const value = await client.restartEngine(root);
            if (value.root) {
                canonicalRootRef.current = value.root;
            }
            setStatus(value);
            setStatusError(null);
            setReloadTick(tick => tick + 1);
        } catch (error) {
            setLoadError(errorInfo(error));
        } finally {
            setRestarting(false);
        }
    };

    const retry = (): void => {
        setLoadError(null);
        setReloadTick(tick => tick + 1);
    };

    const pickHit = (hit: SearchHitDto): void => {
        const dir = dirForHit(hit);
        setQuery('');
        setHits([]);
        setHitsError(null);
        setSearching(false);
        setShowHits(false);
        pendingSelectRef.current = { id: hit.id, rel: hit.rel };
        if (dir === focus) {
            const existing = layout ? (layout.byId.get(hit.id) ?? layout.nodes.find(node => node.relPath === hit.rel)) : undefined;
            if (existing) {
                pendingSelectRef.current = null;
                setSelectedId(existing.id);
            } else {
                setReloadTick(tick => tick + 1);
            }
        } else {
            setFocus(dir);
        }
    };

    const requestPreview = async (node: LayoutNode): Promise<void> => {
        const id = node.id;
        setPreview({ id, loading: true });
        try {
            const data = await client.filePreview(root, node.relPath);
            setPreview(current => (current && current.id === id ? { id, loading: false, data } : current));
        } catch (error) {
            setPreview(current => (current && current.id === id ? { id, loading: false, error: describeError(error) } : current));
        }
    };

    const toggleSymbolUsages = (symName: string): void => {
        if (!selectedNode || selectedNode.kind !== 'file') {
            return;
        }
        const rel = selectedNode.relPath;
        const key = `${rel}::${symName}`;
        if (expandedSym === key) {
            setExpandedSym(null);
            return;
        }
        setExpandedSym(key);
        setUsages(prev => ({ ...prev, [key]: { id: key, loading: true } }));
        void client.codeUsages(root, rel, symName).then(data => {
            setUsages(prev => ({ ...prev, [key]: { id: key, loading: false, data } }));
        }).catch(error => {
            setUsages(prev => ({ ...prev, [key]: { id: key, loading: false, error: describeError(error) } }));
        });
    };

    const SEM_KINDS: { kind: SemanticQueryKind; label: string; title: string }[] = [
        { kind: 'definition', label: 'def', title: 'Go to definition (language server)' },
        { kind: 'references', label: 'refs', title: 'Find references (language server)' },
        { kind: 'calls', label: 'calls', title: 'Incoming calls (language server)' },
        { kind: 'hover', label: 'type', title: 'Type / hover information (language server)' }
    ];

    const runSemanticQuery = (symName: string, symLine: number, kind: SemanticQueryKind): void => {
        if (!selectedNode || selectedNode.kind !== 'file') {
            return;
        }
        const rel = selectedNode.relPath;
        const key = `${rel}::${symName}::${kind}`;
        setSemQueries(prev => ({ ...prev, [key]: { key, kind, loading: true } }));
        void client.semanticQuery(root, kind, rel, symLine, symName).then(data => {
            setSemQueries(prev => ({ ...prev, [key]: { key, kind, loading: false, data } }));
            if (data.status === 'resolved') {
                setLiveMessage(`Semantic ${kind} for ${symName}: ${data.targets.length} target(s) via ${data.backend}`);
            }
            // Backend state may have changed (cold start, crash, restart).
            void client.semanticStatus(root).then(s => setSemStatus({ root, data: s })).catch(() => undefined);
        }).catch(error => {
            setSemQueries(prev => ({ ...prev, [key]: { key, kind, loading: false, error: describeError(error) } }));
        });
    };

    const renderSemanticPanel = (rel: string, symName: string, symLine: number): React.ReactNode => {
        const uKey = `${rel}::${symName}`;
        return (
            <div className="wonder-sem-panel" data-sem-symbol={symName}>
                <div className="wonder-side-actions">
                    {SEM_KINDS.map(({ kind, label, title }) => {
                        const q = semQueries[`${uKey}::${kind}`];
                        return (
                            <button
                                key={kind}
                                type="button"
                                className="wonder-btn wonder-btn-ghost wonder-btn-small"
                                title={title}
                                data-sem-query={kind}
                                disabled={!!q?.loading}
                                onClick={() => runSemanticQuery(symName, symLine, kind)}
                            >
                                {q?.loading ? '…' : label}
                            </button>
                        );
                    })}
                </div>
                {SEM_KINDS.map(({ kind }) => {
                    const q = semQueries[`${uKey}::${kind}`];
                    if (!q) {
                        return null;
                    }
                    const status = q.error ? 'error' : q.loading ? 'loading' : q.data?.status ?? 'unknown';
                    return (
                        <div
                            key={kind}
                            className="wonder-sem-result"
                            data-sem-kind={kind}
                            data-sem-status={status}
                            data-sem-backend={q.data?.backend ?? ''}
                        >
                            <p className="wonder-code-meta">
                                {kind}
                                {q.data ? ` · ${q.data.backend} · ${q.data.status}${q.data.confidence === 'estimated' ? ' · ≈estimated' : ''}${q.data.truncated ? ' · truncated' : ''}` : ''}
                            </p>
                            {q.loading && <p className="wonder-muted wonder-small">Querying language server…</p>}
                            {q.error && <p className="wonder-error wonder-small">{q.error}</p>}
                            {q.data?.detail && (
                                <pre className="wonder-sem-detail">{q.data.detail.replace(/```\w*\n?/g, '').trim()}</pre>
                            )}
                            {q.data && q.data.status === 'unresolved' && (
                                <p className="wonder-muted wonder-small">No semantic target found.</p>
                            )}
                            {q.data && q.data.targets.length > 0 && (
                                <ul className="wonder-code-usages">
                                    {q.data.targets.slice(0, 30).map((t, ti) => (
                                        <li key={`${t.path}:${t.line}:${ti}`}>
                                            <button
                                                type="button"
                                                className="wonder-code-link"
                                                title={`${t.backend} — open ${t.path}:${t.line}`}
                                                onClick={() => openEditorAt(t.path, t.line)}
                                            >
                                                {displayRel(t.path)}:{t.line}
                                            </button>
                                            {t.name ? <span className="wonder-code-meta"> {t.name}</span> : null}
                                        </li>
                                    ))}
                                    {q.data.targets.length > 30 && (
                                        <li className="wonder-muted">…+{q.data.targets.length - 30} more{q.data.truncated ? ' (truncated)' : ''}</li>
                                    )}
                                </ul>
                            )}
                        </div>
                    );
                })}
            </div>
        );
    };

    const toggleSymbolImpact = (symName: string): void => {
        if (!selectedNode || selectedNode.kind !== 'file') {
            return;
        }
        const rel = selectedNode.relPath;
        const baseKey = `${rel}::${symName}`;
        if (expandedImpactSym === baseKey) {
            setExpandedImpactSym(null);
            return;
        }
        setExpandedImpactSym(baseKey);
        const direction = impactDirection;
        const depthValue = impactDepth;
        const cacheKey = `${baseKey}::${direction}::${depthValue}`;
        setSymbolImpact(prev => ({ ...prev, [cacheKey]: { id: cacheKey, loading: true } }));
        void client.codeSymbolImpact(root, rel, symName, direction, depthValue, IMPACT_LIMIT).then(data => {
            setSymbolImpact(prev => ({ ...prev, [cacheKey]: { id: cacheKey, loading: false, data } }));
            setLiveMessage(`Symbol impact (${direction}) for ${symName}: ${data.items.length} of ${data.total}${data.truncated ? ' (truncated)' : ''}`);
        }).catch(error => {
            setSymbolImpact(prev => ({ ...prev, [cacheKey]: { id: cacheKey, loading: false, error: describeError(error) } }));
        });
    };

    const requestFileImpact = async (): Promise<void> => {
        if (!selectedNode || selectedNode.kind !== 'file') {
            return;
        }
        const node = selectedNode;
        const id = node.id;
        const direction = impactDirection;
        const depthValue = impactDepth;
        setFileImpact({ id, direction, depth: depthValue, loading: true });
        try {
            const data = await client.codeFileImpact(root, node.relPath, direction, depthValue, IMPACT_LIMIT);
            setFileImpact(prev => (prev && prev.id === id && prev.direction === direction && prev.depth === depthValue
                ? { id, direction, depth: depthValue, loading: false, data }
                : prev));
            setLiveMessage(`Impact (${direction}) for ${displayRel(node.relPath)}: ${data.items.length} of ${data.total}${data.truncated ? ' (truncated)' : ''}`);
        } catch (error) {
            setFileImpact(prev => (prev && prev.id === id && prev.direction === direction && prev.depth === depthValue
                ? { id, direction, depth: depthValue, loading: false, error: describeError(error) }
                : prev));
        }
    };

    const requestGitImpact = async (): Promise<void> => {
        setGitImpact({ loading: true });
        try {
            const data = await client.gitChangeImpact(root, gitImpactDirection, gitImpactDepth, IMPACT_LIMIT, true);
            setGitImpact({ loading: false, data });
        } catch (error) {
            setGitImpact({ loading: false, error: describeError(error) });
        }
    };

    // ------------------------------------------------------------------
    // Software Intelligence Graph (SIG)
    // ------------------------------------------------------------------
    const runSigView = async (kind: SigViewKind, reference?: string): Promise<void> => {
        const ref = (reference ?? sigRef).trim();
        if (!ref) {
            return;
        }
        setSigRef(ref);
        setSigPanel({ kind, reference: ref, loading: true });
        try {
            let data: SigPanelState['data'];
            switch (kind) {
                case 'context':
                    data = await client.sigContext(root, ref, 2);
                    break;
                case 'dependencies':
                    data = await client.sigDependencies(root, ref, 2, 200, true);
                    break;
                case 'references':
                    data = await client.sigReferences(root, ref, 2, 200, true);
                    break;
                case 'impact':
                    data = await client.sigImpact(root, ref, 'dependents', 3, 200);
                    break;
                case 'tests':
                    data = await client.sigTests(root, ref, 3, 200);
                    break;
                case 'feature':
                    data = await client.sigFeature(root, ref, 2);
                    break;
                case 'evidence':
                    data = await client.sigEvidence(root, ref);
                    break;
            }
            setSigPanel(prev => (prev && prev.reference === ref ? { kind, reference: ref, loading: false, data } : prev));
            setLiveMessage(`SIG ${SIG_VIEW_LABELS[kind]} for ${ref}`);
        } catch (error) {
            setSigPanel(prev => (prev && prev.reference === ref ? { kind, reference: ref, loading: false, error: describeError(error) } : prev));
        }
    };

    const sigRefForNode = (nodeId: string, relPath?: string): string => relPath ?? nodeId;

    const renderSigEdge = (edge: SigEdgeDto, index: number): React.ReactNode => (
        <li key={`${edge.from}->${edge.to}:${edge.kind}:${index}`} className="wonder-code-list">
            <span className="wonder-code-meta mono">
                {edge.from} —{edge.kind}→ {edge.to}
            </span>
            <span className="wonder-code-meta">
                {edge.confidence} · {edge.layer}{edge.via ? ` · ${edge.via}` : ''}{edge.observedCount > 0 ? ` · ×${edge.observedCount}` : ''}
            </span>
            {edge.evidence.length > 0 && (
                <span className="wonder-code-meta" title={edge.evidence.map(e => `${e.source}: ${e.detail}`).join('\n')}>
                    evidence: {edge.evidence[0].source}{edge.evidence.length > 1 ? ` +${edge.evidence.length - 1}` : ''}
                </span>
            )}
        </li>
    );

    const renderSigNodeLine = (item: { nodeId?: string; name: string; relPath?: string; kind?: string; depth?: number; score?: number; confidence?: string; isTest?: boolean }, suffix?: string): React.ReactNode => {
        const ref = item.nodeId ?? item.relPath ?? item.name;
        return (
            <li key={ref}>
                <button
                    type="button"
                    className="wonder-code-link"
                    title={`Query SIG for ${ref}`}
                    onClick={() => void runSigView(sigPanel?.kind ?? 'context', sigRefForNode(ref, item.relPath))}
                >
                    {item.relPath ? displayRel(item.relPath) : item.name}
                </button>
                <span className="wonder-code-meta">
                    {item.kind ?? ''}{item.isTest ? ' · test' : ''}{item.depth !== undefined ? ` · depth ${item.depth}` : ''}{item.score !== undefined ? ` · ${(item.score * 100).toFixed(0)}%` : ''}{item.confidence ? ` · ${item.confidence}` : ''}{suffix ?? ''}
                </span>
            </li>
        );
    };

    const renderSigResults = (): React.ReactNode => {
        const panel = sigPanel;
        if (!panel) {
            return null;
        }
        const data = panel.data;
        return (
            <div>
                <p className="wonder-code-meta">
                    {SIG_VIEW_LABELS[panel.kind]} · <span className="mono">{panel.reference}</span>
                    {data ? ` · rev ${'revision' in data ? data.revision : '?'}` : ''}
                </p>
                {panel.loading && <p className="wonder-muted wonder-small">Querying intelligence graph…</p>}
                {panel.error && <p className="wonder-error wonder-small">{panel.error}</p>}
                {data && 'limitations' in data && data.limitations.length > 0 && (
                    <p className="wonder-muted wonder-small" title={data.limitations.join('\n')}>limitations: {data.limitations[0]}{data.limitations.length > 1 ? ` +${data.limitations.length - 1}` : ''}</p>
                )}
                {data && panel.kind === 'context' || data && panel.kind === 'feature' ? (
                    <div>
                        {'nodes' in data && (
                            <ul className="wonder-code-usages">
                                {data.nodes.slice(0, 40).map(n => renderSigNodeLine({ nodeId: n.id, name: n.name, relPath: n.relPath, kind: n.kind, confidence: n.confidence }))}
                                {data.nodes.length > 40 && <li className="wonder-muted">…+{data.nodes.length - 40} more{data.truncated ? ' (truncated)' : ''}</li>}
                            </ul>
                        )}
                        {'edges' in data && data.edges.length > 0 && (
                            <ul className="wonder-code-list">
                                {data.edges.slice(0, 60).map(renderSigEdge)}
                            </ul>
                        )}
                    </div>
                ) : null}
                {data && (panel.kind === 'dependencies' || panel.kind === 'references' || panel.kind === 'tests') && 'items' in data ? (
                    <ul className="wonder-code-usages">
                        {data.items.length === 0 && <li className="wonder-muted">Nothing found.</li>}
                        {data.items.slice(0, 60).map(item => renderSigNodeLine({ nodeId: item.nodeId, name: item.name, relPath: item.relPath, kind: item.kind, depth: item.depth, score: item.score }))}
                        {data.total > data.items.length && (
                            <li className="wonder-muted">…+{data.total - data.items.length} more{data.truncated ? ' (truncated)' : ''}</li>
                        )}
                    </ul>
                ) : null}
                {data && panel.kind === 'impact' && 'items' in data && 'risk' in data ? (
                    <div>
                        <p className="wonder-code-meta">
                            risk {data.risk.level} ({(data.risk.score * 100).toFixed(0)}%) · {data.affectedFiles.length} files · {data.affectedSymbols.length} symbols
                            {data.relatedTests.length > 0 ? ` · ${data.relatedTests.length} related tests` : ''}
                            {data.untestedFiles.length > 0 ? ` · ${data.untestedFiles.length} untested` : ''}
                        </p>
                        {data.risk.factors.length > 0 && (
                            <p className="wonder-muted wonder-small">factors: {data.risk.factors.join(', ')}</p>
                        )}
                        <ul className="wonder-code-usages">
                            {data.items.slice(0, 60).map(item => renderSigNodeLine({ nodeId: item.nodeId, name: item.name, relPath: item.relPath, kind: item.kind, depth: item.depth, score: item.score, isTest: item.isTest }))}
                            {data.total > data.items.length && (
                                <li className="wonder-muted">…+{data.total - data.items.length} more{data.truncated ? ' (truncated)' : ''}</li>
                            )}
                        </ul>
                    </div>
                ) : null}
                {data && panel.kind === 'evidence' && 'edges' in data ? (
                    <div>
                        {'node' in data && data.node && (
                            <p className="wonder-code-meta">
                                {data.node.kind} · {data.node.confidence} · {data.node.provenance}
                            </p>
                        )}
                        <ul className="wonder-code-list">
                            {data.edges.slice(0, 60).map(renderSigEdge)}
                            {data.edges.length === 0 && <li className="wonder-muted">No edges reference this node.</li>}
                        </ul>
                    </div>
                ) : null}
            </div>
        );
    };

    const fit = React.useCallback((): void => {
        if (!layout) {
            return;
        }
        viewRef.current = computeFitTransform(layout, layoutMode, size.w, size.h);
        drawRef.current();
    }, [layout, layoutMode, size.w, size.h]);

    const toggleLayout = React.useCallback((): void => {
        setLayoutMode(prev => prev === 'tree' ? 'radial' : 'tree');
    }, []);

    const toggleTextTree = React.useCallback((): void => {
        setTextTree(prev => !prev);
    }, []);

    const focusSearch = React.useCallback((): void => {
        const input = searchInputRef.current;
        if (input) {
            input.focus();
            input.select();
        }
    }, []);

    const revealPath = React.useCallback((rel: string): void => {
        const dir = parentRel(rel);
        pendingSelectRef.current = { rel };
        if (dir === focus) {
            const existing = layout ? layout.nodes.find(node => node.relPath === rel) : undefined;
            if (existing) {
                pendingSelectRef.current = null;
                setSelectedId(existing.id);
            } else {
                setReloadTick(tick => tick + 1);
            }
        } else {
            setFocus(dir);
        }
    }, [focus, layout]);

    const refresh = React.useCallback((): void => {
        setReloadTick(tick => tick + 1);
        setGitTick(tick => tick + 1);
        setStatusTick(tick => tick + 1);
    }, []);

    React.useEffect(() => {
        panelApiRef.current = { fit, toggleLayout, toggleTextTree, focusSearch, revealPath, refresh };
        return () => {
            panelApiRef.current = null;
        };
    }, [panelApiRef, fit, toggleLayout, toggleTextTree, focusSearch, revealPath, refresh]);

    // ------------------------------------------------------------------
    // Search
    // ------------------------------------------------------------------
    React.useEffect(() => {
        const trimmed = query.trim();
        if (!trimmed) {
            setHits([]);
            setHitsError(null);
            setSearching(false);
            setShowHits(false);
            return;
        }
        let cancelled = false;
        setSearching(true);
        setHitsError(null);
        const timer = window.setTimeout(() => {
            void client.search(root, trimmed).then(result => {
                if (cancelled) {
                    return;
                }
                setHits(result.hits);
                setHitsError(null);
                setSearching(false);
                setShowHits(true);
            }).catch(error => {
                if (cancelled) {
                    return;
                }
                setHits([]);
                setHitsError(describeError(error));
                setSearching(false);
                setShowHits(true);
            });
        }, SEARCH_DEBOUNCE_MS);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [client, root, query]);

    // ------------------------------------------------------------------
    // Reveal targets (from "Reveal in Graph" command)
    // ------------------------------------------------------------------
    React.useEffect(() => {
        if (!revealTarget || !sameRoot(revealTarget.root, root)) {
            return;
        }
        if (lastRevealNonceRef.current === revealTarget.nonce) {
            return;
        }
        lastRevealNonceRef.current = revealTarget.nonce;
        const dir = parentRel(revealTarget.rel);
        pendingSelectRef.current = { rel: revealTarget.rel };
        if (dir === focus) {
            const existing = layout ? layout.nodes.find(node => node.relPath === revealTarget.rel) : undefined;
            if (existing) {
                pendingSelectRef.current = null;
                setSelectedId(existing.id);
            } else {
                setReloadTick(tick => tick + 1);
            }
        } else {
            setFocus(dir);
        }
        onRevealApplied();
    }, [revealTarget, root, focus, layout, onRevealApplied]);

    // ------------------------------------------------------------------
    // Code dependency edges (Code links toggle)
    // ------------------------------------------------------------------
    React.useEffect(() => {
        if (!showCodeLinks) {
            return;
        }
        if (codeGraphRequestedRef.current === root) {
            return;
        }
        codeGraphRequestedRef.current = root;
        let cancelled = false;
        setCodeGraph({ root, loading: true, edges: [], truncated: false, stats: null });
        void Promise.all([client.codeEdges(root), client.codeStats(root)]).then(([edges, stats]) => {
            if (cancelled) {
                return;
            }
            setCodeGraph({ root, loading: false, edges: edges.edges, truncated: edges.truncated, stats });
        }).catch(error => {
            if (cancelled) {
                return;
            }
            codeGraphRequestedRef.current = null;
            setCodeGraph({ root, loading: false, edges: [], truncated: false, stats: null, error: describeError(error) });
        });
        return () => {
            cancelled = true;
        };
    }, [client, root, showCodeLinks]);

    // ------------------------------------------------------------------
    // Git intelligence
    // ------------------------------------------------------------------
    React.useEffect(() => {
        let cancelled = false;
        setGitState(prev => ({ ...prev, loading: true }));
        void (async () => {
            try {
                const availability = await client.gitAvailability(root);
                if (cancelled) {
                    return;
                }
                if (!availability.available) {
                    setGitState({ loading: false, availability });
                    return;
                }
                const value = await client.gitStatus(root, true, 200);
                if (cancelled) {
                    return;
                }
                setGitState({ loading: false, availability, status: value });
            } catch (error) {
                if (!cancelled) {
                    setGitState(prev => ({ ...prev, loading: false, error: describeError(error) }));
                }
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [client, root, gitTick, reloadTick]);

    React.useEffect(() => {
        if (!gitStatus || gitStatus.changes.length === 0) {
            setChangedSymbols(null);
            return;
        }
        let cancelled = false;
        setChangedSymbols({ loading: true });
        void client.gitChangedSymbols(root, true, 100).then(data => {
            if (!cancelled) {
                setChangedSymbols({ loading: false, data });
            }
        }).catch(error => {
            if (!cancelled) {
                setChangedSymbols({ loading: false, error: describeError(error) });
            }
        });
        return () => {
            cancelled = true;
        };
    }, [client, root, gitChangeKey]);

    // ------------------------------------------------------------------
    // Canvas pointer interaction
    // ------------------------------------------------------------------
    const kickSimulation = React.useCallback((alpha: number): void => {
        const sim = simRef.current;
        if (!sim) {
            return;
        }
        sim.reheat(alpha);
        if (rafRef.current !== null) {
            return;
        }
        const step = (): void => {
            rafRef.current = null;
            const current = simRef.current;
            if (!current || !current.running) {
                return;
            }
            current.tick(1);
            drawRef.current();
            if (current.running) {
                rafRef.current = requestAnimationFrame(step);
            }
        };
        rafRef.current = requestAnimationFrame(step);
    }, []);

    const worldAt = (clientX: number, clientY: number): { x: number; y: number } | null => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return null;
        }
        const rect = canvas.getBoundingClientRect();
        const px = clientX - rect.left;
        const py = clientY - rect.top;
        const camera = viewRef.current;
        return {
            x: (px - sizeRef.current.w / 2 - camera.tx) / camera.k,
            y: (py - sizeRef.current.h / 2 - camera.ty) / camera.k
        };
    };

    const hitAt = (clientX: number, clientY: number): LayoutNode | null => {
        const world = worldAt(clientX, clientY);
        if (!world) {
            return null;
        }
        const { x: wx, y: wy } = world;
        const hitsNow = hitsRef.current;
        for (let index = hitsNow.length - 1; index >= 0; index--) {
            const hit = hitsNow[index];
            if (hit.cx !== undefined && hit.cy !== undefined && hit.r !== undefined) {
                const dx = wx - hit.cx;
                const dy = wy - hit.cy;
                if (dx * dx + dy * dy <= hit.r * hit.r) {
                    return hit.node;
                }
            } else if (wx >= hit.x && wx <= hit.x + hit.w && wy >= hit.y && wy <= hit.y + hit.h) {
                return hit.node;
            }
        }
        return null;
    };

    const edgeAt = (clientX: number, clientY: number): CodeEdgeHit | null => {
        if (layoutMode !== 'radial') {
            return null;
        }
        const world = worldAt(clientX, clientY);
        if (!world) {
            return null;
        }
        const threshold = 7 / viewRef.current.k + 2;
        const edges = codeEdgeHitsRef.current;
        for (let index = edges.length - 1; index >= 0; index--) {
            const edge = edges[index];
            const dx = edge.x2 - edge.x1;
            const dy = edge.y2 - edge.y1;
            const len2 = dx * dx + dy * dy || 1;
            let t = ((world.x - edge.x1) * dx + (world.y - edge.y1) * dy) / len2;
            t = Math.max(0, Math.min(1, t));
            const px = edge.x1 + t * dx;
            const py = edge.y1 + t * dy;
            const ddx = world.x - px;
            const ddy = world.y - py;
            if (Math.sqrt(ddx * ddx + ddy * ddy) <= threshold) {
                return edge;
            }
        }
        return null;
    };

    const positionTooltip = (clientX: number, clientY: number): void => {
        const stage = stageRef.current;
        const tip = tooltipRef.current;
        if (!stage || !tip) {
            return;
        }
        const rect = stage.getBoundingClientRect();
        const x = Math.min(rect.width - 16, Math.max(16, clientX - rect.left));
        const y = Math.max(16, clientY - rect.top - 14);
        tip.style.left = `${x}px`;
        tip.style.top = `${y}px`;
        tip.dataset.visible = 'true';
    };

    const hideTooltip = (): void => {
        if (tooltipRef.current) {
            delete tooltipRef.current.dataset.visible;
        }
    };

    const updateHover = (nodeId: string | null, edge: { from: string; to: string } | null): void => {
        if (hoveredIdRef.current !== nodeId) {
            hoveredIdRef.current = nodeId;
            setHoveredId(nodeId);
        }
        const prev = hoveredEdgeRef.current;
        const same = (!prev && !edge) || (!!prev && !!edge && prev.from === edge.from && prev.to === edge.to);
        if (!same) {
            hoveredEdgeRef.current = edge;
            setHoveredEdge(edge);
        }
    };

    const clearHover = (): void => {
        updateHover(null, null);
        hideTooltip();
        if (canvasRef.current) {
            canvasRef.current.style.cursor = '';
        }
    };

    const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
        if (event.button !== 0) {
            return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        const node = hitAt(event.clientX, event.clientY);
        const world = worldAt(event.clientX, event.clientY);
        let dragNode: LayoutNode | undefined;
        let offsetX: number | undefined;
        let offsetY: number | undefined;
        if (layoutMode === 'radial' && node && world && simRef.current) {
            dragNode = node;
            offsetX = world.x - node.x;
            offsetY = world.y - node.y;
            simRef.current.pin(node, node.x, node.y);
        }
        dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            startTx: viewRef.current.tx,
            startTy: viewRef.current.ty,
            moved: false,
            node: dragNode,
            offsetX,
            offsetY
        };
        hideTooltip();
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
        const drag = dragRef.current;
        if (drag && drag.pointerId === event.pointerId) {
            const dx = event.clientX - drag.startX;
            const dy = event.clientY - drag.startY;
            if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) {
                drag.moved = true;
                setDragging(true);
            }
            if (drag.moved) {
                if (drag.node && drag.offsetX !== undefined && drag.offsetY !== undefined) {
                    const world = worldAt(event.clientX, event.clientY);
                    if (world && simRef.current) {
                        simRef.current.pin(drag.node, world.x - drag.offsetX, world.y - drag.offsetY);
                        kickSimulation(0.55);
                        drawRef.current();
                    }
                } else {
                    viewRef.current = { ...viewRef.current, tx: drag.startTx + dx, ty: drag.startTy + dy };
                    drawRef.current();
                }
            }
            return;
        }
        const node = hitAt(event.clientX, event.clientY);
        const edge = node ? null : edgeAt(event.clientX, event.clientY);
        updateHover(node?.id ?? null, edge ? { from: edge.from.id, to: edge.to.id } : null);
        if (node || edge) {
            event.currentTarget.style.cursor = 'pointer';
            positionTooltip(event.clientX, event.clientY);
        } else {
            event.currentTarget.style.cursor = '';
            hideTooltip();
        }
    };

    const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>): void => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
            // Pointer capture may already be released.
        }
        dragRef.current = null;
        setDragging(false);
        if (drag.node && simRef.current) {
            simRef.current.pin(null);
            if (drag.moved) {
                kickSimulation(0.35);
            }
        }
        if (!drag.moved) {
            const node = hitAt(event.clientX, event.clientY);
            if (node) {
                setSelectedId(node.id);
            } else {
                const edge = edgeAt(event.clientX, event.clientY);
                if (edge) {
                    setSelectedId(edge.to.id);
                }
            }
        }
    };

    const handlePointerCancel = (event: React.PointerEvent<HTMLCanvasElement>): void => {
        if (dragRef.current && dragRef.current.pointerId === event.pointerId) {
            const drag = dragRef.current;
            dragRef.current = null;
            setDragging(false);
            if (drag.node && simRef.current) {
                simRef.current.pin(null);
                kickSimulation(0.25);
            }
        }
    };

    const handleDoubleClick = (event: React.MouseEvent<HTMLCanvasElement>): void => {
        const node = hitAt(event.clientX, event.clientY);
        if (node) {
            activateNode(node);
        }
    };

    // ------------------------------------------------------------------
    // Rendering helpers
    // ------------------------------------------------------------------
    const renderTreeItem = (node: LayoutNode): React.ReactNode => (
        <li key={node.id}>
            <button
                type="button"
                className="wonder-tree-node"
                aria-current={node.id === selectedId ? 'true' : undefined}
                title={displayRel(node.relPath)}
                onClick={() => setSelectedId(node.id)}
                onDoubleClick={() => activateNode(node)}
            >
                {(node.kind === 'directory' || node.kind === 'workspace' ? '▸ ' : '· ') + node.name}
            </button>
            {node.kids.length > 0 && <ul>{node.kids.map(renderTreeItem)}</ul>}
        </li>
    );

    const fresh = freshnessDisplay(status?.freshness);
    const projectName = root.split('/').filter(Boolean).pop() ?? root;
    const crumb = focus ? displayRel(focus) : '/';

    return (
        <div className="wonder-graph-root">
            <div className="wonder-bar">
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
                    <span className="wonder-muted wonder-small mono" title={root}>{projectName}</span>
                )}
                <span className="wonder-crumb" title={focus || '/'}>{crumb}</span>
                <div style={{ position: 'relative', display: 'inline-flex' }}>
                    <input
                        ref={searchInputRef}
                        type="text"
                        className="wonder-search"
                        placeholder="Search files…"
                        aria-label="Search the graph"
                        value={query}
                        onChange={event => setQuery(event.target.value)}
                        onFocus={() => { if (query.trim().length > 0) { setShowHits(true); } }}
                        onKeyDown={event => { if (event.key === 'Escape') { setShowHits(false); } }}
                    />
                    {showHits && query.trim().length > 0 && (
                        <div className="wonder-hits" style={{ top: '100%', left: 0, marginTop: 2 }}>
                            {hitsError ? (
                                <div className="wonder-error wonder-pad wonder-small">{hitsError}</div>
                            ) : searching && hits.length === 0 ? (
                                <div className="wonder-muted wonder-pad wonder-small">Searching…</div>
                            ) : hits.length === 0 ? (
                                <div className="wonder-muted wonder-pad wonder-small">No matches</div>
                            ) : (
                                hits.map(hit => (
                                    <button key={hit.id} type="button" onClick={() => pickHit(hit)} title={displayRel(hit.rel)}>
                                        {displayRel(hit.rel)}
                                    </button>
                                ))
                            )}
                        </div>
                    )}
                </div>
                <select
                    className="wonder-select"
                    aria-label="Depth"
                    title="Graph depth"
                    value={depth}
                    onChange={event => setDepth(Number(event.target.value))}
                >
                    {DEPTH_OPTIONS.map(option => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                </select>
                <select
                    className="wonder-select"
                    aria-label="Layout"
                    title="Graph layout"
                    value={layoutMode}
                    onChange={event => setLayoutMode(event.target.value as LayoutMode)}
                >
                    <option value="tree">Tree</option>
                    <option value="radial">Radial</option>
                </select>
                <button
                    type="button"
                    className="wonder-btn wonder-btn-ghost"
                    aria-pressed={textTree}
                    title="Toggle the accessible text tree"
                    onClick={() => setTextTree(prev => !prev)}
                >
                    Text tree
                </button>
                <button
                    type="button"
                    className="wonder-btn wonder-btn-ghost"
                    aria-pressed={showCodeLinks}
                    title="Show code dependency links"
                    onClick={() => setShowCodeLinks(prev => !prev)}
                >
                    Code links
                </button>
                <label className="wonder-check" title="Show hidden files">
                    <input type="checkbox" checked={hidden} onChange={event => setHidden(event.target.checked)} />
                    Hidden
                </label>
                {focus && (
                    <button
                        type="button"
                        className="wonder-btn wonder-btn-ghost"
                        title="Focus the parent folder"
                        onClick={() => setFocus(parentRel(focus))}
                    >
                        Up
                    </button>
                )}
                <button type="button" className="wonder-btn wonder-btn-ghost" title="Fit graph to view" onClick={fit}>
                    Fit
                </button>
                <button type="button" className="wonder-btn wonder-btn-ghost" title="Reload graph" onClick={refresh}>
                    Reload
                </button>
            </div>

            <div className="wonder-atlas">
                <div className="wonder-stage" ref={stageRef}>
                    <canvas
                        ref={canvasRef}
                        className={`wonder-canvas${dragging ? ' wonder-drag' : ''}`}
                        tabIndex={0}
                        aria-label="Wonder Graph canvas"
                        onPointerDown={handlePointerDown}
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerUp}
                        onPointerCancel={handlePointerCancel}
                        onPointerLeave={clearHover}
                        onDoubleClick={handleDoubleClick}
                    />
                    <div ref={tooltipRef} className="wonder-tooltip" role="tooltip">
                        {hoveredNode ? (
                            <>
                                <strong className="wonder-tooltip-title">{hoveredNode.name || '/'}</strong>
                                <span className="wonder-tooltip-path mono">{displayRel(hoveredNode.relPath)}</span>
                                <span className="wonder-tooltip-meta">
                                    {hoveredNode.kind} · {hoveredNode.kids.length + (hoveredNode.parentNode ? 1 : 0)} connection{hoveredNode.kids.length + (hoveredNode.parentNode ? 1 : 0) === 1 ? '' : 's'}
                                    {hoveredNode.kind === 'file' && hoveredNode.size != null ? ` · ${fmtBytes(hoveredNode.size)}` : ''}
                                </span>
                                <span className="wonder-tooltip-hint">
                                    Click to select · double-click to {hoveredNode.kind === 'file' || hoveredNode.kind === 'symlink' ? 'open' : 'focus'}
                                </span>
                            </>
                        ) : hoveredCodeEdge ? (
                            <>
                                <strong className="wonder-tooltip-title">Code dependency</strong>
                                <span className="wonder-tooltip-path mono">{displayRel(hoveredCodeEdge.from)} → {displayRel(hoveredCodeEdge.to)}</span>
                                <span className="wonder-tooltip-hint">Click to select {displayRel(hoveredCodeEdge.to)}</span>
                            </>
                        ) : null}
                    </div>
                    {loading && !view && !loadError && (
                        <div className="wonder-stage-message">
                            <div className="wonder-spinner" aria-hidden="true" />
                            <h3>Loading graph…</h3>
                            <p className="wonder-muted">Reading the project map for {projectName}.</p>
                        </div>
                    )}
                    {loadError && (
                        <div className="wonder-stage-message">
                            <h3>Could not load the graph</h3>
                            <p className="wonder-error">{loadError.message}</p>
                            <p className="wonder-muted wonder-small">{loadError.name} ({loadError.code})</p>
                            <div className="wonder-side-actions">
                                <button type="button" className="wonder-btn" disabled={loading || restarting} onClick={retry}>
                                    {loading ? 'Retrying…' : 'Retry'}
                                </button>
                                <button type="button" className="wonder-btn wonder-btn-ghost" disabled={restarting} onClick={() => void restartEngine()}>
                                    {restarting ? 'Restarting…' : 'Restart engine'}
                                </button>
                            </div>
                        </div>
                    )}
                    {textTree && layout && (
                        <div className="wonder-tree-overlay" aria-label="Graph text tree">
                            <ul>{renderTreeItem(layout.root)}</ul>
                        </div>
                    )}
                    <div className="wonder-legend">
                        <span>
                            {layoutMode === 'radial'
                                ? 'Drag a node to move it · drag background to pan · scroll to zoom · hover to highlight · double-click to open'
                                : 'Drag to pan · scroll to zoom · click to select · double-click to open'}
                        </span>
                        {layout && (
                            <span>
                                {layout.nodes.length} node{layout.nodes.length === 1 ? '' : 's'}
                                {view?.truncated ? ' · view truncated' : ''}
                            </span>
                        )}
                        {showCodeLinks && (
                            <span>
                                {codeGraph
                                    ? codeGraph.loading
                                        ? 'Loading code links…'
                                        : codeGraph.error
                                            ? `Code links unavailable: ${codeGraph.error}`
                                            : `${codeGraph.edges.length}${codeGraph.truncated ? '+' : ''} code link${codeGraph.edges.length === 1 ? '' : 's'}${codeGraph.stats ? ` · ${codeGraph.stats.analysedFiles} files analysed` : ''}`
                                    : 'Code links'}
                            </span>
                        )}
                    </div>
                </div>

                <aside className="wonder-side">
                    <div className="wonder-side-status">
                        <span className={`wonder-chip wonder-chip-${status ? fresh.tone : statusError ? 'bad' : 'warn'}`}>
                            {status ? `${fresh.glyph} ${fresh.text}` : loading ? 'Starting…' : statusError ? 'Unavailable' : 'Idle'}
                        </span>
                        {status && (
                            <span className="wonder-muted wonder-small">
                                gen {status.generation} · {status.nodes.toLocaleString()} nodes
                            </span>
                        )}
                        {statusError && (
                            <button type="button" className="wonder-btn wonder-btn-ghost" onClick={() => setStatusTick(tick => tick + 1)}>
                                Retry
                            </button>
                        )}
                    </div>
                    {statusError && <p className="wonder-error wonder-small">{statusError}</p>}
                    {engineState && engineState.state !== 'ready' && (
                        <p className="wonder-muted wonder-side-note">
                            {DAEMON_STATE_LABEL[engineState.state]}
                            {engineState.message ? ` — ${engineState.message}` : ''}
                            {engineState.restarts > 0 ? ` (restarts: ${engineState.restarts})` : ''}
                        </p>
                    )}

                    {!selectedNode ? (
                        <div>
                            <h2 className="wonder-side-title">No selection</h2>
                            <p className="wonder-muted">Select a node. Double-click a folder to focus it, or a file to open it in the editor.</p>
                        </div>
                    ) : (
                        <div>
                            <h2 className="wonder-side-title">{selectedNode.name}</h2>
                            <p className="mono wonder-break">{displayRel(selectedNode.relPath)}</p>
                            <table className="wonder-kv">
                                <tbody>
                                    <tr><th>Kind</th><td>{selectedNode.kind}</td></tr>
                                    {selectedNode.kind === 'file' && (
                                        <tr>
                                            <th>Size</th>
                                            <td>{fmtBytes(selectedNode.size)}</td>
                                        </tr>
                                    )}
                                    {selectedNode.modified ? (
                                        <tr>
                                            <th>Modified</th>
                                            <td>{fmtDateTime(selectedNode.modified)}</td>
                                        </tr>
                                    ) : null}
                                    {childCount != null ? (
                                        <tr>
                                            <th>Items</th>
                                            <td>{childCount}</td>
                                        </tr>
                                    ) : null}
                                </tbody>
                            </table>
                            {activeMeta?.loading && <p className="wonder-muted wonder-small">Reading index details…</p>}
                            {activeMeta?.error && <p className="wonder-error wonder-small">{activeMeta.error}</p>}
                            {activeMeta?.data && (
                                <p className="wonder-muted wonder-decision">
                                    Why it's in the map: <strong>{activeMeta.data.decision.layer}</strong> — {activeMeta.data.decision.detail}
                                </p>
                            )}
                            <div className="wonder-side-actions">
                                <button type="button" className="wonder-btn" onClick={() => activateNode(selectedNode)}>
                                    {selectedNode.kind === 'file' || selectedNode.kind === 'symlink' ? 'Open in editor' : 'Focus'}
                                </button>
                                <button type="button" className="wonder-btn wonder-btn-ghost" onClick={() => revealInExplorer(selectedNode.relPath)}>
                                    Reveal in Explorer
                                </button>
                                <button type="button" className="wonder-btn wonder-btn-ghost" onClick={() => copyPath(selectedNode.relPath)}>
                                    Copy path
                                </button>
                            </div>

                            {selectedNode.kind === 'file' && (
                                <div>
                                    <h3 className="wonder-side-subtitle">Preview</h3>
                                    <div className="wonder-side-actions">
                                        <button
                                            type="button"
                                            className="wonder-btn wonder-btn-ghost"
                                            disabled={!!activePreview?.loading}
                                            onClick={() => void requestPreview(selectedNode)}
                                        >
                                            {activePreview?.loading ? 'Loading preview…' : activePreview?.data ? 'Reload preview' : 'Load preview'}
                                        </button>
                                    </div>
                                    {activePreview?.error && <p className="wonder-error wonder-small">{activePreview.error}</p>}
                                    {activePreview?.data && (
                                        <div>
                                            <div className="wonder-preview">
                                                <pre>{activePreview.data.binary ? '(binary file)' : (activePreview.data.text ?? '')}</pre>
                                            </div>
                                            {activePreview.data.truncated && (
                                                <p className="wonder-muted wonder-small">Showing the first part of {fmtBytes(activePreview.data.size)}.</p>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}

                            {selectedNode.kind === 'file' && (
                                <div>
                                    <h3 className="wonder-side-subtitle">Code</h3>
                                    {semStatus && (
                                        <p
                                            className="wonder-muted wonder-small wonder-sem-status"
                                            data-sem-any-ready={semStatus.data?.anyReady ? 'true' : 'false'}
                                            data-sem-error={semStatus.error ?? ''}
                                            title={semStatus.data?.fallback ?? semStatus.error ?? ''}
                                        >
                                            Semantic:{' '}
                                            {(semStatus.data?.backends ?? []).map(b => (
                                                <span
                                                    key={b.language}
                                                    className="wonder-sem-backend"
                                                    data-sem-backend-lang={b.language}
                                                    data-sem-backend-state={b.state}
                                                    title={b.detail ?? b.command ?? b.state}
                                                >
                                                    {b.language} {b.state === 'ready' ? '●' : b.state === 'error' ? '✕' : '○'}
                                                </span>
                                            ))}
                                            {semStatus.error && !semStatus.data && (
                                                <span className="wonder-error wonder-small"> {semStatus.error}</span>
                                            )}
                                        </p>
                                    )}
                                    {activeCode?.loading && <p className="wonder-muted wonder-small">Analysing code…</p>}
                                    {activeCode?.error && <p className="wonder-error wonder-small">{activeCode.error}</p>}
                                    {activeCode?.data && (
                                        <div>
                                            {activeCode.data.imports.length === 0
                                                && activeCode.data.exports.length === 0
                                                && activeCode.data.symbols.length === 0
                                                && activeCode.data.dependents.length === 0 && (
                                                    <p className="wonder-muted wonder-small">No imports, exports or symbols detected.</p>
                                                )}
                                            {activeCode.data.imports.length > 0 && (
                                                <div>
                                                    <h4 className="wonder-code-group">Imports ({activeCode.data.imports.length})</h4>
                                                    <ul className="wonder-code-list">
                                                        {activeCode.data.imports.map((imp, index) => {
                                                            const resolved = imp.resolved;
                                                            return (
                                                                <li key={`${imp.spec}-${index}`}>
                                                                    {resolved ? (
                                                                        <button
                                                                            type="button"
                                                                            className="wonder-code-link"
                                                                            title={`Go to ${resolved}`}
                                                                            onClick={() => revealPath(resolved)}
                                                                        >
                                                                            {imp.spec}
                                                                        </button>
                                                                    ) : (
                                                                        <span
                                                                            className="wonder-muted"
                                                                            title={specHint(imp.kind, imp.spec) === 'external'
                                                                                ? 'External package — not resolved inside the workspace'
                                                                                : 'Local import that could not be resolved'}
                                                                        >
                                                                            {imp.spec}
                                                                        </span>
                                                                    )}
                                                                    <span className="wonder-code-meta">
                                                                        {imp.kind}
                                                                        {imp.names.length > 0 ? ` · ${imp.names.slice(0, 3).join(', ')}${imp.names.length > 3 ? '…' : ''}` : ''}
                                                                        {` · L${imp.line}`}
                                                                    </span>
                                                                </li>
                                                            );
                                                        })}
                                                    </ul>
                                                </div>
                                            )}
                                            {activeCode.data.dependents.length > 0 && (
                                                <div>
                                                    <h4 className="wonder-code-group">Used by ({activeCode.data.dependents.length})</h4>
                                                    <ul className="wonder-code-list">
                                                        {activeCode.data.dependents.map(dep => (
                                                            <li key={dep}>
                                                                <button
                                                                    type="button"
                                                                    className="wonder-code-link"
                                                                    title={`Go to ${dep}`}
                                                                    onClick={() => revealPath(dep)}
                                                                >
                                                                    {displayRel(dep)}
                                                                </button>
                                                            </li>
                                                        ))}
                                                    </ul>
                                                </div>
                                            )}
                                            {activeCode.data.exports.length > 0 && (
                                                <div>
                                                    <h4 className="wonder-code-group">Exports ({activeCode.data.exports.length})</h4>
                                                    <ul className="wonder-code-list">
                                                        {activeCode.data.exports.slice(0, 40).map((exp, index) => (
                                                            <li key={`${exp.name}-${index}`}>
                                                                <span className="mono">{exp.name}</span>
                                                                <span className="wonder-code-meta">
                                                                    {exp.kind}
                                                                    {exp.local && exp.local !== exp.name ? ` · local ${exp.local}` : ''}
                                                                    {` · L${exp.line}`}
                                                                </span>
                                                            </li>
                                                        ))}
                                                        {activeCode.data.exports.length > 40 && (
                                                            <li className="wonder-muted">…+{activeCode.data.exports.length - 40} more</li>
                                                        )}
                                                    </ul>
                                                </div>
                                            )}
                                            {activeCode.data.symbols.length > 0 && (
                                                <div>
                                                    <h4 className="wonder-code-group">Symbols — click to find usages</h4>
                                                    <ul className="wonder-code-list">
                                                        {activeCode.data.symbols.slice(0, 24).map((sym, index) => {
                                                            const uKey = `${selectedNode.relPath}::${sym.name}`;
                                                            const uState = usages[uKey];
                                                            const expanded = expandedSym === uKey;
                                                            const impactKey = `${uKey}::${impactDirection}::${impactDepth}`;
                                                            const iState = symbolImpact[impactKey];
                                                            const impactExpanded = expandedImpactSym === uKey;
                                                            return (
                                                                <li key={`${sym.name}-${index}`}>
                                                                    <button
                                                                        type="button"
                                                                        className="wonder-code-link wonder-code-sym-btn"
                                                                        title={`Find usages of ${sym.name}`}
                                                                        onClick={() => toggleSymbolUsages(sym.name)}
                                                                    >
                                                                        {expanded ? '▾' : '▸'} {sym.name}
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        className="wonder-code-link wonder-code-meta"
                                                                        title={`Analyze impact of ${sym.name}`}
                                                                        onClick={() => toggleSymbolImpact(sym.name)}
                                                                    >
                                                                        {impactExpanded ? '▾ impact' : 'impact'}
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        className="wonder-code-link wonder-code-meta"
                                                                        title={`Semantic queries for ${sym.name} (language server)`}
                                                                        data-sem-toggle={sym.name}
                                                                        onClick={() => setSemExpanded(semExpanded === uKey ? null : uKey)}
                                                                    >
                                                                        {semExpanded === uKey ? '▾ sem' : 'sem'}
                                                                    </button>
                                                                    <span className="wonder-code-meta">
                                                                        {sym.kind}{sym.exported ? ' · exported' : ''}{` · L${sym.line}`}
                                                                    </span>
                                                                    {expanded && (
                                                                        <div style={{ flexBasis: '100%' }}>
                                                                            <h4 className="wonder-code-group">Usages</h4>
                                                                            <ul className="wonder-code-usages">
                                                                                {uState?.loading && <li className="wonder-muted">Finding usages…</li>}
                                                                                {uState?.error && <li className="wonder-error">{uState.error}</li>}
                                                                                {uState?.data && uState.data.usages.length === 0 && (
                                                                                    <li className="wonder-muted">No usages found.</li>
                                                                                )}
                                                                                {uState?.data?.usages.slice(0, 40).map((usage: SymbolUsageDto, ui) => (
                                                                                    <li key={`${usage.file}:${usage.line}:${ui}`}>
                                                                                        <button
                                                                                            type="button"
                                                                                            className="wonder-code-link"
                                                                                            title={`${usage.via}${usage.estimated ? ' (estimated)' : ''} — open ${usage.file}:${usage.line}`}
                                                                                            onClick={() => openEditorAt(usage.file, usage.line)}
                                                                                        >
                                                                                            {displayRel(usage.file)}:{usage.line}
                                                                                        </button>
                                                                                        <span className="wonder-code-meta">
                                                                                            {usage.kind}{usage.estimated ? ' · ≈' : ''}
                                                                                        </span>
                                                                                    </li>
                                                                                ))}
                                                                                {uState?.data && uState.data.total > uState.data.usages.length && (
                                                                                    <li className="wonder-muted">
                                                                                        …{uState.data.total - uState.data.usages.length} more{uState.data.truncated ? ' (truncated)' : ''}
                                                                                    </li>
                                                                                )}
                                                                            </ul>
                                                                        </div>
                                                                    )}
                                                                    {impactExpanded && (
                                                                        <div style={{ flexBasis: '100%' }}>
                                                                            <h4 className="wonder-code-group">Symbol impact ({impactDirection})</h4>
                                                                            <ul className="wonder-code-usages">
                                                                                {iState?.loading && <li className="wonder-muted">Analyzing symbol impact…</li>}
                                                                                {iState?.error && <li className="wonder-error">{iState.error}</li>}
                                                                                {iState?.data && iState.data.items.length === 0 && (
                                                                                    <li className="wonder-muted">No affected symbols found.</li>
                                                                                )}
                                                                                {iState?.data?.items.map((item: SymbolImpactItemDto, ii) => (
                                                                                    <li key={`${item.file}:${item.line}:${ii}`}>
                                                                                        <button
                                                                                            type="button"
                                                                                            className="wonder-code-link"
                                                                                            title={`${item.via}${item.estimated ? ' (estimated)' : ''} — open ${item.file}:${item.line}`}
                                                                                            onClick={() => openEditorAt(item.file, item.line)}
                                                                                        >
                                                                                            {displayRel(item.file)}:{item.line}
                                                                                        </button>
                                                                                        <span className="wonder-code-meta">
                                                                                            {item.name}{item.affectedSymbol ? ` → affects ${item.affectedSymbol}` : ''} · depth {item.depth} · {item.via}{item.estimated ? ' · ≈' : ''}
                                                                                        </span>
                                                                                        {item.path.length > 0 && (
                                                                                            <span className="wonder-code-meta">
                                                                                                why: {item.path.join(' → ')}
                                                                                            </span>
                                                                                        )}
                                                                                    </li>
                                                                                ))}
                                                                                {iState?.data && iState.data.total > iState.data.items.length && (
                                                                                    <li className="wonder-muted">
                                                                                        …+{iState.data.total - iState.data.items.length} more{iState.data.truncated ? ' (truncated)' : ''}
                                                                                    </li>
                                                                                )}
                                                                            </ul>
                                                                        </div>
                                                                    )}
                                                                    {semExpanded === uKey && (
                                                                        <div style={{ flexBasis: '100%' }}>
                                                                            <h4 className="wonder-code-group">Semantic (language server)</h4>
                                                                            {renderSemanticPanel(selectedNode.relPath, sym.name, sym.line)}
                                                                        </div>
                                                                    )}
                                                                </li>
                                                            );
                                                        })}
                                                    </ul>
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    <h3 className="wonder-side-subtitle">Impact</h3>
                                    <div className="wonder-side-actions">
                                        <button
                                            type="button"
                                            className="wonder-btn wonder-btn-ghost"
                                            aria-pressed={impactDirection === 'dependents'}
                                            onClick={() => setImpactDirection('dependents')}
                                        >
                                            Dependents
                                        </button>
                                        <button
                                            type="button"
                                            className="wonder-btn wonder-btn-ghost"
                                            aria-pressed={impactDirection === 'dependencies'}
                                            onClick={() => setImpactDirection('dependencies')}
                                        >
                                            Dependencies
                                        </button>
                                        <select
                                            className="wonder-select"
                                            aria-label="Impact depth"
                                            title="Impact depth"
                                            value={impactDepth}
                                            onChange={event => setImpactDepth(Number(event.target.value))}
                                        >
                                            {IMPACT_DEPTH_OPTIONS.map(option => (
                                                <option key={option} value={option}>Depth {option}</option>
                                            ))}
                                        </select>
                                        <button
                                            type="button"
                                            className="wonder-btn"
                                            disabled={!!activeFileImpact?.loading}
                                            onClick={() => void requestFileImpact()}
                                        >
                                            {activeFileImpact?.loading ? 'Analyzing…' : 'Analyze impact'}
                                        </button>
                                    </div>
                                    {activeFileImpact?.error && <p className="wonder-error wonder-small">{activeFileImpact.error}</p>}
                                    {activeFileImpact?.data && (
                                        <ul className="wonder-code-usages">
                                            {activeFileImpact.data.items.length === 0 && (
                                                <li className="wonder-muted">No affected files found.</li>
                                            )}
                                            {activeFileImpact.data.items.map((item: FileImpactItemDto, ii) => (
                                                <li key={`${item.file}:${item.depth}:${ii}`}>
                                                    <button
                                                        type="button"
                                                        className="wonder-code-link"
                                                        title={`via ${item.viaKind} ${item.viaSpec} in ${item.edgeFile}:${item.viaLine} — open ${item.file}`}
                                                        onClick={() => openEditorAt(item.file)}
                                                    >
                                                        {displayRel(item.file)}
                                                    </button>
                                                    <span className="wonder-code-meta">
                                                        depth {item.depth} · via {item.viaKind} {item.viaSpec}
                                                    </span>
                                                    {item.path.length > 0 && (
                                                        <span className="wonder-code-meta">
                                                            why: {item.path.join(' → ')}
                                                        </span>
                                                    )}
                                                </li>
                                            ))}
                                            {activeFileImpact.data.total > activeFileImpact.data.items.length && (
                                                <li className="wonder-muted">
                                                    …+{activeFileImpact.data.total - activeFileImpact.data.items.length} more{activeFileImpact.data.truncated ? ' (truncated)' : ''}
                                                </li>
                                            )}
                                        </ul>
                                    )}
                                </div>
                            )}

                            {selectedNode.kind !== 'file' && selectedNode.kind !== 'directory' && selectedNode.kind !== 'workspace' && (
                                <p className="wonder-muted wonder-small">Symlink or virtual node — open it to inspect its target.</p>
                            )}
                        </div>
                    )}

                    {/* Software Intelligence Graph */}
                    <div className="wonder-section">
                        <h3 className="wonder-side-subtitle">Intelligence graph</h3>
                        {sigOverview?.root === root && sigOverview.data && (
                            <p className="wonder-muted wonder-small">
                                {sigOverview.data.stats.nodes.toLocaleString()} nodes · {sigOverview.data.stats.edges.toLocaleString()} edges
                                {' · '}{sigOverview.data.stats.files.toLocaleString()} files · {sigOverview.data.stats.symbols.toLocaleString()} symbols
                                {' · '}{sigOverview.data.stats.features} features · {sigOverview.data.stats.tests} tests
                                {sigOverview.data.stats.runtimeEdges > 0 ? ` · ${sigOverview.data.stats.runtimeEdges} runtime` : ''}
                                {sigOverview.data.stale ? ' · stale' : ''}
                            </p>
                        )}
                        {sigOverview?.root === root && sigOverview.error && (
                            <p className="wonder-error wonder-small">SIG: {sigOverview.error}</p>
                        )}
                        <div className="wonder-side-actions">
                            <input
                                type="text"
                                className="wonder-search"
                                style={{ flex: 1, minWidth: 0 }}
                                placeholder="SIG reference: path, path::symbol, feature:x…"
                                value={sigRef}
                                onChange={event => setSigRef(event.target.value)}
                                onKeyDown={event => {
                                    if (event.key === 'Enter') {
                                        void runSigView('context');
                                    }
                                }}
                                aria-label="SIG reference"
                            />
                        </div>
                        <input
                            type="text"
                            className="wonder-search"
                            style={{ width: '100%', marginTop: 4 }}
                            placeholder="Search SIG nodes…"
                            value={sigQuery}
                            onChange={event => setSigQuery(event.target.value)}
                            aria-label="Search intelligence graph"
                        />
                        {sigHits.length > 0 && (
                            <ul className="wonder-code-usages">
                                {sigHits.slice(0, 12).map(hit => (
                                    <li key={hit.id}>
                                        <button
                                            type="button"
                                            className="wonder-code-link"
                                            title={`${hit.kind} · ${hit.confidence} — query SIG`}
                                            onClick={() => {
                                                setSigRef(hit.relPath ?? hit.id);
                                                setSigQuery('');
                                                setSigHits([]);
                                            }}
                                        >
                                            {hit.relPath ? displayRel(hit.relPath) : hit.name}
                                        </button>
                                        <span className="wonder-code-meta">
                                            {hit.kind}{hit.isTest ? ' · test' : ''} · {hit.confidence}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <div className="wonder-side-actions">
                            {(Object.keys(SIG_VIEW_LABELS) as SigViewKind[]).map(kind => (
                                <button
                                    key={kind}
                                    type="button"
                                    className="wonder-btn wonder-btn-ghost wonder-btn-small"
                                    aria-pressed={sigPanel?.kind === kind}
                                    disabled={!sigRef.trim() || !!sigPanel?.loading}
                                    onClick={() => void runSigView(kind)}
                                >
                                    {SIG_VIEW_LABELS[kind]}
                                </button>
                            ))}
                        </div>
                        {renderSigResults()}
                    </div>

                    {/* Git intelligence */}
                    <div className="wonder-section">
                        <h3 className="wonder-side-subtitle">Git changes</h3>
                        {gitState.loading && !gitStatus && (
                            <p className="wonder-muted wonder-small">Checking Git…</p>
                        )}
                        {gitState.error && <p className="wonder-error wonder-small">{gitState.error}</p>}
                        {gitState.availability && !gitState.availability.available && (
                            <p className="wonder-muted wonder-small">
                                Git unavailable{gitState.availability.reason ? ` — ${gitState.availability.reason}` : '.'}
                            </p>
                        )}
                        {gitState.availability?.available && gitStatus && (
                            <div>
                                <p className="wonder-muted wonder-small">
                                    {gitStatus.branch ?? (gitStatus.detachedHead ? 'detached HEAD' : 'no branch')}
                                    {gitStatus.headCommit ? ` · ${gitStatus.headCommit.slice(0, 7)}` : ''}
                                    {' · '}
                                    {gitStatus.dirty
                                        ? `${gitStatus.changes.length} change${gitStatus.changes.length === 1 ? '' : 's'}`
                                        : 'working tree clean'}
                                    {gitStatus.stagedCount > 0 ? ` · ${gitStatus.stagedCount} staged` : ''}
                                    {gitStatus.untrackedCount > 0 ? ` · ${gitStatus.untrackedCount} untracked` : ''}
                                    {gitStatus.conflictedCount > 0 ? ` · ${gitStatus.conflictedCount} conflicted` : ''}
                                </p>
                                <div className="wonder-side-actions">
                                    <button
                                        type="button"
                                        className="wonder-btn wonder-btn-ghost"
                                        disabled={gitState.loading}
                                        onClick={() => setGitTick(tick => tick + 1)}
                                    >
                                        {gitState.loading ? 'Refreshing…' : 'Refresh Git'}
                                    </button>
                                </div>
                                {gitStatus.changes.length > 0 && (
                                    <ul className="wonder-code-list">
                                        {gitStatus.changes.slice(0, 40).map((change, ci) => {
                                            const rel = toWorkspaceRel(root, gitStatus.repoRoot, change.path);
                                            return (
                                                <li key={`${change.path}:${ci}`}>
                                                    <button
                                                        type="button"
                                                        className="wonder-code-link"
                                                        title={`Open ${joinRoot(gitStatus.repoRoot, change.path)}`}
                                                        onClick={() => openAbsolute(joinRoot(gitStatus.repoRoot, change.path))}
                                                    >
                                                        {rel !== null ? displayRel(rel) : change.path}
                                                    </button>
                                                    <span className="wonder-code-meta">
                                                        {change.changeType}
                                                        {change.staged ? ' · staged' : ''}
                                                        {change.unstaged ? ' · unstaged' : ''}
                                                        {change.untracked ? ' · untracked' : ''}
                                                        {change.conflicted ? ' · conflicted' : ''}
                                                    </span>
                                                </li>
                                            );
                                        })}
                                        {gitStatus.changes.length > 40 && (
                                            <li className="wonder-muted">…+{gitStatus.changes.length - 40} more</li>
                                        )}
                                    </ul>
                                )}
                                {changedSymbols && (
                                    <div>
                                        <h4 className="wonder-code-group">Changed symbols</h4>
                                        {changedSymbols.loading && <p className="wonder-muted wonder-small">Analyzing changed files…</p>}
                                        {changedSymbols.error && <p className="wonder-error wonder-small">{changedSymbols.error}</p>}
                                        {changedSymbols.data && changedSymbols.data.changedSymbols.length === 0 && (
                                            <p className="wonder-muted wonder-small">No changed source symbols.</p>
                                        )}
                                        {changedSymbols.data && changedSymbols.data.changedSymbols.length > 0 && (
                                            <ul className="wonder-code-list">
                                                {changedSymbols.data.changedSymbols.slice(0, 30).map((item: GitChangedSymbolDto, si) => {
                                                    const repoRoot = changedSymbols.data ? changedSymbols.data.repoRoot : root;
                                                    const wsRel = toWorkspaceRel(root, repoRoot, item.file);
                                                    return (
                                                        <li key={`${item.file}:${si}`}>
                                                            <button
                                                                type="button"
                                                                className="wonder-code-link"
                                                                title={`Open ${item.file}`}
                                                                onClick={() => openAbsolute(joinRoot(repoRoot, item.file))}
                                                            >
                                                                {displayRel(wsRel ?? item.file)}
                                                            </button>
                                                            <span className="wonder-code-meta">
                                                                {item.changeType}
                                                                {item.defined.length > 0 ? ` · defines ${item.defined.slice(0, 4).join(', ')}${item.defined.length > 4 ? '…' : ''}` : ''}
                                                                {item.exportsChanged ? ' · exports changed' : ''}
                                                            </span>
                                                            {item.referencedBy.length > 0 && (
                                                                <span className="wonder-code-meta">
                                                                    referenced by {item.referencedBy.slice(0, 3).map(ref => `${ref.symbol} (${ref.referencingFiles.length} file${ref.referencingFiles.length === 1 ? '' : 's'})`).join(', ')}
                                                                </span>
                                                            )}
                                                            {item.note && <span className="wonder-code-meta">{item.note}</span>}
                                                        </li>
                                                    );
                                                })}
                                            </ul>
                                        )}
                                    </div>
                                )}
                                {gitStatus.dirty && (
                                    <div>
                                        <h4 className="wonder-code-group">Change impact</h4>
                                        <div className="wonder-side-actions">
                                            <button
                                                type="button"
                                                className="wonder-btn wonder-btn-ghost"
                                                aria-pressed={gitImpactDirection === 'dependents'}
                                                onClick={() => { setGitImpactDirection('dependents'); setGitImpact(null); }}
                                            >
                                                Dependents
                                            </button>
                                            <button
                                                type="button"
                                                className="wonder-btn wonder-btn-ghost"
                                                aria-pressed={gitImpactDirection === 'dependencies'}
                                                onClick={() => { setGitImpactDirection('dependencies'); setGitImpact(null); }}
                                            >
                                                Dependencies
                                            </button>
                                            <select
                                                className="wonder-select"
                                                aria-label="Git impact depth"
                                                title="Git impact depth"
                                                value={gitImpactDepth}
                                                onChange={event => { setGitImpactDepth(Number(event.target.value)); setGitImpact(null); }}
                                            >
                                                {IMPACT_DEPTH_OPTIONS.map(option => (
                                                    <option key={option} value={option}>Depth {option}</option>
                                                ))}
                                            </select>
                                            <button
                                                type="button"
                                                className="wonder-btn"
                                                disabled={!!gitImpact?.loading}
                                                onClick={() => void requestGitImpact()}
                                            >
                                                {gitImpact?.loading ? 'Analyzing…' : 'Analyze change impact'}
                                            </button>
                                        </div>
                                        {gitImpact?.error && <p className="wonder-error wonder-small">{gitImpact.error}</p>}
                                        {gitImpact?.data && (
                                            <div>
                                                <p className="wonder-muted wonder-small">
                                                    {gitImpact.data.totalFiles} file{gitImpact.data.totalFiles === 1 ? '' : 's'}, {gitImpact.data.totalSymbols} symbol reference{gitImpact.data.totalSymbols === 1 ? '' : 's'}
                                                    {gitImpact.data.truncatedFiles ? ' (files truncated)' : ''}
                                                </p>
                                                {gitImpact.data.affectedFiles.length > 0 && (
                                                    <ul className="wonder-code-usages">
                                                        {gitImpact.data.affectedFiles.slice(0, 50).map((item, fi) => {
                                                            const repoRoot = gitImpact.data ? gitImpact.data.repoRoot : root;
                                                            const wsRel = toWorkspaceRel(root, repoRoot, item.file);
                                                            return (
                                                                <li key={`${item.file}:${item.depth}:${fi}`}>
                                                                    <button
                                                                        type="button"
                                                                        className="wonder-code-link"
                                                                        title={`${item.via}${item.viaSpec ? ` ${item.viaSpec}` : ''} — open ${item.file}`}
                                                                        onClick={() => openAbsolute(joinRoot(repoRoot, item.file), item.viaLine)}
                                                                    >
                                                                        {displayRel(wsRel ?? item.file)}
                                                                    </button>
                                                                    <span className="wonder-code-meta">
                                                                        depth {item.depth} · {item.changeType} · {item.via}{item.estimated ? ' · ≈' : ''}
                                                                    </span>
                                                                </li>
                                                            );
                                                        })}
                                                    </ul>
                                                )}
                                                {gitImpact.data.affectedSymbols.length > 0 && (
                                                    <ul className="wonder-code-usages">
                                                        {gitImpact.data.affectedSymbols.slice(0, 50).map((item, si) => {
                                                            const repoRoot = gitImpact.data ? gitImpact.data.repoRoot : root;
                                                            const wsRel = toWorkspaceRel(root, repoRoot, item.file);
                                                            return (
                                                                <li key={`${item.file}:${item.line}:${si}`}>
                                                                    <button
                                                                        type="button"
                                                                        className="wonder-code-link"
                                                                        title={`Open ${item.file}:${item.line}`}
                                                                        onClick={() => openAbsolute(joinRoot(repoRoot, item.file), item.line)}
                                                                    >
                                                                        {displayRel(wsRel ?? item.file)}{item.line > 0 ? `:${item.line}` : ''}
                                                                    </button>
                                                                    <span className="wonder-code-meta">
                                                                        {item.symbol}{item.affectedSymbol && item.affectedSymbol !== item.symbol ? ` → ${item.affectedSymbol}` : ''} · via {item.via}{item.estimated ? ' · ≈' : ''}
                                                                    </span>
                                                                </li>
                                                            );
                                                        })}
                                                    </ul>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </aside>
            </div>
            <div className="wonder-sr" aria-live="polite">{liveMessage}</div>
        </div>
    );
};
WonderGraphPanel.displayName = 'WonderGraphPanel';
