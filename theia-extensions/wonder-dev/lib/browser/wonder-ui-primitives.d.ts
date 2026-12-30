/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import * as React from '@theia/core/shared/react';
/** Small wrapper around Theia's codicon font so JSX stays readable. */
export declare const WaIcon: React.FC<{
    name: string;
    className?: string;
}>;
/** Initials used by account avatars (up to two letters). */
export declare function initialsOf(name: string): string;
export declare const WaAvatar: React.FC<{
    name: string;
    size?: 'sm' | 'md' | 'lg';
    className?: string;
}>;
export declare const WaAlert: React.FC<{
    tone: 'error' | 'warning' | 'success' | 'info';
    children: React.ReactNode;
    icon?: string;
    className?: string;
}>;
export interface WaSwitchProps {
    checked: boolean;
    onChange: (checked: boolean) => void;
    label: string;
    description?: string;
    tone?: 'default' | 'warning';
    disabled?: boolean;
    id?: string;
}
/** Accessible switch row with a compact track and optional supporting copy. */
export declare const WaSwitch: React.FC<WaSwitchProps>;
export interface WaModalProps {
    title: string;
    subtitle?: string;
    icon?: string;
    onClose: () => void;
    children: React.ReactNode;
    footer?: React.ReactNode;
    wide?: boolean;
    busy?: boolean;
}
/** Modal dialog rendered into document.body so the sidebar's containment never clips it. */
export declare const WaModal: React.FC<WaModalProps>;
/** Formats a unix timestamp in seconds as a short local date. */
export declare function formatAccountDate(seconds: number): string;
//# sourceMappingURL=wonder-ui-primitives.d.ts.map