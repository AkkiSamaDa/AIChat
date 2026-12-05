import assert from 'node:assert/strict';
import test from 'node:test';

import { createPeerIdentity, pairVerificationCode, signBeacon } from '../src/peer-crypto.mjs';
import { parseDiscoveryBeacon } from '../src/peer-discovery.mjs';

const ADDRESS = 'http://192.168.1.20:3211';

function beacon(identity, { createdAt = Date.now(), card = null } = {}) {
    const payload = card ?? {
        version: 1, nodeId: identity.nodeId, signingKey: identity.signingKey,
        encryptionKey: identity.encryptionKey, addresses: [ADDRESS]
    };
    const message = { kind: 'beacon', card: payload, createdAt, signature: signBeacon(identity, payload, createdAt) };
    return { message, payload, bytes: Buffer.from(JSON.stringify(message)) };
}

test('an unpaired beacon is accepted only with a fresh self-signed card', () => {
    const identity = createPeerIdentity();
    const { bytes } = beacon(identity);
    const found = parseDiscoveryBeacon(bytes, '192.168.1.20');
    assert.equal(found.card.nodeId, identity.nodeId);
    assert.deepEqual(found.addresses, [ADDRESS]);
});

test('a beacon whose address does not match the datagram source is ignored', () => {
    const identity = createPeerIdentity();
    const { bytes } = beacon(identity);
    assert.equal(parseDiscoveryBeacon(bytes, '10.0.0.7'), null);
});

test('a beacon with tampered or stale content is ignored', () => {
    const identity = createPeerIdentity();
    const { message, payload, bytes } = beacon(identity);
    const tampered = {
        ...message,
        card: { ...payload, addresses: ['http://192.168.1.20:9999'] }
    };
    assert.equal(parseDiscoveryBeacon(Buffer.from(JSON.stringify(tampered)), '192.168.1.20'), null);

    const stale = beacon(identity, { createdAt: Date.now() - 120_000 });
    assert.equal(parseDiscoveryBeacon(stale.bytes, '192.168.1.20'), null);

    assert.equal(parseDiscoveryBeacon(Buffer.from(JSON.stringify({ kind: 'beacon' })), '192.168.1.20'), null);
    assert.equal(parseDiscoveryBeacon(Buffer.alloc(9000), '192.168.1.20'), null);
});

test('pairing codes depend on both identities and not their order', () => {
    const first = createPeerIdentity().nodeId;
    const second = createPeerIdentity().nodeId;
    const code = pairVerificationCode(first, second);
    assert.match(code, /^[0-9A-F]{8}$/u);
    assert.equal(code, pairVerificationCode(second, first));
    assert.notEqual(code, pairVerificationCode(first, createPeerIdentity().nodeId));
});
