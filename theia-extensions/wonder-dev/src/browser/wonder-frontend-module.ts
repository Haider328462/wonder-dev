/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import '../../src/browser/style/wonder.css';
import '../../src/browser/style/wonder-soft-aether.css';

import { ContainerModule } from '@theia/core/shared/inversify';
import {
    bindViewContribution,
    codicon,
    FrontendApplicationContribution,
    KeybindingContribution,
    ViewContainer,
    WidgetFactory,
    WidgetManager
} from '@theia/core/lib/browser';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { PreferenceContribution } from '@theia/core/lib/common/preferences';
import { WonderClientService } from './wonder-client-service.js';
import {
    WONDER_VIEW_CONTAINER_ID,
    WonderContribution,
    WonderPreferenceContribution,
    WonderViewContribution
} from './wonder-contribution.js';
import { WonderGraphWidget } from './wonder-graph-widget.js';
import { WonderSidebarWidget } from './wonder-sidebar-widget.js';
import { WonderAccountsWidget } from './wonder-accounts-widget.js';
import { WonderSidebarService } from './wonder-sidebar-service.js';
import { WonderNavContribution } from './wonder-nav-enhancement.js';

export default new ContainerModule(bind => {
    bind(WonderClientService).toSelf().inSingletonScope();
    bind(WonderSidebarService).toSelf().inSingletonScope();

    bind(WonderGraphWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(({ container }) => ({
        id: WonderGraphWidget.ID,
        createWidget: () => container.get(WonderGraphWidget)
    })).inSingletonScope();

    bind(WonderSidebarWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(({ container }) => ({
        id: WonderSidebarWidget.ID,
        createWidget: () => container.get(WonderSidebarWidget)
    })).inSingletonScope();

    bind(WonderAccountsWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(({ container }) => ({
        id: WonderAccountsWidget.ID,
        createWidget: () => container.get(WonderAccountsWidget)
    })).inSingletonScope();

    bind(WidgetFactory).toDynamicValue(({ container }) => ({
        id: WONDER_VIEW_CONTAINER_ID,
        createWidget: async () => {
            const viewContainer = container.get<ViewContainer.Factory>(ViewContainer.Factory)({
                id: WONDER_VIEW_CONTAINER_ID,
                progressLocationId: 'wonder'
            });
            viewContainer.setTitleOptions({
                label: 'Wonder',
                caption: 'Wonder Dev project intelligence',
                iconClass: codicon('graph'),
                closeable: true
            });
            const widgetManager = container.get(WidgetManager);
            const sidebar = await widgetManager.getOrCreateWidget<WonderSidebarWidget>(WonderSidebarWidget.ID);
            viewContainer.addWidget(sidebar, {
                order: 0,
                canHide: false,
                initiallyCollapsed: false
            });
            // The side bar tooltip reads the ViewContainer caption. Keep it in
            // sync with the active Wonder view (Overview / Accounts / Git) so the
            // collapsed rail tooltip describes what the tab opens. `updateTitle`
            // is protected on ViewContainer but is called at runtime via the
            // part's title-changed signal.
            type ViewContainerWithTitle = { updateTitle(): void; title: { caption: string } };
            const titled = viewContainer as unknown as ViewContainerWithTitle;
            const baseUpdateTitle = titled.updateTitle.bind(viewContainer);
            titled.updateTitle = (): void => {
                baseUpdateTitle();
                const caption = sidebar.title.caption;
                if (caption && viewContainer.title.caption !== caption) {
                    viewContainer.title.caption = caption;
                }
            };
            titled.updateTitle();
            return viewContainer;
        }
    })).inSingletonScope();

    bindViewContribution(bind, WonderViewContribution);
    bind(FrontendApplicationContribution).toService(WonderViewContribution);

    bind(WonderNavContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(WonderNavContribution);

    bind(WonderContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(WonderContribution);
    bind(CommandContribution).toService(WonderContribution);
    bind(MenuContribution).toService(WonderContribution);
    bind(KeybindingContribution).toService(WonderContribution);

    bind(WonderPreferenceContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(WonderPreferenceContribution);
});
