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
export const WaIcon = ({ name, className }) => (React.createElement("span", { className: `${codicon(name)}${className ? ` ${className}` : ''}`, "aria-hidden": "true" }));
WaIcon.displayName = 'WaIcon';
/** Initials used by account avatars (up to two letters). */
export function initialsOf(name) {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) {
        return '?';
    }
    if (parts.length === 1) {
        return parts[0].slice(0, 2).toUpperCase();
    }
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}
function avatarTone(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
        hash = (hash * 31 + name.charCodeAt(i)) | 0;
    }
    return Math.abs(hash) % 4;
}
export const WaAvatar = ({ name, size = 'md', className }) => (React.createElement("span", { className: `wa-avatar wa-avatar-${size} wa-avatar-tone-${avatarTone(name)}${className ? ` ${className}` : ''}`, "aria-hidden": "true" }, initialsOf(name)));
WaAvatar.displayName = 'WaAvatar';
export const WaAlert = ({ tone, children, icon, className }) => {
    const defaultIcon = tone === 'error' || tone === 'warning' ? 'warning' : tone === 'success' ? 'check' : 'info';
    return (React.createElement("div", { className: `wa-alert wa-alert-${tone}${className ? ` ${className}` : ''}`, role: tone === 'error' ? 'alert' : 'status' },
        React.createElement(WaIcon, { name: icon !== null && icon !== void 0 ? icon : defaultIcon, className: "wa-alert-icon" }),
        React.createElement("div", { className: "wa-alert-body" }, children)));
};
WaAlert.displayName = 'WaAlert';
/** Accessible switch row with a compact track and optional supporting copy. */
export const WaSwitch = ({ checked, onChange, label, description, tone = 'default', disabled, id }) => {
    const labelId = React.useId();
    return (React.createElement("div", { className: `wa-switch-row${tone === 'warning' ? ' wa-switch-row-warning' : ''}${disabled ? ' is-disabled' : ''}` },
        React.createElement("div", { className: "wa-switch-copy" },
            React.createElement("span", { className: "wa-switch-label", id: labelId }, label),
            description && React.createElement("span", { className: "wa-switch-desc" }, description)),
        React.createElement("button", { type: "button", id: id, role: "switch", "aria-checked": checked, "aria-labelledby": labelId, disabled: disabled, className: `wa-switch${checked ? ' is-on' : ''}`, onClick: () => onChange(!checked) },
            React.createElement("span", { className: "wa-switch-track", "aria-hidden": "true" },
                React.createElement("span", { className: "wa-switch-thumb" })))));
};
WaSwitch.displayName = 'WaSwitch';
/** Modal dialog rendered into document.body so the sidebar's containment never clips it. */
export const WaModal = ({ title, subtitle, icon, onClose, children, footer, wide, busy }) => {
    const dialogRef = React.useRef(null);
    const titleId = React.useId();
    React.useEffect(() => {
        var _a;
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        const dialog = dialogRef.current;
        const firstFocusable = dialog === null || dialog === void 0 ? void 0 : dialog.querySelector('input:not([disabled]), button:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
        (_a = (firstFocusable !== null && firstFocusable !== void 0 ? firstFocusable : dialog)) === null || _a === void 0 ? void 0 : _a.focus();
        const onKeyDown = (event) => {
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
            const focusable = Array.from(dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')).filter(element => element.offsetParent !== null || element === document.activeElement);
            if (focusable.length === 0) {
                event.preventDefault();
                return;
            }
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            }
            else if (!event.shiftKey && document.activeElement === last) {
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
    return createPortal(React.createElement("div", { className: "wa-modal-backdrop", onMouseDown: event => {
            if (event.target === event.currentTarget && !busy) {
                onClose();
            }
        } },
        React.createElement("div", { ref: dialogRef, className: `wa-modal${wide ? ' wa-modal-wide' : ''}`, role: "dialog", "aria-modal": "true", "aria-labelledby": titleId, tabIndex: -1 },
            React.createElement("div", { className: "wa-modal-head" },
                icon && (React.createElement("span", { className: "wa-modal-icon" },
                    React.createElement(WaIcon, { name: icon }))),
                React.createElement("div", { className: "wa-modal-heading" },
                    React.createElement("h2", { id: titleId, className: "wa-modal-title" }, title),
                    subtitle && React.createElement("p", { className: "wa-modal-subtitle" }, subtitle)),
                React.createElement("button", { type: "button", className: "wa-icon-btn wa-modal-close", onClick: onClose, disabled: busy, "aria-label": "Close dialog", title: "Close" },
                    React.createElement(WaIcon, { name: "close" }))),
            React.createElement("div", { className: "wa-modal-body" }, children),
            footer && React.createElement("div", { className: "wa-modal-footer" }, footer))), document.body);
};
WaModal.displayName = 'WaModal';
/** Formats a unix timestamp in seconds as a short local date. */
export function formatAccountDate(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) {
        return 'Unknown';
    }
    try {
        return new Date(seconds * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    }
    catch (_a) {
        return 'Unknown';
    }
}
//# sourceMappingURL=wonder-ui-primitives.js.map