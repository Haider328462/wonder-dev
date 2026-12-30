/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import * as React from '@theia/core/shared/react';
import { createPortal } from '@theia/core/shared/react-dom';
import { codicon } from '@theia/core/lib/browser';

/** Small wrapper around Theia's codicon font so JSX stays readable. */
export const WaIcon: React.FC<{ name: string; className?: string }> = ({ name, className }) => (
    <span className={`${codicon(name)}${className ? ` ${className}` : ''}`} aria-hidden="true" />
);
WaIcon.displayName = 'WaIcon';

/** Initials used by account avatars (up to two letters). */
export function initialsOf(name: string): string {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) {
        return '?';
    }
    if (parts.length === 1) {
        return parts[0].slice(0, 2).toUpperCase();
    }
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function avatarTone(name: string): number {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
        hash = (hash * 31 + name.charCodeAt(i)) | 0;
    }
    return Math.abs(hash) % 4;
}

export const WaAvatar: React.FC<{ name: string; size?: 'sm' | 'md' | 'lg'; className?: string }> = ({ name, size = 'md', className }) => (
    <span
        className={`wa-avatar wa-avatar-${size} wa-avatar-tone-${avatarTone(name)}${className ? ` ${className}` : ''}`}
        aria-hidden="true"
    >
        {initialsOf(name)}
    </span>
);
WaAvatar.displayName = 'WaAvatar';

export const WaAlert: React.FC<{
    tone: 'error' | 'warning' | 'success' | 'info';
    children: React.ReactNode;
    icon?: string;
    className?: string;
}> = ({ tone, children, icon, className }) => {
    const defaultIcon = tone === 'error' || tone === 'warning' ? 'warning' : tone === 'success' ? 'check' : 'info';
    return (
        <div
            className={`wa-alert wa-alert-${tone}${className ? ` ${className}` : ''}`}
            role={tone === 'error' ? 'alert' : 'status'}
        >
            <WaIcon name={icon ?? defaultIcon} className="wa-alert-icon" />
            <div className="wa-alert-body">{children}</div>
        </div>
    );
};
WaAlert.displayName = 'WaAlert';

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
export const WaSwitch: React.FC<WaSwitchProps> = ({ checked, onChange, label, description, tone = 'default', disabled, id }) => {
    const labelId = React.useId();
    return (
        <div className={`wa-switch-row${tone === 'warning' ? ' wa-switch-row-warning' : ''}${disabled ? ' is-disabled' : ''}`}>
            <div className="wa-switch-copy">
                <span className="wa-switch-label" id={labelId}>{label}</span>
                {description && <span className="wa-switch-desc">{description}</span>}
            </div>
            <button
                type="button"
                id={id}
                role="switch"
                aria-checked={checked}
                aria-labelledby={labelId}
                disabled={disabled}
                className={`wa-switch${checked ? ' is-on' : ''}`}
                onClick={() => onChange(!checked)}
            >
                <span className="wa-switch-track" aria-hidden="true">
                    <span className="wa-switch-thumb" />
                </span>
            </button>
        </div>
    );
};
WaSwitch.displayName = 'WaSwitch';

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
export const WaModal: React.FC<WaModalProps> = ({ title, subtitle, icon, onClose, children, footer, wide, busy }) => {
    const dialogRef = React.useRef<HTMLDivElement>(null);
    const titleId = React.useId();

    React.useEffect(() => {
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        const dialog = dialogRef.current;
        const firstFocusable = dialog?.querySelector<HTMLElement>(
            'input:not([disabled]), button:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        );
        (firstFocusable ?? dialog)?.focus();

        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                if (!busy) {
                    onClose();
                }
                return;
            }
            if (event.key !== 'Tab' || !dialog) {
                return;
            }
            const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
                'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
            )).filter(element => element.offsetParent !== null || element === document.activeElement);
            if (focusable.length === 0) {
                event.preventDefault();
                return;
            }
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
            document.removeEventListener('keydown', onKeyDown, true);
            if (previous && document.contains(previous)) {
                previous.focus();
            }
        };
    }, [busy, onClose]);

    return createPortal(
        <div
            className="wa-modal-backdrop"
            onMouseDown={event => {
                if (event.target === event.currentTarget && !busy) {
                    onClose();
                }
            }}
        >
            <div
                ref={dialogRef}
                className={`wa-modal${wide ? ' wa-modal-wide' : ''}`}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                tabIndex={-1}
            >
                <div className="wa-modal-head">
                    {icon && (
                        <span className="wa-modal-icon">
                            <WaIcon name={icon} />
                        </span>
                    )}
                    <div className="wa-modal-heading">
                        <h2 id={titleId} className="wa-modal-title">{title}</h2>
                        {subtitle && <p className="wa-modal-subtitle">{subtitle}</p>}
                    </div>
                    <button
                        type="button"
                        className="wa-icon-btn wa-modal-close"
                        onClick={onClose}
                        disabled={busy}
                        aria-label="Close dialog"
                        title="Close"
                    >
                        <WaIcon name="close" />
                    </button>
                </div>
                <div className="wa-modal-body">{children}</div>
                {footer && <div className="wa-modal-footer">{footer}</div>}
            </div>
        </div>,
        document.body
    );
};
WaModal.displayName = 'WaModal';

/** Formats a unix timestamp in seconds as a short local date. */
export function formatAccountDate(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) {
        return 'Unknown';
    }
    try {
        return new Date(seconds * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
        return 'Unknown';
    }
}
