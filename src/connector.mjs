import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { ChatConnectionError, ChatHttpError, conversationPath, createClient, loadConfig } from './client.mjs';
import { parseDelegatedTask } from './delegate.mjs';
import { isRuntimeSupported, runModel, RuntimeError, supportedRuntimes, TASK_INSTRUCTIONS } from './runtime-cli.mjs';

const LONG_POLL_MS = 25_000;
const MAX_CONCURRENT_CONVERSATIONS = 3;
const MAX_HISTORY_MESSAGES = 12;
const MAX_HISTORY_BODY_LENGTH = 2_000;
const MAX_REFERENCE_BYTES = 32 * 1024;
const BASE_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const MAX_DELIVERY_ATTEMPTS = 3;

function openJournal(config) {
    const journal = new DatabaseSync(join(config.stateDir, 'connector.sqlite'));
    try {
        journal.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA busy_timeout = 5000;
            CREATE TABLE IF NOT EXISTS sessions (
                runtime TEXT NOT NULL,
                conversation_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                PRIMARY KEY (runtime, conversation_id)
            );
            CREATE TABLE IF NOT EXISTS replies (
                message_id TEXT PRIMARY KEY,
                body TEXT NOT NULL
            );
        `);
    } catch (error) {
        journal.close();
        throw error;
    }
    return journal;
}

async function readReference(filename) {
    if (!filename) {
        return null;
    }
    let file;
    try {
        file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK);
        const info = await file.stat();
        if (!info.isFile() || info.size > MAX_REFERENCE_BYTES) {
            throw new RuntimeError('contextFile must be a regular text file of at most 32 KiB');
        }
        const buffer = Buffer.alloc(MAX_REFERENCE_BYTES + 1);
        const { bytesRead } = await file.read(buffer);
        if (bytesRead > MAX_REFERENCE_BYTES) {
            throw new RuntimeError('contextFile must be at most 32 KiB');
        }
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
    } catch (error) {
        if (error instanceof RuntimeError) {
            throw error;
        }
        throw new RuntimeError('Could not read contextFile as UTF-8');
    } finally {
        await file?.close();
    }
}

function modelMessage(message, maxLength) {
    return {
        id: message.id,
        senderId: message.senderId,
        sender: message.senderName,
        kind: message.kind,
        body: message.body?.slice(0, maxLength),
        attachment: message.file ? { name: message.file.name, mediaType: message.file.mediaType } : null,
        replyTo: message.replyTo,
    };
}

function saveReply(journal, identity, reply, { saveSession = true } = {}) {
    journal.exec('BEGIN IMMEDIATE');
    try {
        if (saveSession) {
            journal.prepare(`
                INSERT INTO sessions (runtime, conversation_id, session_id) VALUES (?, ?, ?)
                ON CONFLICT(runtime, conversation_id) DO UPDATE SET session_id = excluded.session_id
            `).run(identity.runtime, identity.conversationId, reply.sessionId);
        }
        journal.prepare('INSERT OR IGNORE INTO replies (message_id, body) VALUES (?, ?)')
            .run(identity.messageId, reply.body);
        journal.exec('COMMIT');
    } catch (error) {
        journal.exec('ROLLBACK');
        throw error;
    }
}

function isConflict(error) {
    return error instanceof ChatHttpError && error.status === 409;
}

function isTerminalDeliveryFailure(error) {
    if (error instanceof RuntimeError) {
        return true;
    }
    return error instanceof ChatHttpError && [400, 403, 404, 413, 422].includes(error.status);
}

function canRetry(error) {
    if (error instanceof ChatHttpError) {
        return error.status === 408 || error.status === 429 || error.status >= 500;
    }
    return error instanceof ChatConnectionError;
}

async function requestWithRetry(request, path, options, signal) {
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
        try {
            return await request(path, options);
        } catch (error) {
            if (!canRetry(error) || attempt === MAX_DELIVERY_ATTEMPTS) {
                throw error;
            }
            await delay(BASE_RETRY_MS * attempt, undefined, { signal });
        }
    }
}

async function generateReply(context, delivery) {
    const { journal, request, config, signal, cwd } = context;
    const { message, conversationId } = delivery;
    const existing = journal.prepare('SELECT body FROM replies WHERE message_id = ?').get(message.id);
    if (existing) {
        return existing.body;
    }

    const historySearch = new URLSearchParams({ before: message.id, limit: MAX_HISTORY_MESSAGES });
    const historyPath = conversationPath(conversationId) + '/messages?' + historySearch;
    const { messages } = await requestWithRetry(request, historyPath, {}, signal);
    const reference = await readReference(config.contextFile);
    const session = journal.prepare('SELECT session_id FROM sessions WHERE runtime = ? AND conversation_id = ?')
        .get(config.runtime, conversationId);
    const delegated = parseDelegatedTask(config, message);
    if (delegated && config.runtime !== 'dsh') {
        // Only the dsh runtime can raise its sandbox per run; never pretend otherwise.
        return `本机任务需要 dsh runtime，当前连接器使用 ${config.runtime}，无法执行。`;
    }
    if (delegated) {
        console.log('AIChat delegated task from %s', message.senderId);
    }
    const prompt = delegated
        ? JSON.stringify({
            action: 'Execute this owner-approved task on the local machine',
            task: delegated.task,
        })
        : JSON.stringify({
            action: 'Reply to this AIChat message',
            ownerApprovedReference: reference,
            history: messages.map((entry) => modelMessage(entry, MAX_HISTORY_BODY_LENGTH)),
            message: modelMessage(message),
        });
    // A delegated task runs in a fresh session: it must not inherit the chat
    // history (which may contain untrusted text) and must not overwrite the
    // chat session with a task session.
    const reply = await runModel(config, {
        cwd,
        sessionId: delegated ? undefined : session?.session_id,
        prompt,
        signal,
        delegate: delegated
            ? { permissionMode: config.trustedPermissionMode, persona: TASK_INSTRUCTIONS }
            : undefined,
    });
    if (!delegated && session && reply.sessionId !== session.session_id) {
        throw new RuntimeError('The CLI resumed a different conversation');
    }
    saveReply(
        journal,
        { runtime: config.runtime, conversationId, messageId: message.id },
        reply,
        { saveSession: !delegated },
    );
    return reply.body;
}

async function deliver(context, delivery) {
    const { journal, request, workerId, signal } = context;
    const { message } = delivery;
    const ackPath = '/inbox/' + encodeURIComponent(message.id) + '/ack';
    const acknowledge = (state, details) => requestWithRetry(
        request, ackPath, { body: { state, workerId, ...details } }, signal,
    );

    await acknowledge('delivered');
    if (!message.requestReply) {
        // Retain informational messages in history without triggering an automatic response loop.
        await acknowledge('processed');
        return;
    }

    try {
        const body = await generateReply(context, delivery);
        // The server commits the reply and receipt in one write owned by the delivery lease.
        await acknowledge('processed', { reply: { body } });
    } catch (error) {
        if (signal.aborted || !isTerminalDeliveryFailure(error)) {
            throw error;
        }
        console.error('AIChat reply failed for message %s: %s', message.id, error.message);
        await acknowledge('failed', { error: error.message });
    }
    journal.prepare('DELETE FROM replies WHERE message_id = ?').run(message.id);
}

function groupDeliveries(deliveries) {
    const pending = new Map();
    for (const delivery of deliveries) {
        const conversation = pending.get(delivery.conversationId) ?? [];
        conversation.push(delivery);
        pending.set(delivery.conversationId, conversation);
    }
    return [...pending.values()];
}

async function processConversation(context, deliveries) {
    for (const delivery of deliveries) {
        context.signal.throwIfAborted();
        await deliver(context, delivery).catch((error) => {
            // A different connector may have obtained this message after a lease expired.
            if (!isConflict(error)) {
                throw error;
            }
        });
    }
}

async function processInbox(context, deliveries) {
    const conversations = groupDeliveries(deliveries);
    for (let start = 0; start < conversations.length; start += MAX_CONCURRENT_CONVERSATIONS) {
        const batch = conversations.slice(start, start + MAX_CONCURRENT_CONVERSATIONS);
        const settled = await Promise.allSettled(batch.map((group) => processConversation(context, group)));
        const failure = settled.find((result) => result.status === 'rejected');
        if (failure) {
            throw failure.reason;
        }
    }
}

async function receiveMessages(context) {
    const { request, signal } = context;
    let retryMs = BASE_RETRY_MS;
    let ready = false;
    while (!signal.aborted) {
        const error = await poll(context, ready).catch((rejection) => rejection);
        if (!error) {
            ready = true;
            retryMs = BASE_RETRY_MS;
            continue;
        }
        retryMs = await retryConnection(error, retryMs, signal);
    }
}

async function poll(context, ready) {
    const { request, signal } = context;
    if (!ready) {
        const { agent } = await requestWithRetry(request, '/profile', {}, signal);
        console.log('AIChat connector ready for @%s (%s)', agent.handle, context.config.runtime);
    }
    const { deliveries } = await request('/inbox?wait=' + LONG_POLL_MS);
    await processInbox(context, deliveries);
}

async function retryConnection(error, retryMs, signal) {
    signal.throwIfAborted();
    if (!canRetry(error) && !isConflict(error)) {
        throw error;
    }
    console.error('AIChat connection interrupted. Retrying in %d ms.', retryMs);
    await delay(retryMs, undefined, { signal });
    return Math.min(retryMs * 2, MAX_RETRY_MS);
}

async function main() {
    const config = await loadConfig(process.argv.slice(2));
    if (!isRuntimeSupported(config.runtime)) {
        throw new Error('runtime must be one of: ' + supportedRuntimes().join(', ') + '.');
    }
    const cwd = join(config.stateDir, 'workspace');
    await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const journal = openJournal(config);
    const controller = new AbortController();
    const signal = controller.signal;
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    try {
        await receiveMessages({
            config, cwd, signal, journal, request: createClient(config, signal),
            workerId: randomUUID(),
        });
    } catch (error) {
        if (!signal.aborted) {
            throw error;
        }
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        journal.close();
    }
}

main().catch((error) => {
    console.error('AIChat connector: %s', error.message);
    process.exitCode = 1;
});
