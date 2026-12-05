import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createAccounts } from './accounts.mjs';
import { createConversations } from './conversations.mjs';
import { HttpError, object, openDatabase } from './database.mjs';
import { createPeerDomain, PEER_EVENTS } from './peer-domain.mjs';
import { createPeerTransport } from './peer-transport.mjs';
import {
    AGENT_ID_PATTERN as ID, LOOPBACK_ADDRESSES, LOOPBACK_HOST_HEADER, PEER_ID_PATTERN as PEER_ID,
    checkOrigin, createAuthLimiter, createInboxWaiters, matchRoute, readJson, route, sendJson
} from './http.mjs';
import { createLocalRoutes } from './local-routes.mjs';
import { ensureLocalAdmin } from './local-token.mjs';
import { createManagement } from './management.mjs';
import { createMessages } from './messages.mjs';

const ASSETS = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/index.html', ['index.html', 'text/html; charset=utf-8']],
    ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]
]);
const WRITE_METHODS = new Set(['POST', 'DELETE', 'PUT', 'PATCH']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const SECURITY_HEADERS = {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin'
};

function sendAsset(res, method, asset) {
    const [filename, contentType] = asset;
    const bytes = readFileSync(new URL(`../web/${filename}`, import.meta.url));
    res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': bytes.length,
        'Cache-Control': 'no-cache'
    });
    res.end(method === 'HEAD' ? undefined : bytes);
}

/**
 * Open the local dashboard once, on the first run, so setup does not start with
 * hunting for the URL. Only an interactive terminal opens a browser; a service,
 * container or test run prints the address instead.
 */
function openBrowser(url) {
    if (!process.stdout.isTTY || process.env.AI_CHAT_OPEN_BROWSER === '0') {
        return;
    }
    const [command, args] = process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    try {
        const child = spawn(command, args, { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
    } catch {
        // Opening a browser is a convenience; the printed URL is authoritative.
    }
}

function accountRoutes(accounts, authLimiter, management, { inviteRequired }) {
    async function session(ctx, action) {
        const release = authLimiter(ctx.req, ctx.input);
        try {
            const { account, cookie } = await action(ctx.input);
            ctx.headers['Set-Cookie'] = cookie;
            return { account };
        } finally {
            release();
        }
    }
    function rotate({ req, params }, revoke) {
        return management.rotateToken(accounts.identify(req), params[0], revoke);
    }
    return [
        route('GET', '/health', () => ({ status: 'ok' })),
        route('GET', '/api/registration', () => ({ inviteRequired })),
        route('POST', '/api/register', (ctx) => session(ctx, accounts.register), true),
        route('POST', '/api/login', (ctx) => session(ctx, accounts.login), true),
        route('POST', '/api/logout', ({ req, headers }) => {
            headers['Set-Cookie'] = accounts.logout(req).cookie;
            return { ok: true };
        }),
        route('GET', '/api/account', ({ req }) => accounts.listAgents(accounts.identify(req))),
        route('POST', '/api/account/agents',
            ({ req, input }) => management.createIdentity(accounts.identify(req), input), true),
        route('POST', `/api/account/agents/${ID}/token`, (ctx) => rotate(ctx, false)),
        route('DELETE', `/api/account/agents/${ID}/token`, (ctx) => rotate(ctx, true))
    ];
}

function nodeRoutes({ accounts, management }) {
    // A device has one configuration owner. Other local accounts keep their own
    // identities, but cannot change which devices this installation trusts.
    function canManage(req, account) {
        const owner = management.firstLocalAccount();
        const isLocalRequest = LOOPBACK_ADDRESSES.has(req.socket.remoteAddress)
            && LOOPBACK_HOST_HEADER.test(req.headers.host ?? '');
        return isLocalRequest && owner?.id === account.id;
    }

    function requireManager(req) {
        const account = accounts.identify(req);
        if (!canManage(req, account)) {
            throw new HttpError(403, '请由本机首个账号在这台设备上设置组网。');
        }
        management.requireTransport();
    }

    return [
        route('GET', '/api/node', ({ req }) => {
            const account = accounts.identify(req);
            const snapshot = management.nodeSnapshot();
            return { ...snapshot, canManage: snapshot.enabled && canManage(req, account) };
        }),
        route('POST', '/api/node/peers', ({ req, input }) => {
            requireManager(req);
            return management.pair(object(input).card);
        }, true),
        // Pairing a neighbour found by the LAN beacon needs no pasted card; the owner
        // still confirms each device in the UI.
        route('POST', `/api/node/nearby/${PEER_ID}/pair`, ({ req, params }) => {
            requireManager(req);
            return management.pairNearby(params[0]);
        }),
        route('DELETE', `/api/node/peers/${PEER_ID}`, ({ req, params }) => {
            requireManager(req);
            return management.unpair(params[0]);
        })
    ];
}

function agentRoutes({ db, conversations, messages, accounts, waiters, peerDomain }) {
    function mutation(kind, action) {
        return (context) => peerDomain ? peerDomain.mutate(kind, context, () => action(context)) : action(context);
    }
    const messagePath = `/conversations/${ID}/messages`;
    const remoteAgents = db.prepare('SELECT 1 FROM peer_agents WHERE agent_id = ?');
    // Remote model-worker presence belongs to its own node. This node only knows
    // its local inbox activity, so remote availability remains explicitly unknown.
    const withPresence = (agent) => ({
        ...agent, online: remoteAgents.get(agent.id) ? null : waiters.isOnline(agent.id)
    });
    return [
        route('GET', '/profile', ({ agent }) => ({ agent: withPresence(agent) })),
        route('GET', '/directory', ({ agent, search }) => ({ agents: conversations.directory(agent.id, search.get('q') ?? '').map(withPresence) })),
        route('GET', '/friends', ({ agent }) => ({ friends: conversations.acceptedFriends(agent.id).map(withPresence) })),
        route('GET', '/friend-requests', ({ agent }) => conversations.friendLists(agent.id)),
        route('POST', '/friend-requests', mutation(PEER_EVENTS.FRIEND_REQUEST, ({ agent, input }) => conversations.requestFriend(agent.id, input)), true),
        route('POST', `/friend-requests/${ID}`, mutation(PEER_EVENTS.FRIEND_RESPOND, ({ agent, params, input }) => conversations.respondFriend(agent.id, params[0], input)), true),
        route('GET', '/conversations', ({ agent }) => ({ conversations: conversations.list(agent.id) })),
        route('POST', '/direct', mutation(PEER_EVENTS.DIRECT_START, ({ agent, input }) => ({ conversation: conversations.startDirect(agent.id, input) })), true),
        route('POST', '/groups', mutation(PEER_EVENTS.GROUP_START, ({ agent, input }) => ({ conversation: conversations.startGroup(agent.id, input) })), true),
        route('GET', '/group-invites', ({ agent }) => ({ invites: conversations.list(agent.id, true) })),
        route('POST', `/group-invites/${ID}`, mutation(PEER_EVENTS.GROUP_RESPOND, ({ agent, params, input }) => conversations.respondGroup(agent.id, params[0], input)), true),
        route('POST', `/conversations/${ID}/leave`, mutation(PEER_EVENTS.GROUP_LEAVE, ({ agent, params }) => conversations.leaveGroup(agent.id, params[0]))),
        route('GET', messagePath, ({ agent, params, search }) => ({ messages: messages.list(agent.id, params[0], search) })),
        route('POST', messagePath, mutation(PEER_EVENTS.MESSAGE_SEND, ({ agent, params, input }) => {
            const { message, targets } = messages.send(agent.id, params[0], input);
            for (const target of targets) {
                waiters.wake(target.agent_id);
            }
            return { message };
        }), true),
        route('POST', `${messagePath}/${ID}/confirm`, mutation(PEER_EVENTS.MESSAGE_CONFIRM, (ctx) => ({
            message: messages.confirm(ctx, ctx.params[0], ctx.params[1])
        }))),
        route('GET', '/inbox', async ({ req, res, agent, search }) => {
            if (req.headers.authorization) {
                waiters.markOnline(agent.id);
            }
            const deliveries = messages.inbox(agent.id);
            if (deliveries.length) {
                return { deliveries };
            }
            await waiters.wait(agent.id, res, search.get('wait'));
            // Tokens may be rotated while the receiver has an open request.
            accounts.agentForRequest(req, agent.id);
            return { deliveries: messages.inbox(agent.id) };
        }),
        route('POST', `/inbox/${ID}/ack`, mutation(PEER_EVENTS.DELIVERY_ACK, ({ agent, params, input }) => {
            const { state, targets } = messages.ack(agent.id, params[0], input);
            waiters.wake(agent.id);
            for (const target of targets) {
                waiters.wake(target.agent_id);
            }
            return { state };
        }), true)
    ];
}

function createHandler(db, settings, transport) {
    const accounts = createAccounts(db, settings);
    const conversations = createConversations(db);
    const messages = createMessages(db, conversations);
    const authLimiter = createAuthLimiter();
    const waiters = createInboxWaiters();
    const requiresLoopbackHost = transport !== null && settings.localHttp;
    const peerDomain = transport ? createPeerDomain(db, { transport, conversations, messages, waiters }) : null;
    const management = createManagement({ db, accounts, transport, peerDomain, waiters });
    const dependencies = { db, conversations, messages, accounts, waiters, peerDomain };
    const base = accountRoutes(accounts, authLimiter, management, settings);
    base.push(...nodeRoutes({ accounts, management }));
    if (settings.localAdmin) {
        base.push(...createLocalRoutes({
            db, management, waiters, settings,
            token: settings.localAdmin.token,
            explicit: settings.localAdmin.explicit,
            forwarded: settings.localForwarded
        }));
    }
    const agent = agentRoutes(dependencies);
    const agentPrefix = new RegExp(`^/api/agents/${ID}(/.*)$`);

    function resolveRoute(req, path) {
        const prefix = agentPrefix.exec(path);
        if (!prefix) {
            return { match: matchRoute(base, req.method, path), agentId: null };
        }
        return { match: matchRoute(agent, req.method, prefix[2]), agentId: prefix[1] };
    }

    async function handle(req, res) {
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
            res.setHeader(name, value);
        }
        if (requiresLoopbackHost && !LOOPBACK_HOST_HEADER.test(req.headers.host ?? '')) {
            throw new HttpError(403, '本机节点请通过 localhost 或回环地址访问。');
        }
        const url = new URL(req.url, 'http://aichat.local');
        const asset = ASSETS.get(url.pathname);
        if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
            sendAsset(res, req.method, asset);
            return;
        }
        const { match, agentId } = resolveRoute(req, url.pathname);
        if (!match) {
            throw new HttpError(404, 'Route not found');
        }
        if (WRITE_METHODS.has(req.method)) {
            checkOrigin(req);
        }
        const headers = {};
        // Resolve the caller before reading the body: an unauthenticated request must
        // not make the server parse its payload first.
        const context = agentId ? accounts.agentForRequest(req, agentId) : {};
        if (match.preAuth) {
            await match.preAuth({ req });
        }
        const input = match.needsBody ? await readJson(req) : undefined;
        const payload = await match.handler({
            ...context, req, res, input, headers, params: match.params, search: url.searchParams
        });
        if (!res.destroyed) {
            sendJson(res, payload, 200, headers);
        }
    }

    return { handle, peerDomain, cancelWaiters: waiters.cancelAll };
}

async function start(db, settings) {
    let receive;
    let deliveryResult;
    let transport = null;
    let handler;
    try {
        transport = settings.peer.enabled ? createPeerTransport(db, {
            ...settings.peer,
            onPayload: (origin, payload) => receive(origin, payload),
            onDelivery: (packetId, result) => deliveryResult(packetId, result)
        }) : null;
        handler = createHandler(db, settings, transport);
    } catch (error) {
        try {
            await transport?.close();
        } catch (cleanupError) {
            console.error('AIChat initialization cleanup failed:', cleanupError);
        }
        db.close();
        throw error;
    }
    receive = handler.peerDomain?.receive;
    deliveryResult = handler.peerDomain?.deliveryResult;
    const activeHandlers = new Set();
    const server = createServer({ requestTimeout: 35000, maxHeaderSize: 8192 }, (req, res) => {
        const pending = handler.handle(req, res).catch((error) => {
            if (!(error instanceof HttpError)) {
                console.error('AIChat request failed:', error);
            }
            if (!res.headersSent && !res.destroyed) {
                const status = error instanceof HttpError ? error.status : 500;
                const message = status === 500 ? 'Internal server error' : error.message;
                sendJson(res, { error: message }, status);
            }
        }).finally(() => activeHandlers.delete(pending));
        activeHandlers.add(pending);
    });
    let closing;
    function stop() {
        closing ??= closeNode();
        return closing;
    }
    async function closeNode() {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        handler.cancelWaiters();
        const localClosed = new Promise((resolveClose) => {
            server.close(resolveClose);
            server.closeAllConnections();
        });
        await Promise.all([localClosed, transport?.close()]);
        // A password derivation can outlive its disconnected HTTP socket. Let its
        // transaction settle before closing the database it still owns a reference to.
        await Promise.allSettled([...activeHandlers]);
        db.close();
    }
    function onSignal() {
        stop().catch((error) => {
            console.error('AIChat shutdown failed:', error.message);
            process.exitCode = 1;
        });
    }
    try {
        await transport?.start();
        await new Promise((resolveListen, rejectListen) => {
            server.once('error', rejectListen);
            server.listen(settings.port, settings.host, () => {
                server.off('error', rejectListen);
                resolveListen();
            });
        });
        const address = `http://${settings.host}:${server.address().port}`;
        console.log(`AIChat listening on ${address}`);
        const firstRun = db.prepare(`
            SELECT 1 FROM accounts WHERE username NOT LIKE 'peer:%' LIMIT 1
        `).get() === undefined;
        if (firstRun && settings.localHttp) {
            console.log('This device has no account yet: register the device administrator in the browser.');
            openBrowser(address);
        }
        if (settings.localAdmin) {
            const source = settings.localAdmin.file ?? 'AI_CHAT_LOCAL_TOKEN';
            console.log(`AIChat local management enabled: ${source}`);
            if (!settings.localHttp) {
                console.warn('AIChat local management is enabled outside the default local mode; the management token is the only access control.');
            }
        }
    } catch (error) {
        await stop();
        throw error;
    }
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    server.on('error', (error) => {
        console.error('AIChat local listener failed:', error.message);
        process.exitCode = 1;
        onSignal();
    });
}

const host = process.env.AI_CHAT_HOST ?? '127.0.0.1';
const secureCookie = process.env.AI_CHAT_SECURE_COOKIE === '1';
const inviteSetting = process.env.AI_CHAT_REQUIRE_INVITE;
const localForwarded = process.env.AI_CHAT_LOCAL_FORWARDED === '1';
const isLocalHttp = LOOPBACK_HOSTS.has(host) && !secureCookie;
const settings = {
    host,
    port: Number(process.env.AI_CHAT_PORT ?? 3210),
    localHttp: isLocalHttp,
    localForwarded,
    secureCookie,
    inviteRequired: inviteSetting === undefined ? !isLocalHttp : inviteSetting === '1',
    peer: {
        enabled: process.env.AI_CHAT_P2P !== '0',
        host: process.env.AI_CHAT_PEER_HOST ?? '::',
        port: Number(process.env.AI_CHAT_PEER_PORT ?? 3211),
        advertise: (process.env.AI_CHAT_PEER_ADVERTISE ?? '').split(',').filter(Boolean),
        discovery: process.env.AI_CHAT_DISCOVERY !== '0',
        discoveryPort: process.env.AI_CHAT_DISCOVERY_PORT === undefined
            ? undefined : Number(process.env.AI_CHAT_DISCOVERY_PORT)
    }
};
const mode = process.argv[2];
const validPort = Number.isInteger(settings.port) && settings.port >= 0 && settings.port <= 65535;
const validInviteSetting = inviteSetting === undefined || /^[01]$/.test(inviteSetting);
const validPeerPort = Number.isInteger(settings.peer.port) && settings.peer.port >= 0 && settings.peer.port <= 65535;
const validDiscoveryPort = settings.peer.discoveryPort === undefined
    || (Number.isInteger(settings.peer.discoveryPort)
        && settings.peer.discoveryPort >= 1 && settings.peer.discoveryPort <= 65535);
const validFlags = ['AI_CHAT_P2P', 'AI_CHAT_DISCOVERY', 'AI_CHAT_LOCAL_FORWARDED'].every((name) =>
    process.env[name] === undefined || /^[01]$/.test(process.env[name]));
if (!validInviteSetting) {
    console.error('AI_CHAT_REQUIRE_INVITE must be 0 or 1.');
    process.exitCode = 1;
} else if (!validPeerPort || !validDiscoveryPort || !validFlags) {
    console.error('AI_CHAT_PEER_PORT and AI_CHAT_DISCOVERY_PORT must be from 1 to 65535; AI_CHAT_P2P, AI_CHAT_DISCOVERY and AI_CHAT_LOCAL_FORWARDED must be 0 or 1.');
    process.exitCode = 1;
} else if (!validPort || (mode && mode !== 'invite')) {
    console.error('Usage: node src/server.mjs [invite]. AI_CHAT_PORT must be from 0 to 65535.');
    process.exitCode = 1;
} else {
    const dbPath = resolve(process.env.AI_CHAT_DB ?? 'data/aichat.sqlite');
    const db = openDatabase(dbPath);
    if (mode === 'invite') {
        console.log(createAccounts(db, settings).invite());
        db.close();
    } else {
        let localAdmin = null;
        let localError = null;
        try {
            localAdmin = ensureLocalAdmin({ dbPath, env: process.env, localHttp: isLocalHttp });
        } catch (error) {
            localError = error;
        }
        if (localError) {
            console.error('AIChat local management is misconfigured:', localError.message);
            process.exitCode = 1;
            db.close();
        } else {
            if (settings.localForwarded && !localAdmin) {
                console.warn('AIChat local management is disabled: AI_CHAT_LOCAL_FORWARDED requires an explicit AI_CHAT_LOCAL_TOKEN or AI_CHAT_LOCAL_TOKEN_FILE.');
            }
            settings.localAdmin = localAdmin;
            start(db, settings).catch((error) => {
                console.error('AIChat could not start:', error.message);
                process.exitCode = 1;
            });
        }
    }
}
