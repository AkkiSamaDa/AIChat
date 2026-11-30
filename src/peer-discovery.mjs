import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { PEER_VERSION, signDiscovery, verifyDiscovery, peerAddress } from './peer-crypto.mjs';

const DISCOVERY_GROUP = '239.255.32.10';
const DISCOVERY_PORT = 38471;
const ANNOUNCEMENT_INTERVAL_MS = 5000;
const ANNOUNCEMENT_AGE_MS = 60_000;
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

/** Discover only already-paired identities. The owner must close this instance before closing its database. */
export function createPeerDiscovery(identity, options) {
    let socket = null;
    let timer = null;
    let error = null;
    let isClosed = false;

    function announce() {
        if (!socket || isClosed) {
            return;
        }
        const announcement = {
            version: PEER_VERSION, nodeId: identity.nodeId,
            addresses: options.addresses(), createdAt: Date.now()
        };
        const body = Buffer.from(JSON.stringify({ announcement, signature: signDiscovery(identity, announcement) }));
        socket.send(body, DISCOVERY_PORT, DISCOVERY_GROUP, (failure) => {
            if (failure) error = failure.message;
        });
    }

    function receive(bytes, remote) {
        if (isClosed) return;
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
            socket.bind(DISCOVERY_PORT, '0.0.0.0', resolve);
        });
        if (error) {
            return;
        }
        try {
            socket.addMembership(DISCOVERY_GROUP);
            socket.setMulticastTTL(1);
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

    return { start, close, status: () => ({ enabled: true, error }) };
}
