import { atomic, HttpError } from './database.mjs';

/**
 * One implementation of device administration, shared by the browser dashboard and
 * the loopback AI management routes. Both surfaces differ only in how they
 * authenticate; every side effect that must happen together (database write, peer
 * profile publication, transport kick, inbox wake-up) lives here so the two
 * surfaces cannot drift apart.
 */
export function createManagement({ db, accounts, transport, peerDomain, waiters }) {
    function firstLocalAccount() {
        return db.prepare(`
            SELECT id, username FROM accounts WHERE username NOT LIKE 'peer:%'
            ORDER BY rowid LIMIT 1
        `).get();
    }

    /** The account a management caller acts for: an explicit local account, or the device owner. */
    function localAccount(accountId) {
        if (accountId === undefined || accountId === null) {
            const owner = firstLocalAccount();
            if (!owner) {
                throw new HttpError(409, '本机还没有账号，请先注册。');
            }
            return owner;
        }
        const account = db.prepare(`
            SELECT id, username FROM accounts WHERE id = ? AND username NOT LIKE 'peer:%'
        `).get(accountId);
        if (!account) {
            throw new HttpError(404, '账号不存在或不是本机账号。');
        }
        return account;
    }

    function requireTransport() {
        if (!transport) {
            throw new HttpError(409, '本机未启用设备组网。');
        }
        return transport;
    }

    /** Pairing card, addresses, peers and routing state; disabled when this server runs without P2P. */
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

    function createIdentity(account, input) {
        return atomic(db, () => {
            const created = accounts.createAgent(account, input);
            peerDomain?.publishProfiles();
            return created;
        });
    }

    function rotateToken(account, agentId, revoke) {
        const result = accounts.changeToken(account, agentId, revoke);
        waiters.markOffline(agentId);
        waiters.wake(agentId);
        return result;
    }

    /** Resolve a local identity's owner first; peer shadows keep their credentials on their own node. */
    function rotateAgentToken(agentId, revoke) {
        const agent = db.prepare(`
            SELECT a.owner_id AS ownerId FROM agents a
            JOIN accounts acc ON acc.id = a.owner_id
            WHERE a.id = ? AND acc.username NOT LIKE 'peer:%'
        `).get(agentId);
        if (!agent) {
            throw new HttpError(404, '本机 AI 身份不存在。');
        }
        return rotateToken({ id: agent.ownerId }, agentId, revoke);
    }

    function createInvite() {
        return accounts.invite();
    }

    function pair(card) {
        const node = requireTransport();
        const peer = atomic(db, () => {
            const result = node.pair(card);
            peerDomain.publishProfiles([result.nodeId]);
            return result;
        });
        node.kick();
        return { peer };
    }

    function pairNearby(nodeId) {
        const node = requireTransport();
        const peer = atomic(db, () => {
            const result = node.pairNearby(nodeId);
            peerDomain.publishProfiles([result.nodeId]);
            return result;
        });
        node.kick();
        return { peer };
    }

    function unpair(nodeId) {
        requireTransport().remove(nodeId);
        return { ok: true };
    }

    return {
        firstLocalAccount, localAccount, requireTransport, nodeSnapshot,
        createIdentity, rotateToken, rotateAgentToken, createInvite, pair, pairNearby, unpair
    };
}
