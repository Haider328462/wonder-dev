/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/
import { ContainerModule } from '@theia/core/shared/inversify';
import { ConnectionHandler } from '@theia/core/lib/common';
import { Channel } from '@theia/core/lib/common/message-rpc/channel';
import { WonderBackendService } from './wonder-backend-service.js';
/**
 * Theia RPC connection handler for the Wonder engine service. Each frontend connection gets
 * its own `RpcProxyFactory` and session object; the reverse proxy is used to push daemon
 * events (graph/status/diagnostics/logs) to that client only.
 */
export declare class WonderConnectionHandler implements ConnectionHandler {
    protected readonly service: WonderBackendService;
    readonly path = "/services/wonder-engine";
    readonly independentOfShellEnvironment = true;
    constructor(service: WonderBackendService);
    onConnection(connection: Channel): void;
}
declare const _default: ContainerModule;
export default _default;
//# sourceMappingURL=wonder-backend-module.d.ts.map