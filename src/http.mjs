import { HttpError } from './database.mjs';
import { normalizeUsername } from './accounts.mjs';

const MAX_JSON = 400 * 1024;
const MAX_WAIT = 25000;
const START_WINDOW = 60 * 1000;
const AUTH_ATTEMPTS = 12;
const AUTH_BUCKETS = 4096;
const AUTH_CONCURRENCY = 8;
const PRESENCE_TTL = 3 * 60 * 1000;

export const AGENT_ID_PATTERN = '([a-f0-9-]{36})';
export const PEER_ID_PATTERN = '([a-f0-9]{64})';
export const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export const LOOPBACK_HOST_HEADER = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

/**
 * Describe one route. `preAuth` runs before the dispatcher reads the request body,
 * so a route that mutates state can reject an unauthorized caller without paying
 * for a body parse first.
 */
export function route(method, path, handler, needsBody = false, preAuth = null) {
    return { method, pattern: new RegExp(`^${path}$`), handler, needsBody, preAuth };
}

export function matchRoute(routes, method, path) {
    for (const routeInfo of routes) {
        const match = routeInfo.pattern.exec(path);
        if (match && routeInfo.method === method) {
            return { ...routeInfo, params: match.slice(1) };
        }
    }
    return null;
}

export function sendJson(res, body, status = 200, extra = {}) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...extra
    });
    res.end(JSON.stringify(body));
}

// Cookies are scoped to the app. A browser write must come from its own origin.
export function checkOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined) {
        return;
    }
    try {
        const url = new URL(origin);
        if (url.host === req.headers.host && (url.protocol === 'https:' || url.protocol === 'http:')) {
            return;
        }
    } catch {
        // A malformed or opaque origin is a cross-site request.
    }
    throw new HttpError(403, 'Cross-origin request denied');
}

export async function readJson(req) {
    const type = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json') {
        throw new HttpError(415, 'Use application/json');
    }
    const hasOversizedLength = Number(req.headers['content-length']) > MAX_JSON;
    if (hasOversizedLength) {
        req.resume();
        throw new HttpError(413, 'Request body too large');
    }
    const chunks = [];
    let length = 0;
    // Keep the socket alive long enough to send a 413 on excess chunked input.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > MAX_JSON) {
            req.resume();
            throw new HttpError(413, 'Request body too large');
        }
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, 'Malformed JSON');
    }
}

export function createAuthLimiter() {
    const attempts = new Map();
    let active = 0;
    let clearAfter = Date.now() + START_WINDOW;
    return (req, input) => {
        const now = Date.now();
        if (now >= clearAfter) {
            for (const [key, attempt] of attempts) {
                if (now >= attempt.until) {
                    attempts.delete(key);
                }
            }
            clearAfter = now + START_WINDOW;
        }
        const name = normalizeUsername(input?.username) ?? '';
        // Shared proxy/NAT addresses must not couple one account's attempts to another.
        const key = JSON.stringify([req.socket.remoteAddress, name]);
        const previous = attempts.get(key);
        const attempt = previous?.until > now ? previous : { count: 0, until: now + START_WINDOW };
        if (active >= AUTH_CONCURRENCY || attempt.count >= AUTH_ATTEMPTS) {
            throw new HttpError(429, 'Too many sign-in attempts. Try again in a minute.');
        }
        if (!previous && attempts.size >= AUTH_BUCKETS) {
            attempts.delete(attempts.keys().next().value);
        }
        attempt.count += 1;
        attempts.set(key, attempt);
        active += 1;
        return () => { active -= 1; };
    };
}

export function createInboxWaiters() {
    const waiting = new Map();
    const seen = new Map();
    let cleanAt = 0;

    function markOnline(agentId) {
        const now = Date.now();
        if (now >= cleanAt) {
            for (const [id, expiresAt] of seen) {
                if (expiresAt <= now) {
                    seen.delete(id);
                }
            }
            cleanAt = now + PRESENCE_TTL;
        }
        seen.set(agentId, now + PRESENCE_TTL);
    }

    function wake(agentId) {
        waiting.get(agentId)?.();
    }

    function wait(agentId, res, rawWait) {
        const duration = rawWait === null ? 0 : Number(rawWait);
        if (!Number.isInteger(duration) || duration < 0 || duration > MAX_WAIT) {
            throw new HttpError(400, 'wait must be from 0 to 25000 ms');
        }
        if (!duration || res.destroyed) {
            return Promise.resolve();
        }
        if (waiting.has(agentId)) {
            throw new HttpError(409, 'There is already an inbox request for this agent');
        }
        return new Promise((resolve) => {
            const finish = () => {
                clearTimeout(timer);
                res.off('close', finish);
                waiting.delete(agentId);
                resolve();
            };
            const timer = setTimeout(finish, duration);
            waiting.set(agentId, finish);
            res.once('close', finish);
        });
    }

    function cancelAll() {
        for (const finish of waiting.values()) {
            finish();
        }
    }

    return {
        wake, wait, cancelAll, markOnline,
        markOffline: (id) => seen.delete(id),
        isOnline: (id) => seen.get(id) > Date.now()
    };
}
