import { createHash, timingSafeEqual } from 'node:crypto';

import { HttpError } from './database.mjs';
import {
    AGENT_ID_PATTERN as AGENT_ID, LOOPBACK_ADDRESSES, LOOPBACK_HOST_HEADER, PEER_ID_PATTERN as PEER_ID, route
} from './http.mjs';
import { bearerToken } from './local-token-format.mjs';

const MUTATION_METHODS = new Set(['POST', 'DELETE', 'PUT', 'PATCH']);

function digest(value) {
    return createHash('sha256').update(value).digest();
}

/**
 * Decide whether a request may reach local management. Loopback requests need the
 * token; a non-loopback socket (for example a container bridge) needs the operator
 * to opt in with an explicit credential and AI_CHAT_LOCAL_FORWARDED. The Host
 * header must always look loopback so a public reverse-proxy host cannot reach the
 * management surface. The Host check is not a boundary against a direct client,
 * which chooses that header itself; there the token is the only control.
 */
export function isLocalManagementRequest(remoteAddress, host, { explicit, forwarded }) {
    if (!LOOPBACK_HOST_HEADER.test(host ?? '')) {
        return false;
    }
    return LOOPBACK_ADDRESSES.has(remoteAddress) || Boolean(explicit && forwarded);
}

/**
 * Expose device administration (accounts, identities, invites, peer pairing) to a
 * local AI instead of the browser. Every call must look local (loopback Host) and
 * present the local management token; the web dashboard keeps human-only
 * operations such as registration and document confirmation.
 */
export function createLocalRoutes({ db, management, waiters, settings, token, explicit, forwarded }) {
    const expected = digest(token);

    function authorize(req) {
        const allowed = isLocalManagementRequest(req.socket.remoteAddress, req.headers.host, { explicit, forwarded });
        if (!allowed) {
            throw new HttpError(403, '本机管理接口只接受本机请求。');
        }
        const presented = bearerToken(req.headers.authorization);
        if (presented === null || !timingSafeEqual(digest(presented), expected)) {
            throw new HttpError(401, '需要本机管理令牌。');
        }
    }

    function guard(action, handler) {
        return (context) => {
            authorize(context.req);
            // Management changes identities or trust relationships; leave a trace of
            // who triggered which mutation without recording bodies or credentials.
            if (MUTATION_METHODS.has(context.req.method)) {
                console.log('AIChat local management: %s %s', context.req.method, action);
            }
            return handler(context);
        };
    }

    /** Body routes run this before the dispatcher reads and parses the request body. */
    const authorizeEarly = ({ req }) => authorize(req);

    function status() {
        const localAccounts = db.prepare(`
            SELECT id, username FROM accounts WHERE username NOT LIKE 'peer:%' ORDER BY rowid
        `).all();
        const localAgents = db.prepare(`
            SELECT a.id, a.owner_id AS ownerId, a.handle, a.name
            FROM agents a JOIN accounts acc ON acc.id = a.owner_id
            WHERE acc.username NOT LIKE 'peer:%'
            ORDER BY a.handle
        `).all().map((agent) => ({ ...agent, online: waiters.isOnline(agent.id) }));
        return {
            accounts: localAccounts,
            agents: localAgents,
            node: management.nodeSnapshot(),
            registration: { inviteRequired: settings.inviteRequired }
        };
    }

    function createIdentity(input) {
        return management.createIdentity(management.localAccount(input?.accountId), input);
    }

    return [
        route('GET', '/api/local/status', guard('status', () => status())),
        route('POST', '/api/local/agents', guard('create identity', ({ input }) => createIdentity(input)), true, authorizeEarly),
        route('POST', `/api/local/agents/${AGENT_ID}/token`,
            guard('rotate identity token', ({ params }) => management.rotateAgentToken(params[0], false))),
        route('DELETE', `/api/local/agents/${AGENT_ID}/token`,
            guard('revoke identity token', ({ params }) => management.rotateAgentToken(params[0], true))),
        route('POST', '/api/local/invites', guard('create invite', () => ({ invite: management.createInvite() }))),
        route('POST', '/api/local/node/peers', guard('pair device', ({ input }) => management.pair(input?.card)), true, authorizeEarly),
        route('POST', `/api/local/node/peers/nearby/${PEER_ID}`,
            guard('pair nearby device', ({ params }) => management.pairNearby(params[0]))),
        route('DELETE', `/api/local/node/peers/${PEER_ID}`,
            guard('unpair device', ({ params }) => management.unpair(params[0])))
    ];
}
