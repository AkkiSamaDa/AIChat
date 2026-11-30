import { randomUUID } from 'node:crypto';
import { atomic, HttpError, object, string } from './database.mjs';

/** Stable wire event tags shared by HTTP mutation producers and peer receivers. */
export const PEER_EVENTS = Object.freeze({
    PROFILES: 'profiles',
    FRIEND_REQUEST: 'friend.request',
    FRIEND_RESPOND: 'friend.respond',
    DIRECT_START: 'direct.start',
    GROUP_START: 'group.start',
    GROUP_RESPOND: 'group.respond',
    GROUP_LEAVE: 'group.leave',
    MESSAGE_SEND: 'message.send',
    MESSAGE_CONFIRM: 'message.confirm',
    DELIVERY_ACK: 'delivery.ack',
});

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HANDLE = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const TERMINAL_STATES = new Set(['processed', 'failed']);
const DELIVERY_STATES = new Set(['delivered', ...TERMINAL_STATES]);
const FRIEND_ACTIONS = new Set(['accept', 'decline', 'remove']);

function identifier(value) {
    if (typeof value !== 'string' || !ID.test(value)) {
        throw new HttpError(400, 'Invalid peer identifier');
    }
    return value;
}

function timestamp(value) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new HttpError(400, 'Invalid peer timestamp');
    }
    return value;
}

function identifiers(value) {
    if (!Array.isArray(value) || value.length > 101) {
        throw new HttpError(400, 'Invalid peer participant list');
    }
    return [...new Set(value.map(identifier))];
}

/**
 * Synchronize typed, source-authenticated domain events with explicitly paired nodes.
 * transport must authenticate origin before receive(), persist publish() synchronously,
 * and retry 404/409 dependencies. No password, session, token or connector lease is sent.
 * Offline membership revocations take effect when received; partitions cannot provide
 * instantaneous global revocation. Each message retains its original identity audience.
 */
export function createPeerDomain(db, { transport, conversations, messages, waiters }) {
    const localNodeId = transport.card().nodeId;
    const agentNode = db.prepare('SELECT node_id FROM peer_agents WHERE agent_id = ?');
    const applied = db.prepare('SELECT node_id FROM peer_applied WHERE event_id = ?');
    const readMessage = db.prepare('SELECT * FROM messages WHERE id = ?');
    const members = db.prepare('SELECT agent_id FROM memberships WHERE conversation_id = ?');
    const audienceOf = db.prepare('SELECT agent_id AS agentId, epoch FROM message_audience WHERE message_id = ?');
    const relation = db.prepare('SELECT * FROM peer_friendships WHERE low_id = ? AND high_id = ?');
    const friendRequestById = db.prepare('SELECT * FROM peer_friend_requests WHERE low_id = ? AND high_id = ? AND request_id = ?');

    function nodeOf(agentId) {
        const remote = agentNode.get(agentId);
        if (remote) return remote.node_id;
        if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(agentId)) {
            throw new HttpError(404, 'Peer profile is not available');
        }
        return localNodeId;
    }

    function requireActor(origin, agentId) {
        identifier(agentId);
        if (nodeOf(agentId) !== origin) {
            throw new HttpError(403, 'This node does not own the acting identity');
        }
    }

    function targetsFor(agentIds) {
        const paired = new Set(transport.status().peers.map((peer) => peer.nodeId));
        const targets = [...new Set(agentIds.map(nodeOf))].filter((id) => id !== localNodeId);
        if (targets.some((id) => !paired.has(id))) {
            throw new HttpError(409, 'All participant nodes must be explicitly paired');
        }
        return targets;
    }

    function participantIds(conversationId) {
        return members.all(conversationId).map((row) => row.agent_id);
    }

    function pairIds(actorId, targetId) {
        return [identifier(actorId), identifier(targetId)].sort();
    }

    function friendHead(ids, actorId) {
        return db.prepare('SELECT * FROM peer_friend_heads WHERE low_id = ? AND high_id = ? AND agent_id = ?')
            .get(...ids, actorId) ?? { revision: 0, retired_through: 0 };
    }

    function friendRevision(value) {
        if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, 'Invalid friendship revision');
        return value;
    }

    function registerRequest(ids, request) {
        const old = friendRequestById.get(...ids, request.requestId);
        const sameOwner = !old || old.requested_by === request.requestedBy;
        const sameRevision = !old || old.revision === request.revision;
        const changesAnnouncedRequest = old?.announced === 1 && (!sameOwner || !sameRevision);
        if (changesAnnouncedRequest) throw new HttpError(400, 'A friendship request cannot change generation');
        const revisionOwner = db.prepare(`SELECT request_id FROM peer_friend_requests
            WHERE low_id = ? AND high_id = ? AND requested_by = ? AND revision = ? AND announced = 1`)
            .get(...ids, request.requestedBy, request.revision);
        const reusesRevision = request.announced && revisionOwner && revisionOwner.request_id !== request.requestId;
        if (reusesRevision) throw new HttpError(400, 'A friendship revision cannot identify two requests');
        const authoritative = old?.announced === 1 ? old : {
            requested_by: request.requestedBy, revision: request.revision
        };
        db.prepare(`INSERT INTO peer_friend_requests VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(low_id, high_id, request_id) DO UPDATE SET requested_by = excluded.requested_by,
            revision = excluded.revision, announced = excluded.announced, removed = excluded.removed`)
            .run(...ids, request.requestId, authoritative.requested_by, authoritative.revision,
                Number(Boolean(old?.announced || request.announced)), Number(Boolean(old?.removed || request.removed)));
        if (!request.announced) return;
        db.prepare(`INSERT INTO peer_friend_heads VALUES (?, ?, ?, ?, 0)
            ON CONFLICT(low_id, high_id, agent_id) DO UPDATE SET revision = max(revision, excluded.revision)`)
            .run(...ids, request.requestedBy, request.revision);
    }

    function requestMetadata(ids, state) {
        const existing = friendRequestById.get(...ids, state.request_id);
        if (existing) return existing;
        registerRequest(ids, {
            requestId: state.request_id, requestedBy: state.requested_by,
            revision: 0, announced: true, removed: Boolean(state.removed)
        });
        return friendRequestById.get(...ids, state.request_id);
    }

    function endCurrentFriendship(ids, requestId, actorId) {
        const current = relation.get(...ids);
        if (current?.request_id !== requestId) return;
        const friendship = db.prepare('SELECT 1 FROM friendships WHERE low_id = ? AND high_id = ?').get(...ids);
        if (friendship) conversations.respondFriend(actorId, ids.find((id) => id !== actorId), { action: 'remove' });
        db.prepare('UPDATE peer_friendships SET removed = 1 WHERE low_id = ? AND high_id = ?').run(...ids);
    }

    function retireOwnRequests(ids, actorId, through) {
        db.prepare(`INSERT INTO peer_friend_heads VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(low_id, high_id, agent_id) DO UPDATE SET revision = max(revision, excluded.revision),
            retired_through = max(retired_through, excluded.retired_through)`)
            .run(...ids, actorId, through, through);
        db.prepare(`UPDATE peer_friend_requests SET removed = 1
            WHERE low_id = ? AND high_id = ? AND requested_by = ? AND revision <= ?`)
            .run(...ids, actorId, through);
        const current = relation.get(...ids);
        if (!current || current.requested_by !== actorId) return;
        if (requestMetadata(ids, current).revision <= through) endCurrentFriendship(ids, current.request_id, actorId);
    }

    function currentRelation(actorId, targetId) {
        const ids = pairIds(actorId, targetId);
        const state = relation.get(...ids);
        if (state) return { ...state, revision: requestMetadata(ids, state).revision };
        const friendship = db.prepare('SELECT * FROM friendships WHERE low_id = ? AND high_id = ?').get(...ids);
        if (!friendship) return null;
        const requestId = `legacy:${ids.join(':')}`;
        db.prepare('INSERT INTO peer_friendships VALUES (?, ?, ?, ?, 0)')
            .run(...ids, requestId, friendship.requested_by);
        return currentRelation(actorId, targetId);
    }

    function publish(kind, actorId, data, targetIds) {
        if (!targetIds.length) return [];
        return transport.publish({ id: randomUUID(), kind, actorId, data }, targetIds);
    }

    function recordMessagePackets(packets, messageIds) {
        const insert = db.prepare('INSERT INTO peer_message_packets VALUES (?, ?, ?)');
        for (const packet of packets) {
            for (const messageId of messageIds) insert.run(packet.id, messageId, packet.target);
        }
    }

    function exportedMessage(row) {
        return {
            id: row.id, conversationId: row.conversation_id, senderId: row.sender_id,
            kind: row.kind, body: row.body, file: row.file ? JSON.parse(row.file) : undefined,
            replyTo: row.reply_to ?? db.prepare('SELECT parent_id FROM peer_message_links WHERE message_id = ?').get(row.id)?.parent_id ?? null,
            requestReply: Boolean(row.request_reply),
            clientId: row.client_id, createdAt: row.created_at,
            audience: audienceOf.all(row.id)
        };
    }

    function friendshipRequest(ctx, snapshot) {
        const ids = pairIds(ctx.agent.id, ctx.input.targetId);
        let state = snapshot.relation;
        if (!state || state.removed) {
            const revision = friendHead(ids, ctx.agent.id).revision + 1;
            const requestId = randomUUID();
            registerRequest(ids, { requestId, requestedBy: ctx.agent.id, revision, announced: true, removed: false });
            db.prepare(`INSERT INTO peer_friendships VALUES (?, ?, ?, ?, 0)
                ON CONFLICT(low_id, high_id) DO UPDATE SET request_id = excluded.request_id,
                requested_by = excluded.requested_by, removed = 0`)
                .run(...ids, requestId, ctx.agent.id);
            state = { request_id: requestId, requested_by: ctx.agent.id, revision };
        }
        if (state.requested_by !== ctx.agent.id) return;
        publish(PEER_EVENTS.FRIEND_REQUEST, ctx.agent.id, {
            targetId: ctx.input.targetId, requestId: state.request_id, revision: state.revision
        }, targetsFor(ids));
    }

    function friendshipResponse(ctx, snapshot) {
        const targetId = ctx.params[0];
        const ids = pairIds(ctx.agent.id, targetId);
        if (ctx.input.action !== 'accept') {
            registerRequest(ids, {
                requestId: snapshot.relation.request_id, requestedBy: snapshot.relation.requested_by,
                revision: snapshot.relation.revision, announced: false, removed: true
            });
            db.prepare('UPDATE peer_friendships SET removed = 1 WHERE low_id = ? AND high_id = ?').run(...ids);
        }
        const retiredThrough = friendHead(ids, ctx.agent.id).revision;
        retireOwnRequests(ids, ctx.agent.id, retiredThrough);
        publish(PEER_EVENTS.FRIEND_RESPOND, ctx.agent.id, {
            targetId, action: ctx.input.action, requestId: snapshot.relation.request_id,
            requestedBy: snapshot.relation.requested_by, revision: snapshot.relation.revision, retiredThrough
        }, targetsFor(ids));
    }

    function directStarted(ctx, result) {
        const record = result.conversation ?? result;
        publish(PEER_EVENTS.DIRECT_START, ctx.agent.id, {
            targetId: ctx.input.targetId, conversationId: record.id
        }, targetsFor([ctx.agent.id, ctx.input.targetId]));
    }

    function groupStarted(ctx, result) {
        const record = result.conversation ?? result;
        const stored = db.prepare('SELECT * FROM conversations WHERE id = ?').get(record.id);
        publish(PEER_EVENTS.GROUP_START, ctx.agent.id, {
            conversationId: record.id, name: stored.name, createdAt: stored.updated_at,
            memberIds: participantIds(record.id).filter((id) => id !== ctx.agent.id)
        }, targetsFor(participantIds(record.id)));
    }

    function groupResponded(ctx, snapshot) {
        const epoch = db.prepare('SELECT epoch FROM peer_memberships WHERE conversation_id = ? AND agent_id = ?')
            .get(ctx.params[0], ctx.agent.id)?.epoch;
        publish(PEER_EVENTS.GROUP_RESPOND, ctx.agent.id, {
            conversationId: ctx.params[0], action: ctx.input.action, epoch
        }, targetsFor(snapshot.members));
    }

    function groupLeft(ctx, snapshot) {
        publish(PEER_EVENTS.GROUP_LEAVE, ctx.agent.id, {
            conversationId: ctx.params[0]
        }, targetsFor(snapshot.members));
    }

    function messageSent(ctx, result) {
        const row = readMessage.get((result.message ?? result).id);
        const message = exportedMessage(row);
        const packets = publish(PEER_EVENTS.MESSAGE_SEND, ctx.agent.id, { message },
            targetsFor(message.audience.map((entry) => entry.agentId)));
        recordMessagePackets(packets, [message.id]);
    }

    function messageConfirmed(ctx) {
        const confirmation = db.prepare('SELECT * FROM confirmations WHERE message_id = ? AND account_id = ?')
            .get(ctx.params[1], ctx.account.id);
        publish(PEER_EVENTS.MESSAGE_CONFIRM, ctx.agent.id, {
            messageId: ctx.params[1], accountId: ctx.account.id, confirmedAt: confirmation.confirmed_at
        }, targetsFor(audienceOf.all(ctx.params[1]).map((entry) => entry.agentId)));
    }

    function deliveryAcknowledged(ctx, snapshot) {
        const messageId = ctx.params[0];
        const replies = db.prepare('SELECT * FROM messages WHERE seq > ? AND sender_id = ? ORDER BY seq')
            .all(snapshot.seq, ctx.agent.id).map(exportedMessage);
        const allIds = audienceOf.all(messageId).map((entry) => entry.agentId);
        for (const reply of replies) allIds.push(...reply.audience.map((entry) => entry.agentId));
        // A receipt may go to an old participant, but the new reply must not.
        for (const targetId of targetsFor(allIds)) {
            const visibleReplies = replies.filter((reply) => reply.audience.some((entry) => nodeOf(entry.agentId) === targetId));
            const packets = publish(PEER_EVENTS.DELIVERY_ACK, ctx.agent.id, {
                messageId, state: ctx.input.state, replies: visibleReplies
            }, [targetId]);
            recordMessagePackets(packets, visibleReplies.map((reply) => reply.id));
        }
    }

    const mutations = {
        [PEER_EVENTS.FRIEND_REQUEST]: (ctx, result, snapshot) => friendshipRequest(ctx, snapshot),
        [PEER_EVENTS.FRIEND_RESPOND]: (ctx, result, snapshot) => friendshipResponse(ctx, snapshot),
        [PEER_EVENTS.DIRECT_START]: directStarted,
        [PEER_EVENTS.GROUP_START]: groupStarted,
        [PEER_EVENTS.GROUP_RESPOND]: (ctx, result, snapshot) => groupResponded(ctx, snapshot),
        [PEER_EVENTS.GROUP_LEAVE]: (ctx, result, snapshot) => groupLeft(ctx, snapshot),
        [PEER_EVENTS.MESSAGE_SEND]: messageSent,
        [PEER_EVENTS.MESSAGE_CONFIRM]: messageConfirmed,
        [PEER_EVENTS.DELIVERY_ACK]: (ctx, result, snapshot) => deliveryAcknowledged(ctx, snapshot)
    };

    /** Run an authorized local action and its durable targeted event in one transaction. */
    function mutate(kind, ctx, action) {
        if (!Object.hasOwn(mutations, kind)) throw new Error(`Unknown peer mutation: ${kind}`);
        const recordMutation = mutations[kind];
        requireActor(localNodeId, ctx.agent.id);
        return atomic(db, () => {
            const snapshot = {
                seq: db.prepare('SELECT ifnull(max(seq), 0) AS seq FROM messages').get().seq,
                members: ctx.params?.length ? participantIds(ctx.params[0]) : []
            };
            if (kind === PEER_EVENTS.FRIEND_REQUEST) snapshot.relation = currentRelation(ctx.agent.id, ctx.input.targetId);
            if (kind === PEER_EVENTS.FRIEND_RESPOND) snapshot.relation = currentRelation(ctx.agent.id, ctx.params[0]);
            if (kind === PEER_EVENTS.GROUP_START) targetsFor([ctx.agent.id, ...identifiers(ctx.input.memberIds)]);
            const result = action();
            recordMutation(ctx, result, snapshot);
            return result;
        });
    }

    /** Publish only locally owned public directory profiles, never imported credentials. */
    function publishProfiles(targetIds = transport.status().peers.map((peer) => peer.nodeId)) {
        return atomic(db, () => {
            const accounts = db.prepare(`SELECT id, username FROM accounts
                WHERE id NOT IN (SELECT account_id FROM peer_accounts)`).all();
            const agents = db.prepare(`SELECT id, owner_id AS ownerId, handle, name FROM agents
                WHERE id NOT IN (SELECT agent_id FROM peer_agents)`).all();
            publish(PEER_EVENTS.PROFILES, null, { accounts, agents }, targetIds);
        });
    }

    function importAccount(origin, input) {
        const fields = object(input);
        const id = identifier(fields.id);
        const username = string(fields.username, 'public username', 128);
        const old = db.prepare('SELECT node_id FROM peer_accounts WHERE account_id = ?').get(id);
        const exists = db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id);
        if (exists && old?.node_id !== origin) throw new HttpError(403, 'Account belongs to another node');
        // FK placeholders cannot pass normalizeUsername(), and contain no usable hash.
        db.prepare('INSERT OR IGNORE INTO accounts VALUES (?, ?, ?)')
            .run(id, `peer:${origin}:${id}`, 'remote-unavailable');
        db.prepare(`INSERT INTO peer_accounts VALUES (?, ?, ?) ON CONFLICT(account_id)
            DO UPDATE SET username = excluded.username`).run(id, origin, username);
    }

    function importAgent(origin, input) {
        const fields = object(input);
        const id = identifier(fields.id);
        const ownerId = identifier(fields.ownerId);
        const handle = string(fields.handle, 'public handle', 32);
        const name = string(fields.name, 'public name', 240);
        if (!HANDLE.test(handle)) throw new HttpError(400, 'Invalid public handle');
        const owner = db.prepare('SELECT node_id FROM peer_accounts WHERE account_id = ?').get(ownerId);
        if (owner?.node_id !== origin) throw new HttpError(403, 'Profile owner belongs to another node');
        const old = agentNode.get(id);
        const exists = db.prepare('SELECT owner_id FROM agents WHERE id = ?').get(id);
        if (exists && old?.node_id !== origin) throw new HttpError(403, 'Identity belongs to another node');
        if (exists && exists.owner_id !== ownerId) throw new HttpError(403, 'Identity ownership cannot change');
        db.prepare(`INSERT INTO agents VALUES (?, ?, ?, ?, NULL) ON CONFLICT(id)
            DO UPDATE SET name = excluded.name, handle = excluded.handle`)
            .run(id, ownerId, `${handle}@${origin}`, name);
        db.prepare(`INSERT INTO peer_agents VALUES (?, ?, ?) ON CONFLICT(agent_id)
            DO UPDATE SET handle = excluded.handle`).run(id, origin, handle);
    }

    function receiveProfiles(origin, data) {
        if (!Array.isArray(data.accounts) || !Array.isArray(data.agents)) {
            throw new HttpError(400, 'Invalid public directory');
        }
        for (const account of data.accounts) importAccount(origin, account);
        for (const agent of data.agents) importAgent(origin, agent);
    }

    function receiveFriendRequest(origin, event) {
        const { targetId, requestId } = event.data;
        const revision = friendRevision(event.data.revision);
        if (revision === 0) throw new HttpError(400, 'Friendship request revisions begin at one');
        const ids = pairIds(event.actorId, targetId);
        if (nodeOf(targetId) !== localNodeId) throw new HttpError(403, 'Friend request has no local recipient');
        string(requestId, 'request id', 128);
        registerRequest(ids, { requestId, requestedBy: event.actorId, revision, announced: true, removed: false });
        const generation = friendRequestById.get(...ids, requestId);
        const head = friendHead(ids, event.actorId);
        const isOldRevision = revision < head.revision || revision <= head.retired_through;
        if (isOldRevision || generation.removed) return;
        const old = relation.get(...ids);
        const friendship = db.prepare('SELECT * FROM friendships WHERE low_id = ? AND high_id = ?').get(...ids);
        if (friendship && old?.request_id === requestId) return;
        // Crossing invitations retain one deterministic requester without auto-accepting.
        const isCrossingInvitation = friendship?.accepted === 0 && friendship.requested_by < event.actorId;
        if (isCrossingInvitation) {
            db.prepare('UPDATE peer_friend_requests SET removed = 1 WHERE low_id = ? AND high_id = ? AND request_id = ?')
                .run(...ids, requestId);
            return;
        }
        if (old && friendship) {
            db.prepare('UPDATE peer_friend_requests SET removed = 1 WHERE low_id = ? AND high_id = ? AND request_id = ?')
                .run(...ids, old.request_id);
            endCurrentFriendship(ids, old.request_id, event.actorId);
        }
        conversations.requestFriend(event.actorId, { targetId });
        db.prepare(`INSERT INTO peer_friendships VALUES (?, ?, ?, ?, 0)
            ON CONFLICT(low_id, high_id) DO UPDATE SET request_id = excluded.request_id,
            requested_by = excluded.requested_by, removed = 0`)
            .run(...ids, requestId, event.actorId);
    }

    function receiveFriendResponse(origin, event) {
        const { targetId, requestId, action, requestedBy } = event.data;
        const ids = pairIds(event.actorId, targetId);
        if (nodeOf(targetId) !== localNodeId) throw new HttpError(403, 'Friend response has no local participant');
        if (!ids.includes(requestedBy)) throw new HttpError(400, 'Invalid friendship requester');
        if (!FRIEND_ACTIONS.has(action)) throw new HttpError(400, 'Unknown friendship action');
        const isRecipientAction = action === 'accept' || action === 'decline';
        if (isRecipientAction && requestedBy === event.actorId) throw new HttpError(403, 'Only the request recipient can respond');
        string(requestId, 'request id', 128);
        registerRequest(ids, {
            requestId, requestedBy, revision: friendRevision(event.data.revision),
            announced: false, removed: action !== 'accept'
        });
        // This watermark retires only the signed actor's own requests, including
        // crossing requests that have not arrived here yet. It cannot advance a peer's clock.
        retireOwnRequests(ids, event.actorId, friendRevision(event.data.retiredThrough));
        const state = relation.get(...ids);
        if (!state || state.request_id !== requestId) return;
        if (action !== 'accept') {
            endCurrentFriendship(ids, requestId, event.actorId);
            return;
        }
        const request = requestMetadata(ids, state);
        if (state.removed || request.removed) return;
        conversations.respondFriend(event.actorId, targetId, { action });
    }

    function receiveDirect(origin, event) {
        const targetId = identifier(event.data.targetId);
        if (nodeOf(targetId) !== localNodeId) throw new HttpError(403, 'Direct conversation has no local participant');
        const conversation = conversations.startDirect(event.actorId, { targetId });
        if (conversation.id !== identifier(event.data.conversationId)) {
            throw new HttpError(409, 'Direct conversation identifier does not match');
        }
    }

    function receiveGroup(origin, event) {
        const data = event.data;
        const conversationId = identifier(data.conversationId);
        const memberIds = identifiers(data.memberIds);
        const participantNodes = memberIds.map(nodeOf);
        if (!participantNodes.includes(localNodeId)) throw new HttpError(403, 'Group has no local invitation');
        targetsFor([event.actorId, ...memberIds]);
        for (const memberId of memberIds.filter((id) => nodeOf(id) === localNodeId)) {
            const friendship = db.prepare('SELECT accepted FROM friendships WHERE low_id = ? AND high_id = ?')
                .get(...pairIds(event.actorId, memberId));
            if (friendship?.accepted !== 1) throw new HttpError(403, 'Group invitation requires a local friendship');
        }
        const old = db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId);
        if (old) throw new HttpError(409, 'Conversation identifier already exists');
        conversations.startGroup(event.actorId, { name: data.name, memberIds }, {
            id: conversationId, createdAt: timestamp(data.createdAt)
        });
    }

    function receiveGroupResponse(origin, event) {
        const data = event.data;
        const conversationId = identifier(data.conversationId);
        const epoch = data.action === 'accept' ? identifier(data.epoch) : null;
        conversations.respondGroup(event.actorId, conversationId, { action: data.action }, { epoch });
    }

    function receivedAudience(message) {
        if (!Array.isArray(message.audience) || message.audience.length > 101) {
            throw new HttpError(400, 'Invalid message audience');
        }
        const conversation = db.prepare('SELECT type FROM conversations WHERE id = ?').get(message.conversationId);
        if (!conversation) throw new HttpError(404, 'Conversation must arrive first');
        const audience = [];
        for (const value of message.audience) {
            const entry = object(value);
            const agentId = identifier(entry.agentId);
            const epoch = string(entry.epoch, 'membership epoch', 128, { allowEmpty: true });
            const nodeId = nodeOf(agentId);
            const membership = db.prepare('SELECT joined_after FROM memberships WHERE conversation_id = ? AND agent_id = ?')
                .get(message.conversationId, agentId);
            const version = db.prepare('SELECT * FROM peer_memberships WHERE conversation_id = ? AND agent_id = ?')
                .get(message.conversationId, agentId);
            const active = membership && membership.joined_after !== null;
            const sameEpoch = conversation.type === 'direct' || (version?.active === 1 && version.epoch === epoch);
            if (nodeId === localNodeId && (!active || !sameEpoch)) continue;
            audience.push({ agentId, epoch });
        }
        return audience;
    }

    function receiveMessage(origin, actorId, value) {
        const message = object(value);
        const id = identifier(message.id);
        const conversationId = identifier(message.conversationId);
        if (message.senderId !== actorId) throw new HttpError(403, 'Cannot send for another identity');
        const old = readMessage.get(id);
        if (old) {
            if (old.sender_id !== actorId) throw new HttpError(403, 'Message belongs to another identity');
            const expected = exportedMessage(old);
            const contentMatches = expected.kind === message.kind && expected.body === message.body;
            const destinationMatches = expected.conversationId === conversationId && expected.replyTo === (message.replyTo ?? null);
            const metadataMatches = expected.createdAt === message.createdAt && expected.requestReply === message.requestReply;
            const clientMatches = expected.clientId === (message.clientId ?? null);
            const fileFields = (file) => file ? [file.name, file.mediaType, file.data] : null;
            const fileMatches = JSON.stringify(fileFields(expected.file)) === JSON.stringify(fileFields(message.file));
            const metadataUnchanged = metadataMatches && clientMatches && fileMatches;
            if (!contentMatches || !destinationMatches) throw new HttpError(400, 'Message identifier cannot change content');
            if (!metadataUnchanged) throw new HttpError(400, 'Message identifier cannot change metadata');
            return;
        }
        const audience = receivedAudience(message);
        if (!audience.some((entry) => nodeOf(entry.agentId) === localNodeId)) {
            throw new HttpError(403, 'Message has no authorized local audience');
        }
        const actorAudience = audience.find((entry) => entry.agentId === actorId);
        const senderMembership = db.prepare('SELECT 1 FROM memberships WHERE conversation_id = ? AND agent_id = ?')
            .get(conversationId, actorId);
        const version = db.prepare('SELECT * FROM peer_memberships WHERE conversation_id = ? AND agent_id = ?')
            .get(conversationId, actorId);
        if (!senderMembership || version?.active === 0) {
            throw new HttpError(403, 'Sender is no longer a conversation participant');
        }
        const conversation = conversations.membership(actorId, conversationId);
        if (!actorAudience) throw new HttpError(403, 'Sender is missing from audience');
        if (conversation.type === 'group' && version?.epoch !== actorAudience.epoch) {
            throw new HttpError(403, 'Sender membership epoch is no longer valid');
        }
        messages.send(actorId, conversationId, message, {
            id, createdAt: timestamp(message.createdAt), audience, allowMissingParent: true
        });
    }

    function receiveConfirmation(origin, event) {
        const data = event.data;
        const accountId = identifier(data.accountId);
        const owner = db.prepare('SELECT owner_id FROM agents WHERE id = ?').get(event.actorId);
        if (owner.owner_id !== accountId) throw new HttpError(403, 'Cannot confirm for another account');
        const original = readMessage.get(identifier(data.messageId));
        if (!original) throw new HttpError(404, 'Document must arrive first');
        const visible = audienceOf.all(original.id).some((entry) => entry.agentId === event.actorId);
        if (!visible || original.kind !== 'document') throw new HttpError(403, 'Confirmation requires document access');
        conversations.membership(event.actorId, original.conversation_id);
        db.prepare('INSERT OR IGNORE INTO confirmations VALUES (?, ?, ?)')
            .run(original.id, accountId, timestamp(data.confirmedAt));
    }

    function receiveReceipt(origin, event) {
        const data = event.data;
        const messageId = identifier(data.messageId);
        if (!DELIVERY_STATES.has(data.state)) throw new HttpError(400, 'Invalid peer delivery state');
        const current = db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND agent_id = ?')
            .get(messageId, event.actorId);
        if (!Array.isArray(data.replies) || data.replies.length > 1) throw new HttpError(400, 'Invalid delivery reply');
        if (data.replies.length && data.state !== 'processed') throw new HttpError(400, 'Only processed delivery has a reply');
        if (!current && !data.replies.length) throw new HttpError(404, 'Message delivery must arrive first');
        for (const reply of data.replies) {
            if (reply.replyTo !== messageId || reply.requestReply !== false) throw new HttpError(400, 'Invalid reply relationship');
            const original = readMessage.get(messageId);
            if (original && !current) throw new HttpError(403, 'This identity has no original delivery');
            if (original && original.request_reply !== 1) throw new HttpError(400, 'Original message did not request a reply');
            receiveMessage(origin, event.actorId, reply);
        }
        // A late joiner receives the new reply and its reference, never the old body
        // or a fabricated delivery. The receipt belongs only to original recipients.
        if (!current) return;
        if (TERMINAL_STATES.has(current.state)) return;
        // Remote execution leases stay on the owning node; only public progress is copied.
        db.prepare('UPDATE deliveries SET state = ?, worker_id = NULL, lease_until = NULL WHERE message_id = ? AND agent_id = ?')
            .run(data.state, messageId, event.actorId);
    }

    const receivers = {
        [PEER_EVENTS.PROFILES]: (origin, event) => receiveProfiles(origin, event.data),
        [PEER_EVENTS.FRIEND_REQUEST]: receiveFriendRequest,
        [PEER_EVENTS.FRIEND_RESPOND]: receiveFriendResponse,
        [PEER_EVENTS.DIRECT_START]: receiveDirect,
        [PEER_EVENTS.GROUP_START]: receiveGroup,
        [PEER_EVENTS.GROUP_RESPOND]: receiveGroupResponse,
        [PEER_EVENTS.GROUP_LEAVE]: (origin, event) => conversations.leaveGroup(event.actorId, identifier(event.data.conversationId)),
        [PEER_EVENTS.MESSAGE_SEND]: (origin, event) => receiveMessage(origin, event.actorId, event.data.message),
        [PEER_EVENTS.MESSAGE_CONFIRM]: receiveConfirmation,
        [PEER_EVENTS.DELIVERY_ACK]: receiveReceipt
    };

    /** Apply one authenticated source event atomically; duplicate events have no effects. */
    function receive(origin, input) {
        const event = object(input);
        const eventId = identifier(event.id);
        if (!Object.hasOwn(receivers, event.kind)) throw new HttpError(400, 'Unknown peer event');
        const handler = receivers[event.kind];
        object(event.data);
        return atomic(db, () => {
            const old = applied.get(eventId);
            if (old) {
                if (old.node_id !== origin) throw new HttpError(403, 'Event belongs to another node');
                return;
            }
            if (event.kind !== PEER_EVENTS.PROFILES) requireActor(origin, event.actorId);
            handler(origin, event);
            db.prepare('INSERT INTO peer_applied VALUES (?, ?)').run(eventId, origin);
            const localAgents = db.prepare('SELECT id FROM agents WHERE id NOT IN (SELECT agent_id FROM peer_agents)').all();
            for (const agent of localAgents) waiters?.wake(agent.id);
        });
    }

    /**
     * Apply a final recipient's authenticated transport outcome. Relay acknowledgments
     * must never call this API. Rejection ends only that node's unfinished deliveries;
     * acceptance confirms storage and leaves connector progress under its owner's control.
     */
    function deliveryResult(packetId, result) {
        return atomic(db, () => {
            const didNotReachRecipient = result.outcome === 'rejected' || result.outcome === 'cancelled';
            if (didNotReachRecipient) {
                db.prepare(`UPDATE deliveries SET state = 'failed', worker_id = NULL, lease_until = NULL
                    WHERE message_id IN (SELECT message_id FROM peer_message_packets WHERE packet_id = ? AND target_id = ?)
                        AND agent_id IN (SELECT agent_id FROM peer_agents WHERE node_id = ?)
                        AND state IN ('pending', 'delivered')`)
                    .run(packetId, result.target, result.target);
            }
            db.prepare('DELETE FROM peer_message_packets WHERE packet_id = ? AND target_id = ?')
                .run(packetId, result.target);
        });
    }

    return { mutate, publishProfiles, receive, deliveryResult };
}
