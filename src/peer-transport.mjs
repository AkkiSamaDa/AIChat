import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { HttpError } from './database.mjs';
import {
    MAX_EXCHANGE_BYTES, PEER_VERSION, openPacket, pairVerificationCode, parsePeerCard,
    peerAddress, sealPacket, verifyPacket
} from './peer-crypto.mjs';
import { createPeerDiscovery, interfaceAddresses } from './peer-discovery.mjs';
import { createPeerStore } from './peer-store.mjs';

const REQUEST_TIMEOUT_MS = 4000;
const REQUEST_AGE_MS = 120_000;
const POLL_INTERVAL_MS = 1000;
const MAX_BATCH = 2;
const MAX_ACTIVE_REQUESTS = 8;
const MAX_CONNECTIONS = 64;
const RATE_WINDOW_MS = 10_000;
const REQUESTS_PER_WINDOW = 2048;

function ipHost(host) {
    return host.includes(':') ? `[${host}]` : host;
}

async function readExchange(req) {
    if (req.headers['content-type'] !== 'application/json') {
        throw new HttpError(415, 'Use application/json');
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > MAX_EXCHANGE_BYTES) {
            req.resume();
            throw new HttpError(413, 'Peer exchange is too large');
        }
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, 'Malformed peer exchange');
    }
}

function send(res, body, status = 200) {
    if (res.destroyed) return;
    res.writeHead(status, {
        'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify(body));
}

/**
 * Own an encrypted peer listener, discovery socket and persistent routing queue.
 * Pair both endpoints explicitly before exchanging data. publish() is synchronous and
 * can share the caller's SQLite transaction; start()/close() own all asynchronous work.
 * onPayload(origin, payload) must be synchronous. 404/409 defer causal dependencies;
 * other 4xx reject the packet. Unexpected application errors remain visible and retry.
 * Optional onDelivery(packetId, {outcome,target,status}) projects final acknowledgments
 * into application state. Explicit unpairing emits outcome "cancelled" with status null
 * only for locally originated packets; it does not fabricate a remote acknowledgment.
 * Both callbacks must keep durable effects in this SQLite DB.
 */
export function createPeerTransport(db, options) {
    if (typeof options.onPayload !== 'function') {
        throw new TypeError('Peer transport requires an onPayload callback');
    }
    if (options.onDelivery !== undefined && typeof options.onDelivery !== 'function') {
        throw new TypeError('Peer delivery callback must be a function');
    }
    const store = createPeerStore(db);
    const identity = store.identity;
    const host = options.host ?? '0.0.0.0';
    const configuredPort = options.port ?? 3211;
    if (!isIP(host) || !Number.isInteger(configuredPort)) {
        throw new TypeError('Peer listener requires an IP host and integer port');
    }
    if (configuredPort < 0 || configuredPort > 65535) {
        throw new TypeError('Peer listener port must be from 0 to 65535');
    }
    const advertised = (options.advertise ?? []).map(peerAddress);
    if (advertised.length > 16) throw new TypeError('Provide up to 16 advertised peer addresses');
    const abort = new AbortController();
    const requests = new Map();
    let server = null;
    let discovery = null;
    let port = configuredPort;
    let interval = null;
    let scheduled = null;
    let running = null;
    let isClosed = false;
    let activeRequests = 0;
    let requestCount = 0;
    let rateResetAt = 0;
    let unexpectedError = null;

    function addresses() {
        if (!port) return advertised;
        const automatic = host === '0.0.0.0' || host === '::';
        const local = automatic ? interfaceAddresses(port) : [`http://${ipHost(host)}:${port}`];
        return [...new Set([...advertised, ...local])].slice(0, 16);
    }

    function card() {
        return {
            version: PEER_VERSION, nodeId: identity.nodeId, signingKey: identity.signingKey,
            encryptionKey: identity.encryptionKey, addresses: addresses()
        };
    }

    function signingPeer(nodeId) {
        const peer = nodeId === identity.nodeId ? card() : store.peer(nodeId);
        if (!peer) throw new HttpError(403, 'Packet origin is not explicitly paired');
        return peer;
    }

    function ensureReceipt(packet, outcome, reason = null) {
        if (store.receiptExists(packet.id)) return;
        const peer = signingPeer(packet.origin);
        const receipt = sealPacket(identity, peer, {
            kind: 'receipt', replyTo: packet.id, outcome, payload: { status: reason }
        });
        store.storePacket(receipt);
    }

    function applyPayload(packet) {
        const previous = store.applied(packet.id);
        if (previous) {
            ensureReceipt(packet, previous.outcome, previous.reason);
            return;
        }
        const payload = openPacket(identity, signingPeer(packet.origin), packet);
        try {
            store.atomic(() => {
                const result = options.onPayload(packet.origin, payload);
                if (result?.then) throw new TypeError('onPayload must be synchronous');
                store.finish(packet.id, 'accepted');
                ensureReceipt(packet, 'accepted');
            });
        } catch (error) {
            deferOrReject(packet, error);
        }
    }

    function deferOrReject(packet, error) {
        const isDependency = error?.status === 404 || error?.status === 409;
        const isRejection = error?.status >= 400 && error?.status < 500;
        if (isDependency) {
            store.postpone(packet.id);
            return;
        }
        if (isRejection) {
            store.finish(packet.id, 'rejected', error.status);
            ensureReceipt(packet, 'rejected', error.status);
            return;
        }
        unexpectedError = error?.message ?? 'Unknown peer application failure';
        console.error('AIChat peer payload could not be applied:', error);
        store.postpone(packet.id);
    }

    function ingest(packet) {
        if (packet?.kind === 'exchange') throw new HttpError(400, 'An exchange cannot be forwarded');
        verifyPacket(packet, signingPeer(packet?.origin));
        signingPeer(packet.target);
        store.atomic(() => {
            const terminalId = packet.kind === 'receipt' ? store.terminalCandidate(packet) : null;
            store.storePacket(packet);
            if (packet.target !== identity.nodeId) return;
            if (packet.kind === 'receipt') {
                applyReceipt(packet, terminalId);
                store.archive(packet.id);
                return;
            }
            applyPayload(packet);
        });
    }

    function applyReceipt(packet, terminalId) {
        const result = openPacket(identity, signingPeer(packet.origin), packet);
        const hasStatusCode = Number.isInteger(result?.status) && result.status >= 400 && result.status < 600;
        const hasRejectionStatus = packet.outcome === 'rejected' && hasStatusCode;
        const isAccepted = packet.outcome === 'accepted' && result?.status === null;
        if (!isAccepted && !hasRejectionStatus) throw new HttpError(400, 'Invalid delivery result');
        // Relays can carry acknowledgments, but only the originally selected recipient
        // can finalize a packet and cause the application to project its terminal state.
        if (!terminalId) return;
        projectDelivery(terminalId, {
            outcome: packet.outcome, target: packet.origin, status: result.status
        });
    }

    function projectDelivery(packetId, result) {
        // The callback is optional for applications that only expose transport status.
        if (!options.onDelivery) return;
        const applied = options.onDelivery(packetId, result);
        if (applied?.then) throw new TypeError('onDelivery must be synchronous');
    }

    function ingestBatch(packets) {
        if (!Array.isArray(packets) || packets.length > MAX_BATCH) {
            throw new HttpError(400, 'Invalid peer packet batch');
        }
        // A rejected envelope must not leave an earlier receipt in the same exchange
        // committed. Application projections and transport ledgers share this DB.
        store.atomic(() => {
            for (const packet of packets) ingest(packet);
        });
    }

    function authenticateExchange(packet) {
        if (packet?.kind !== 'exchange') throw new HttpError(400, 'Expected an encrypted peer exchange');
        const peer = signingPeer(packet.origin);
        if (peer.nodeId === identity.nodeId) throw new HttpError(403, 'Cannot exchange with this node itself');
        const payload = openPacket(identity, peer, packet);
        if (Math.abs(Date.now() - packet.createdAt) > REQUEST_AGE_MS) {
            throw new HttpError(403, 'Peer exchange expired; check device clocks');
        }
        if (requests.has(packet.id)) throw new HttpError(409, 'Peer exchange was replayed');
        for (const [id, until] of requests) {
            if (until < Date.now()) requests.delete(id);
        }
        if (requests.size >= 4096) throw new HttpError(429, 'Too many peer exchanges');
        requests.set(packet.id, Date.now() + REQUEST_AGE_MS);
        return { peer, payload };
    }

    function routingNodes() {
        return [identity.nodeId, ...store.peers().map((peer) => peer.nodeId)];
    }

    function acceptRequest() {
        if (Date.now() >= rateResetAt) {
            requestCount = 0;
            rateResetAt = Date.now() + RATE_WINDOW_MS;
        }
        if (activeRequests >= MAX_ACTIVE_REQUESTS || requestCount >= REQUESTS_PER_WINDOW) {
            throw new HttpError(429, 'Peer listener is busy');
        }
        requestCount += 1;
    }

    async function handle(req, res) {
        if (req.method !== 'POST' || req.url !== '/peer-exchange') {
            throw new HttpError(404, 'Peer endpoint not found');
        }
        if (req.headers.origin || isClosed) throw new HttpError(403, 'Peer request denied');
        acceptRequest();
        activeRequests += 1;
        try {
            const packet = await readExchange(req);
            if (isClosed) return;
            const { peer, payload } = authenticateExchange(packet);
            store.rememberKnown(peer.nodeId, payload.knownNodes);
            ingestBatch(payload.packets);
            const outgoing = store.outgoing(peer.nodeId);
            const response = sealPacket(identity, peer, {
                kind: 'exchange', payload: { requestId: packet.id, knownNodes: routingNodes(), packets: outgoing }
            });
            store.connection(peer.nodeId);
            send(res, response);
            store.sent(peer.nodeId, outgoing);
        } finally {
            activeRequests -= 1;
        }
    }

    async function exchange(peer) {
        if (isClosed || !peer.addresses.length) return;
        const address = peer.addresses[peer.cursor % peer.addresses.length];
        const packets = store.outgoing(peer.nodeId);
        const packet = sealPacket(identity, peer, {
            kind: 'exchange', payload: { knownNodes: routingNodes(), packets }
        });
        try {
            const response = await fetch(address + '/peer-exchange', {
                method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(packet), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
            });
            if (!response.ok) throw new Error(`Peer rejected exchange (${response.status})`);
            const encoded = await boundedResponse(response);
            if (isClosed || !store.peer(peer.nodeId)) return;
            const payload = openPacket(identity, peer, encoded);
            if (encoded.kind !== 'exchange' || payload.requestId !== packet.id) {
                throw new HttpError(403, 'Peer response does not match its request');
            }
            store.rememberKnown(peer.nodeId, payload.knownNodes);
            ingestBatch(payload.packets);
            store.sent(peer.nodeId, packets);
            store.connection(peer.nodeId);
            if (packets.length === MAX_BATCH || payload.packets.length === MAX_BATCH) kick(25);
        } catch (error) {
            if (!isClosed && store.peer(peer.nodeId)) store.connection(peer.nodeId, error.message);
        }
    }

    async function boundedResponse(response) {
        const chunks = [];
        let length = 0;
        for await (const chunk of response.body) {
            length += chunk.length;
            if (length > MAX_EXCHANGE_BYTES) throw new HttpError(413, 'Peer response is too large');
            chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }

    async function pump() {
        store.cleanup();
        for (const packet of store.pendingLocal()) {
            store.atomic(() => applyPayload(packet));
        }
        const peers = store.peers();
        // Four network requests at a time keep routing cost bounded as peers are added.
        for (let offset = 0; offset < peers.length && !isClosed; offset += 4) {
            await Promise.all(peers.slice(offset, offset + 4).map(exchange));
        }
    }

    function kick(delayMs = 0) {
        const cannotSchedule = isClosed || !server || scheduled;
        if (cannotSchedule) return;
        scheduled = setTimeout(() => {
            scheduled = null;
            if (running || isClosed) return;
            running = pump().catch((error) => {
                unexpectedError = error.message;
                console.error('AIChat peer routing failed:', error);
            }).finally(() => { running = null; });
        }, delayMs);
        scheduled.unref();
    }

    async function start() {
        if (server || isClosed) throw new Error('Peer transport was already started or closed');
        server = createServer({ requestTimeout: REQUEST_TIMEOUT_MS, maxHeaderSize: 4096 }, (req, res) => {
            handle(req, res).catch((error) => {
                const status = error instanceof HttpError ? error.status : 500;
                if (status === 500) console.error('AIChat peer request failed:', error);
                send(res, { error: 'Peer request rejected' }, status);
            });
        });
        server.maxConnections = MAX_CONNECTIONS;
        server.setTimeout(REQUEST_TIMEOUT_MS, (socket) => socket.destroy());
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(configuredPort, host, resolve);
        });
        port = server.address().port;
        if (options.discovery !== false) {
            discovery = createPeerDiscovery(identity, {
                addresses, lookup: store.peer, card, port: options.discoveryPort,
                onPeer: (nodeId, found) => { store.discover(nodeId, found); kick(); }
            });
            await discovery.start();
        }
        interval = setInterval(kick, options.intervalMs ?? POLL_INTERVAL_MS);
        interval.unref();
        kick();
    }

    async function close() {
        isClosed = true;
        clearInterval(interval);
        clearTimeout(scheduled);
        abort.abort();
        if (discovery) await discovery.close();
        if (server?.listening) {
            const stopped = new Promise((resolve) => server.close(resolve));
            server.closeAllConnections();
            await stopped;
        }
        if (running) await running;
        server = null;
    }

    function publish(payload, targetIds) {
        if (isClosed) throw new Error('Peer transport is closed');
        if (!Array.isArray(targetIds) || targetIds.length > 64) {
            throw new HttpError(400, 'Provide up to 64 paired recipients');
        }
        const ids = [...new Set(targetIds)].filter((id) => id !== identity.nodeId);
        const packets = ids.map((id) => sealPacket(identity, signingPeer(id), { kind: 'data', payload }));
        store.atomic(() => {
            for (const packet of packets) store.storePacket(packet);
        });
        kick();
        return packets.map((packet) => ({ id: packet.id, target: packet.target }));
    }

    function pair(input) {
        const peer = store.pair(parsePeerCard(input));
        kick();
        return peer;
    }

    function remove(nodeId) {
        store.atomic(() => {
            const cancelled = store.cancellationCandidates(nodeId);
            store.remove(nodeId);
            for (const packetId of cancelled) {
                projectDelivery(packetId, { outcome: 'cancelled', target: nodeId, status: null });
            }
        });
    }

    /** Pair a device that published a beacon on this LAN; the owner chose it in the UI. */
    function pairNearby(nodeId) {
        const entry = discovery?.nearby().find((candidate) => candidate.card.nodeId === nodeId);
        if (!entry) {
            throw new HttpError(404, '这台设备已不在附近，请刷新后重试。');
        }
        return pair(entry.card);
    }

    function status() {
        const current = store.status();
        const peers = current.peers.map((peer) => ({
            ...peer, code: pairVerificationCode(identity.nodeId, peer.nodeId)
        }));
        return {
            ...current, peers, addresses: addresses(), port,
            listening: server?.listening ? `http://${ipHost(host)}:${port}` : null,
            discovery: discovery?.status() ?? { enabled: false, error: null },
            nearby: discovery?.nearby().map((entry) => ({
                nodeId: entry.card.nodeId, addresses: entry.addresses, lastSeen: entry.lastSeen
            })) ?? [],
            error: unexpectedError
        };
    }

    return { start, close, card, pair, pairNearby, publish, status, remove, kick };
}
