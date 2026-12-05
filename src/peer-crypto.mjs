import {
    createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
    diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, sign, verify
} from 'node:crypto';
import { isIP } from 'node:net';
import { HttpError } from './database.mjs';

export const PEER_VERSION = 1;
export const MAX_PACKET_BYTES = 600 * 1024;
export const MAX_EXCHANGE_BYTES = 2 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 420 * 1024;
const MAX_ADDRESSES = 16;
const NODE_ID = /^[a-f0-9]{64}$/u;
const PACKET_ID = /^[a-f0-9-]{36}$/u;
const PACKET_KINDS = new Set(['data', 'receipt', 'exchange']);
const RECEIPT_OUTCOMES = new Set(['accepted', 'rejected']);

function encodeKey(key, type) {
    return key.export({ format: 'der', type }).toString('base64');
}

function decodePublic(value, expectedType) {
    if (typeof value !== 'string' || value.length > 128) {
        throw new HttpError(400, 'Invalid peer public key');
    }
    try {
        const key = createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== expectedType) {
            throw new Error('Unexpected key type');
        }
        return key;
    } catch {
        throw new HttpError(400, 'Invalid peer public key');
    }
}

/** Accept explicit IP endpoints; peer discovery never depends on a DNS service. */
export function peerAddress(value) {
    if (typeof value !== 'string' || value.length > 256) {
        throw new HttpError(400, 'Invalid peer address');
    }
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new HttpError(400, 'Invalid peer address');
    }
    const hasLocation = url.pathname !== '/' || url.search || url.hash;
    const hasCredentials = Boolean(url.username || url.password);
    const isIp = isIP(url.hostname.replace(/^\[|\]$/gu, '')) > 0;
    const hasValidEndpoint = url.protocol === 'http:' && isIp;
    const hasExtraLocation = hasLocation || hasCredentials;
    if (!hasValidEndpoint || hasExtraLocation) {
        throw new HttpError(400, 'Peer addresses must be HTTP origins with literal IP addresses');
    }
    return url.origin;
}

/** Parse a public pairing card. Its fingerprint binds both encryption and signing keys. */
export function parsePeerCard(input) {
    let card = input;
    if (typeof input === 'string') {
        if (Buffer.byteLength(input) > 8192) {
            throw new HttpError(400, 'Pairing card is too large');
        }
        try {
            card = JSON.parse(input);
        } catch {
            throw new HttpError(400, 'Invalid pairing card');
        }
    }
    const hasCardIdentity = card?.version === PEER_VERSION && NODE_ID.test(card.nodeId);
    if (!hasCardIdentity) {
        throw new HttpError(400, 'Invalid pairing card version or fingerprint');
    }
    decodePublic(card.signingKey, 'ed25519');
    decodePublic(card.encryptionKey, 'x25519');
    const fingerprint = createHash('sha256')
        .update(JSON.stringify([card.signingKey, card.encryptionKey])).digest('hex');
    if (card.nodeId !== fingerprint) {
        throw new HttpError(400, 'Pairing card fingerprint does not match its keys');
    }
    if (!Array.isArray(card.addresses) || card.addresses.length > MAX_ADDRESSES) {
        throw new HttpError(400, 'Provide up to 16 peer addresses');
    }
    return {
        version: PEER_VERSION, nodeId: card.nodeId,
        signingKey: card.signingKey, encryptionKey: card.encryptionKey,
        addresses: [...new Set(card.addresses.map(peerAddress))]
    };
}

/** Create private node identity material. Only the public card may leave this database. */
export function createPeerIdentity() {
    const signing = generateKeyPairSync('ed25519');
    const encryption = generateKeyPairSync('x25519');
    const signingKey = encodeKey(signing.publicKey, 'spki');
    const encryptionKey = encodeKey(encryption.publicKey, 'spki');
    return {
        nodeId: createHash('sha256').update(JSON.stringify([signingKey, encryptionKey])).digest('hex'),
        signingKey, encryptionKey,
        signingSecret: encodeKey(signing.privateKey, 'pkcs8'),
        encryptionSecret: encodeKey(encryption.privateKey, 'pkcs8')
    };
}

function privateKey(value) {
    return createPrivateKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'pkcs8' });
}

function packetHeader(packet) {
    return JSON.stringify([
        packet.version, packet.id, packet.origin, packet.target, packet.kind,
        packet.replyTo, packet.outcome, packet.createdAt, packet.salt, packet.iv
    ]);
}

function signedBytes(packet) {
    return Buffer.from(JSON.stringify([packetHeader(packet), packet.body, packet.tag]));
}

function sharedKey(identity, peer, salt) {
    const shared = diffieHellman({
        privateKey: privateKey(identity.encryptionSecret),
        publicKey: decodePublic(peer.encryptionKey, 'x25519')
    });
    return Buffer.from(hkdfSync('sha256', shared, Buffer.from(salt, 'base64'), 'aichat-peer-v1', 32));
}

/** Encrypt and sign one payload for a pinned recipient, including packets carried by relays. */
export function sealPacket(identity, peer, details) {
    const plaintext = Buffer.from(JSON.stringify(details.payload));
    const maximum = details.kind === 'exchange' ? MAX_EXCHANGE_BYTES : MAX_PAYLOAD_BYTES;
    if (plaintext.length > maximum) {
        throw new HttpError(413, 'Peer payload is too large');
    }
    const packet = {
        version: PEER_VERSION, id: randomUUID(), origin: identity.nodeId, target: peer.nodeId,
        kind: details.kind, replyTo: details.replyTo ?? null, outcome: details.outcome ?? null,
        createdAt: Date.now(), salt: randomBytes(16).toString('base64'),
        iv: randomBytes(12).toString('base64')
    };
    const cipher = createCipheriv('aes-256-gcm', sharedKey(identity, peer, packet.salt), Buffer.from(packet.iv, 'base64'));
    cipher.setAAD(Buffer.from(packetHeader(packet)));
    packet.body = Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('base64');
    packet.tag = cipher.getAuthTag().toString('base64');
    packet.signature = sign(null, signedBytes(packet), privateKey(identity.signingSecret)).toString('base64');
    return packet;
}

/** Validate the origin signature without decrypting; intermediaries only see routing metadata. */
export function verifyPacket(packet, peer) {
    const maximum = packet?.kind === 'exchange' ? MAX_EXCHANGE_BYTES : MAX_PACKET_BYTES;
    if (!packet || Buffer.byteLength(JSON.stringify(packet)) > maximum) {
        throw new HttpError(413, 'Peer packet is too large');
    }
    const hasIdentity = NODE_ID.test(packet.origin) && NODE_ID.test(packet.target);
    const hasPacketType = packet.version === PEER_VERSION && PACKET_KINDS.has(packet.kind);
    const hasValidPacket = hasIdentity && hasPacketType && PACKET_ID.test(packet.id);
    if (!hasValidPacket) {
        throw new HttpError(400, 'Invalid peer packet');
    }
    if (packet.origin !== peer.nodeId || !Number.isSafeInteger(packet.createdAt)) {
        throw new HttpError(403, 'Peer packet origin does not match its key');
    }
    const receipt = packet.kind === 'receipt';
    const hasReceiptFields = PACKET_ID.test(packet.replyTo) && RECEIPT_OUTCOMES.has(packet.outcome);
    if (receipt && !hasReceiptFields) {
        throw new HttpError(400, 'Invalid peer receipt');
    }
    const hasUnexpectedReceipt = packet.replyTo !== null || packet.outcome !== null;
    if (!receipt && hasUnexpectedReceipt) {
        throw new HttpError(400, 'Unexpected peer receipt fields');
    }
    const fields = [packet.salt, packet.iv, packet.body, packet.tag, packet.signature];
    if (fields.some((value) => typeof value !== 'string')) {
        throw new HttpError(400, 'Invalid encrypted packet');
    }
    const validSignature = verify(null, signedBytes(packet), decodePublic(peer.signingKey, 'ed25519'), Buffer.from(packet.signature, 'base64'));
    if (!validSignature) {
        throw new HttpError(403, 'Invalid peer packet signature');
    }
}

/** Authenticate and decrypt a packet addressed to this node; malformed ciphertext is rejected. */
export function openPacket(identity, peer, packet) {
    verifyPacket(packet, peer);
    if (packet.target !== identity.nodeId) {
        throw new HttpError(403, 'Peer packet has another recipient');
    }
    try {
        const decipher = createDecipheriv('aes-256-gcm', sharedKey(identity, peer, packet.salt), Buffer.from(packet.iv, 'base64'));
        decipher.setAAD(Buffer.from(packetHeader(packet)));
        decipher.setAuthTag(Buffer.from(packet.tag, 'base64'));
        const plaintext = Buffer.concat([decipher.update(Buffer.from(packet.body, 'base64')), decipher.final()]);
        return JSON.parse(plaintext.toString('utf8'));
    } catch {
        throw new HttpError(403, 'Peer packet could not be decrypted');
    }
}

/** Sign a bounded local-discovery announcement, authenticated with the paired node's key. */
export function signDiscovery(identity, announcement) {
    return sign(null, Buffer.from(JSON.stringify(announcement)), privateKey(identity.signingSecret)).toString('base64');
}

export function verifyDiscovery(peer, announcement, signature) {
    return verify(null, Buffer.from(JSON.stringify(announcement)), decodePublic(peer.signingKey, 'ed25519'), Buffer.from(signature, 'base64'));
}

/**
 * Sign a LAN beacon carrying the full public card. Unlike a paired announcement, a
 * receiver has no stored key yet, so it verifies the signature against the signing
 * key inside the card itself.
 */
export function signBeacon(identity, card, createdAt) {
    return sign(null, beaconBytes(card, createdAt), privateKey(identity.signingSecret)).toString('base64');
}

export function verifyBeacon(card, createdAt, signature) {
    const key = decodePublic(card.signingKey, 'ed25519');
    return verify(null, beaconBytes(card, createdAt), key, Buffer.from(signature, 'base64'));
}

function beaconBytes(card, createdAt) {
    return Buffer.from(JSON.stringify([
        PEER_VERSION, card.nodeId, card.signingKey, card.encryptionKey, card.addresses, createdAt
    ]));
}

/** Short code both sides display after pairing so a human can compare the two identities. */
export function pairVerificationCode(first, second) {
    return createHash('sha256').update([first, second].sort().join(':')).digest('hex').slice(0, 8).toUpperCase();
}
