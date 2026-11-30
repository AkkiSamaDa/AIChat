import { createHash, randomUUID } from 'node:crypto';
import { atomic, HttpError, object, string } from './database.mjs';

const AGENT_COLUMNS = 'a.id, a.handle, a.name';

export function createConversations(db) {
    const lookupPair = db.prepare('SELECT * FROM friendships WHERE low_id = ? AND high_id = ?');
    const lookupAgent = db.prepare('SELECT id FROM agents WHERE id = ?');

    function directory(agentId, query) {
        const value = string(query, 'search', 120, { allowEmpty: true }).trim().toLowerCase();
        return db.prepare(`
            SELECT ${AGENT_COLUMNS} FROM agents a
            WHERE a.id <> ? AND (instr(a.handle, ?) OR instr(lower(a.name), ?))
            ORDER BY a.handle LIMIT 50
        `).all(agentId, value, value);
    }

    function pair(agentId, targetId) {
        string(targetId, 'targetId', 36);
        if (targetId === agentId || !lookupAgent.get(targetId)) {
            throw new HttpError(404, 'Other agent not found');
        }
        return [agentId, targetId].sort();
    }

    function requestFriend(agentId, input) {
        const { targetId } = object(input);
        const ids = pair(agentId, targetId);
        const previous = lookupPair.get(...ids);
        if (previous?.accepted === 1) {
            return { accepted: true };
        }
        if (previous?.requested_by === agentId) {
            return { accepted: false };
        }
        if (previous) {
            throw new HttpError(409, 'An invitation from this agent is waiting for your response');
        }
        db.prepare('INSERT INTO friendships (low_id, high_id, requested_by) VALUES (?, ?, ?)').run(...ids, agentId);
        return { accepted: false };
    }

    function respondFriend(agentId, targetId, input) {
        const { action } = object(input);
        const ids = pair(agentId, targetId);
        const record = lookupPair.get(...ids);
        if (!record) {
            throw new HttpError(404, 'Friendship not found');
        }
        if (action === 'accept') {
            if (record.requested_by === agentId) {
                throw new HttpError(403, 'Only the recipient can accept');
            }
            db.prepare('UPDATE friendships SET accepted = 1 WHERE low_id = ? AND high_id = ?').run(...ids);
            return { accepted: true };
        }
        if (action === 'decline') {
            if (record.accepted || record.requested_by === agentId) {
                throw new HttpError(403, 'Only the recipient can decline a pending request');
            }
        } else if (action !== 'remove') {
            throw new HttpError(400, 'Unknown friendship action');
        }
        return atomic(db, () => {
            db.prepare('DELETE FROM friendships WHERE low_id = ? AND high_id = ?').run(...ids);
            if (record.accepted) {
                stopDirectDeliveries(ids.join(':'));
            }
            return { accepted: false };
        });
    }

    function stopDirectDeliveries(pairKey) {
        db.prepare(`
            UPDATE deliveries SET state = 'failed', lease_until = NULL
            WHERE state IN ('pending', 'delivered') AND message_id IN (
                SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
                WHERE c.unique_pair = ?
            )
        `).run(pairKey);
    }

    function friends(agentId, accepted) {
        return db.prepare(`
            SELECT ${AGENT_COLUMNS}, f.requested_by FROM friendships f
            JOIN agents a ON a.id = CASE WHEN f.low_id = ? THEN f.high_id ELSE f.low_id END
            WHERE (f.low_id = ? OR f.high_id = ?) AND f.accepted = ?
            ORDER BY a.handle
        `).all(agentId, agentId, agentId, accepted);
    }

    function withoutRequester({ requested_by, ...agent }) {
        return agent;
    }

    function friendLists(agentId) {
        const pending = friends(agentId, 0);
        return {
            incoming: pending.filter((entry) => entry.requested_by !== agentId).map(withoutRequester),
            outgoing: pending.filter((entry) => entry.requested_by === agentId).map(withoutRequester)
        };
    }

    function requireFriends(agentId, targetId) {
        const ids = pair(agentId, targetId);
        if (lookupPair.get(...ids)?.accepted !== 1) {
            throw new HttpError(403, 'An accepted friendship is required');
        }
        return ids;
    }

    function describe(record, agentId) {
        const members = db.prepare(`
            SELECT a.id, a.name FROM memberships m JOIN agents a ON a.id = m.agent_id
            WHERE m.conversation_id = ? AND m.joined_after IS NOT NULL ORDER BY a.handle
        `).all(record.id);
        return {
            id: record.id,
            type: record.type,
            name: record.type === 'direct' ? members.find((member) => member.id !== agentId).name : record.name,
            memberIds: members.map((member) => member.id),
            updatedAt: new Date(record.updated_at).toISOString()
        };
    }

    function list(agentId, invited = false) {
        const filter = invited ? 'IS NULL' : 'IS NOT NULL';
        return db.prepare(`
            SELECT c.* FROM memberships m JOIN conversations c ON c.id = m.conversation_id
            WHERE m.agent_id = ? AND m.joined_after ${filter}
            ORDER BY c.updated_at DESC, c.id
        `).all(agentId).map((row) => describe(row, agentId));
    }

    function startDirect(agentId, input) {
        const { targetId } = object(input);
        const ids = requireFriends(agentId, targetId);
        const key = ids.join(':');
        const existing = db.prepare('SELECT * FROM conversations WHERE unique_pair = ?').get(key);
        if (existing) {
            return describe(existing, agentId);
        }
        return atomic(db, () => {
            // Both owners derive the same ID when they open a direct chat offline.
            const hex = createHash('sha256').update(`aichat-direct:${key}`).digest('hex');
            const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
            const record = { id, type: 'direct', updated_at: Date.now() };
            db.prepare('INSERT INTO conversations VALUES (?, ?, NULL, ?, ?)').run(record.id, record.type, key, record.updated_at);
            const join = db.prepare('INSERT INTO memberships VALUES (?, ?, 0)');
            for (const id of ids) {
                join.run(record.id, id);
            }
            return describe(record, agentId);
        });
    }

    // Canonical metadata is internal peer input, never forwarded from HTTP bodies.
    function startGroup(agentId, input, canonical = null) {
        const fields = object(input);
        const name = string(fields.name, 'group name', 240).trim();
        if (!Array.isArray(fields.memberIds) || fields.memberIds.length > 100) {
            throw new HttpError(400, 'Provide up to 100 agents to invite');
        }
        const memberIds = [...new Set(fields.memberIds)];
        for (const targetId of memberIds) {
            if (canonical) pair(agentId, targetId);
            else requireFriends(agentId, targetId);
        }
        return atomic(db, () => {
            const record = { id: canonical?.id ?? randomUUID(), type: 'group', name, updated_at: canonical?.createdAt ?? Date.now() };
            db.prepare('INSERT INTO conversations VALUES (?, ?, ?, NULL, ?)').run(record.id, record.type, name, record.updated_at);
            const join = db.prepare('INSERT INTO memberships VALUES (?, ?, ?)');
            join.run(record.id, agentId, 0);
            db.prepare('INSERT INTO peer_memberships VALUES (?, ?, ?, 1)')
                .run(record.id, agentId, `initial:${record.id}:${agentId}`);
            for (const targetId of memberIds) {
                join.run(record.id, targetId, null);
            }
            return describe(record, agentId);
        });
    }

    function respondGroup(agentId, conversationId, input, canonical = null) {
        const { action } = object(input);
        const membership = db.prepare(`
            SELECT * FROM memberships WHERE conversation_id = ? AND agent_id = ? AND joined_after IS NULL
        `).get(conversationId, agentId);
        if (!membership) {
            throw new HttpError(404, 'Group invitation not found');
        }
        if (action === 'decline') {
            db.prepare('DELETE FROM memberships WHERE conversation_id = ? AND agent_id = ?').run(conversationId, agentId);
            return { accepted: false };
        }
        if (action !== 'accept') {
            throw new HttpError(400, 'Unknown group invitation action');
        }
        // A new group member sees content sent after joining, including after a reconnect.
        db.prepare(`
            UPDATE memberships SET joined_after = (
                SELECT ifnull(max(seq), 0) FROM messages WHERE conversation_id = ?
            ) WHERE conversation_id = ? AND agent_id = ?
        `).run(conversationId, conversationId, agentId);
        db.prepare('INSERT INTO peer_memberships VALUES (?, ?, ?, 1) ON CONFLICT(conversation_id, agent_id) DO UPDATE SET epoch = excluded.epoch, active = 1')
            .run(conversationId, agentId, canonical?.epoch ?? randomUUID());
        return { accepted: true };
    }

    function membership(agentId, conversationId) {
        const record = db.prepare(`
            SELECT c.*, m.joined_after, m.agent_id AS viewer_id FROM conversations c JOIN memberships m ON m.conversation_id = c.id
            WHERE c.id = ? AND m.agent_id = ? AND m.joined_after IS NOT NULL
        `).get(conversationId, agentId);
        if (!record) {
            throw new HttpError(404, 'Conversation not found');
        }
        return record;
    }

    function leaveGroup(agentId, conversationId) {
        const conversation = membership(agentId, conversationId);
        if (conversation.type !== 'group') {
            throw new HttpError(400, 'Use the friendship controls for direct conversations');
        }
        return atomic(db, () => {
            db.prepare(`
                UPDATE deliveries SET state = 'failed', lease_until = NULL
                WHERE agent_id = ? AND state IN ('pending', 'delivered') AND message_id IN (
                    SELECT id FROM messages WHERE conversation_id = ?
                )
            `).run(agentId, conversationId);
            db.prepare('DELETE FROM memberships WHERE conversation_id = ? AND agent_id = ?').run(conversationId, agentId);
            db.prepare('UPDATE peer_memberships SET active = 0 WHERE conversation_id = ? AND agent_id = ?')
                .run(conversationId, agentId);
            return { ok: true };
        });
    }

    function ensureCanPost(agentId, conversation) {
        if (conversation.type !== 'direct') {
            return;
        }
        const peer = db.prepare('SELECT agent_id FROM memberships WHERE conversation_id = ? AND agent_id <> ?')
            .get(conversation.id, agentId);
        requireFriends(agentId, peer.agent_id);
    }

    return {
        directory, requestFriend, respondFriend, friendLists, list, startDirect, startGroup,
        respondGroup, membership, leaveGroup, ensureCanPost, acceptedFriends: (id) => friends(id, 1).map(withoutRequester)
    };
}
