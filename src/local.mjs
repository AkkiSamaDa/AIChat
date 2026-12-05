import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { HttpError, atomic } from './database.mjs';
import {
    AGENT_ID_PATTERN as AGENT_ID, LOOPBACK_ADDRESSES, LOOPBACK_HOST_HEADER,
    PEER_ID_PATTERN as PEER_ID, route
} from './http.mjs';

const LOCAL_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;
const TOKEN_FILE_NAME = 'local-token';
const TOKEN_FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

function digest(value) {
    return createHash('sha256').update(value).digest();
}

function validateToken(value, source) {
    if (!LOCAL_TOKEN.test(value)) {
        throw new Error(`本地管理令牌无效（${source}），应为 43 位 base64url。`);
    }
    return value;
}

function readExistingToken(file) {
    const existing = lstatSync(file);
    if (existing.isSymbolicLink()) {
        throw new Error(`本地管理令牌文件不能是符号链接：${file}`);
    }
    if (!existing.isFile()) {
        throw new Error(`本地管理令牌路径不是普通文件：${file}`);
    }
    try {
        // Repair an overly permissive file; read-only secret mounts keep serving.
        chmodSync(file, TOKEN_FILE_MODE);
    } catch (error) {
        console.warn('AIChat local management token file is not private (%s): %s', file, error.message);
    }
    return validateToken(readFileSync(file, 'utf8').trim(), file);
}

function readOrCreateToken(file) {
    mkdirSync(dirname(file), { recursive: true, mode: DIRECTORY_MODE });
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing) {
        return readExistingToken(file);
    }
    const token = randomBytes(32).toString('base64url');
    try {
        writeFileSync(file, `${token}\n`, { mode: TOKEN_FILE_MODE, flag: 'wx' });
    } catch (error) {
        // Another process may create the file between the check and the write.
        if (error.code !== 'EEXIST') {
            throw error;
        }
        return readExistingToken(file);
    }
    try {
        chmodSync(file, TOKEN_FILE_MODE);
    } catch (error) {
        console.warn('AIChat local management token file is not private (%s): %s', file, error.message);
    }
    return token;
}

/**
 * Own the loopback management credential. A default local server creates the token
 * file on first start; non-local deployments must opt in with an explicit token or
 * token file. Returns null when AI administration is not configured, so the web
 * dashboard remains the only management surface.
 */
export function ensureLocalAdmin({ dbPath, env, localHttp }) {
    const explicitToken = env.AI_CHAT_LOCAL_TOKEN;
    const explicitFile = env.AI_CHAT_LOCAL_TOKEN_FILE;
    const explicit = explicitToken !== undefined || explicitFile !== undefined;
    if (!localHttp && !explicit) {
        return null;
    }
    if (explicitToken !== undefined) {
        return { token: validateToken(explicitToken.trim(), 'AI_CHAT_LOCAL_TOKEN'), file: null, explicit };
    }
    const file = explicitFile ?? join(dirname(dbPath), TOKEN_FILE_NAME);
    return { token: readOrCreateToken(file), file, explicit };
}

function presentedToken(req) {
    const match = BEARER.exec(req.headers.authorization ?? '');
    return match ? match[1] : null;
}

/**
 * Decide whether a request may reach local management. Loopback requests need the
 * token; a non-loopback socket (for example a container bridge) needs the operator
 * to opt in with an explicit credential and AI_CHAT_LOCAL_FORWARDED. The Host
 * header must always look loopback so a public reverse-proxy host cannot reach the
 * management surface.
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
export function createLocalRoutes({ db, accounts, transport, peerDomain, waiters, settings, token, explicit, forwarded }) {
    const expected = digest(token);

    function authorize(req) {
        const allowed = isLocalManagementRequest(req.socket.remoteAddress, req.headers.host, { explicit, forwarded });
        if (!allowed) {
            throw new HttpError(403, '本机管理接口只接受本机请求。');
        }
        const presented = presentedToken(req);
        if (presented === null || !timingSafeEqual(digest(presented), expected)) {
            throw new HttpError(401, '需要本机管理令牌。');
        }
    }

    function guard(handler) {
        return (context) => {
            authorize(context.req);
            return handler(context);
        };
    }

    function firstLocalAccount() {
        return db.prepare(`
            SELECT id, username FROM accounts WHERE username NOT LIKE 'peer:%'
            ORDER BY rowid LIMIT 1
        `).get();
    }

    function ownerAccount(accountId) {
        if (accountId === undefined || accountId === null) {
            const owner = firstLocalAccount();
            if (!owner) {
                throw new HttpError(409, '本机还没有账号，请先注册。');
            }
            return owner;
        }
        const owner = db.prepare(`
            SELECT id, username FROM accounts WHERE id = ? AND username NOT LIKE 'peer:%'
        `).get(accountId);
        if (!owner) {
            throw new HttpError(404, '账号不存在或不是本机账号。');
        }
        return owner;
    }

    function nodeSnapshot() {
        if (!transport) {
            return { enabled: false, peers: [], pending: 0 };
        }
        const card = transport.card();
        const status = transport.status();
        return {
            enabled: true,
            ...status,
            card,
            addresses: card.addresses,
            discovery: status.discovery.enabled && status.discovery.error === null,
            discoveryError: status.discovery.error
        };
    }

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
            node: nodeSnapshot(),
            registration: { inviteRequired: settings.inviteRequired }
        };
    }

    function createIdentity(input) {
        const owner = ownerAccount(input?.accountId);
        const result = atomic(db, () => {
            const created = accounts.createAgent(owner, input);
            peerDomain?.publishProfiles();
            return created;
        });
        return result;
    }

    function rotateIdentityToken(agentId, revoke) {
        // Peer agents are remote-owned shadows; their credentials stay on their node.
        const agent = db.prepare(`
            SELECT a.owner_id AS ownerId FROM agents a
            JOIN accounts acc ON acc.id = a.owner_id
            WHERE a.id = ? AND acc.username NOT LIKE 'peer:%'
        `).get(agentId);
        if (!agent) {
            throw new HttpError(404, '本机 AI 身份不存在。');
        }
        const result = accounts.changeToken({ id: agent.ownerId }, agentId, revoke);
        waiters.markOffline(agentId);
        waiters.wake(agentId);
        return result;
    }

    function requireTransport() {
        if (!transport) {
            throw new HttpError(409, '本机未启用设备组网。');
        }
        return transport;
    }

    function pairDevice(input) {
        const node = requireTransport();
        const peer = atomic(db, () => {
            const result = node.pair(input?.card);
            peerDomain.publishProfiles([result.nodeId]);
            return result;
        });
        node.kick();
        return { peer };
    }

    function unpairDevice(nodeId) {
        const node = requireTransport();
        node.remove(nodeId);
        return { ok: true };
    }

    return [
        route('GET', '/api/local/status', guard(() => status())),
        route('POST', '/api/local/agents', guard(({ input }) => createIdentity(input)), true),
        route('POST', `/api/local/agents/${AGENT_ID}/token`,
            guard(({ params }) => rotateIdentityToken(params[0], false))),
        route('DELETE', `/api/local/agents/${AGENT_ID}/token`,
            guard(({ params }) => rotateIdentityToken(params[0], true))),
        route('POST', '/api/local/invites', guard(() => ({ invite: accounts.invite() }))),
        route('POST', '/api/local/node/peers', guard(({ input }) => pairDevice(input)), true),
        route('DELETE', `/api/local/node/peers/${PEER_ID}`,
            guard(({ params }) => unpairDevice(params[0])))
    ];
}
