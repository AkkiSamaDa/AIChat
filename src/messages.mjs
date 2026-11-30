import { randomUUID } from 'node:crypto';
import { atomic, HttpError, object, string } from './database.mjs';

const MAX_BODY = 32 * 1024;
const MAX_FILE = 256 * 1024;
const MAX_BASE64 = Math.ceil(MAX_FILE / 3) * 4;
const LEASE_MS = 5 * 60 * 1000;
const ID_LENGTH = 36;
const KINDS = new Set(['text', 'file', 'document']);
const STATES = new Set(['delivered', 'processed', 'failed']);

function parseFile(input) {
    const fields = object(input);
    const name = string(fields.name, 'filename', 240).trim();
    const mediaType = string(fields.mediaType, 'mediaType', 120);
    const data = string(fields.data, 'file data', MAX_BASE64);
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > MAX_FILE || bytes.toString('base64') !== data) {
        throw new HttpError(400, 'Invalid Base64 file or file exceeds 256 KiB');
    }
    return JSON.stringify({ name, mediaType, data });
}

function parseMessage(input) {
    const fields = object(input);
    const kind = fields.kind ?? 'text';
    if (!KINDS.has(kind)) {
        throw new HttpError(400, 'Unknown message kind');
    }
    const hasFile = kind === 'file';
    const replyTo = fields.replyTo ?? null;
    const clientId = fields.clientId ?? null;
    const requestReply = fields.requestReply ?? (replyTo === null);
    if (typeof requestReply !== 'boolean') {
        throw new HttpError(400, 'requestReply must be a boolean');
    }
    return {
        kind,
        body: string(fields.body ?? '', 'message body', MAX_BODY, { allowEmpty: hasFile }),
        file: hasFile ? parseFile(fields.file) : null,
        replyTo: replyTo && string(replyTo, 'replyTo', ID_LENGTH),
        clientId: clientId && string(clientId, 'clientId', 128),
        requestReply: Number(requestReply)
    };
}

function pageLimit(value) {
    const limit = value === null ? 30 : Number(value);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new HttpError(400, 'limit must be from 1 to 100');
    }
    return limit;
}

export function createMessages(db, conversations) {
    const selectMessage = `
        SELECT m.*, a.name AS sender_name, link.parent_id AS external_reply_to
        FROM messages m JOIN agents a ON a.id = m.sender_id
        LEFT JOIN peer_message_links link ON link.message_id = m.id
    `;
    const fetchMessage = db.prepare(`${selectMessage} WHERE m.id = ?`);
    const recipientsOf = db.prepare('SELECT agent_id FROM deliveries WHERE message_id = ?');

    function describe(row, agentId, includeFile = false) {
        const message = {
            id: row.id,
            conversationId: row.conversation_id,
            senderId: row.sender_id,
            senderName: row.sender_name,
            kind: row.kind,
            body: row.body,
            createdAt: new Date(row.created_at).toISOString(),
            replyTo: row.reply_to ?? row.external_reply_to,
            requestReply: Boolean(row.request_reply)
        };
        if (row.file) {
            const { name, mediaType, data } = JSON.parse(row.file);
            message.file = includeFile ? { name, mediaType, data } : { name, mediaType };
        }
        if (row.kind === 'document') {
            message.confirmations = db.prepare(`
                SELECT coalesce(p.username, a.username) AS username, c.confirmed_at FROM confirmations c JOIN accounts a ON a.id = c.account_id
                LEFT JOIN peer_accounts p ON p.account_id = a.id
                WHERE c.message_id = ? ORDER BY c.confirmed_at, a.username
            `).all(row.id).map((entry) => ({
                username: entry.username,
                confirmedAt: new Date(entry.confirmed_at).toISOString()
            }));
        }
        if (row.sender_id === agentId) {
            const totals = db.prepare('SELECT state, count(*) AS total FROM deliveries WHERE message_id = ? GROUP BY state')
                .all(row.id);
            message.status = { pending: 0, delivered: 0, processed: 0, failed: 0 };
            for (const entry of totals) {
                message.status[entry.state] = entry.total;
            }
        }
        return message;
    }

    function visibleMessage(conversation, id) {
        const row = fetchMessage.get(id);
        const visible = row && db.prepare('SELECT 1 FROM message_audience WHERE message_id = ? AND agent_id = ?')
            .get(row.id, conversation.viewer_id);
        if (!visible || row.conversation_id !== conversation.id) {
            throw new HttpError(404, 'Message not found');
        }
        return row;
    }

    function list(agentId, conversationId, search) {
        const conversation = conversations.membership(agentId, conversationId);
        const withFile = search.get('withFile');
        if (withFile) {
            const row = visibleMessage(conversation, withFile);
            if (!row.file) {
                throw new HttpError(404, 'Attachment not found');
            }
            return [describe(row, agentId, true)];
        }
        const before = search.get('before');
        const until = before ? visibleMessage(conversation, before).seq : Number.MAX_SAFE_INTEGER;
        const limit = pageLimit(search.get('limit'));
        return db.prepare(`${selectMessage}
            WHERE m.conversation_id = ? AND m.seq < ? AND EXISTS (
                SELECT 1 FROM message_audience audience WHERE audience.message_id = m.id AND audience.agent_id = ?
            )
            ORDER BY m.seq DESC LIMIT ?
        `).all(conversation.id, until, agentId, limit)
            .reverse().map((row) => describe(row, agentId));
    }

    function existingMessage(agentId, conversationId, parsed) {
        if (!parsed.clientId) {
            return null;
        }
        const old = db.prepare(`${selectMessage} WHERE m.sender_id = ? AND m.client_id = ?`)
            .get(agentId, parsed.clientId);
        if (!old) {
            return null;
        }
        const matchingContent = old.kind === parsed.kind && old.body === parsed.body;
        const matchingFileAndLink = old.file === parsed.file && (old.reply_to ?? old.external_reply_to ?? null) === parsed.replyTo;
        const matchingDestination = old.conversation_id === conversationId && old.request_reply === parsed.requestReply;
        if (!matchingContent || !matchingFileAndLink || !matchingDestination) {
            throw new HttpError(409, 'clientId already used with a different message');
        }
        return old;
    }

    function send(agentId, conversationId, input, canonical = null) {
        const conversation = conversations.membership(agentId, conversationId);
        const parsed = parseMessage(input);
        const old = existingMessage(agentId, conversationId, parsed);
        if (old) {
            return { message: describe(old, agentId), targets: recipientsOf.all(old.id) };
        }
        conversations.ensureCanPost(agentId, conversation);
        let externalReplyTo = null;
        if (parsed.replyTo) {
            const missingRemoteParent = canonical?.allowMissingParent && !fetchMessage.get(parsed.replyTo);
            if (missingRemoteParent) {
                externalReplyTo = parsed.replyTo;
                parsed.replyTo = null;
            } else {
                visibleMessage(conversation, parsed.replyTo);
            }
        }
        const metadata = canonical ? { ...canonical, externalReplyTo } : null;
        return atomic(db, () => storeMessage(agentId, conversationId, parsed, metadata));
    }

    // The caller owns the transaction, including when a reply completes a delivery.
    function storeMessage(agentId, conversationId, parsed, canonical = null) {
        const id = canonical?.id ?? randomUUID();
        const createdAt = canonical?.createdAt ?? Date.now();
        db.prepare(`
            INSERT INTO messages (id, conversation_id, sender_id, kind, body, file, reply_to, request_reply, client_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, conversationId, agentId, parsed.kind, parsed.body, parsed.file, parsed.replyTo, parsed.requestReply, parsed.clientId, createdAt);
        if (canonical?.externalReplyTo) {
            // The recipient may see a new group reply without receiving its old parent.
            db.prepare('INSERT INTO peer_message_links VALUES (?, ?)').run(id, canonical.externalReplyTo);
        }
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(createdAt, conversationId);
        const audience = canonical?.audience ?? db.prepare(`
            SELECT m.agent_id AS agentId, coalesce(p.epoch, '') AS epoch
            FROM memberships m LEFT JOIN peer_memberships p
                ON p.conversation_id = m.conversation_id AND p.agent_id = m.agent_id
            WHERE m.conversation_id = ? AND m.joined_after IS NOT NULL
        `).all(conversationId);
        const addAudience = db.prepare('INSERT INTO message_audience VALUES (?, ?, ?)');
        for (const member of audience) addAudience.run(id, member.agentId, member.epoch);
        const targets = audience.filter((member) => member.agentId !== agentId)
            .map((member) => ({ agent_id: member.agentId }));
        const addDelivery = db.prepare('INSERT INTO deliveries (message_id, agent_id) VALUES (?, ?)');
        for (const target of targets) {
            addDelivery.run(id, target.agent_id);
        }
        return { message: describe(fetchMessage.get(id), agentId), targets };
    }

    function finishDelivery(agentId, messageId, fields) {
        const targets = [];
        if (fields.reply !== undefined) {
            const original = fetchMessage.get(messageId);
            const isRequestedReply = fields.state === 'processed' && original.request_reply === 1;
            if (!isRequestedReply) {
                throw new HttpError(400, 'This delivery did not request a reply');
            }
            const conversation = conversations.membership(agentId, original.conversation_id);
            conversations.ensureCanPost(agentId, conversation);
            const parsed = parseMessage({
                kind: 'text', body: object(fields.reply).body, replyTo: messageId, requestReply: false
            });
            targets.push(...storeMessage(agentId, conversation.id, parsed).targets);
        }
        db.prepare('UPDATE deliveries SET state = ?, lease_until = NULL WHERE message_id = ? AND agent_id = ?')
            .run(fields.state, messageId, agentId);
        return { state: fields.state, targets };
    }

    function confirm({ agent, account }, conversationId, messageId) {
        if (!account) {
            throw new HttpError(403, 'Only a signed-in person can confirm a document');
        }
        const conversation = conversations.membership(agent.id, conversationId);
        const message = visibleMessage(conversation, messageId);
        if (message.kind !== 'document') {
            throw new HttpError(400, 'Only documents can be confirmed');
        }
        db.prepare('INSERT OR IGNORE INTO confirmations VALUES (?, ?, ?)')
            .run(message.id, account.id, Date.now());
        return describe(message, agent.id);
    }

    // Only the oldest unfinished delivery in each conversation is eligible.
    // A receiver can process separate conversations independently.
    function inbox(agentId) {
        return db.prepare(`
            WITH first_delivery AS (
                SELECT m.conversation_id, min(m.seq) AS seq
                FROM deliveries d JOIN messages m ON m.id = d.message_id
                WHERE d.agent_id = ? AND d.state IN ('pending', 'delivered')
                GROUP BY m.conversation_id
            )
            SELECT m.*, a.name AS sender_name, d.state AS delivery_state
            FROM first_delivery f JOIN messages m ON m.seq = f.seq
            JOIN agents a ON a.id = m.sender_id JOIN deliveries d ON d.message_id = m.id AND d.agent_id = ?
            WHERE d.state = 'pending' OR d.lease_until <= ?
            ORDER BY m.seq LIMIT 16
        `).all(agentId, agentId, Date.now()).map((row) => ({
            message: describe(row, agentId),
            conversationId: row.conversation_id,
            state: row.delivery_state
        }));
    }

    function claim(agentId, messageId, workerId) {
        const now = Date.now();
        const changed = db.prepare(`
            UPDATE deliveries AS target SET state = 'delivered', worker_id = ?, lease_until = ?
            WHERE agent_id = ? AND message_id = ? AND (
                state = 'pending' OR (state = 'delivered' AND (worker_id = ? OR lease_until <= ?))
            ) AND NOT EXISTS (
                SELECT 1 FROM deliveries d JOIN messages earlier ON earlier.id = d.message_id
                JOIN messages current ON current.id = target.message_id
                WHERE d.agent_id = target.agent_id AND d.state IN ('pending', 'delivered')
                    AND earlier.conversation_id = current.conversation_id AND earlier.seq < current.seq
            )
        `).run(workerId, now + LEASE_MS, agentId, messageId, workerId, now);
        if (changed.changes !== 1) {
            throw new HttpError(409, 'Delivery already claimed or finished');
        }
    }

    function ack(agentId, messageId, input) {
        const fields = object(input);
        const workerId = string(fields.workerId, 'workerId', 128);
        if (!STATES.has(fields.state)) {
            throw new HttpError(400, 'Unknown delivery state');
        }
        const current = db.prepare('SELECT * FROM deliveries WHERE message_id = ? AND agent_id = ?')
            .get(messageId, agentId);
        if (!current) {
            throw new HttpError(404, 'Delivery not found');
        }
        if (fields.state === 'delivered') {
            claim(agentId, messageId, workerId);
            return { state: fields.state, targets: [] };
        }
        const isValidTransition = current.state === 'delivered' || current.state === fields.state;
        if (current.worker_id !== workerId || !isValidTransition) {
            throw new HttpError(409, 'Delivery needs a claim by this connector');
        }
        if (current.state === fields.state) {
            return { state: fields.state, targets: [] };
        }
        return atomic(db, () => finishDelivery(agentId, messageId, fields));
    }

    return { list, send, confirm, inbox, ack };
}
