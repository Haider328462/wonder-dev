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
var WonderGraphWidget_1;
import * as React from '@theia/core/shared/react';
import { inject, injectable } from '@theia/core/shared/inversify';
import { codicon, ReactWidget } from '@theia/core/lib/browser';
import { CommandService, MessageService } from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { EditorManager } from '@theia/editor/lib/browser';
import { WorkspaceCommands, WorkspaceService } from '@theia/workspace/lib/browser';
import { FileNavigatorCommands } from '@theia/navigator/lib/browser/file-navigator-commands';
import { DAEMON_STATE_LABEL, freshnessDisplay, WonderError, WonderErrorCodes } from '../common/wonder-protocol.js';
import { WonderClientService } from './wonder-client-service.js';
import { buildLayout, dirForHit, displayRel, fmtBytes, fmtDateTime, ForceSimulation, hueFor, joinRoot, neighborsOf, nodeRadius, parentRel } from './wonder-graph-layout.js';
import { copyToClipboard, describeError, usePickedRoot, useWorkspaceRoots } from './wonder-ui-utils.js';
// measureText is surprisingly expensive at graph scale; labels repeat every
// frame, so cache widths keyed by the exact font + string being measured.
const labelWidthCache = new Map();
function cachedMeasureText(ctx, text) {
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
const SIG_VIEW_LABELS = {
    context: 'Context',
    dependencies: 'Dependencies',
    references: 'References',
    impact: 'Impact',
    tests: 'Tests',
    feature: 'Feature',
    evidence: 'Evidence'
};
const DEPTH_OPTIONS = [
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
function errorInfo(error) {
    if (error instanceof WonderError) {
        return { message: error.message, name: error.errorName, code: error.code };
    }
    return { message: describeError(error), name: 'ERROR', code: WonderErrorCodes.INTERNAL_ERROR };
}
function sameRoot(a, b) {
    const trim = (value) => value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
    return trim(a) === trim(b);
}
function specHint(kind, spec) {
    const local = kind === 'use' || kind === 'mod'
        ? spec.startsWith('crate::') || spec.startsWith('self::') || spec.startsWith('super::')
        : spec.startsWith('.');
    return local ? 'unresolved' : 'external';
}
function readCssVariable(styles, name, fallback) {
    const value = styles.getPropertyValue(name).trim();
    return value.length > 0 ? value : fallback;
}
function readCanvasTheme(themeService) {
    var _a;
    const styles = window.getComputedStyle(document.body || document.documentElement);
    const dark = ((_a = themeService.getCurrentTheme()) === null || _a === void 0 ? void 0 : _a.type) === 'dark';
    return {
        ink: readCssVariable(styles, '--theia-editor-foreground', dark ? '#e8ebf1' : '#15181e'),
        muted: readCssVariable(styles, '--theia-editor-foreground', dark ? '#a0a0a0' : '#666666'),
        edge: readCssVariable(styles, '--theia-editor-foreground', dark ? '#444444' : '#cccccc'),
        sel: readCssVariable(styles, '--theia-editor-selectionBackground', dark ? '#264f78' : '#007acc'),
        dir: readCssVariable(styles, '--theia-editor-foreground', dark ? '#888888' : '#444444')
    };
}
function computeFitTransform(layout, mode, width, height) {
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
function toWorkspaceRel(root, repoRoot, repoRelPath) {
    const trim = (value) => value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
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
function roundedRectPath(ctx, x, y, w, h, r) {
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
let WonderGraphWidget = WonderGraphWidget_1 = class WonderGraphWidget extends ReactWidget {
    constructor(client, workspaceService, themeService, editorManager, messageService, commandService) {
        super();
        this.client = client;
        this.workspaceService = workspaceService;
        this.themeService = themeService;
        this.editorManager = editorManager;
        this.messageService = messageService;
        this.commandService = commandService;
        this.controller = null;
        this.pendingReveal = null;
        this.id = WonderGraphWidget_1.ID;
        this.title.label = 'Wonder Graph';
        this.title.caption = 'Wonder project graph';
        this.title.iconClass = codicon('type-hierarchy');
        this.title.closable = true;
        this.addClass('wonder-graph-widget');
    }
    render() {
        return React.createElement(WonderGraphHost, { widget: this });
    }
    onAfterAttach(msg) {
        super.onAfterAttach(msg);
        this.update();
    }
    registerController(controller) {
        this.controller = controller;
        return () => {
            if (this.controller === controller) {
                this.controller = null;
            }
        };
    }
    takePendingReveal() {
        const pending = this.pendingReveal;
        this.pendingReveal = null;
        return pending;
    }
    fit() {
        var _a;
        (_a = this.controller) === null || _a === void 0 ? void 0 : _a.fit();
    }
    toggleLayout() {
        var _a;
        (_a = this.controller) === null || _a === void 0 ? void 0 : _a.toggleLayout();
    }
    toggleTextTree() {
        var _a;
        (_a = this.controller) === null || _a === void 0 ? void 0 : _a.toggleTextTree();
    }
    focusSearch() {
        var _a;
        (_a = this.controller) === null || _a === void 0 ? void 0 : _a.focusSearch();
    }
    revealPath(rel) {
        var _a;
        (_a = this.controller) === null || _a === void 0 ? void 0 : _a.revealPath(rel);
    }
    refresh() {
        var _a;
        (_a = this.controller) === null || _a === void 0 ? void 0 : _a.refresh();
    }
    revealInRoot(root, rel) {
        if (this.controller) {
            this.controller.revealInRoot(root, rel);
        }
        else {
            this.pendingReveal = { root, rel };
        }
    }
};
WonderGraphWidget.ID = 'wonder-graph';
WonderGraphWidget = WonderGraphWidget_1 = __decorate([
    injectable(),
    __param(0, inject(WonderClientService)),
    __param(1, inject(WorkspaceService)),
    __param(2, inject(ThemeService)),
    __param(3, inject(EditorManager)),
    __param(4, inject(MessageService)),
    __param(5, inject(CommandService))
], WonderGraphWidget);
export { WonderGraphWidget };
const WonderGraphHost = ({ widget }) => {
    const roots = useWorkspaceRoots(widget.workspaceService);
    const { root, pick } = usePickedRoot(roots);
    const panelApiRef = React.useRef(null);
    const [revealTarget, setRevealTarget] = React.useState(null);
    const applyReveal = React.useCallback(() => setRevealTarget(null), []);
    React.useEffect(() => {
        const controller = {
            fit: () => { var _a; return (_a = panelApiRef.current) === null || _a === void 0 ? void 0 : _a.fit(); },
            toggleLayout: () => { var _a; return (_a = panelApiRef.current) === null || _a === void 0 ? void 0 : _a.toggleLayout(); },
            toggleTextTree: () => { var _a; return (_a = panelApiRef.current) === null || _a === void 0 ? void 0 : _a.toggleTextTree(); },
            focusSearch: () => { var _a; return (_a = panelApiRef.current) === null || _a === void 0 ? void 0 : _a.focusSearch(); },
            revealPath: rel => { var _a; return (_a = panelApiRef.current) === null || _a === void 0 ? void 0 : _a.revealPath(rel); },
            refresh: () => { var _a; return (_a = panelApiRef.current) === null || _a === void 0 ? void 0 : _a.refresh(); },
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
        return React.createElement(WonderGraphEmpty, { widget: widget });
    }
    return (React.createElement(WonderGraphPanel, { key: root, widget: widget, root: root, roots: roots, onSelectRoot: pick, panelApiRef: panelApiRef, revealTarget: revealTarget, onRevealApplied: applyReveal }));
};
WonderGraphHost.displayName = 'WonderGraphHost';
const WonderGraphEmpty = ({ widget }) => (React.createElement("div", { className: "wonder-graph-root" },
    React.createElement("div", { className: "wonder-empty" },
        React.createElement("div", { className: "wonder-empty-logo", "aria-hidden": "true" }),
        React.createElement("h2", null, "Your project, as a living map"),
        React.createElement("p", null,
            "Open a folder to see its Wonder Graph. Use ",
            React.createElement("strong", null, "File \u2192 Open Folder\u2026"),
            " to get started."),
        React.createElement("button", { type: "button", className: "wonder-btn", onClick: () => { void widget.commandService.executeCommand(WorkspaceCommands.OPEN_FOLDER.id).catch(() => undefined); } }, "Open Folder\u2026"),
        React.createElement("p", { className: "wonder-muted" }, "The map is derived from files on disk, cached outside your repository, and never written into the project.")),
    React.createElement("div", { className: "wonder-sr", "aria-live": "polite" })));
WonderGraphEmpty.displayName = 'WonderGraphEmpty';
const WonderGraphPanel = ({ widget, root, roots, onSelectRoot, panelApiRef, revealTarget, onRevealApplied }) => {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r;
    const { client, themeService, editorManager, commandService, messageService } = widget;
    const [status, setStatus] = React.useState(undefined);
    const [statusError, setStatusError] = React.useState(null);
    const [statusTick, setStatusTick] = React.useState(0);
    const [engineState, setEngineState] = React.useState(null);
    const [view, setView] = React.useState(null);
    const [loading, setLoading] = React.useState(true);
    const [loadError, setLoadError] = React.useState(null);
    const [reloadTick, setReloadTick] = React.useState(0);
    const [restarting, setRestarting] = React.useState(false);
    const [focus, setFocus] = React.useState('');
    const [depth, setDepth] = React.useState(0);
    const [layoutMode, setLayoutMode] = React.useState('tree');
    const [hidden, setHidden] = React.useState(false);
    const [textTree, setTextTree] = React.useState(false);
    const [selectedId, setSelectedId] = React.useState(undefined);
    const [hoveredId, setHoveredId] = React.useState(null);
    const [hoveredEdge, setHoveredEdge] = React.useState(null);
    const [query, setQuery] = React.useState('');
    const [hits, setHits] = React.useState([]);
    const [hitsError, setHitsError] = React.useState(null);
    const [searching, setSearching] = React.useState(false);
    const [showHits, setShowHits] = React.useState(false);
    const [liveMessage, setLiveMessage] = React.useState('');
    const [size, setSize] = React.useState({ w: 0, h: 0 });
    const [dragging, setDragging] = React.useState(false);
    const [themeTick, setThemeTick] = React.useState(0);
    const [meta, setMeta] = React.useState(null);
    const [preview, setPreview] = React.useState(null);
    const [codeInfo, setCodeInfo] = React.useState(null);
    const [usages, setUsages] = React.useState({});
    const [expandedSym, setExpandedSym] = React.useState(null);
    const [expandedImpactSym, setExpandedImpactSym] = React.useState(null);
    const [impactDirection, setImpactDirection] = React.useState('dependents');
    const [impactDepth, setImpactDepth] = React.useState(2);
    const [fileImpact, setFileImpact] = React.useState(null);
    const [symbolImpact, setSymbolImpact] = React.useState({});
    const [showCodeLinks, setShowCodeLinks] = React.useState(false);
    const [codeGraph, setCodeGraph] = React.useState(null);
    const codeGraphRequestedRef = React.useRef(null);
    const [semStatus, setSemStatus] = React.useState(null);
    const [semStatusRetry, setSemStatusRetry] = React.useState(0);
    const [semQueries, setSemQueries] = React.useState({});
    const [semExpanded, setSemExpanded] = React.useState(null);
    const [gitState, setGitState] = React.useState({ loading: true });
    const [gitTick, setGitTick] = React.useState(0);
    const [changedSymbols, setChangedSymbols] = React.useState(null);
    const [gitImpactDirection, setGitImpactDirection] = React.useState('dependents');
    const [gitImpactDepth, setGitImpactDepth] = React.useState(2);
    const [gitImpact, setGitImpact] = React.useState(null);
    const [sigOverview, setSigOverview] = React.useState(null);
    const [sigRef, setSigRef] = React.useState('');
    const [sigPanel, setSigPanel] = React.useState(null);
    const [sigQuery, setSigQuery] = React.useState('');
    const [sigHits, setSigHits] = React.useState([]);
    const canonicalRootRef = React.useRef(null);
    const pendingSelectRef = React.useRef(null);
    const lastRevealNonceRef = React.useRef(null);
    const canvasRef = React.useRef(null);
    const stageRef = React.useRef(null);
    const tooltipRef = React.useRef(null);
    const searchInputRef = React.useRef(null);
    const viewRef = React.useRef({ k: 1, tx: 0, ty: 0 });
    const sizeRef = React.useRef(size);
    const hitsRef = React.useRef([]);
    const codeEdgeHitsRef = React.useRef([]);
    const drawRef = React.useRef(() => undefined);
    const dragRef = React.useRef(null);
    const simRef = React.useRef(null);
    const rafRef = React.useRef(null);
    const hoveredIdRef = React.useRef(null);
    const hoveredEdgeRef = React.useRef(null);
    const fitKeyRef = React.useRef('');
    sizeRef.current = size;
    hoveredIdRef.current = hoveredId;
    hoveredEdgeRef.current = hoveredEdge;
    const layout = React.useMemo(() => (view ? buildLayout(view, layoutMode) : null), [view, layoutMode]);
    // Radial view: attach an interactive force simulation to the settled layout so
    // nodes can be dragged (Obsidian-style) and the rest of the graph relaxes around them.
    React.useEffect(() => {
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        if (layout && layoutMode === 'radial') {
            simRef.current = new ForceSimulation(layout, 0);
        }
        else {
            simRef.current = null;
        }
        setHoveredId(null);
        setHoveredEdge(null);
        if (tooltipRef.current) {
            tooltipRef.current.style.display = 'none';
        }
    }, [layout, layoutMode]);
    React.useEffect(() => () => {
        var _a;
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        (_a = simRef.current) === null || _a === void 0 ? void 0 : _a.stop();
    }, []);
    const selectedNode = layout && selectedId ? (_a = layout.byId.get(selectedId)) !== null && _a !== void 0 ? _a : null : null;
    const hoveredNode = layout && hoveredId ? (_b = layout.byId.get(hoveredId)) !== null && _b !== void 0 ? _b : null : null;
    const hoveredCodeEdge = hoveredEdge && codeGraph
        ? (_c = codeGraph.edges.find(edge => edge.from === hoveredEdge.from && edge.to === hoveredEdge.to)) !== null && _c !== void 0 ? _c : null
        : null;
    const selectedRel = selectedNode === null || selectedNode === void 0 ? void 0 : selectedNode.relPath;
    const selectedFileRel = selectedNode && selectedNode.kind === 'file' ? selectedNode.relPath : null;
    const activeMeta = meta && meta.id === selectedId ? meta : null;
    const activePreview = preview && preview.id === selectedId ? preview : null;
    const activeCode = codeInfo && codeInfo.id === selectedId ? codeInfo : null;
    const activeFileImpact = fileImpact && fileImpact.id === selectedId && fileImpact.direction === impactDirection && fileImpact.depth === impactDepth ? fileImpact : null;
    const childCount = (_e = (_d = activeMeta === null || activeMeta === void 0 ? void 0 : activeMeta.data) === null || _d === void 0 ? void 0 : _d.childCount) !== null && _e !== void 0 ? _e : (selectedId && view ? view.childCounts[selectedId] : undefined);
    const gitStatus = gitState.status;
    const gitChangeKey = React.useMemo(() => gitStatus ? gitStatus.changes.map(c => `${c.path}:${c.changeType}:${c.staged ? 's' : ''}${c.unstaged ? 'u' : ''}${c.untracked ? 't' : ''}`).join('|') : '', [gitStatus]);
    const changedFileRels = React.useMemo(() => {
        const rels = new Set();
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
        let reloadTimer;
        const scheduleReload = () => {
            if (reloadTimer !== undefined) {
                window.clearTimeout(reloadTimer);
            }
            reloadTimer = window.setTimeout(() => {
                reloadTimer = undefined;
                setReloadTick(tick => tick + 1);
            }, RELOAD_DEBOUNCE_MS);
        };
        const expectedRoot = () => { var _a; return (_a = canonicalRootRef.current) !== null && _a !== void 0 ? _a : root; };
        const refreshStatus = () => {
            void client.getStatus(root).then(value => {
                if (value.root) {
                    canonicalRootRef.current = value.root;
                }
                setStatus(value);
                setStatusError(null);
            }).catch(() => undefined);
        };
        const disposers = [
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
        setSigRef(selectedFileRel !== null && selectedFileRel !== void 0 ? selectedFileRel : '');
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
        let timer;
        void client.semanticStatus(root).then(data => {
            if (!cancelled) {
                setSemStatus({ root, data });
            }
        }).catch(error => {
            if (!cancelled) {
                const message = error instanceof Error ? error.message : String(error);
                setSemStatus(prev => ({
                    root,
                    data: (prev === null || prev === void 0 ? void 0 : prev.root) === root ? prev.data : undefined,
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
    }, [client, root, statusTick, engineState === null || engineState === void 0 ? void 0 : engineState.state, semStatusRetry]);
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
        const update = () => {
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
        const onWheel = (event) => {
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
        var _a, _b, _c, _d, _e, _f;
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
        const dark = ((_a = themeService.getCurrentTheme()) === null || _a === void 0 ? void 0 : _a.type) === 'dark';
        const camera = viewRef.current;
        const radial = layoutMode === 'radial';
        // Obsidian-style focus: hovering a node highlights it and its direct
        // neighbours and dims everything else. Hovering a code link highlights
        // that link and its two endpoint files.
        const hoverNode = hoveredId ? (_b = layout.byId.get(hoveredId)) !== null && _b !== void 0 ? _b : null : null;
        const focusSet = hoverNode ? new Set([hoverNode, ...Array.from(neighborsOf(hoverNode))]) : null;
        const edgeFocus = hoveredEdge;
        const hasFocus = !!hoverNode || !!edgeFocus;
        const edgeEndpointIds = edgeFocus ? new Set([edgeFocus.from, edgeFocus.to]) : null;
        const edgeHighlighted = (a, b) => {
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
        let viewBounds = null;
        if (radial) {
            const margin = 140 / Math.max(camera.k, 0.01);
            viewBounds = {
                x0: (-w / 2 - camera.tx) / camera.k - margin,
                x1: (w / 2 - camera.tx) / camera.k + margin,
                y0: (-h / 2 - camera.ty) / camera.k - margin,
                y1: (h / 2 - camera.ty) / camera.k + margin
            };
        }
        const inView = (x, y) => !viewBounds || (x >= viewBounds.x0 && x <= viewBounds.x1 && y >= viewBounds.y0 && y <= viewBounds.y1);
        const edgeInView = (ax, ay, bx, by) => !viewBounds || inView(ax, ay) || inView(bx, by);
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
            }
            else {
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
        const edgeHits = [];
        if (showCodeLinks && codeGraph && codeGraph.edges.length > 0) {
            const byRel = new Map();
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
                }
                else {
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
                }
                else {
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
        const hits = [];
        if (radial) {
            const radialLabels = [];
            for (const node of layout.nodes) {
                if (viewBounds && !inView(node.x, node.y)) {
                    continue;
                }
                const changed = node.kind === 'file' && changedFileRels.has(node.relPath);
                const selected = node.id === selectedId;
                const hovered = node.id === hoveredId;
                const focused = !hasFocus || ((_c = focusSet === null || focusSet === void 0 ? void 0 : focusSet.has(node)) !== null && _c !== void 0 ? _c : false) || ((_d = edgeEndpointIds === null || edgeEndpointIds === void 0 ? void 0 : edgeEndpointIds.has(node.id)) !== null && _d !== void 0 ? _d : false);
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
                }
                else if (node.kind === 'file') {
                    ctx.fillStyle = `hsl(${hueFor(node.ext)}, 65%, ${dark ? 56 : 45}%)`;
                }
                else if (node.kind === 'workspace') {
                    ctx.fillStyle = '#6366f1';
                }
                else {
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
        }
        else {
            ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
            ctx.textBaseline = 'middle';
            for (const node of layout.nodes) {
                const changed = node.kind === 'file' && changedFileRels.has(node.relPath);
                const selected = node.id === selectedId;
                const hovered = node.id === hoveredId;
                const focused = !hasFocus || ((_e = focusSet === null || focusSet === void 0 ? void 0 : focusSet.has(node)) !== null && _e !== void 0 ? _e : false) || ((_f = edgeEndpointIds === null || edgeEndpointIds === void 0 ? void 0 : edgeEndpointIds.has(node.id)) !== null && _f !== void 0 ? _f : false);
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
                }
                else if (node.kind === 'workspace') {
                    ctx.fillStyle = 'rgba(99, 102, 241, 0.20)';
                }
                else {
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
    const openAbsolute = React.useCallback((absPath, line) => {
        const uri = URI.fromFilePath(absPath);
        const options = line && line > 0
            ? {
                selection: { start: { line: line - 1, character: 0 }, end: { line: line - 1, character: 0 } },
                revealOption: 'center'
            }
            : undefined;
        void editorManager.open(uri, options).catch(error => {
            const message = `Could not open ${absPath}: ${describeError(error)}`;
            setLiveMessage(message);
            void messageService.error(message);
        });
    }, [editorManager, messageService]);
    const openEditorAt = React.useCallback((rel, line) => {
        openAbsolute(joinRoot(root, rel), line);
    }, [openAbsolute, root]);
    const activateNode = React.useCallback((node) => {
        if (node.kind === 'file' || node.kind === 'symlink') {
            openEditorAt(node.relPath);
        }
        else {
            setFocus(node.relPath);
            setSelectedId(node.id);
        }
    }, [openEditorAt]);
    const revealInExplorer = (rel) => {
        void commandService.executeCommand(FileNavigatorCommands.REVEAL_IN_NAVIGATOR.id, URI.fromFilePath(joinRoot(root, rel))).catch(() => undefined);
    };
    const copyPath = (rel) => {
        const abs = joinRoot(root, rel);
        void copyToClipboard(abs).then(ok => {
            setLiveMessage(ok ? `Copied ${abs}` : 'Could not copy the path to the clipboard.');
        });
    };
    const restartEngine = async () => {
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
        }
        catch (error) {
            setLoadError(errorInfo(error));
        }
        finally {
            setRestarting(false);
        }
    };
    const retry = () => {
        setLoadError(null);
        setReloadTick(tick => tick + 1);
    };
    const pickHit = (hit) => {
        var _a;
        const dir = dirForHit(hit);
        setQuery('');
        setHits([]);
        setHitsError(null);
        setSearching(false);
        setShowHits(false);
        pendingSelectRef.current = { id: hit.id, rel: hit.rel };
        if (dir === focus) {
            const existing = layout ? ((_a = layout.byId.get(hit.id)) !== null && _a !== void 0 ? _a : layout.nodes.find(node => node.relPath === hit.rel)) : undefined;
            if (existing) {
                pendingSelectRef.current = null;
                setSelectedId(existing.id);
            }
            else {
                setReloadTick(tick => tick + 1);
            }
        }
        else {
            setFocus(dir);
        }
    };
    const requestPreview = async (node) => {
        const id = node.id;
        setPreview({ id, loading: true });
        try {
            const data = await client.filePreview(root, node.relPath);
            setPreview(current => (current && current.id === id ? { id, loading: false, data } : current));
        }
        catch (error) {
            setPreview(current => (current && current.id === id ? { id, loading: false, error: describeError(error) } : current));
        }
    };
    const toggleSymbolUsages = (symName) => {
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
        setUsages(prev => (Object.assign(Object.assign({}, prev), { [key]: { id: key, loading: true } })));
        void client.codeUsages(root, rel, symName).then(data => {
            setUsages(prev => (Object.assign(Object.assign({}, prev), { [key]: { id: key, loading: false, data } })));
        }).catch(error => {
            setUsages(prev => (Object.assign(Object.assign({}, prev), { [key]: { id: key, loading: false, error: describeError(error) } })));
        });
    };
    const SEM_KINDS = [
        { kind: 'definition', label: 'def', title: 'Go to definition (language server)' },
        { kind: 'references', label: 'refs', title: 'Find references (language server)' },
        { kind: 'calls', label: 'calls', title: 'Incoming calls (language server)' },
        { kind: 'hover', label: 'type', title: 'Type / hover information (language server)' }
    ];
    const runSemanticQuery = (symName, symLine, kind) => {
        if (!selectedNode || selectedNode.kind !== 'file') {
            return;
        }
        const rel = selectedNode.relPath;
        const key = `${rel}::${symName}::${kind}`;
        setSemQueries(prev => (Object.assign(Object.assign({}, prev), { [key]: { key, kind, loading: true } })));
        void client.semanticQuery(root, kind, rel, symLine, symName).then(data => {
            setSemQueries(prev => (Object.assign(Object.assign({}, prev), { [key]: { key, kind, loading: false, data } })));
            if (data.status === 'resolved') {
                setLiveMessage(`Semantic ${kind} for ${symName}: ${data.targets.length} target(s) via ${data.backend}`);
            }
            // Backend state may have changed (cold start, crash, restart).
            void client.semanticStatus(root).then(s => setSemStatus({ root, data: s })).catch(() => undefined);
        }).catch(error => {
            setSemQueries(prev => (Object.assign(Object.assign({}, prev), { [key]: { key, kind, loading: false, error: describeError(error) } })));
        });
    };
    const renderSemanticPanel = (rel, symName, symLine) => {
        const uKey = `${rel}::${symName}`;
        return (React.createElement("div", { className: "wonder-sem-panel", "data-sem-symbol": symName },
            React.createElement("div", { className: "wonder-side-actions" }, SEM_KINDS.map(({ kind, label, title }) => {
                const q = semQueries[`${uKey}::${kind}`];
                return (React.createElement("button", { key: kind, type: "button", className: "wonder-btn wonder-btn-ghost wonder-btn-small", title: title, "data-sem-query": kind, disabled: !!(q === null || q === void 0 ? void 0 : q.loading), onClick: () => runSemanticQuery(symName, symLine, kind) }, (q === null || q === void 0 ? void 0 : q.loading) ? '…' : label));
            })),
            SEM_KINDS.map(({ kind }) => {
                var _a, _b, _c, _d, _e;
                const q = semQueries[`${uKey}::${kind}`];
                if (!q) {
                    return null;
                }
                const status = q.error ? 'error' : q.loading ? 'loading' : (_b = (_a = q.data) === null || _a === void 0 ? void 0 : _a.status) !== null && _b !== void 0 ? _b : 'unknown';
                return (React.createElement("div", { key: kind, className: "wonder-sem-result", "data-sem-kind": kind, "data-sem-status": status, "data-sem-backend": (_d = (_c = q.data) === null || _c === void 0 ? void 0 : _c.backend) !== null && _d !== void 0 ? _d : '' },
                    React.createElement("p", { className: "wonder-code-meta" },
                        kind,
                        q.data ? ` · ${q.data.backend} · ${q.data.status}${q.data.confidence === 'estimated' ? ' · ≈estimated' : ''}${q.data.truncated ? ' · truncated' : ''}` : ''),
                    q.loading && React.createElement("p", { className: "wonder-muted wonder-small" }, "Querying language server\u2026"),
                    q.error && React.createElement("p", { className: "wonder-error wonder-small" }, q.error),
                    ((_e = q.data) === null || _e === void 0 ? void 0 : _e.detail) && (React.createElement("pre", { className: "wonder-sem-detail" }, q.data.detail.replace(/```\w*\n?/g, '').trim())),
                    q.data && q.data.status === 'unresolved' && (React.createElement("p", { className: "wonder-muted wonder-small" }, "No semantic target found.")),
                    q.data && q.data.targets.length > 0 && (React.createElement("ul", { className: "wonder-code-usages" },
                        q.data.targets.slice(0, 30).map((t, ti) => (React.createElement("li", { key: `${t.path}:${t.line}:${ti}` },
                            React.createElement("button", { type: "button", className: "wonder-code-link", title: `${t.backend} — open ${t.path}:${t.line}`, onClick: () => openEditorAt(t.path, t.line) },
                                displayRel(t.path),
                                ":",
                                t.line),
                            t.name ? React.createElement("span", { className: "wonder-code-meta" },
                                " ",
                                t.name) : null))),
                        q.data.targets.length > 30 && (React.createElement("li", { className: "wonder-muted" },
                            "\u2026+",
                            q.data.targets.length - 30,
                            " more",
                            q.data.truncated ? ' (truncated)' : ''))))));
            })));
    };
    const toggleSymbolImpact = (symName) => {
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
        setSymbolImpact(prev => (Object.assign(Object.assign({}, prev), { [cacheKey]: { id: cacheKey, loading: true } })));
        void client.codeSymbolImpact(root, rel, symName, direction, depthValue, IMPACT_LIMIT).then(data => {
            setSymbolImpact(prev => (Object.assign(Object.assign({}, prev), { [cacheKey]: { id: cacheKey, loading: false, data } })));
            setLiveMessage(`Symbol impact (${direction}) for ${symName}: ${data.items.length} of ${data.total}${data.truncated ? ' (truncated)' : ''}`);
        }).catch(error => {
            setSymbolImpact(prev => (Object.assign(Object.assign({}, prev), { [cacheKey]: { id: cacheKey, loading: false, error: describeError(error) } })));
        });
    };
    const requestFileImpact = async () => {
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
        }
        catch (error) {
            setFileImpact(prev => (prev && prev.id === id && prev.direction === direction && prev.depth === depthValue
                ? { id, direction, depth: depthValue, loading: false, error: describeError(error) }
                : prev));
        }
    };
    const requestGitImpact = async () => {
        setGitImpact({ loading: true });
        try {
            const data = await client.gitChangeImpact(root, gitImpactDirection, gitImpactDepth, IMPACT_LIMIT, true);
            setGitImpact({ loading: false, data });
        }
        catch (error) {
            setGitImpact({ loading: false, error: describeError(error) });
        }
    };
    // ------------------------------------------------------------------
    // Software Intelligence Graph (SIG)
    // ------------------------------------------------------------------
    const runSigView = async (kind, reference) => {
        const ref = (reference !== null && reference !== void 0 ? reference : sigRef).trim();
        if (!ref) {
            return;
        }
        setSigRef(ref);
        setSigPanel({ kind, reference: ref, loading: true });
        try {
            let data;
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
        }
        catch (error) {
            setSigPanel(prev => (prev && prev.reference === ref ? { kind, reference: ref, loading: false, error: describeError(error) } : prev));
        }
    };
    const sigRefForNode = (nodeId, relPath) => relPath !== null && relPath !== void 0 ? relPath : nodeId;
    const renderSigEdge = (edge, index) => (React.createElement("li", { key: `${edge.from}->${edge.to}:${edge.kind}:${index}`, className: "wonder-code-list" },
        React.createElement("span", { className: "wonder-code-meta mono" },
            edge.from,
            " \u2014",
            edge.kind,
            "\u2192 ",
            edge.to),
        React.createElement("span", { className: "wonder-code-meta" },
            edge.confidence,
            " \u00B7 ",
            edge.layer,
            edge.via ? ` · ${edge.via}` : '',
            edge.observedCount > 0 ? ` · ×${edge.observedCount}` : ''),
        edge.evidence.length > 0 && (React.createElement("span", { className: "wonder-code-meta", title: edge.evidence.map(e => `${e.source}: ${e.detail}`).join('\n') },
            "evidence: ",
            edge.evidence[0].source,
            edge.evidence.length > 1 ? ` +${edge.evidence.length - 1}` : ''))));
    const renderSigNodeLine = (item, suffix) => {
        var _a, _b, _c;
        const ref = (_b = (_a = item.nodeId) !== null && _a !== void 0 ? _a : item.relPath) !== null && _b !== void 0 ? _b : item.name;
        return (React.createElement("li", { key: ref },
            React.createElement("button", { type: "button", className: "wonder-code-link", title: `Query SIG for ${ref}`, onClick: () => { var _a; return void runSigView((_a = sigPanel === null || sigPanel === void 0 ? void 0 : sigPanel.kind) !== null && _a !== void 0 ? _a : 'context', sigRefForNode(ref, item.relPath)); } }, item.relPath ? displayRel(item.relPath) : item.name),
            React.createElement("span", { className: "wonder-code-meta" }, (_c = item.kind) !== null && _c !== void 0 ? _c : '',
                item.isTest ? ' · test' : '',
                item.depth !== undefined ? ` · depth ${item.depth}` : '',
                item.score !== undefined ? ` · ${(item.score * 100).toFixed(0)}%` : '',
                item.confidence ? ` · ${item.confidence}` : '', suffix !== null && suffix !== void 0 ? suffix : '')));
    };
    const renderSigResults = () => {
        const panel = sigPanel;
        if (!panel) {
            return null;
        }
        const data = panel.data;
        return (React.createElement("div", null,
            React.createElement("p", { className: "wonder-code-meta" },
                SIG_VIEW_LABELS[panel.kind],
                " \u00B7 ",
                React.createElement("span", { className: "mono" }, panel.reference),
                data ? ` · rev ${'revision' in data ? data.revision : '?'}` : ''),
            panel.loading && React.createElement("p", { className: "wonder-muted wonder-small" }, "Querying intelligence graph\u2026"),
            panel.error && React.createElement("p", { className: "wonder-error wonder-small" }, panel.error),
            data && 'limitations' in data && data.limitations.length > 0 && (React.createElement("p", { className: "wonder-muted wonder-small", title: data.limitations.join('\n') },
                "limitations: ",
                data.limitations[0],
                data.limitations.length > 1 ? ` +${data.limitations.length - 1}` : '')),
            data && panel.kind === 'context' || data && panel.kind === 'feature' ? (React.createElement("div", null,
                'nodes' in data && (React.createElement("ul", { className: "wonder-code-usages" },
                    data.nodes.slice(0, 40).map(n => renderSigNodeLine({ nodeId: n.id, name: n.name, relPath: n.relPath, kind: n.kind, confidence: n.confidence })),
                    data.nodes.length > 40 && React.createElement("li", { className: "wonder-muted" },
                        "\u2026+",
                        data.nodes.length - 40,
                        " more",
                        data.truncated ? ' (truncated)' : ''))),
                'edges' in data && data.edges.length > 0 && (React.createElement("ul", { className: "wonder-code-list" }, data.edges.slice(0, 60).map(renderSigEdge))))) : null,
            data && (panel.kind === 'dependencies' || panel.kind === 'references' || panel.kind === 'tests') && 'items' in data ? (React.createElement("ul", { className: "wonder-code-usages" },
                data.items.length === 0 && React.createElement("li", { className: "wonder-muted" }, "Nothing found."),
                data.items.slice(0, 60).map(item => renderSigNodeLine({ nodeId: item.nodeId, name: item.name, relPath: item.relPath, kind: item.kind, depth: item.depth, score: item.score })),
                data.total > data.items.length && (React.createElement("li", { className: "wonder-muted" },
                    "\u2026+",
                    data.total - data.items.length,
                    " more",
                    data.truncated ? ' (truncated)' : '')))) : null,
            data && panel.kind === 'impact' && 'items' in data && 'risk' in data ? (React.createElement("div", null,
                React.createElement("p", { className: "wonder-code-meta" },
                    "risk ",
                    data.risk.level,
                    " (",
                    (data.risk.score * 100).toFixed(0),
                    "%) \u00B7 ",
                    data.affectedFiles.length,
                    " files \u00B7 ",
                    data.affectedSymbols.length,
                    " symbols",
                    data.relatedTests.length > 0 ? ` · ${data.relatedTests.length} related tests` : '',
                    data.untestedFiles.length > 0 ? ` · ${data.untestedFiles.length} untested` : ''),
                data.risk.factors.length > 0 && (React.createElement("p", { className: "wonder-muted wonder-small" },
                    "factors: ",
                    data.risk.factors.join(', '))),
                React.createElement("ul", { className: "wonder-code-usages" },
                    data.items.slice(0, 60).map(item => renderSigNodeLine({ nodeId: item.nodeId, name: item.name, relPath: item.relPath, kind: item.kind, depth: item.depth, score: item.score, isTest: item.isTest })),
                    data.total > data.items.length && (React.createElement("li", { className: "wonder-muted" },
                        "\u2026+",
                        data.total - data.items.length,
                        " more",
                        data.truncated ? ' (truncated)' : ''))))) : null,
            data && panel.kind === 'evidence' && 'edges' in data ? (React.createElement("div", null,
                'node' in data && data.node && (React.createElement("p", { className: "wonder-code-meta" },
                    data.node.kind,
                    " \u00B7 ",
                    data.node.confidence,
                    " \u00B7 ",
                    data.node.provenance)),
                React.createElement("ul", { className: "wonder-code-list" },
                    data.edges.slice(0, 60).map(renderSigEdge),
                    data.edges.length === 0 && React.createElement("li", { className: "wonder-muted" }, "No edges reference this node.")))) : null));
    };
    const fit = React.useCallback(() => {
        if (!layout) {
            return;
        }
        viewRef.current = computeFitTransform(layout, layoutMode, size.w, size.h);
        drawRef.current();
    }, [layout, layoutMode, size.w, size.h]);
    const toggleLayout = React.useCallback(() => {
        setLayoutMode(prev => prev === 'tree' ? 'radial' : 'tree');
    }, []);
    const toggleTextTree = React.useCallback(() => {
        setTextTree(prev => !prev);
    }, []);
    const focusSearch = React.useCallback(() => {
        const input = searchInputRef.current;
        if (input) {
            input.focus();
            input.select();
        }
    }, []);
    const revealPath = React.useCallback((rel) => {
        const dir = parentRel(rel);
        pendingSelectRef.current = { rel };
        if (dir === focus) {
            const existing = layout ? layout.nodes.find(node => node.relPath === rel) : undefined;
            if (existing) {
                pendingSelectRef.current = null;
                setSelectedId(existing.id);
            }
            else {
                setReloadTick(tick => tick + 1);
            }
        }
        else {
            setFocus(dir);
        }
    }, [focus, layout]);
    const refresh = React.useCallback(() => {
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
            }
            else {
                setReloadTick(tick => tick + 1);
            }
        }
        else {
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
        setGitState(prev => (Object.assign(Object.assign({}, prev), { loading: true })));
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
            }
            catch (error) {
                if (!cancelled) {
                    setGitState(prev => (Object.assign(Object.assign({}, prev), { loading: false, error: describeError(error) })));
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
    const kickSimulation = React.useCallback((alpha) => {
        const sim = simRef.current;
        if (!sim) {
            return;
        }
        sim.reheat(alpha);
        if (rafRef.current !== null) {
            return;
        }
        const step = () => {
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
    const worldAt = (clientX, clientY) => {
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
    const hitAt = (clientX, clientY) => {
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
            }
            else if (wx >= hit.x && wx <= hit.x + hit.w && wy >= hit.y && wy <= hit.y + hit.h) {
                return hit.node;
            }
        }
        return null;
    };
    const edgeAt = (clientX, clientY) => {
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
    const positionTooltip = (clientX, clientY) => {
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
    const hideTooltip = () => {
        if (tooltipRef.current) {
            delete tooltipRef.current.dataset.visible;
        }
    };
    const updateHover = (nodeId, edge) => {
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
    const clearHover = () => {
        updateHover(null, null);
        hideTooltip();
        if (canvasRef.current) {
            canvasRef.current.style.cursor = '';
        }
    };
    const handlePointerDown = (event) => {
        if (event.button !== 0) {
            return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        const node = hitAt(event.clientX, event.clientY);
        const world = worldAt(event.clientX, event.clientY);
        let dragNode;
        let offsetX;
        let offsetY;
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
    const handlePointerMove = (event) => {
        var _a;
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
                }
                else {
                    viewRef.current = Object.assign(Object.assign({}, viewRef.current), { tx: drag.startTx + dx, ty: drag.startTy + dy });
                    drawRef.current();
                }
            }
            return;
        }
        const node = hitAt(event.clientX, event.clientY);
        const edge = node ? null : edgeAt(event.clientX, event.clientY);
        updateHover((_a = node === null || node === void 0 ? void 0 : node.id) !== null && _a !== void 0 ? _a : null, edge ? { from: edge.from.id, to: edge.to.id } : null);
        if (node || edge) {
            event.currentTarget.style.cursor = 'pointer';
            positionTooltip(event.clientX, event.clientY);
        }
        else {
            event.currentTarget.style.cursor = '';
            hideTooltip();
        }
    };
    const handlePointerUp = (event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
        catch (_a) {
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
            }
            else {
                const edge = edgeAt(event.clientX, event.clientY);
                if (edge) {
                    setSelectedId(edge.to.id);
                }
            }
        }
    };
    const handlePointerCancel = (event) => {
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
    const handleDoubleClick = (event) => {
        const node = hitAt(event.clientX, event.clientY);
        if (node) {
            activateNode(node);
        }
    };
    // ------------------------------------------------------------------
    // Rendering helpers
    // ------------------------------------------------------------------
    const renderTreeItem = (node) => (React.createElement("li", { key: node.id },
        React.createElement("button", { type: "button", className: "wonder-tree-node", "aria-current": node.id === selectedId ? 'true' : undefined, title: displayRel(node.relPath), onClick: () => setSelectedId(node.id), onDoubleClick: () => activateNode(node) }, (node.kind === 'directory' || node.kind === 'workspace' ? '▸ ' : '· ') + node.name),
        node.kids.length > 0 && React.createElement("ul", null, node.kids.map(renderTreeItem))));
    const fresh = freshnessDisplay(status === null || status === void 0 ? void 0 : status.freshness);
    const projectName = (_f = root.split('/').filter(Boolean).pop()) !== null && _f !== void 0 ? _f : root;
    const crumb = focus ? displayRel(focus) : '/';
    return (React.createElement("div", { className: "wonder-graph-root" },
        React.createElement("div", { className: "wonder-bar" },
            roots.length > 1 ? (React.createElement("select", { className: "wonder-select wonder-root-picker", value: root, "aria-label": "Workspace folder", title: root, onChange: event => onSelectRoot(event.target.value) }, roots.map(candidate => {
                var _a;
                return (React.createElement("option", { key: candidate, value: candidate }, (_a = candidate.split('/').filter(Boolean).pop()) !== null && _a !== void 0 ? _a : candidate));
            }))) : (React.createElement("span", { className: "wonder-muted wonder-small mono", title: root }, projectName)),
            React.createElement("span", { className: "wonder-crumb", title: focus || '/' }, crumb),
            React.createElement("div", { style: { position: 'relative', display: 'inline-flex' } },
                React.createElement("input", { ref: searchInputRef, type: "text", className: "wonder-search", placeholder: "Search files\u2026", "aria-label": "Search the graph", value: query, onChange: event => setQuery(event.target.value), onFocus: () => { if (query.trim().length > 0) {
                        setShowHits(true);
                    } }, onKeyDown: event => { if (event.key === 'Escape') {
                        setShowHits(false);
                    } } }),
                showHits && query.trim().length > 0 && (React.createElement("div", { className: "wonder-hits", style: { top: '100%', left: 0, marginTop: 2 } }, hitsError ? (React.createElement("div", { className: "wonder-error wonder-pad wonder-small" }, hitsError)) : searching && hits.length === 0 ? (React.createElement("div", { className: "wonder-muted wonder-pad wonder-small" }, "Searching\u2026")) : hits.length === 0 ? (React.createElement("div", { className: "wonder-muted wonder-pad wonder-small" }, "No matches")) : (hits.map(hit => (React.createElement("button", { key: hit.id, type: "button", onClick: () => pickHit(hit), title: displayRel(hit.rel) }, displayRel(hit.rel)))))))),
            React.createElement("select", { className: "wonder-select", "aria-label": "Depth", title: "Graph depth", value: depth, onChange: event => setDepth(Number(event.target.value)) }, DEPTH_OPTIONS.map(option => (React.createElement("option", { key: option.value, value: option.value }, option.label)))),
            React.createElement("select", { className: "wonder-select", "aria-label": "Layout", title: "Graph layout", value: layoutMode, onChange: event => setLayoutMode(event.target.value) },
                React.createElement("option", { value: "tree" }, "Tree"),
                React.createElement("option", { value: "radial" }, "Radial")),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", "aria-pressed": textTree, title: "Toggle the accessible text tree", onClick: () => setTextTree(prev => !prev) }, "Text tree"),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", "aria-pressed": showCodeLinks, title: "Show code dependency links", onClick: () => setShowCodeLinks(prev => !prev) }, "Code links"),
            React.createElement("label", { className: "wonder-check", title: "Show hidden files" },
                React.createElement("input", { type: "checkbox", checked: hidden, onChange: event => setHidden(event.target.checked) }),
                "Hidden"),
            focus && (React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", title: "Focus the parent folder", onClick: () => setFocus(parentRel(focus)) }, "Up")),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", title: "Fit graph to view", onClick: fit }, "Fit"),
            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", title: "Reload graph", onClick: refresh }, "Reload")),
        React.createElement("div", { className: "wonder-atlas" },
            React.createElement("div", { className: "wonder-stage", ref: stageRef },
                React.createElement("canvas", { ref: canvasRef, className: `wonder-canvas${dragging ? ' wonder-drag' : ''}`, tabIndex: 0, "aria-label": "Wonder Graph canvas", onPointerDown: handlePointerDown, onPointerMove: handlePointerMove, onPointerUp: handlePointerUp, onPointerCancel: handlePointerCancel, onPointerLeave: clearHover, onDoubleClick: handleDoubleClick }),
                React.createElement("div", { ref: tooltipRef, className: "wonder-tooltip", role: "tooltip" }, hoveredNode ? (React.createElement(React.Fragment, null,
                    React.createElement("strong", { className: "wonder-tooltip-title" }, hoveredNode.name || '/'),
                    React.createElement("span", { className: "wonder-tooltip-path mono" }, displayRel(hoveredNode.relPath)),
                    React.createElement("span", { className: "wonder-tooltip-meta" },
                        hoveredNode.kind,
                        " \u00B7 ",
                        hoveredNode.kids.length + (hoveredNode.parentNode ? 1 : 0),
                        " connection",
                        hoveredNode.kids.length + (hoveredNode.parentNode ? 1 : 0) === 1 ? '' : 's',
                        hoveredNode.kind === 'file' && hoveredNode.size != null ? ` · ${fmtBytes(hoveredNode.size)}` : ''),
                    React.createElement("span", { className: "wonder-tooltip-hint" },
                        "Click to select \u00B7 double-click to ",
                        hoveredNode.kind === 'file' || hoveredNode.kind === 'symlink' ? 'open' : 'focus'))) : hoveredCodeEdge ? (React.createElement(React.Fragment, null,
                    React.createElement("strong", { className: "wonder-tooltip-title" }, "Code dependency"),
                    React.createElement("span", { className: "wonder-tooltip-path mono" },
                        displayRel(hoveredCodeEdge.from),
                        " \u2192 ",
                        displayRel(hoveredCodeEdge.to)),
                    React.createElement("span", { className: "wonder-tooltip-hint" },
                        "Click to select ",
                        displayRel(hoveredCodeEdge.to)))) : null),
                loading && !view && !loadError && (React.createElement("div", { className: "wonder-stage-message" },
                    React.createElement("div", { className: "wonder-spinner", "aria-hidden": "true" }),
                    React.createElement("h3", null, "Loading graph\u2026"),
                    React.createElement("p", { className: "wonder-muted" },
                        "Reading the project map for ",
                        projectName,
                        "."))),
                loadError && (React.createElement("div", { className: "wonder-stage-message" },
                    React.createElement("h3", null, "Could not load the graph"),
                    React.createElement("p", { className: "wonder-error" }, loadError.message),
                    React.createElement("p", { className: "wonder-muted wonder-small" },
                        loadError.name,
                        " (",
                        loadError.code,
                        ")"),
                    React.createElement("div", { className: "wonder-side-actions" },
                        React.createElement("button", { type: "button", className: "wonder-btn", disabled: loading || restarting, onClick: retry }, loading ? 'Retrying…' : 'Retry'),
                        React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", disabled: restarting, onClick: () => void restartEngine() }, restarting ? 'Restarting…' : 'Restart engine')))),
                textTree && layout && (React.createElement("div", { className: "wonder-tree-overlay", "aria-label": "Graph text tree" },
                    React.createElement("ul", null, renderTreeItem(layout.root)))),
                React.createElement("div", { className: "wonder-legend" },
                    React.createElement("span", null, layoutMode === 'radial'
                        ? 'Drag a node to move it · drag background to pan · scroll to zoom · hover to highlight · double-click to open'
                        : 'Drag to pan · scroll to zoom · click to select · double-click to open'),
                    layout && (React.createElement("span", null,
                        layout.nodes.length,
                        " node",
                        layout.nodes.length === 1 ? '' : 's',
                        (view === null || view === void 0 ? void 0 : view.truncated) ? ' · view truncated' : '')),
                    showCodeLinks && (React.createElement("span", null, codeGraph
                        ? codeGraph.loading
                            ? 'Loading code links…'
                            : codeGraph.error
                                ? `Code links unavailable: ${codeGraph.error}`
                                : `${codeGraph.edges.length}${codeGraph.truncated ? '+' : ''} code link${codeGraph.edges.length === 1 ? '' : 's'}${codeGraph.stats ? ` · ${codeGraph.stats.analysedFiles} files analysed` : ''}`
                        : 'Code links')))),
            React.createElement("aside", { className: "wonder-side" },
                React.createElement("div", { className: "wonder-side-status" },
                    React.createElement("span", { className: `wonder-chip wonder-chip-${status ? fresh.tone : statusError ? 'bad' : 'warn'}` }, status ? `${fresh.glyph} ${fresh.text}` : loading ? 'Starting…' : statusError ? 'Unavailable' : 'Idle'),
                    status && (React.createElement("span", { className: "wonder-muted wonder-small" },
                        "gen ",
                        status.generation,
                        " \u00B7 ",
                        status.nodes.toLocaleString(),
                        " nodes")),
                    statusError && (React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", onClick: () => setStatusTick(tick => tick + 1) }, "Retry"))),
                statusError && React.createElement("p", { className: "wonder-error wonder-small" }, statusError),
                engineState && engineState.state !== 'ready' && (React.createElement("p", { className: "wonder-muted wonder-side-note" },
                    DAEMON_STATE_LABEL[engineState.state],
                    engineState.message ? ` — ${engineState.message}` : '',
                    engineState.restarts > 0 ? ` (restarts: ${engineState.restarts})` : '')),
                !selectedNode ? (React.createElement("div", null,
                    React.createElement("h2", { className: "wonder-side-title" }, "No selection"),
                    React.createElement("p", { className: "wonder-muted" }, "Select a node. Double-click a folder to focus it, or a file to open it in the editor."))) : (React.createElement("div", null,
                    React.createElement("h2", { className: "wonder-side-title" }, selectedNode.name),
                    React.createElement("p", { className: "mono wonder-break" }, displayRel(selectedNode.relPath)),
                    React.createElement("table", { className: "wonder-kv" },
                        React.createElement("tbody", null,
                            React.createElement("tr", null,
                                React.createElement("th", null, "Kind"),
                                React.createElement("td", null, selectedNode.kind)),
                            selectedNode.kind === 'file' && (React.createElement("tr", null,
                                React.createElement("th", null, "Size"),
                                React.createElement("td", null, fmtBytes(selectedNode.size)))),
                            selectedNode.modified ? (React.createElement("tr", null,
                                React.createElement("th", null, "Modified"),
                                React.createElement("td", null, fmtDateTime(selectedNode.modified)))) : null,
                            childCount != null ? (React.createElement("tr", null,
                                React.createElement("th", null, "Items"),
                                React.createElement("td", null, childCount))) : null)),
                    (activeMeta === null || activeMeta === void 0 ? void 0 : activeMeta.loading) && React.createElement("p", { className: "wonder-muted wonder-small" }, "Reading index details\u2026"),
                    (activeMeta === null || activeMeta === void 0 ? void 0 : activeMeta.error) && React.createElement("p", { className: "wonder-error wonder-small" }, activeMeta.error),
                    (activeMeta === null || activeMeta === void 0 ? void 0 : activeMeta.data) && (React.createElement("p", { className: "wonder-muted wonder-decision" },
                        "Why it's in the map: ",
                        React.createElement("strong", null, activeMeta.data.decision.layer),
                        " \u2014 ",
                        activeMeta.data.decision.detail)),
                    React.createElement("div", { className: "wonder-side-actions" },
                        React.createElement("button", { type: "button", className: "wonder-btn", onClick: () => activateNode(selectedNode) }, selectedNode.kind === 'file' || selectedNode.kind === 'symlink' ? 'Open in editor' : 'Focus'),
                        React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", onClick: () => revealInExplorer(selectedNode.relPath) }, "Reveal in Explorer"),
                        React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", onClick: () => copyPath(selectedNode.relPath) }, "Copy path")),
                    selectedNode.kind === 'file' && (React.createElement("div", null,
                        React.createElement("h3", { className: "wonder-side-subtitle" }, "Preview"),
                        React.createElement("div", { className: "wonder-side-actions" },
                            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", disabled: !!(activePreview === null || activePreview === void 0 ? void 0 : activePreview.loading), onClick: () => void requestPreview(selectedNode) }, (activePreview === null || activePreview === void 0 ? void 0 : activePreview.loading) ? 'Loading preview…' : (activePreview === null || activePreview === void 0 ? void 0 : activePreview.data) ? 'Reload preview' : 'Load preview')),
                        (activePreview === null || activePreview === void 0 ? void 0 : activePreview.error) && React.createElement("p", { className: "wonder-error wonder-small" }, activePreview.error),
                        (activePreview === null || activePreview === void 0 ? void 0 : activePreview.data) && (React.createElement("div", null,
                            React.createElement("div", { className: "wonder-preview" },
                                React.createElement("pre", null, activePreview.data.binary ? '(binary file)' : ((_g = activePreview.data.text) !== null && _g !== void 0 ? _g : ''))),
                            activePreview.data.truncated && (React.createElement("p", { className: "wonder-muted wonder-small" },
                                "Showing the first part of ",
                                fmtBytes(activePreview.data.size),
                                ".")))))),
                    selectedNode.kind === 'file' && (React.createElement("div", null,
                        React.createElement("h3", { className: "wonder-side-subtitle" }, "Code"),
                        semStatus && (React.createElement("p", { className: "wonder-muted wonder-small wonder-sem-status", "data-sem-any-ready": ((_h = semStatus.data) === null || _h === void 0 ? void 0 : _h.anyReady) ? 'true' : 'false', "data-sem-error": (_j = semStatus.error) !== null && _j !== void 0 ? _j : '', title: (_m = (_l = (_k = semStatus.data) === null || _k === void 0 ? void 0 : _k.fallback) !== null && _l !== void 0 ? _l : semStatus.error) !== null && _m !== void 0 ? _m : '' },
                            "Semantic:",
                            ' ',
                            ((_p = (_o = semStatus.data) === null || _o === void 0 ? void 0 : _o.backends) !== null && _p !== void 0 ? _p : []).map(b => {
                                var _a, _b;
                                return (React.createElement("span", { key: b.language, className: "wonder-sem-backend", "data-sem-backend-lang": b.language, "data-sem-backend-state": b.state, title: (_b = (_a = b.detail) !== null && _a !== void 0 ? _a : b.command) !== null && _b !== void 0 ? _b : b.state },
                                    b.language,
                                    " ",
                                    b.state === 'ready' ? '●' : b.state === 'error' ? '✕' : '○'));
                            }),
                            semStatus.error && !semStatus.data && (React.createElement("span", { className: "wonder-error wonder-small" },
                                " ",
                                semStatus.error)))),
                        (activeCode === null || activeCode === void 0 ? void 0 : activeCode.loading) && React.createElement("p", { className: "wonder-muted wonder-small" }, "Analysing code\u2026"),
                        (activeCode === null || activeCode === void 0 ? void 0 : activeCode.error) && React.createElement("p", { className: "wonder-error wonder-small" }, activeCode.error),
                        (activeCode === null || activeCode === void 0 ? void 0 : activeCode.data) && (React.createElement("div", null,
                            activeCode.data.imports.length === 0
                                && activeCode.data.exports.length === 0
                                && activeCode.data.symbols.length === 0
                                && activeCode.data.dependents.length === 0 && (React.createElement("p", { className: "wonder-muted wonder-small" }, "No imports, exports or symbols detected.")),
                            activeCode.data.imports.length > 0 && (React.createElement("div", null,
                                React.createElement("h4", { className: "wonder-code-group" },
                                    "Imports (",
                                    activeCode.data.imports.length,
                                    ")"),
                                React.createElement("ul", { className: "wonder-code-list" }, activeCode.data.imports.map((imp, index) => {
                                    const resolved = imp.resolved;
                                    return (React.createElement("li", { key: `${imp.spec}-${index}` },
                                        resolved ? (React.createElement("button", { type: "button", className: "wonder-code-link", title: `Go to ${resolved}`, onClick: () => revealPath(resolved) }, imp.spec)) : (React.createElement("span", { className: "wonder-muted", title: specHint(imp.kind, imp.spec) === 'external'
                                                ? 'External package — not resolved inside the workspace'
                                                : 'Local import that could not be resolved' }, imp.spec)),
                                        React.createElement("span", { className: "wonder-code-meta" },
                                            imp.kind,
                                            imp.names.length > 0 ? ` · ${imp.names.slice(0, 3).join(', ')}${imp.names.length > 3 ? '…' : ''}` : '',
                                            ` · L${imp.line}`)));
                                })))),
                            activeCode.data.dependents.length > 0 && (React.createElement("div", null,
                                React.createElement("h4", { className: "wonder-code-group" },
                                    "Used by (",
                                    activeCode.data.dependents.length,
                                    ")"),
                                React.createElement("ul", { className: "wonder-code-list" }, activeCode.data.dependents.map(dep => (React.createElement("li", { key: dep },
                                    React.createElement("button", { type: "button", className: "wonder-code-link", title: `Go to ${dep}`, onClick: () => revealPath(dep) }, displayRel(dep)))))))),
                            activeCode.data.exports.length > 0 && (React.createElement("div", null,
                                React.createElement("h4", { className: "wonder-code-group" },
                                    "Exports (",
                                    activeCode.data.exports.length,
                                    ")"),
                                React.createElement("ul", { className: "wonder-code-list" },
                                    activeCode.data.exports.slice(0, 40).map((exp, index) => (React.createElement("li", { key: `${exp.name}-${index}` },
                                        React.createElement("span", { className: "mono" }, exp.name),
                                        React.createElement("span", { className: "wonder-code-meta" },
                                            exp.kind,
                                            exp.local && exp.local !== exp.name ? ` · local ${exp.local}` : '',
                                            ` · L${exp.line}`)))),
                                    activeCode.data.exports.length > 40 && (React.createElement("li", { className: "wonder-muted" },
                                        "\u2026+",
                                        activeCode.data.exports.length - 40,
                                        " more"))))),
                            activeCode.data.symbols.length > 0 && (React.createElement("div", null,
                                React.createElement("h4", { className: "wonder-code-group" }, "Symbols \u2014 click to find usages"),
                                React.createElement("ul", { className: "wonder-code-list" }, activeCode.data.symbols.slice(0, 24).map((sym, index) => {
                                    var _a, _b;
                                    const uKey = `${selectedNode.relPath}::${sym.name}`;
                                    const uState = usages[uKey];
                                    const expanded = expandedSym === uKey;
                                    const impactKey = `${uKey}::${impactDirection}::${impactDepth}`;
                                    const iState = symbolImpact[impactKey];
                                    const impactExpanded = expandedImpactSym === uKey;
                                    return (React.createElement("li", { key: `${sym.name}-${index}` },
                                        React.createElement("button", { type: "button", className: "wonder-code-link wonder-code-sym-btn", title: `Find usages of ${sym.name}`, onClick: () => toggleSymbolUsages(sym.name) },
                                            expanded ? '▾' : '▸',
                                            " ",
                                            sym.name),
                                        React.createElement("button", { type: "button", className: "wonder-code-link wonder-code-meta", title: `Analyze impact of ${sym.name}`, onClick: () => toggleSymbolImpact(sym.name) }, impactExpanded ? '▾ impact' : 'impact'),
                                        React.createElement("button", { type: "button", className: "wonder-code-link wonder-code-meta", title: `Semantic queries for ${sym.name} (language server)`, "data-sem-toggle": sym.name, onClick: () => setSemExpanded(semExpanded === uKey ? null : uKey) }, semExpanded === uKey ? '▾ sem' : 'sem'),
                                        React.createElement("span", { className: "wonder-code-meta" },
                                            sym.kind,
                                            sym.exported ? ' · exported' : '',
                                            ` · L${sym.line}`),
                                        expanded && (React.createElement("div", { style: { flexBasis: '100%' } },
                                            React.createElement("h4", { className: "wonder-code-group" }, "Usages"),
                                            React.createElement("ul", { className: "wonder-code-usages" },
                                                (uState === null || uState === void 0 ? void 0 : uState.loading) && React.createElement("li", { className: "wonder-muted" }, "Finding usages\u2026"),
                                                (uState === null || uState === void 0 ? void 0 : uState.error) && React.createElement("li", { className: "wonder-error" }, uState.error),
                                                (uState === null || uState === void 0 ? void 0 : uState.data) && uState.data.usages.length === 0 && (React.createElement("li", { className: "wonder-muted" }, "No usages found.")), (_a = uState === null || uState === void 0 ? void 0 : uState.data) === null || _a === void 0 ? void 0 :
                                                _a.usages.slice(0, 40).map((usage, ui) => (React.createElement("li", { key: `${usage.file}:${usage.line}:${ui}` },
                                                    React.createElement("button", { type: "button", className: "wonder-code-link", title: `${usage.via}${usage.estimated ? ' (estimated)' : ''} — open ${usage.file}:${usage.line}`, onClick: () => openEditorAt(usage.file, usage.line) },
                                                        displayRel(usage.file),
                                                        ":",
                                                        usage.line),
                                                    React.createElement("span", { className: "wonder-code-meta" },
                                                        usage.kind,
                                                        usage.estimated ? ' · ≈' : '')))),
                                                (uState === null || uState === void 0 ? void 0 : uState.data) && uState.data.total > uState.data.usages.length && (React.createElement("li", { className: "wonder-muted" },
                                                    "\u2026",
                                                    uState.data.total - uState.data.usages.length,
                                                    " more",
                                                    uState.data.truncated ? ' (truncated)' : ''))))),
                                        impactExpanded && (React.createElement("div", { style: { flexBasis: '100%' } },
                                            React.createElement("h4", { className: "wonder-code-group" },
                                                "Symbol impact (",
                                                impactDirection,
                                                ")"),
                                            React.createElement("ul", { className: "wonder-code-usages" },
                                                (iState === null || iState === void 0 ? void 0 : iState.loading) && React.createElement("li", { className: "wonder-muted" }, "Analyzing symbol impact\u2026"),
                                                (iState === null || iState === void 0 ? void 0 : iState.error) && React.createElement("li", { className: "wonder-error" }, iState.error),
                                                (iState === null || iState === void 0 ? void 0 : iState.data) && iState.data.items.length === 0 && (React.createElement("li", { className: "wonder-muted" }, "No affected symbols found.")), (_b = iState === null || iState === void 0 ? void 0 : iState.data) === null || _b === void 0 ? void 0 :
                                                _b.items.map((item, ii) => (React.createElement("li", { key: `${item.file}:${item.line}:${ii}` },
                                                    React.createElement("button", { type: "button", className: "wonder-code-link", title: `${item.via}${item.estimated ? ' (estimated)' : ''} — open ${item.file}:${item.line}`, onClick: () => openEditorAt(item.file, item.line) },
                                                        displayRel(item.file),
                                                        ":",
                                                        item.line),
                                                    React.createElement("span", { className: "wonder-code-meta" },
                                                        item.name,
                                                        item.affectedSymbol ? ` → affects ${item.affectedSymbol}` : '',
                                                        " \u00B7 depth ",
                                                        item.depth,
                                                        " \u00B7 ",
                                                        item.via,
                                                        item.estimated ? ' · ≈' : ''),
                                                    item.path.length > 0 && (React.createElement("span", { className: "wonder-code-meta" },
                                                        "why: ",
                                                        item.path.join(' → ')))))),
                                                (iState === null || iState === void 0 ? void 0 : iState.data) && iState.data.total > iState.data.items.length && (React.createElement("li", { className: "wonder-muted" },
                                                    "\u2026+",
                                                    iState.data.total - iState.data.items.length,
                                                    " more",
                                                    iState.data.truncated ? ' (truncated)' : ''))))),
                                        semExpanded === uKey && (React.createElement("div", { style: { flexBasis: '100%' } },
                                            React.createElement("h4", { className: "wonder-code-group" }, "Semantic (language server)"),
                                            renderSemanticPanel(selectedNode.relPath, sym.name, sym.line)))));
                                })))))),
                        React.createElement("h3", { className: "wonder-side-subtitle" }, "Impact"),
                        React.createElement("div", { className: "wonder-side-actions" },
                            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", "aria-pressed": impactDirection === 'dependents', onClick: () => setImpactDirection('dependents') }, "Dependents"),
                            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", "aria-pressed": impactDirection === 'dependencies', onClick: () => setImpactDirection('dependencies') }, "Dependencies"),
                            React.createElement("select", { className: "wonder-select", "aria-label": "Impact depth", title: "Impact depth", value: impactDepth, onChange: event => setImpactDepth(Number(event.target.value)) }, IMPACT_DEPTH_OPTIONS.map(option => (React.createElement("option", { key: option, value: option },
                                "Depth ",
                                option)))),
                            React.createElement("button", { type: "button", className: "wonder-btn", disabled: !!(activeFileImpact === null || activeFileImpact === void 0 ? void 0 : activeFileImpact.loading), onClick: () => void requestFileImpact() }, (activeFileImpact === null || activeFileImpact === void 0 ? void 0 : activeFileImpact.loading) ? 'Analyzing…' : 'Analyze impact')),
                        (activeFileImpact === null || activeFileImpact === void 0 ? void 0 : activeFileImpact.error) && React.createElement("p", { className: "wonder-error wonder-small" }, activeFileImpact.error),
                        (activeFileImpact === null || activeFileImpact === void 0 ? void 0 : activeFileImpact.data) && (React.createElement("ul", { className: "wonder-code-usages" },
                            activeFileImpact.data.items.length === 0 && (React.createElement("li", { className: "wonder-muted" }, "No affected files found.")),
                            activeFileImpact.data.items.map((item, ii) => (React.createElement("li", { key: `${item.file}:${item.depth}:${ii}` },
                                React.createElement("button", { type: "button", className: "wonder-code-link", title: `via ${item.viaKind} ${item.viaSpec} in ${item.edgeFile}:${item.viaLine} — open ${item.file}`, onClick: () => openEditorAt(item.file) }, displayRel(item.file)),
                                React.createElement("span", { className: "wonder-code-meta" },
                                    "depth ",
                                    item.depth,
                                    " \u00B7 via ",
                                    item.viaKind,
                                    " ",
                                    item.viaSpec),
                                item.path.length > 0 && (React.createElement("span", { className: "wonder-code-meta" },
                                    "why: ",
                                    item.path.join(' → ')))))),
                            activeFileImpact.data.total > activeFileImpact.data.items.length && (React.createElement("li", { className: "wonder-muted" },
                                "\u2026+",
                                activeFileImpact.data.total - activeFileImpact.data.items.length,
                                " more",
                                activeFileImpact.data.truncated ? ' (truncated)' : '')))))),
                    selectedNode.kind !== 'file' && selectedNode.kind !== 'directory' && selectedNode.kind !== 'workspace' && (React.createElement("p", { className: "wonder-muted wonder-small" }, "Symlink or virtual node \u2014 open it to inspect its target.")))),
                React.createElement("div", { className: "wonder-section" },
                    React.createElement("h3", { className: "wonder-side-subtitle" }, "Intelligence graph"),
                    (sigOverview === null || sigOverview === void 0 ? void 0 : sigOverview.root) === root && sigOverview.data && (React.createElement("p", { className: "wonder-muted wonder-small" },
                        sigOverview.data.stats.nodes.toLocaleString(),
                        " nodes \u00B7 ",
                        sigOverview.data.stats.edges.toLocaleString(),
                        " edges",
                        ' · ',
                        sigOverview.data.stats.files.toLocaleString(),
                        " files \u00B7 ",
                        sigOverview.data.stats.symbols.toLocaleString(),
                        " symbols",
                        ' · ',
                        sigOverview.data.stats.features,
                        " features \u00B7 ",
                        sigOverview.data.stats.tests,
                        " tests",
                        sigOverview.data.stats.runtimeEdges > 0 ? ` · ${sigOverview.data.stats.runtimeEdges} runtime` : '',
                        sigOverview.data.stale ? ' · stale' : '')),
                    (sigOverview === null || sigOverview === void 0 ? void 0 : sigOverview.root) === root && sigOverview.error && (React.createElement("p", { className: "wonder-error wonder-small" },
                        "SIG: ",
                        sigOverview.error)),
                    React.createElement("div", { className: "wonder-side-actions" },
                        React.createElement("input", { type: "text", className: "wonder-search", style: { flex: 1, minWidth: 0 }, placeholder: "SIG reference: path, path::symbol, feature:x\u2026", value: sigRef, onChange: event => setSigRef(event.target.value), onKeyDown: event => {
                                if (event.key === 'Enter') {
                                    void runSigView('context');
                                }
                            }, "aria-label": "SIG reference" })),
                    React.createElement("input", { type: "text", className: "wonder-search", style: { width: '100%', marginTop: 4 }, placeholder: "Search SIG nodes\u2026", value: sigQuery, onChange: event => setSigQuery(event.target.value), "aria-label": "Search intelligence graph" }),
                    sigHits.length > 0 && (React.createElement("ul", { className: "wonder-code-usages" }, sigHits.slice(0, 12).map(hit => (React.createElement("li", { key: hit.id },
                        React.createElement("button", { type: "button", className: "wonder-code-link", title: `${hit.kind} · ${hit.confidence} — query SIG`, onClick: () => {
                                var _a;
                                setSigRef((_a = hit.relPath) !== null && _a !== void 0 ? _a : hit.id);
                                setSigQuery('');
                                setSigHits([]);
                            } }, hit.relPath ? displayRel(hit.relPath) : hit.name),
                        React.createElement("span", { className: "wonder-code-meta" },
                            hit.kind,
                            hit.isTest ? ' · test' : '',
                            " \u00B7 ",
                            hit.confidence)))))),
                    React.createElement("div", { className: "wonder-side-actions" }, Object.keys(SIG_VIEW_LABELS).map(kind => (React.createElement("button", { key: kind, type: "button", className: "wonder-btn wonder-btn-ghost wonder-btn-small", "aria-pressed": (sigPanel === null || sigPanel === void 0 ? void 0 : sigPanel.kind) === kind, disabled: !sigRef.trim() || !!(sigPanel === null || sigPanel === void 0 ? void 0 : sigPanel.loading), onClick: () => void runSigView(kind) }, SIG_VIEW_LABELS[kind])))),
                    renderSigResults()),
                React.createElement("div", { className: "wonder-section" },
                    React.createElement("h3", { className: "wonder-side-subtitle" }, "Git changes"),
                    gitState.loading && !gitStatus && (React.createElement("p", { className: "wonder-muted wonder-small" }, "Checking Git\u2026")),
                    gitState.error && React.createElement("p", { className: "wonder-error wonder-small" }, gitState.error),
                    gitState.availability && !gitState.availability.available && (React.createElement("p", { className: "wonder-muted wonder-small" },
                        "Git unavailable",
                        gitState.availability.reason ? ` — ${gitState.availability.reason}` : '.')),
                    ((_q = gitState.availability) === null || _q === void 0 ? void 0 : _q.available) && gitStatus && (React.createElement("div", null,
                        React.createElement("p", { className: "wonder-muted wonder-small" }, (_r = gitStatus.branch) !== null && _r !== void 0 ? _r : (gitStatus.detachedHead ? 'detached HEAD' : 'no branch'),
                            gitStatus.headCommit ? ` · ${gitStatus.headCommit.slice(0, 7)}` : '',
                            ' · ',
                            gitStatus.dirty
                                ? `${gitStatus.changes.length} change${gitStatus.changes.length === 1 ? '' : 's'}`
                                : 'working tree clean',
                            gitStatus.stagedCount > 0 ? ` · ${gitStatus.stagedCount} staged` : '',
                            gitStatus.untrackedCount > 0 ? ` · ${gitStatus.untrackedCount} untracked` : '',
                            gitStatus.conflictedCount > 0 ? ` · ${gitStatus.conflictedCount} conflicted` : ''),
                        React.createElement("div", { className: "wonder-side-actions" },
                            React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", disabled: gitState.loading, onClick: () => setGitTick(tick => tick + 1) }, gitState.loading ? 'Refreshing…' : 'Refresh Git')),
                        gitStatus.changes.length > 0 && (React.createElement("ul", { className: "wonder-code-list" },
                            gitStatus.changes.slice(0, 40).map((change, ci) => {
                                const rel = toWorkspaceRel(root, gitStatus.repoRoot, change.path);
                                return (React.createElement("li", { key: `${change.path}:${ci}` },
                                    React.createElement("button", { type: "button", className: "wonder-code-link", title: `Open ${joinRoot(gitStatus.repoRoot, change.path)}`, onClick: () => openAbsolute(joinRoot(gitStatus.repoRoot, change.path)) }, rel !== null ? displayRel(rel) : change.path),
                                    React.createElement("span", { className: "wonder-code-meta" },
                                        change.changeType,
                                        change.staged ? ' · staged' : '',
                                        change.unstaged ? ' · unstaged' : '',
                                        change.untracked ? ' · untracked' : '',
                                        change.conflicted ? ' · conflicted' : '')));
                            }),
                            gitStatus.changes.length > 40 && (React.createElement("li", { className: "wonder-muted" },
                                "\u2026+",
                                gitStatus.changes.length - 40,
                                " more")))),
                        changedSymbols && (React.createElement("div", null,
                            React.createElement("h4", { className: "wonder-code-group" }, "Changed symbols"),
                            changedSymbols.loading && React.createElement("p", { className: "wonder-muted wonder-small" }, "Analyzing changed files\u2026"),
                            changedSymbols.error && React.createElement("p", { className: "wonder-error wonder-small" }, changedSymbols.error),
                            changedSymbols.data && changedSymbols.data.changedSymbols.length === 0 && (React.createElement("p", { className: "wonder-muted wonder-small" }, "No changed source symbols.")),
                            changedSymbols.data && changedSymbols.data.changedSymbols.length > 0 && (React.createElement("ul", { className: "wonder-code-list" }, changedSymbols.data.changedSymbols.slice(0, 30).map((item, si) => {
                                const repoRoot = changedSymbols.data ? changedSymbols.data.repoRoot : root;
                                const wsRel = toWorkspaceRel(root, repoRoot, item.file);
                                return (React.createElement("li", { key: `${item.file}:${si}` },
                                    React.createElement("button", { type: "button", className: "wonder-code-link", title: `Open ${item.file}`, onClick: () => openAbsolute(joinRoot(repoRoot, item.file)) }, displayRel(wsRel !== null && wsRel !== void 0 ? wsRel : item.file)),
                                    React.createElement("span", { className: "wonder-code-meta" },
                                        item.changeType,
                                        item.defined.length > 0 ? ` · defines ${item.defined.slice(0, 4).join(', ')}${item.defined.length > 4 ? '…' : ''}` : '',
                                        item.exportsChanged ? ' · exports changed' : ''),
                                    item.referencedBy.length > 0 && (React.createElement("span", { className: "wonder-code-meta" },
                                        "referenced by ",
                                        item.referencedBy.slice(0, 3).map(ref => `${ref.symbol} (${ref.referencingFiles.length} file${ref.referencingFiles.length === 1 ? '' : 's'})`).join(', '))),
                                    item.note && React.createElement("span", { className: "wonder-code-meta" }, item.note)));
                            }))))),
                        gitStatus.dirty && (React.createElement("div", null,
                            React.createElement("h4", { className: "wonder-code-group" }, "Change impact"),
                            React.createElement("div", { className: "wonder-side-actions" },
                                React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", "aria-pressed": gitImpactDirection === 'dependents', onClick: () => { setGitImpactDirection('dependents'); setGitImpact(null); } }, "Dependents"),
                                React.createElement("button", { type: "button", className: "wonder-btn wonder-btn-ghost", "aria-pressed": gitImpactDirection === 'dependencies', onClick: () => { setGitImpactDirection('dependencies'); setGitImpact(null); } }, "Dependencies"),
                                React.createElement("select", { className: "wonder-select", "aria-label": "Git impact depth", title: "Git impact depth", value: gitImpactDepth, onChange: event => { setGitImpactDepth(Number(event.target.value)); setGitImpact(null); } }, IMPACT_DEPTH_OPTIONS.map(option => (React.createElement("option", { key: option, value: option },
                                    "Depth ",
                                    option)))),
                                React.createElement("button", { type: "button", className: "wonder-btn", disabled: !!(gitImpact === null || gitImpact === void 0 ? void 0 : gitImpact.loading), onClick: () => void requestGitImpact() }, (gitImpact === null || gitImpact === void 0 ? void 0 : gitImpact.loading) ? 'Analyzing…' : 'Analyze change impact')),
                            (gitImpact === null || gitImpact === void 0 ? void 0 : gitImpact.error) && React.createElement("p", { className: "wonder-error wonder-small" }, gitImpact.error),
                            (gitImpact === null || gitImpact === void 0 ? void 0 : gitImpact.data) && (React.createElement("div", null,
                                React.createElement("p", { className: "wonder-muted wonder-small" },
                                    gitImpact.data.totalFiles,
                                    " file",
                                    gitImpact.data.totalFiles === 1 ? '' : 's',
                                    ", ",
                                    gitImpact.data.totalSymbols,
                                    " symbol reference",
                                    gitImpact.data.totalSymbols === 1 ? '' : 's',
                                    gitImpact.data.truncatedFiles ? ' (files truncated)' : ''),
                                gitImpact.data.affectedFiles.length > 0 && (React.createElement("ul", { className: "wonder-code-usages" }, gitImpact.data.affectedFiles.slice(0, 50).map((item, fi) => {
                                    const repoRoot = gitImpact.data ? gitImpact.data.repoRoot : root;
                                    const wsRel = toWorkspaceRel(root, repoRoot, item.file);
                                    return (React.createElement("li", { key: `${item.file}:${item.depth}:${fi}` },
                                        React.createElement("button", { type: "button", className: "wonder-code-link", title: `${item.via}${item.viaSpec ? ` ${item.viaSpec}` : ''} — open ${item.file}`, onClick: () => openAbsolute(joinRoot(repoRoot, item.file), item.viaLine) }, displayRel(wsRel !== null && wsRel !== void 0 ? wsRel : item.file)),
                                        React.createElement("span", { className: "wonder-code-meta" },
                                            "depth ",
                                            item.depth,
                                            " \u00B7 ",
                                            item.changeType,
                                            " \u00B7 ",
                                            item.via,
                                            item.estimated ? ' · ≈' : '')));
                                }))),
                                gitImpact.data.affectedSymbols.length > 0 && (React.createElement("ul", { className: "wonder-code-usages" }, gitImpact.data.affectedSymbols.slice(0, 50).map((item, si) => {
                                    const repoRoot = gitImpact.data ? gitImpact.data.repoRoot : root;
                                    const wsRel = toWorkspaceRel(root, repoRoot, item.file);
                                    return (React.createElement("li", { key: `${item.file}:${item.line}:${si}` },
                                        React.createElement("button", { type: "button", className: "wonder-code-link", title: `Open ${item.file}:${item.line}`, onClick: () => openAbsolute(joinRoot(repoRoot, item.file), item.line) },
                                            displayRel(wsRel !== null && wsRel !== void 0 ? wsRel : item.file),
                                            item.line > 0 ? `:${item.line}` : ''),
                                        React.createElement("span", { className: "wonder-code-meta" },
                                            item.symbol,
                                            item.affectedSymbol && item.affectedSymbol !== item.symbol ? ` → ${item.affectedSymbol}` : '',
                                            " \u00B7 via ",
                                            item.via,
                                            item.estimated ? ' · ≈' : '')));
                                })))))))))))),
        React.createElement("div", { className: "wonder-sr", "aria-live": "polite" }, liveMessage)));
};
WonderGraphPanel.displayName = 'WonderGraphPanel';
//# sourceMappingURL=wonder-graph-widget.js.map