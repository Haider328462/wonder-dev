/********************************************************************************
 * Copyright (c) 2026 Haider Afzaal Ghous and contributors.
 *
 * This program and the accompanying materials are made available under the
 * terms of the MIT License, which is available in the project root.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

import { ContainerModule } from '@theia/core/shared/inversify';
import { ConnectionHandler, RpcProxyFactory } from '@theia/core/lib/common';
import { Channel } from '@theia/core/lib/common/message-rpc/channel';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { WONDER_RPC_PATH, WonderFrontendClient } from '../common/wonder-protocol.js';
import { WonderBackendService } from './wonder-backend-service.js';
import { WonderRpcSession } from './wonder-rpc-session.js';

/**
 * Theia RPC connection handler for the Wonder engine service. Each frontend connection gets
 * its own `RpcProxyFactory` and session object; the reverse proxy is used to push daemon
 * events (graph/status/diagnostics/logs) to that client only.
 */
export class WonderConnectionHandler implements ConnectionHandler {
    readonly path = WONDER_RPC_PATH;
    // The daemon is spawned from an absolute binary path and does not depend on the login shell.
    readonly independentOfShellEnvironment = true;

    constructor(protected readonly service: WonderBackendService) { }

    onConnection(connection: Channel): void {
        const factory = new RpcProxyFactory<WonderFrontendClient>();
        const client = factory.createProxy();
        const session = new WonderRpcSession(this.service, client);
        factory.target = session;
        client.onDidCloseConnection(() => session.dispose());
        factory.listen(connection);
    }
}

export default new ContainerModule(bind => {
    bind(WonderBackendService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(WonderBackendService);
    bind(ConnectionHandler).toDynamicValue(ctx => new WonderConnectionHandler(ctx.container.get(WonderBackendService))).inSingletonScope();
});
