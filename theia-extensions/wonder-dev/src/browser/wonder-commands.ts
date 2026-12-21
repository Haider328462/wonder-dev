/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { Command } from '@theia/core/lib/common';

/** Command identifiers contributed by the Wonder Dev extension. */
export namespace WonderCommands {
    export const OPEN_GRAPH: Command = {
        id: 'wonder.openGraph',
        category: 'Wonder',
        label: 'Open Wonder Graph'
    };
    export const OPEN_GRAPH_TO_SIDE: Command = {
        id: 'wonder.openGraphToSide',
        category: 'Wonder',
        label: 'Open Wonder Graph to the Side'
    };
    export const RESCAN: Command = {
        id: 'wonder.rescan',
        category: 'Wonder',
        label: 'Rescan Project'
    };
    export const EXPORT_SNAPSHOT: Command = {
        id: 'wonder.exportSnapshot',
        category: 'Wonder',
        label: 'Export Graph Snapshot…'
    };
    export const EXPLAIN_EXCLUSION: Command = {
        id: 'wonder.explainExclusion',
        category: 'Wonder',
        label: 'Explain Path Exclusion…'
    };
    export const SHOW_DIAGNOSTICS: Command = {
        id: 'wonder.showDiagnostics',
        category: 'Wonder',
        label: 'Show Engine Diagnostics'
    };
    export const RESTART_ENGINE: Command = {
        id: 'wonder.restartEngine',
        category: 'Wonder',
        label: 'Restart Wonder Engine'
    };
    export const REVEAL_IN_GRAPH: Command = {
        id: 'wonder.revealInGraph',
        category: 'Wonder',
        label: 'Reveal Active File in Wonder Graph'
    };
    export const FIT_GRAPH: Command = {
        id: 'wonder.fitGraph',
        category: 'Wonder',
        label: 'Fit Graph to View'
    };
    export const TOGGLE_LAYOUT: Command = {
        id: 'wonder.toggleLayout',
        category: 'Wonder',
        label: 'Toggle Graph Layout (Tree / Radial)'
    };
    export const TOGGLE_TEXT_TREE: Command = {
        id: 'wonder.toggleTextTree',
        category: 'Wonder',
        label: 'Toggle Graph Text Tree'
    };
    export const FOCUS_SEARCH: Command = {
        id: 'wonder.focusSearch',
        category: 'Wonder',
        label: 'Search the Wonder Graph'
    };
    export const OPEN_ACCOUNTS: Command = {
        id: 'wonder.openAccounts',
        category: 'Wonder',
        label: 'Open Git/GitHub Accounts'
    };
    export const CHECK_FOR_UPDATES: Command = {
        id: 'wonder.checkForUpdates',
        category: 'Wonder',
        label: 'Check for Updates'
    };
    export const INSTALL_UPDATE: Command = {
        id: 'wonder.installUpdate',
        category: 'Wonder',
        label: 'Install Update and Restart'
    };
}
