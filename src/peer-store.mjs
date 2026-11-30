import { createHash } from 'node:crypto';
import { atomic, HttpError } from './database.mjs';
import { createPeerIdentity, parsePeerCard } from './peer-crypto.mjs';

const MAX_PEERS = 64;
const MAX_QUEUED_PACKETS = 4096;
const MAX_QUEUED_BYTES = 128 * 1024 * 1024;
const FORWARD_RETRY_MS = 10_000;
const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Persistent routing state. Payloads remain ciphertext here, including on intermediary nodes. */
export function createPeerStore(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS peer_transport_identity (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1), material TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_transport_nodes (
            node_id TEXT PRIMARY KEY, card TEXT NOT NULL, discovered TEXT NOT NULL DEFAULT '[]',
            last_seen INTEGER, last_error TEXT, address_cursor INTEGER NOT NULL DEFAULT 0,
            known_nodes TEXT NOT NULL DEFAULT '[]'
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_transport_packets (
            id TEXT PRIMARY KEY, origin TEXT NOT NULL, target TEXT NOT NULL,
            kind TEXT NOT NULL, reply_to TEXT, outcome TEXT,
            packet TEXT, fingerprint TEXT NOT NULL, received_at INTEGER NOT NULL,
            next_attempt INTEGER NOT NULL DEFAULT 0, archived_at INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_transport_transfers (
            packet_id TEXT NOT NULL, peer_id TEXT NOT NULL, sent_at INTEGER NOT NULL,
            PRIMARY KEY (packet_id, peer_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_transport_applied (
            packet_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, reason INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS peer_transport_pending
            ON peer_transport_packets(target, next_attempt);
        CREATE INDEX IF NOT EXISTS peer_transport_receipts
            ON peer_transport_packets(reply_to, kind);
    `);
    let material = db.prepare('SELECT material FROM peer_transport_identity WHERE singleton = 1').get();
    if (!material) {
        const identity = createPeerIdentity();
        db.prepare('INSERT INTO peer_transport_identity VALUES (1, ?)').run(JSON.stringify(identity));
        material = { material: JSON.stringify(identity) };
    }
    const identity = JSON.parse(material.material);

    function peer(nodeId) {
        const record = db.prepare('SELECT * FROM peer_transport_nodes WHERE node_id = ?').get(nodeId);
        if (!record) return null;
        const card = JSON.parse(record.card);
        card.addresses = [...new Set([...JSON.parse(record.discovered), ...card.addresses])].slice(0, 16);
        return {
            ...card, lastSeen: record.last_seen, lastError: record.last_error,
            cursor: record.address_cursor, knownNodes: JSON.parse(record.known_nodes)
        };
    }

    function peers() {
        return db.prepare('SELECT node_id FROM peer_transport_nodes ORDER BY node_id').all().map((row) => peer(row.node_id));
    }

    function pair(input) {
        const card = parsePeerCard(input);
        if (card.nodeId === identity.nodeId) {
            throw new HttpError(400, 'Cannot pair a node with itself');
        }
        const count = db.prepare('SELECT count(*) AS total FROM peer_transport_nodes').get().total;
        if (!peer(card.nodeId) && count >= MAX_PEERS) {
            throw new HttpError(409, 'This node already has 64 paired peers');
        }
        db.prepare(`
            INSERT INTO peer_transport_nodes (node_id, card) VALUES (?, ?)
            ON CONFLICT(node_id) DO UPDATE SET card = excluded.card, address_cursor = 0
        `).run(card.nodeId, JSON.stringify(card));
        return peer(card.nodeId);
    }

    function discover(nodeId, addresses) {
        const previous = peer(nodeId);
        if (!previous) return;
        const discovered = [...new Set([...addresses, ...previous.addresses])].slice(0, 16);
        db.prepare('UPDATE peer_transport_nodes SET discovered = ? WHERE node_id = ?')
            .run(JSON.stringify(discovered), nodeId);
    }

    function remove(nodeId) {
        if (!peer(nodeId)) throw new HttpError(404, 'Paired peer not found');
        atomic(db, () => {
            db.prepare('DELETE FROM peer_transport_nodes WHERE node_id = ?').run(nodeId);
            db.prepare('DELETE FROM peer_transport_transfers WHERE peer_id = ?').run(nodeId);
            db.prepare(`
                UPDATE peer_transport_packets SET outcome = 'cancelled'
                WHERE origin = ? AND target = ? AND kind = 'data' AND packet IS NOT NULL
            `).run(identity.nodeId, nodeId);
            db.prepare(`
                UPDATE peer_transport_packets SET packet = NULL, archived_at = ?
                WHERE origin = ? OR target = ?
            `).run(Date.now(), nodeId, nodeId);
        });
    }

    function cancellationCandidates(nodeId) {
        return db.prepare(`
            SELECT id FROM peer_transport_packets
            WHERE origin = ? AND target = ? AND kind = 'data' AND packet IS NOT NULL
        `).all(identity.nodeId, nodeId).map((row) => row.id);
    }

    function checkCapacity(additionalBytes) {
        const queued = db.prepare(`
            SELECT count(*) AS total, ifnull(sum(length(packet)), 0) AS bytes
            FROM peer_transport_packets WHERE packet IS NOT NULL
        `).get();
        if (queued.total >= MAX_QUEUED_PACKETS || queued.bytes + additionalBytes > MAX_QUEUED_BYTES) {
            throw new HttpError(507, 'Peer queue is full; deliver pending messages before sending more');
        }
    }

    function storePacket(packet) {
        const encoded = JSON.stringify(packet);
        const fingerprint = createHash('sha256').update(encoded).digest('hex');
        const existing = db.prepare('SELECT fingerprint FROM peer_transport_packets WHERE id = ?').get(packet.id);
        if (existing) {
            if (existing.fingerprint !== fingerprint) throw new HttpError(403, 'Peer packet ID was reused');
            return false;
        }
        // Acknowledgments reclaim their original queue entry before checking quota,
        // allowing a full relay or sender to make progress instead of rejecting its ACKs.
        if (packet.kind === 'receipt') archiveReceiptTarget(packet);
        checkCapacity(Buffer.byteLength(encoded));
        db.prepare(`
            INSERT INTO peer_transport_packets
                (id, origin, target, kind, reply_to, outcome, packet, fingerprint, received_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(packet.id, packet.origin, packet.target, packet.kind, packet.replyTo, packet.outcome, encoded, fingerprint, Date.now());
        return true;
    }

    function archiveReceiptTarget(packet) {
        db.prepare(`
            UPDATE peer_transport_packets SET packet = NULL, outcome = ?, archived_at = ?
            WHERE id = ? AND origin = ? AND target = ? AND kind = 'data'
        `).run(packet.outcome, Date.now(), packet.replyTo, packet.target, packet.origin);
    }

    function archive(packetId) {
        db.prepare('UPDATE peer_transport_packets SET packet = NULL, archived_at = ? WHERE id = ?')
            .run(Date.now(), packetId);
    }

    function terminalCandidate(receipt) {
        return db.prepare(`
            SELECT id FROM peer_transport_packets
            WHERE id = ? AND origin = ? AND target = ? AND kind = 'data' AND packet IS NOT NULL
        `).get(receipt.replyTo, receipt.target, receipt.origin)?.id ?? null;
    }

    function outgoing(nodeId) {
        const known = new Set(peer(nodeId)?.knownNodes ?? []);
        known.add(nodeId);
        known.add(identity.nodeId);
        const knownIds = JSON.stringify([...known]);
        return db.prepare(`
            SELECT p.packet FROM peer_transport_packets p
            LEFT JOIN peer_transport_transfers t ON t.packet_id = p.id AND t.peer_id = ?
            WHERE p.packet IS NOT NULL AND p.origin <> ? AND p.target <> ?
                AND p.origin IN (SELECT value FROM json_each(?))
                AND p.target IN (SELECT value FROM json_each(?))
                AND (t.sent_at IS NULL OR t.sent_at < ?)
            ORDER BY CASE p.kind WHEN 'receipt' THEN 0 ELSE 1 END, p.received_at, p.id LIMIT 2
        `).all(nodeId, nodeId, identity.nodeId, knownIds, knownIds, Date.now() - FORWARD_RETRY_MS)
            .map((row) => JSON.parse(row.packet));
    }

    function rememberKnown(nodeId, ids) {
        const hasValidIds = Array.isArray(ids) && ids.length <= MAX_PEERS + 1;
        if (!hasValidIds || ids.some((id) => !/^[a-f0-9]{64}$/u.test(id))) {
            throw new HttpError(400, 'Invalid paired-node routing list');
        }
        db.prepare('UPDATE peer_transport_nodes SET known_nodes = ? WHERE node_id = ?')
            .run(JSON.stringify([...new Set(ids)]), nodeId);
    }

    function sent(nodeId, packets) {
        const statement = db.prepare(`
            INSERT INTO peer_transport_transfers VALUES (?, ?, ?)
            ON CONFLICT(packet_id, peer_id) DO UPDATE SET sent_at = excluded.sent_at
        `);
        for (const packet of packets) statement.run(packet.id, nodeId, Date.now());
    }

    function pendingLocal() {
        return db.prepare(`
            SELECT packet FROM peer_transport_packets
            WHERE target = ? AND kind = 'data' AND packet IS NOT NULL AND next_attempt <= ?
            ORDER BY next_attempt, received_at LIMIT 32
        `).all(identity.nodeId, Date.now()).map((row) => JSON.parse(row.packet));
    }

    function applied(packetId) {
        return db.prepare('SELECT * FROM peer_transport_applied WHERE packet_id = ?').get(packetId);
    }

    function finish(packetId, outcome, reason = null) {
        db.prepare('INSERT INTO peer_transport_applied VALUES (?, ?, ?)').run(packetId, outcome, reason);
        db.prepare('UPDATE peer_transport_packets SET outcome = ? WHERE id = ?').run(outcome, packetId);
        archive(packetId);
    }

    function receiptExists(packetId) {
        return Boolean(db.prepare(`
            SELECT 1 FROM peer_transport_packets
            WHERE reply_to = ? AND kind = 'receipt' AND origin = ? AND packet IS NOT NULL
        `).get(packetId, identity.nodeId));
    }

    function postpone(packetId) {
        db.prepare('UPDATE peer_transport_packets SET next_attempt = ? WHERE id = ?').run(Date.now() + 2000, packetId);
    }

    function connection(nodeId, failure = null) {
        if (!failure) {
            db.prepare('UPDATE peer_transport_nodes SET last_seen = ?, last_error = NULL WHERE node_id = ?')
                .run(Date.now(), nodeId);
            return;
        }
        db.prepare('UPDATE peer_transport_nodes SET last_error = ?, address_cursor = address_cursor + 1 WHERE node_id = ?')
            .run(failure.slice(0, 240), nodeId);
    }

    function status() {
        const totals = db.prepare(`
            SELECT count(*) AS pending FROM peer_transport_packets
            WHERE origin = ? AND kind = 'data' AND packet IS NOT NULL
        `).get(identity.nodeId);
        const rejected = db.prepare(`
            SELECT count(*) AS rejected FROM peer_transport_packets
            WHERE origin = ? AND kind = 'data' AND outcome = 'rejected'
        `).get(identity.nodeId).rejected;
        const peerStatus = peers().map((entry) => ({
            nodeId: entry.nodeId, addresses: entry.addresses, lastSeen: entry.lastSeen,
            lastError: entry.lastError, online: Date.now() - (entry.lastSeen ?? 0) < 15_000,
            pending: db.prepare(`
                SELECT count(*) AS total FROM peer_transport_packets
                WHERE origin = ? AND target = ? AND kind = 'data' AND packet IS NOT NULL
            `).get(identity.nodeId, entry.nodeId).total
        }));
        return { nodeId: identity.nodeId, peers: peerStatus, pending: totals.pending, rejected };
    }

    function cleanup() {
        db.prepare(`
            UPDATE peer_transport_packets SET packet = NULL, archived_at = ?
            WHERE kind = 'receipt' AND packet IS NOT NULL AND received_at < ?
        `).run(Date.now(), Date.now() - RECEIPT_RETENTION_MS);
        db.prepare(`
            DELETE FROM peer_transport_transfers
            WHERE packet_id IN (SELECT id FROM peer_transport_packets WHERE packet IS NULL)
        `).run();
    }

    return {
        identity, peer, peers, pair, discover, remove, storePacket, archive, outgoing, sent,
        pendingLocal, applied, finish, receiptExists, postpone, connection, status, cleanup,
        rememberKnown, terminalCandidate, cancellationCandidates,
        atomic: (action) => atomic(db, action)
    };
}
