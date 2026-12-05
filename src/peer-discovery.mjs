import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import {
    PEER_VERSION, parsePeerCard, peerAddress, signBeacon, signDiscovery, verifyBeacon, verifyDiscovery
} from './peer-crypto.mjs';

const DISCOVERY_GROUP = '239.255.32.10';
const DISCOVERY_PORT = 38471;
const ANNOUNCEMENT_INTERVAL_MS = 5000;
const ANNOUNCEMENT_AGE_MS = 60_000;
const NEARBY_TTL_MS = 15_000;
const MAX_NEARBY = 64;
const MAX_ANNOUNCEMENT_BYTES = 8192;

/** Return interface endpoints suitable for LAN announcements; WAN endpoints are entered explicitly. */
export function interfaceAddresses(port) {
    const addresses = [];
    for (const entries of Object.values(networkInterfaces())) {
        addresses.push(...entries.filter(isAdvertisable).map((entry) => {
            const host = entry.family === 'IPv6' ? `[${entry.address}]` : entry.address;
            return `http://${host}:${port}`;
        }));
    }
    return addresses.length ? addresses.slice(0, 16) : [`http://127.0.0.1:${port}`];
}

function isAdvertisable(entry) {
    if (entry.internal) return false;
    if (entry.family === 'IPv4') return true;
    const needsScope = entry.address.toLowerCase().startsWith('fe80:') || entry.scopeid > 0;
    return entry.family === 'IPv6' && !needsScope;
}

/**
 * IPv4 interfaces a multicast datagram can actually leave through. A VPN or tunnel
 * adapter often wins the multicast route on Windows and macOS, so discovery must
 * join and send on every physical interface instead of an implicit default.
 */
export function multicastInterfaces() {
    const addresses = [];
    for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries) {
            if (entry.family === 'IPv4' && !entry.internal) {
                addresses.push(entry.address);
            }
        }
    }
    return [...new Set(addresses)];
}

/** Validate untrusted datagrams before any lookup, then authenticate the signed source endpoint. */
export function parseDiscoveryAnnouncement(bytes, lookup, remoteAddress) {
    if (bytes.length > MAX_ANNOUNCEMENT_BYTES) return null;
    try {
        const message = JSON.parse(bytes.toString('utf8'));
        const announcement = message?.announcement;
        if (!announcement || !/^[a-f0-9]{64}$/u.test(announcement.nodeId)) return null;
        const peer = lookup(announcement.nodeId);
        if (!peer || announcement.version !== PEER_VERSION) return null;
        const hasCurrentTime = Number.isSafeInteger(announcement.createdAt)
            && Math.abs(Date.now() - announcement.createdAt) <= ANNOUNCEMENT_AGE_MS;
        const hasAddresses = Array.isArray(announcement.addresses) && announcement.addresses.length <= 16;
        const hasSignature = typeof message.signature === 'string' && message.signature.length <= 128;
        const hasValidFields = hasCurrentTime && hasAddresses && hasSignature;
        if (!hasValidFields || !verifyDiscovery(peer, announcement, message.signature)) return null;
        const addresses = announcement.addresses.map(peerAddress);
        const sameInterface = addresses.filter((address) => new URL(address).hostname === remoteAddress);
        return sameInterface.length ? { nodeId: peer.nodeId, addresses: sameInterface } : null;
    } catch {
        return null;
    }
}

/**
 * Parse an unpaired LAN beacon. The card is self-certifying: the datagram is accepted
 * only when the card's own signing key produced the signature, its addresses still
 * point at the datagram source, and the timestamp is fresh. Nothing is trusted or
 * paired here; the card only becomes a candidate the owner can confirm in the UI.
 */
export function parseDiscoveryBeacon(bytes, remoteAddress) {
    if (bytes.length > MAX_ANNOUNCEMENT_BYTES) return null;
    try {
        const message = JSON.parse(bytes.toString('utf8'));
        if (message?.kind !== 'beacon') return null;
        const { createdAt, signature } = message;
        if (!Number.isSafeInteger(createdAt) || Math.abs(Date.now() - createdAt) > ANNOUNCEMENT_AGE_MS) return null;
        if (typeof signature !== 'string' || signature.length > 128) return null;
        const card = parsePeerCard(message.card);
        if (!verifyBeacon(card, createdAt, signature)) return null;
        const addresses = card.addresses.filter((address) => new URL(address).hostname === remoteAddress);
        return addresses.length ? { card, addresses } : null;
    } catch {
        return null;
    }
}

/** Discover paired identities and keep a short-lived list of unpaired neighbours for one-click pairing. */
export function createPeerDiscovery(identity, options) {
    let socket = null;
    let timer = null;
    let error = null;
    let isClosed = false;
    let interfaces = [];
    const nearby = new Map();

    function broadcast(body) {
        const port = options.port ?? DISCOVERY_PORT;
        for (const address of interfaces.length ? interfaces : [null]) {
            try {
                if (address) {
                    socket.setMulticastInterface(address);
                }
            } catch {
                // An interface that cannot carry multicast is simply skipped.
                continue;
            }
            socket.send(body, port, DISCOVERY_GROUP, (failure) => {
                if (failure) error = failure.message;
            });
        }
    }

    function announce() {
        if (!socket || isClosed) {
            return;
        }
        const announcement = {
            version: PEER_VERSION, nodeId: identity.nodeId,
            addresses: options.addresses(), createdAt: Date.now()
        };
        broadcast(Buffer.from(JSON.stringify({ announcement, signature: signDiscovery(identity, announcement) })));
        const card = options.card();
        const createdAt = Date.now();
        broadcast(Buffer.from(JSON.stringify({
            kind: 'beacon', card, createdAt, signature: signBeacon(identity, card, createdAt)
        })));
    }

    function rememberNearby(card, addresses) {
        if (card.nodeId === identity.nodeId) {
            return;
        }
        if (nearby.size >= MAX_NEARBY && !nearby.has(card.nodeId)) {
            nearby.delete(nearby.keys().next().value);
        }
        nearby.set(card.nodeId, { card, addresses, lastSeen: Date.now() });
    }

    function nearbyEntries() {
        const now = Date.now();
        for (const [nodeId, entry] of nearby) {
            if (now - entry.lastSeen > NEARBY_TTL_MS) {
                nearby.delete(nodeId);
            }
        }
        return [...nearby.values()].sort((first, second) => second.lastSeen - first.lastSeen);
    }

    function receive(bytes, remote) {
        if (isClosed) return;
        const beacon = parseDiscoveryBeacon(bytes, remote.address);
        if (beacon) {
            rememberNearby(beacon.card, beacon.addresses);
            return;
        }
        // A signed endpoint must match the datagram source. Replaying a beacon at another
        // address must not redirect a peer to a machine which never signed that address.
        const found = parseDiscoveryAnnouncement(bytes, options.lookup, remote.address);
        if (found) options.onPeer(found.nodeId, found.addresses);
    }

    async function start() {
        socket = createSocket({ type: 'udp4', reuseAddr: true });
        socket.on('message', receive);
        socket.on('error', (failure) => { error = failure.message; });
        await new Promise((resolve) => {
            socket.once('error', resolve);
            socket.bind(options.port ?? DISCOVERY_PORT, '0.0.0.0', resolve);
        });
        if (error) {
            return;
        }
        interfaces = multicastInterfaces();
        try {
            socket.setMulticastTTL(1);
            let joined = 0;
            for (const address of interfaces.length ? interfaces : [null]) {
                try {
                    // Join on every interface: a VPN adapter often owns the default
                    // multicast route, and a single default membership misses the LAN.
                    if (address === null) {
                        socket.addMembership(DISCOVERY_GROUP);
                    } else {
                        socket.addMembership(DISCOVERY_GROUP, address);
                    }
                    joined += 1;
                } catch {
                    // Interfaces without multicast support are skipped.
                }
            }
            if (!joined) {
                error = 'LAN discovery could not join the multicast group on any interface';
                return;
            }
        } catch (failure) {
            error = failure.message;
            return;
        }
        announce();
        timer = setInterval(announce, ANNOUNCEMENT_INTERVAL_MS);
        timer.unref();
    }

    async function close() {
        isClosed = true;
        clearInterval(timer);
        if (!socket) {
            return;
        }
        await new Promise((resolve) => {
            try {
                socket.close(resolve);
            } catch {
                resolve();
            }
        });
        socket = null;
    }

    return { start, close, nearby: nearbyEntries, status: () => ({ enabled: true, error }) };
}
