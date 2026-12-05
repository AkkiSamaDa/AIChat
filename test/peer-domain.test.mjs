import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createConversations } from '../src/conversations.mjs';
import { HttpError, openDatabase } from '../src/database.mjs';
import { createMessages } from '../src/messages.mjs';
import { createPeerDomain } from '../src/peer-domain.mjs';

const LOCAL_NODE = 'a'.repeat(64);
const REMOTE_NODE = 'b'.repeat(64);
const OTHER_NODE = 'c'.repeat(64);

function event(kind, actorId, data) {
    return { id: randomUUID(), kind, actorId, data };
}

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'aichat-domain-'));
    const db = openDatabase(join(directory, 'chat.sqlite'));
    t.after(async () => {
        db.close();
        await rm(directory, { recursive: true, force: true });
    });
    const localAccountId = randomUUID();
    const local = { id: randomUUID() };
    const remote = { id: randomUUID(), ownerId: randomUUID(), handle: 'remote-ai', name: 'Remote AI' };
    const other = { id: randomUUID(), ownerId: randomUUID(), handle: 'other-ai', name: 'Other AI' };
    db.prepare('INSERT INTO accounts VALUES (?, ?, ?)').run(localAccountId, 'local', 'fixture-not-a-login-hash');
    db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL)').run(local.id, localAccountId, 'local-ai', 'Local AI');
    const published = [];
    const transport = {
        card: () => ({ nodeId: LOCAL_NODE }),
        status: () => ({ peers: [{ nodeId: REMOTE_NODE }, { nodeId: OTHER_NODE }] }),
        publish(payload, targetIds) {
            const packets = targetIds.map((target) => ({ id: randomUUID(), target }));
            published.push({ payload, packets });
            return packets;
        }
    };
    const conversations = createConversations(db);
    const messages = createMessages(db, conversations);
    const domain = createPeerDomain(db, { transport, conversations, messages });
    for (const [nodeId, agent] of [[REMOTE_NODE, remote], [OTHER_NODE, other]]) {
        domain.receive(nodeId, event('profiles', null, {
            accounts: [{ id: agent.ownerId, username: agent.handle }], agents: [agent]
        }));
    }
    function connect() {
        domain.receive(REMOTE_NODE, event('friend.request', remote.id, {
            targetId: local.id, requestId: randomUUID(), revision: 1
        }));
        const context = { agent: local, input: { action: 'accept' }, params: [remote.id] };
        domain.mutate('friend.respond', context, () => conversations.respondFriend(local.id, remote.id, context.input));
        const directContext = { agent: local, input: { targetId: remote.id }, params: [] };
        return domain.mutate('direct.start', directContext, () => conversations.startDirect(local.id, directContext.input));
    }
    function incoming(conversation, fields = {}) {
        return {
            id: randomUUID(), conversationId: conversation.id, senderId: remote.id,
            kind: 'text', body: 'Remote message', file: undefined, replyTo: null,
            requestReply: false, clientId: null, createdAt: Date.now(),
            audience: [{ agentId: local.id, epoch: '' }, { agentId: remote.id, epoch: '' }],
            ...fields
        };
    }
    function send(conversation, fields = {}) {
        const input = { body: 'Local message', requestReply: false, ...fields };
        const context = { agent: local, input, params: [conversation.id] };
        return domain.mutate('message.send', context, () => messages.send(local.id, conversation.id, input)).message;
    }
    return { db, local, remote, other, domain, conversations, messages, published, transport, connect, incoming, send };
}

test('domain rejects prototype event kinds and actors owned by another node', async (t) => {
    const state = await fixture(t);
    const { db, domain, local, remote, other } = state;
    for (const kind of ['constructor', 'toString', '__proto__']) {
        assert.throws(() => domain.receive(REMOTE_NODE, event(kind, remote.id, {})), { status: 400 });
        let actionRan = false;
        assert.throws(() => domain.mutate(kind, { agent: local }, () => { actionRan = true; }));
        assert.equal(actionRan, false);
    }
    for (const actorId of [local.id, other.id]) {
        assert.throws(() => domain.receive(REMOTE_NODE, event('friend.request', actorId, {
            targetId: remote.id, requestId: randomUUID(), revision: 1
        })), { status: 403 });
    }
    assert.throws(() => domain.receive(REMOTE_NODE, event('profiles', null, {
        accounts: [{ id: db.prepare('SELECT owner_id FROM agents WHERE id = ?').get(local.id).owner_id, username: 'claimed' }],
        agents: []
    })), { status: 403 });
    assert.equal(db.prepare('SELECT count(*) AS total FROM friendships').get().total, 0);
    assert.equal(db.prepare('SELECT count(*) AS total FROM peer_applied').get().total, 2);
});

test('an existing message ID cannot alter immutable content or its sender', async (t) => {
    const { db, domain, local, remote, connect, incoming } = await fixture(t);
    const conversation = connect();
    const message = incoming(conversation);
    domain.receive(REMOTE_NODE, event('message.send', remote.id, { message }));
    domain.receive(REMOTE_NODE, event('message.send', remote.id, { message }));
    const changes = [
        { body: 'Changed body' }, { kind: 'document' }, { conversationId: randomUUID() },
        { replyTo: randomUUID() }, { requestReply: true }, { clientId: 'changed-client' },
        { createdAt: message.createdAt + 1 },
        { file: { name: 'new.txt', mediaType: 'text/plain', data: 'YQ==' } }
    ];
    for (const fields of changes) {
        assert.throws(() => domain.receive(REMOTE_NODE, event('message.send', remote.id, {
            message: { ...message, ...fields }
        })), { status: 400 });
    }
    assert.throws(() => domain.receive(REMOTE_NODE, event('message.send', remote.id, {
        message: { ...message, senderId: local.id }
    })), { status: 403 });
    assert.equal(db.prepare('SELECT body FROM messages WHERE id = ?').get(message.id).body, message.body);
    assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 1);
});

test('final transport rejection fails only that recipient and preserves terminal deliveries', async (t) => {
    const { db, domain, remote, published, connect, send } = await fixture(t);
    const conversation = connect();
    const rejected = send(conversation);
    const packet = published.at(-1).packets[0];
    domain.deliveryResult(packet.id, { outcome: 'rejected', target: OTHER_NODE });
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(rejected.id).state, 'pending');
    domain.deliveryResult(packet.id, { outcome: 'rejected', target: REMOTE_NODE });
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(rejected.id).state, 'failed');

    const processed = send(conversation);
    const processedPacket = published.at(-1).packets[0];
    db.prepare("UPDATE deliveries SET state = 'processed' WHERE message_id = ? AND agent_id = ?").run(processed.id, remote.id);
    domain.deliveryResult(processedPacket.id, { outcome: 'rejected', target: REMOTE_NODE });
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(processed.id).state, 'processed');

    const stored = send(conversation);
    domain.deliveryResult(published.at(-1).packets[0].id, { outcome: 'accepted', target: REMOTE_NODE });
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(stored.id).state, 'pending');
    assert.equal(db.prepare('SELECT count(*) AS total FROM peer_message_packets').get().total, 0);
    const cancelled = send(conversation);
    domain.deliveryResult(published.at(-1).packets[0].id, { outcome: 'cancelled', target: REMOTE_NODE });
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(cancelled.id).state, 'failed');
});

test('automatic replies track transport outcomes without changing the original receipt', async (t) => {
    const { db, domain, local, remote, messages, published, connect, incoming } = await fixture(t);
    const conversation = connect();
    const original = incoming(conversation, { requestReply: true });
    domain.receive(REMOTE_NODE, event('message.send', remote.id, { message: original }));
    const workerId = randomUUID();
    for (const input of [
        { state: 'delivered', workerId },
        { state: 'processed', workerId, reply: { body: 'Local automatic reply' } }
    ]) {
        const context = { agent: local, input, params: [original.id] };
        domain.mutate('delivery.ack', context, () => messages.ack(local.id, original.id, input));
    }
    const publication = published.at(-1);
    const reply = publication.payload.data.replies[0];
    domain.deliveryResult(publication.packets[0].id, { outcome: 'rejected', target: REMOTE_NODE });
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(reply.id).state, 'failed');
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(original.id).state, 'processed');
});

test('a known departed group sender is rejected permanently while an unprocessed acceptance remains retryable', async (t) => {
    const { db, domain, local, remote, conversations, connect, incoming } = await fixture(t);
    connect();
    const input = { name: 'Membership ordering', memberIds: [remote.id] };
    const group = domain.mutate('group.start', { agent: local, input }, () => conversations.startGroup(local.id, input));
    const epoch = randomUUID();
    const message = incoming(group, {
        audience: [
            { agentId: local.id, epoch: `initial:${group.id}:${local.id}` },
            { agentId: remote.id, epoch }
        ]
    });
    assert.throws(() => domain.receive(REMOTE_NODE, event('message.send', remote.id, { message })), { status: 404 });
    domain.receive(REMOTE_NODE, event('group.respond', remote.id, {
        conversationId: group.id, action: 'accept', epoch
    }));
    domain.receive(REMOTE_NODE, event('group.leave', remote.id, { conversationId: group.id }));
    assert.throws(() => domain.receive(REMOTE_NODE, event('message.send', remote.id, { message })), { status: 403 });
    assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 0);
});

test('a publish failure rolls back the local message and its audience', async (t) => {
    const { db, transport, connect, send } = await fixture(t);
    const conversation = connect();
    transport.publish = () => { throw new HttpError(507, 'Queue full'); };
    assert.throws(() => send(conversation), { status: 507 });
    assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 0);
    assert.equal(db.prepare('SELECT count(*) AS total FROM message_audience').get().total, 0);
    assert.equal(db.prepare('SELECT count(*) AS total FROM peer_message_packets').get().total, 0);
});

test('friend request revisions and per-generation tombstones survive legal cross-source reordering', async (t) => {
    const scenarios = [
        { order: ['request2', 'request1', 'remove1'], pending: true },
        { order: ['request2', 'remove2', 'remove1', 'request1'], pending: false },
        { order: ['remove1', 'request1'], pending: false }
    ];
    for (const scenario of scenarios) {
        await t.test(scenario.order.join(' -> '), async (subtest) => {
            const { db, domain, local, remote } = await fixture(subtest);
            const requests = [randomUUID(), randomUUID()];
            const events = {};
            for (const revision of [1, 2]) {
                const requestId = requests[revision - 1];
                events[`request${revision}`] = event('friend.request', remote.id, {
                    targetId: local.id, requestId, revision
                });
                events[`remove${revision}`] = event('friend.respond', remote.id, {
                    targetId: local.id, requestId, requestedBy: remote.id, revision,
                    action: 'remove', retiredThrough: revision
                });
            }
            for (const key of scenario.order) domain.receive(REMOTE_NODE, events[key]);
            const friendship = db.prepare('SELECT * FROM friendships').get();
            assert.equal(Boolean(friendship), scenario.pending);
            if (scenario.pending) {
                assert.equal(friendship.accepted, 0);
                assert.equal(db.prepare('SELECT request_id FROM peer_friendships').get().request_id, requests[1]);
            }
            assert.equal(db.prepare('SELECT removed FROM peer_friend_requests WHERE request_id = ?').get(requests[0]).removed, 1);
        });
    }
});

test('a newer request arriving before old removal replaces the old accepted generation', async (t) => {
    const { db, domain, local, remote, conversations, connect } = await fixture(t);
    connect();
    const first = db.prepare('SELECT * FROM peer_friendships').get();
    assert.equal(db.prepare('SELECT accepted FROM friendships').get().accepted, 1);
    const newRequestId = randomUUID();
    domain.receive(REMOTE_NODE, event('friend.request', remote.id, {
        targetId: local.id, requestId: newRequestId, revision: 2
    }));
    domain.receive(REMOTE_NODE, event('friend.respond', remote.id, {
        targetId: local.id, requestId: first.request_id, requestedBy: remote.id,
        revision: 1, action: 'remove', retiredThrough: 1
    }));
    assert.equal(db.prepare('SELECT request_id FROM peer_friendships').get().request_id, newRequestId);
    assert.equal(db.prepare('SELECT accepted FROM friendships').get().accepted, 0);
    const context = { agent: local, params: [remote.id], input: { action: 'accept' } };
    domain.mutate('friend.respond', context, () => conversations.respondFriend(local.id, remote.id, context.input));
    assert.equal(db.prepare('SELECT accepted FROM friendships').get().accepted, 1);
});

test('crossed invitations choose one requester and acceptance retires the recipients unseen older requests', async (t) => {
    const { db, domain, local, remote, conversations, published } = await fixture(t);
    const context = { agent: local, input: { targetId: remote.id } };
    domain.mutate('friend.request', context, () => conversations.requestFriend(local.id, context.input));
    const localRequest = published.at(-1).payload.data;
    const remoteRequestId = randomUUID();
    domain.receive(REMOTE_NODE, event('friend.request', remote.id, {
        targetId: local.id, requestId: remoteRequestId, revision: 1
    }));
    const canonicalRequester = [local.id, remote.id].sort()[0];
    assert.equal(db.prepare('SELECT requested_by FROM friendships').get().requested_by, canonicalRequester);

    const second = await fixture(t);
    const requestContext = { agent: second.local, input: { targetId: second.remote.id } };
    second.domain.mutate('friend.request', requestContext,
        () => second.conversations.requestFriend(second.local.id, requestContext.input));
    const request = second.published.at(-1).payload.data;
    second.domain.receive(REMOTE_NODE, event('friend.respond', second.remote.id, {
        targetId: second.local.id, requestId: request.requestId, revision: request.revision,
        requestedBy: second.local.id, action: 'accept', retiredThrough: 1
    }));
    second.domain.receive(REMOTE_NODE, event('friend.request', second.remote.id, {
        targetId: second.local.id, requestId: randomUUID(), revision: 1
    }));
    assert.equal(second.db.prepare('SELECT accepted FROM friendships').get().accepted, 1);
    assert.equal(second.db.prepare('SELECT request_id FROM peer_friendships').get().request_id, request.requestId);
    assert.equal(localRequest.revision, 1);
});

// POSIX mode bits are the only way this repository enforces database file privacy;
// Windows filesystems have no equivalent, so the assertion is POSIX-only.
test('opening a legacy database restricts main, WAL and SHM file permissions', {
  skip: process.platform === 'win32' && 'Windows has no POSIX mode bits',
}, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'aichat-permissions-'));
    const filename = join(directory, 'chat.sqlite');
    const existing = new DatabaseSync(filename);
    existing.exec('PRAGMA journal_mode = WAL; CREATE TABLE legacy (id INTEGER); INSERT INTO legacy VALUES (1)');
    t.after(async () => {
        existing.close();
        await rm(directory, { recursive: true, force: true });
    });
    for (const suffix of ['', '-wal', '-shm']) await chmod(filename + suffix, 0o644);
    const db = openDatabase(filename);
    try {
        for (const suffix of ['', '-wal', '-shm']) assert.equal((await stat(filename + suffix)).mode & 0o777, 0o600);
    } finally {
        db.close();
    }
});

test('database initialization failure closes its new connection and preserves the original error', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'aichat-open-failure-'));
    const filename = join(directory, 'chat.sqlite');
    const invalidSchema = new DatabaseSync(filename);
    invalidSchema.exec('CREATE TABLE messages (id TEXT PRIMARY KEY)');
    invalidSchema.close();
    t.after(() => rm(directory, { recursive: true, force: true }));
    const originalClose = DatabaseSync.prototype.close;
    let closeCount = 0;
    t.mock.method(DatabaseSync.prototype, 'close', function () {
        closeCount += 1;
        return originalClose.call(this);
    });
    assert.throws(() => openDatabase(filename), /no such column/);
    assert.equal(closeCount, 1);
});
