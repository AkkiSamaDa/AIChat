import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { HttpError, openDatabase } from '../src/database.mjs';
import {
    createPeerIdentity, openPacket, parsePeerCard, sealPacket,
    signDiscovery, verifyPacket
} from '../src/peer-crypto.mjs';
import { parseDiscoveryAnnouncement } from '../src/peer-discovery.mjs';
import { createPeerTransport } from '../src/peer-transport.mjs';

function publicCard(identity) {
    return parsePeerCard({
        version: 1, nodeId: identity.nodeId, signingKey: identity.signingKey,
        encryptionKey: identity.encryptionKey, addresses: []
    });
}

async function until(check, description) {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
        const result = await check();
        if (result) return result;
        await delay(30);
    }
    throw new Error(`Timed out: ${description}`);
}

async function nodeFixture(t, receiver = () => {}, onDelivery) {
    const directory = await mkdtemp(join(tmpdir(), 'aichat-peer-'));
    const filename = join(directory, 'node.sqlite');
    let db = null;
    let transport = null;
    let port = 0;
    async function start() {
        db = openDatabase(filename);
        transport = createPeerTransport(db, {
            host: '127.0.0.1', port, discovery: false, intervalMs: 50, onPayload: receiver,
            onDelivery
        });
        await transport.start();
        port = transport.status().port;
        return transport;
    }
    async function stop() {
        if (!transport) return;
        await transport.close();
        transport = null;
        db.close();
        db = null;
    }
    t.after(async () => {
        await stop();
        await rm(directory, { recursive: true, force: true });
    });
    await start();
    return { start, stop, get transport() { return transport; }, get db() { return db; } };
}

test('peer packets bind the recipient and both keys; tampering cannot change the authenticated origin', () => {
    const alice = createPeerIdentity();
    const bob = createPeerIdentity();
    const eve = createPeerIdentity();
    const aliceCard = publicCard(alice);
    const bobCard = publicCard(bob);
    const packet = sealPacket(alice, bobCard, { kind: 'data', payload: { secret: 'only Bob can read this' } });
    assert.ok(!JSON.stringify(packet).includes('only Bob can read this'));
    assert.deepEqual(openPacket(bob, aliceCard, packet), { secret: 'only Bob can read this' });
    assert.throws(() => openPacket(eve, aliceCard, packet), { status: 403 });
    assert.throws(() => verifyPacket({ ...packet, target: eve.nodeId }, aliceCard), { status: 403 });
    assert.throws(() => verifyPacket({ ...packet, body: packet.body.slice(1) }, aliceCard), { status: 403 });
    assert.throws(() => verifyPacket(packet, publicCard(eve)), { status: 403 });
    assert.throws(() => parsePeerCard({ ...bobCard, encryptionKey: eve.encryptionKey }), { status: 400 });
    assert.throws(() => parsePeerCard({ ...bobCard, addresses: ['http://username:secret@127.0.0.1:3211'] }), { status: 400 });
    assert.throws(() => parsePeerCard({ ...bobCard, addresses: ['http://external-service.example'] }), { status: 400 });
});

test('malformed or unpaired discovery datagrams never trigger a lookup with an invalid identity', () => {
    const identity = createPeerIdentity();
    const card = publicCard(identity);
    let lookups = 0;
    const lookup = (id) => {
        assert.match(id, /^[a-f0-9]{64}$/u);
        lookups += 1;
        return id === card.nodeId ? card : null;
    };
    for (const value of ['null', '[]', '{}', '{"announcement":{}}', '"hello"', '{']) {
        assert.equal(parseDiscoveryAnnouncement(Buffer.from(value), lookup, '127.0.0.1'), null);
    }
    assert.equal(lookups, 0);
    const announcement = {
        version: 1, nodeId: identity.nodeId, addresses: ['http://127.0.0.1:3211'], createdAt: Date.now()
    };
    const bytes = Buffer.from(JSON.stringify({ announcement, signature: signDiscovery(identity, announcement) }));
    assert.deepEqual(parseDiscoveryAnnouncement(bytes, lookup, '127.0.0.1'), {
        nodeId: identity.nodeId, addresses: announcement.addresses
    });
    assert.equal(parseDiscoveryAnnouncement(bytes, lookup, '192.0.2.1'), null);
    const tampered = Buffer.from(JSON.stringify({ announcement, signature: 'bad-key' }));
    assert.equal(parseDiscoveryAnnouncement(tampered, lookup, '127.0.0.1'), null);
    assert.equal(parseDiscoveryAnnouncement(bytes, () => null, '127.0.0.1'), null);
});

test('a restarted sender retries durable ciphertext and the receiver applies duplicate packets once', { timeout: 25_000 }, async (t) => {
    const received = [];
    const alice = await nodeFixture(t);
    const bob = await nodeFixture(t, (origin, payload) => received.push({ origin, payload }));
    const aliceId = alice.transport.card().nodeId;
    const bobId = bob.transport.card().nodeId;
    const bobAddress = bob.transport.card().addresses[0];
    alice.transport.pair(bob.transport.card());
    bob.transport.pair(alice.transport.card());
    await bob.stop();
    const payload = { body: 'an offline message which must not live on a cloud service' };
    const [{ id: packetId }] = alice.transport.publish(payload, [bobId]);
    const packet = JSON.parse(alice.db.prepare('SELECT packet FROM peer_transport_packets WHERE id = ?').get(packetId).packet);
    const identity = JSON.parse(alice.db.prepare('SELECT material FROM peer_transport_identity').get().material);
    const bobCard = JSON.parse(alice.db.prepare('SELECT card FROM peer_transport_nodes WHERE node_id = ?').get(bobId).card);
    await alice.stop();
    await alice.start();
    assert.equal(alice.transport.card().nodeId, aliceId);
    await bob.start();
    await until(() => received.length === 1 && alice.transport.status().pending === 0, 'offline packet and end-to-end receipt');
    assert.deepEqual(received[0], { origin: aliceId, payload });
    const exchange = sealPacket(identity, bobCard, {
        kind: 'exchange', payload: { knownNodes: [aliceId, bobId], packets: [packet] }
    });
    const response = await fetch(bobAddress + '/peer-exchange', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(exchange)
    });
    assert.equal(response.status, 200);
    assert.equal(received.length, 1);
    const replay = await fetch(bobAddress + '/peer-exchange', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(exchange)
    });
    assert.equal(replay.status, 409);
    const anonymous = await fetch(bobAddress + '/peer-exchange', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(packet)
    });
    assert.equal(anonymous.status, 400);
    assert.equal((await fetch(bobAddress + '/api/account')).status, 404);
    assert.equal('signingSecret' in bob.transport.card(), false);
});

test('an owned intermediary stores opaque packets and forwards while the destination reconnects', { timeout: 25_000 }, async (t) => {
    const received = [];
    const alice = await nodeFixture(t);
    const relay = await nodeFixture(t, () => assert.fail('A relay must not consume another recipient payload'));
    const bob = await nodeFixture(t, (origin, payload) => received.push({ origin, payload }));
    const aliceCard = { ...alice.transport.card(), addresses: [] };
    const bobCard = { ...bob.transport.card(), addresses: [] };
    alice.transport.pair(bobCard);
    bob.transport.pair(aliceCard);
    alice.transport.pair(relay.transport.card());
    bob.transport.pair(relay.transport.card());
    relay.transport.pair(aliceCard);
    relay.transport.pair(bobCard);
    await bob.stop();
    const payload = { body: 'the relay must not see the secret plaintext' };
    const [{ id: packetId }] = alice.transport.publish(payload, [bobCard.nodeId]);
    await until(() => relay.db.prepare('SELECT packet FROM peer_transport_packets WHERE id = ?').get(packetId), 'intermediary persistence');
    const stored = relay.db.prepare('SELECT packet FROM peer_transport_packets WHERE id = ?').get(packetId).packet;
    assert.ok(!stored.includes(payload.body));
    await bob.start();
    await until(() => received.length === 1 && alice.transport.status().pending === 0, 'relay delivery and return receipt');
    assert.deepEqual(received[0], { origin: aliceCard.nodeId, payload });
    alice.transport.pair(bob.transport.card());
    bob.transport.pair(alice.transport.card());
    await relay.stop();
    alice.transport.publish({ body: 'continue without the former relay' }, [bobCard.nodeId]);
    await until(() => received.length === 2, 'direct operation after intermediary exit');
});

test('out-of-order application dependencies retry without applying partial writes', { timeout: 25_000 }, async (t) => {
    let ready = false;
    let applied = 0;
    const alice = await nodeFixture(t);
    let bob;
    bob = await nodeFixture(t, (_origin, payload) => {
        bob.db.prepare('INSERT INTO attempts VALUES (?)').run(payload.kind);
        if (payload.kind === 'dependent' && !ready) throw new HttpError(404, 'Prerequisite not received');
        if (payload.kind === 'prerequisite') ready = true;
        applied += 1;
    });
    bob.db.exec('CREATE TABLE attempts (kind TEXT NOT NULL) STRICT');
    alice.transport.pair(bob.transport.card());
    bob.transport.pair(alice.transport.card());
    alice.transport.publish({ kind: 'dependent' }, [bob.transport.card().nodeId]);
    await until(() => bob.db.prepare('SELECT count(*) AS total FROM peer_transport_packets WHERE kind = ?').get('data').total === 1, 'deferred packet');
    assert.equal(bob.db.prepare('SELECT count(*) AS total FROM attempts').get().total, 0);
    alice.transport.publish({ kind: 'prerequisite' }, [bob.transport.card().nodeId]);
    await until(() => applied === 2 && alice.transport.status().pending === 0, 'dependency retry');
    assert.deepEqual(bob.db.prepare('SELECT kind FROM attempts ORDER BY rowid').all().map((row) => row.kind), ['prerequisite', 'dependent']);
});

test('final-recipient rejection projects once; another paired peer cannot forge that result', { timeout: 25_000 }, async (t) => {
    const results = [];
    const alice = await nodeFixture(t, () => {}, (id, result) => results.push({ id, ...result }));
    const bob = await nodeFixture(t, () => { throw new HttpError(403, 'Membership was removed'); });
    const eve = await nodeFixture(t);
    const aliceCard = alice.transport.card();
    const bobCard = bob.transport.card();
    const eveCard = eve.transport.card();
    const bobIdentity = JSON.parse(bob.db.prepare('SELECT material FROM peer_transport_identity').get().material);
    const eveIdentity = JSON.parse(eve.db.prepare('SELECT material FROM peer_transport_identity').get().material);
    alice.transport.pair(bobCard);
    bob.transport.pair(aliceCard);
    alice.transport.pair(eveCard);
    eve.transport.pair(aliceCard);
    await bob.stop();
    const [{ id }] = alice.transport.publish({ body: 'a message with a revoked recipient' }, [bobCard.nodeId]);

    async function deliverForged(receipt) {
        const outer = sealPacket(eveIdentity, aliceCard, {
            kind: 'exchange', payload: { knownNodes: [aliceCard.nodeId, bobCard.nodeId, eveCard.nodeId], packets: [receipt] }
        });
        return fetch(aliceCard.addresses[0] + '/peer-exchange', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(outer)
        });
    }

    const impostor = sealPacket(eveIdentity, aliceCard, {
        kind: 'receipt', replyTo: id, outcome: 'rejected', payload: { status: 403 }
    });
    assert.equal((await deliverForged(impostor)).status, 200);
    assert.equal(alice.transport.status().pending, 1);
    assert.equal(results.length, 0);

    const wrongEncryptionKey = { ...bobIdentity, encryptionSecret: eveIdentity.encryptionSecret };
    const corrupt = sealPacket(wrongEncryptionKey, aliceCard, {
        kind: 'receipt', replyTo: id, outcome: 'rejected', payload: { status: 403 }
    });
    assert.equal((await deliverForged(corrupt)).status, 403);
    assert.equal(alice.transport.status().pending, 1, 'invalid ciphertext must roll back receipt archival');
    assert.equal(results.length, 0);

    await bob.start();
    await until(() => alice.transport.status().pending === 0 && results.length === 1, 'permanent rejection receipt');
    assert.deepEqual(results[0], { id, outcome: 'rejected', target: bobCard.nodeId, status: 403 });
    assert.equal(alice.transport.status().rejected, 1);
    const retry = await deliverForged(impostor);
    assert.equal(retry.status, 200);
    assert.equal(results.length, 1);
});

test('a malformed receipt batch rolls back earlier terminal delivery projections', { timeout: 25_000 }, async (t) => {
    let alice;
    alice = await nodeFixture(t, () => {}, (id, result) => {
        alice.db.prepare('INSERT INTO terminal_results VALUES (?, ?)').run(id, result.outcome);
    });
    alice.db.exec('CREATE TABLE terminal_results (packet_id TEXT PRIMARY KEY, outcome TEXT NOT NULL) STRICT');
    const bob = await nodeFixture(t);
    const aliceCard = alice.transport.card();
    const bobCard = bob.transport.card();
    const bobIdentity = JSON.parse(bob.db.prepare('SELECT material FROM peer_transport_identity').get().material);
    alice.transport.pair(bobCard);
    bob.transport.pair(aliceCard);
    await bob.stop();
    const [first] = alice.transport.publish({ message: 'first' }, [bobCard.nodeId]);
    const [second] = alice.transport.publish({ message: 'second' }, [bobCard.nodeId]);
    const valid = sealPacket(bobIdentity, aliceCard, {
        kind: 'receipt', replyTo: first.id, outcome: 'rejected', payload: { status: 403 }
    });
    const wrongKey = { ...bobIdentity, encryptionSecret: createPeerIdentity().encryptionSecret };
    const corrupt = sealPacket(wrongKey, aliceCard, {
        kind: 'receipt', replyTo: second.id, outcome: 'rejected', payload: { status: 403 }
    });
    async function request(packets) {
        const outer = sealPacket(bobIdentity, aliceCard, {
            kind: 'exchange', payload: { knownNodes: [aliceCard.nodeId, bobCard.nodeId], packets }
        });
        return fetch(aliceCard.addresses[0] + '/peer-exchange', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(outer)
        });
    }
    assert.equal((await request([valid, corrupt])).status, 403);
    assert.equal(alice.db.prepare('SELECT count(*) AS total FROM terminal_results').get().total, 0);
    assert.equal(alice.transport.status().pending, 2);
    const repaired = sealPacket(bobIdentity, aliceCard, {
        kind: 'receipt', replyTo: second.id, outcome: 'rejected', payload: { status: 403 }
    });
    assert.equal((await request([valid, repaired])).status, 200);
    assert.equal(alice.db.prepare('SELECT count(*) AS total FROM terminal_results').get().total, 2);
    assert.equal(alice.transport.status().pending, 0);
});

test('unpairing cancels local pending packets atomically and leaves rejections distinct', { timeout: 25_000 }, async (t) => {
    let alice;
    let shouldFail = true;
    alice = await nodeFixture(t, () => {}, (id, result) => {
        alice.db.prepare('INSERT INTO terminal_results VALUES (?, ?, ?)').run(id, result.outcome, result.status);
        if (shouldFail) throw new Error('Projection could not commit');
    });
    alice.db.exec('CREATE TABLE terminal_results (packet_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, status INTEGER) STRICT');
    const bob = await nodeFixture(t);
    const bobCard = bob.transport.card();
    alice.transport.pair(bobCard);
    bob.transport.pair(alice.transport.card());
    await bob.stop();
    const [{ id }] = alice.transport.publish({ message: 'a pending message explicitly cancelled locally' }, [bobCard.nodeId]);
    assert.throws(() => alice.transport.remove(bobCard.nodeId), /Projection could not commit/u);
    assert.equal(alice.transport.status().pending, 1);
    assert.ok(alice.transport.status().peers.some((peer) => peer.nodeId === bobCard.nodeId));
    assert.equal(alice.db.prepare('SELECT count(*) AS total FROM terminal_results').get().total, 0);
    shouldFail = false;
    alice.transport.remove(bobCard.nodeId);
    assert.equal(alice.transport.status().pending, 0);
    assert.equal(alice.transport.status().rejected, 0);
    assert.equal(alice.transport.status().peers.length, 0);
    assert.deepEqual({ ...alice.db.prepare('SELECT * FROM terminal_results').get() }, {
        packet_id: id, outcome: 'cancelled', status: null
    });
    alice.transport.pair(bobCard);
    assert.equal(alice.transport.status().pending, 0);
});

test('removing a relay destination cannot invent a delivery result for another origin', { timeout: 25_000 }, async (t) => {
    const alice = await nodeFixture(t);
    const bob = await nodeFixture(t);
    const relay = await nodeFixture(t, () => assert.fail('relay must not decrypt a foreign packet'),
        () => assert.fail('relay must not finalize another origin packet'));
    const aliceCard = { ...alice.transport.card(), addresses: [] };
    const bobCard = { ...bob.transport.card(), addresses: [] };
    alice.transport.pair(bobCard);
    alice.transport.pair(relay.transport.card());
    relay.transport.pair(aliceCard);
    relay.transport.pair(bobCard);
    await bob.stop();
    const [{ id }] = alice.transport.publish({ message: 'only the actual origin owns cancellation' }, [bobCard.nodeId]);
    await until(() => relay.db.prepare('SELECT id FROM peer_transport_packets WHERE id = ?').get(id), 'relay queued packet');
    relay.transport.remove(bobCard.nodeId);
    assert.equal(alice.transport.status().pending, 1);
    assert.equal(relay.transport.status().rejected, 0);
});
