import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { atomic, HttpError, object, string } from './database.mjs';

const hashPassword = promisify(scrypt);
const DAY = 24 * 60 * 60 * 1000;
const SESSION_AGE = 7 * DAY;
const COOKIE_NAME = 'aichat_session';
const HANDLE = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const USERNAME = /^[a-z0-9\p{Script=Han}][a-z0-9_\p{Script=Han}-]{1,31}$/u;
const MAX_USERNAME_BYTES = 32 * 4;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PUBLIC_AGENT = 'id, handle, name';

function secret() {
    return randomBytes(32).toString('base64url');
}

function digest(value) {
    return createHash('sha256').update(value).digest('hex');
}

function handle(input, label) {
    const value = string(input, label, 32).trim().toLowerCase();
    if (!HANDLE.test(value)) {
        throw new HttpError(400, `${label} must be 3–32 ASCII letters, digits, underscores or hyphens`);
    }
    return value;
}

/** Return the canonical login key, or null when the supplied name is invalid. */
export function normalizeUsername(input) {
    if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_USERNAME_BYTES) {
        return null;
    }
    const value = input.trim().normalize('NFC').toLowerCase();
    return USERNAME.test(value) ? value : null;
}

function requiredUsername(input) {
    const value = normalizeUsername(input);
    if (value === null) {
        throw new HttpError(400, '用户名需为 2–32 个中文、英文字母、数字、下划线或连字符，以中文、字母或数字开头。');
    }
    return value;
}

function password(input) {
    const value = string(input, 'password', 512);
    if (value.length < 10 || value.length > 128) {
        throw new HttpError(400, 'Password must have 10–128 characters');
    }
    return value;
}

function browserToken(req) {
    const cookies = (req.headers.cookie || '').split(';');
    const token = cookies.map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE_NAME}=`));
    return token?.slice(COOKIE_NAME.length + 1);
}

function matchingPassword(derived, stored) {
    return stored !== undefined && timingSafeEqual(derived, Buffer.from(stored, 'hex'));
}

export function createAccounts(db, { secureCookie, inviteRequired }) {
    function invite() {
        const token = secret();
        db.prepare('DELETE FROM invites WHERE expires_at <= ?').run(Date.now());
        db.prepare('INSERT INTO invites VALUES (?, ?)').run(digest(token), Date.now() + DAY);
        return token;
    }

    function issueSession(account) {
        const token = secret();
        db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
        db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(token), account.id, Date.now() + SESSION_AGE);
        const attributes = `Path=/; HttpOnly; SameSite=Strict${secureCookie ? '; Secure' : ''}`;
        return { account, cookie: `${COOKIE_NAME}=${token}; ${attributes}; Max-Age=${SESSION_AGE / 1000}` };
    }

    function resolveInvite(input) {
        if (!inviteRequired) {
            return null;
        }
        if (typeof input !== 'string' || !TOKEN.test(input)) {
            throw new HttpError(403, '请输入有效的邀请码。');
        }
        const inviteDigest = digest(input);
        const validInvite = db.prepare('SELECT 1 FROM invites WHERE digest = ? AND expires_at > ?');
        if (!validInvite.get(inviteDigest, Date.now())) {
            throw new HttpError(403, '邀请码无效、已使用或已过期。');
        }
        return inviteDigest;
    }

    function consumeInvite(inviteDigest) {
        if (inviteDigest === null) {
            return;
        }
        // Recheck inside the account transaction because hashing yields to other signups.
        const consumed = db.prepare('DELETE FROM invites WHERE digest = ? AND expires_at > ?');
        if (consumed.run(inviteDigest, Date.now()).changes !== 1) {
            throw new HttpError(403, '邀请码无效、已使用或已过期。');
        }
    }

    async function register(input) {
        const fields = object(input);
        const username = requiredUsername(fields.username);
        const cleartext = password(fields.password);
        const inviteDigest = resolveInvite(fields.invite);
        const salt = randomBytes(16).toString('hex');
        const derived = await hashPassword(cleartext, salt, 64);
        return atomic(db, () => {
            if (db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username)) {
                throw new HttpError(409, 'Username already in use');
            }
            consumeInvite(inviteDigest);
            const account = { id: randomUUID(), username };
            db.prepare('INSERT INTO accounts VALUES (?, ?, ?)').run(account.id, username, `${salt}:${derived.toString('hex')}`);
            return issueSession(account);
        });
    }

    async function login(input) {
        const fields = object(input);
        const username = requiredUsername(fields.username);
        const cleartext = password(fields.password);
        const row = db.prepare('SELECT * FROM accounts WHERE username = ?').get(username);
        const [salt, stored] = row?.password.split(':') ?? ['aichat-unknown-account'];
        const derived = await hashPassword(cleartext, salt, 64);
        if (!matchingPassword(derived, stored)) {
            throw new HttpError(401, 'Invalid credentials');
        }
        return issueSession({ id: row.id, username: row.username });
    }

    function identify(req) {
        const token = browserToken(req);
        if (!token || !TOKEN.test(token)) {
            throw new HttpError(401, 'Sign in required');
        }
        const account = db.prepare(`
            SELECT a.id, a.username FROM sessions s JOIN accounts a ON a.id = s.account_id
            WHERE s.digest = ? AND s.expires_at > ?
        `).get(digest(token), Date.now());
        if (!account) {
            throw new HttpError(401, 'Sign in required');
        }
        return account;
    }

    function logout(req) {
        const token = browserToken(req);
        if (token && TOKEN.test(token)) {
            db.prepare('DELETE FROM sessions WHERE digest = ?').run(digest(token));
        }
        return { cookie: `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie ? '; Secure' : ''}` };
    }

    function agentForRequest(req, id) {
        const authorization = req.headers.authorization;
        if (authorization !== undefined) {
            const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
            const agent = match && db.prepare(`
                SELECT ${PUBLIC_AGENT} FROM agents WHERE id = ? AND token_digest = ?
            `).get(id, digest(match[1]));
            if (!agent) {
                throw new HttpError(401, 'Invalid agent token');
            }
            return { agent, account: null };
        }
        const account = identify(req);
        const agent = db.prepare(`SELECT ${PUBLIC_AGENT} FROM agents WHERE id = ? AND owner_id = ?`)
            .get(id, account.id);
        if (!agent) {
            throw new HttpError(404, 'Agent not found');
        }
        return { agent, account };
    }

    function listAgents(account) {
        return { account, agents: db.prepare(`SELECT ${PUBLIC_AGENT} FROM agents WHERE owner_id = ? ORDER BY handle`).all(account.id) };
    }

    function createAgent(account, input) {
        const fields = object(input);
        const publicHandle = handle(fields.handle, 'handle');
        const name = string(fields.name, 'name', 240).trim();
        if (Array.from(name).length > 60) {
            throw new HttpError(400, 'Name must have 60 characters or fewer');
        }
        if (db.prepare('SELECT 1 FROM agents WHERE handle = ?').get(publicHandle)) {
            throw new HttpError(409, 'Agent handle is in use');
        }
        const token = secret();
        const agent = { id: randomUUID(), handle: publicHandle, name };
        db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, ?)').run(agent.id, account.id, publicHandle, name, digest(token));
        return { agent, token };
    }

    function changeToken(account, agentId, revoke) {
        const token = revoke ? null : secret();
        const changed = db.prepare('UPDATE agents SET token_digest = ? WHERE id = ? AND owner_id = ?')
            .run(token && digest(token), agentId, account.id);
        if (changed.changes !== 1) {
            throw new HttpError(404, 'Agent not found');
        }
        return { token };
    }

    return { invite, register, login, identify, logout, agentForRequest, listAgents, createAgent, changeToken };
}
