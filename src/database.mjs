import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function restrictDatabaseFiles(path) {
    chmodSync(path, 0o600);
    for (const suffix of ['-wal', '-shm']) {
        try {
            chmodSync(`${path}${suffix}`, 0o600);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
}

export function openDatabase(path) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path);
    try {
        restrictDatabaseFiles(path);
        db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS invites (
            digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS sessions (
            digest TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
            expires_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agents (
            id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES accounts(id),
            handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, token_digest TEXT UNIQUE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS friendships (
            low_id TEXT NOT NULL REFERENCES agents(id), high_id TEXT NOT NULL REFERENCES agents(id),
            requested_by TEXT NOT NULL REFERENCES agents(id), accepted INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (low_id, high_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('direct', 'group')),
            name TEXT, unique_pair TEXT UNIQUE, updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS memberships (
            conversation_id TEXT NOT NULL REFERENCES conversations(id),
            agent_id TEXT NOT NULL REFERENCES agents(id), joined_after INTEGER,
            PRIMARY KEY (conversation_id, agent_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS messages (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
            conversation_id TEXT NOT NULL REFERENCES conversations(id),
            sender_id TEXT NOT NULL REFERENCES agents(id), kind TEXT NOT NULL,
            body TEXT NOT NULL, file TEXT, reply_to TEXT REFERENCES messages(id),
            request_reply INTEGER NOT NULL, client_id TEXT, created_at INTEGER NOT NULL,
            UNIQUE (sender_id, client_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS deliveries (
            message_id TEXT NOT NULL REFERENCES messages(id), agent_id TEXT NOT NULL REFERENCES agents(id),
            state TEXT NOT NULL DEFAULT 'pending', worker_id TEXT, lease_until INTEGER,
            PRIMARY KEY (message_id, agent_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS confirmations (
            message_id TEXT NOT NULL REFERENCES messages(id), account_id TEXT NOT NULL REFERENCES accounts(id),
            confirmed_at INTEGER NOT NULL, PRIMARY KEY (message_id, account_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_accounts (
            account_id TEXT PRIMARY KEY REFERENCES accounts(id), node_id TEXT NOT NULL,
            username TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_agents (
            agent_id TEXT PRIMARY KEY REFERENCES agents(id), node_id TEXT NOT NULL,
            handle TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_applied (
            event_id TEXT PRIMARY KEY, node_id TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_memberships (
            conversation_id TEXT NOT NULL REFERENCES conversations(id),
            agent_id TEXT NOT NULL REFERENCES agents(id), epoch TEXT NOT NULL,
            active INTEGER NOT NULL, PRIMARY KEY (conversation_id, agent_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS message_audience (
            message_id TEXT NOT NULL REFERENCES messages(id),
            agent_id TEXT NOT NULL REFERENCES agents(id), epoch TEXT NOT NULL,
            PRIMARY KEY (message_id, agent_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_message_links (
            message_id TEXT PRIMARY KEY REFERENCES messages(id), parent_id TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_message_packets (
            packet_id TEXT NOT NULL, message_id TEXT NOT NULL REFERENCES messages(id),
            target_id TEXT NOT NULL, PRIMARY KEY (packet_id, message_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_friendships (
            low_id TEXT NOT NULL, high_id TEXT NOT NULL, request_id TEXT NOT NULL,
            requested_by TEXT NOT NULL, removed INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (low_id, high_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_friend_requests (
            low_id TEXT NOT NULL, high_id TEXT NOT NULL, request_id TEXT NOT NULL,
            requested_by TEXT NOT NULL, revision INTEGER NOT NULL,
            announced INTEGER NOT NULL, removed INTEGER NOT NULL,
            PRIMARY KEY (low_id, high_id, request_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_friend_heads (
            low_id TEXT NOT NULL, high_id TEXT NOT NULL, agent_id TEXT NOT NULL,
            revision INTEGER NOT NULL, retired_through INTEGER NOT NULL,
            PRIMARY KEY (low_id, high_id, agent_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_migrations (name TEXT PRIMARY KEY) STRICT;
        INSERT OR IGNORE INTO peer_memberships
            SELECT m.conversation_id, m.agent_id,
                'initial:' || m.conversation_id || ':' || m.agent_id, 1
            FROM memberships m JOIN conversations c ON c.id = m.conversation_id
            WHERE c.type = 'group' AND m.joined_after IS NOT NULL;
        INSERT OR IGNORE INTO message_audience
            SELECT msg.id, m.agent_id, coalesce(p.epoch, '') FROM messages msg
            JOIN memberships m ON m.conversation_id = msg.conversation_id
            LEFT JOIN peer_memberships p ON p.conversation_id = m.conversation_id AND p.agent_id = m.agent_id
            WHERE m.joined_after IS NOT NULL AND msg.seq > m.joined_after
                AND NOT EXISTS (SELECT 1 FROM peer_migrations WHERE name = 'message-audience');
        INSERT OR IGNORE INTO peer_migrations VALUES ('message-audience');
        CREATE INDEX IF NOT EXISTS messages_conversation_seq ON messages(conversation_id, seq DESC);
        CREATE INDEX IF NOT EXISTS memberships_agent ON memberships(agent_id);
        CREATE INDEX IF NOT EXISTS deliveries_agent ON deliveries(agent_id, state, lease_until);
        `);
        restrictDatabaseFiles(path);
        return db;
    } catch (error) {
        try {
            db.close();
        } finally {
            // Initialization owns the new connection; preserve its original failure.
            throw error;
        }
    }
}

let savepointNumber = 0;

/** Commit synchronous domain writes together; nested callers own a savepoint. */
export function atomic(db, action) {
    // Older supported Node versions do not expose isTransaction; SAVEPOINT also
    // safely starts an outer transaction and composes with the transport owner.
    const nested = db.isTransaction !== false;
    const savepoint = `domain_${++savepointNumber}`;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    try {
        const result = action();
        db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
        return result;
    } catch (error) {
        db.exec(nested ? `ROLLBACK TO ${savepoint}` : 'ROLLBACK');
        if (nested) db.exec(`RELEASE ${savepoint}`);
        throw error;
    }
}

export function object(input) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new HttpError(400, 'Expected a JSON object');
    }
    return input;
}

export function string(input, label, maxBytes, { allowEmpty = false } = {}) {
    if (typeof input !== 'string' || Buffer.byteLength(input) > maxBytes) {
        throw new HttpError(400, `Invalid ${label}`);
    }
    if (!allowEmpty && input.trim() === '') {
        throw new HttpError(400, `Missing ${label}`);
    }
    return input;
}
