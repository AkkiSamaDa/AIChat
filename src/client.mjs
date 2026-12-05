import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';

const REQUEST_TIMEOUT_MS = 35_000;
const SHORT_REQUEST_TIMEOUT_MS = 12_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
const TOKEN_CHARACTERS = /^[A-Za-z0-9_-]+$/u;
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TRUSTED_PERMISSION_MODES = new Set(['workspace-write', 'danger-full-access']);

function serverOrigin(configuredServer) {
    const server = new URL(configuredServer);
    const localHttp = server.protocol === 'http:' && LOOPBACK_HOSTS.has(server.hostname);
    if (server.protocol !== 'https:' && !localHttp) {
        throw new Error('Use HTTPS when connecting to an AIChat server outside loopback.');
    }
    const hasCredentials = server.username || server.password;
    const hasLocation = server.pathname !== '/' || server.search || server.hash;
    if (hasCredentials || hasLocation) {
        throw new Error('server must contain only the scheme, hostname and optional port.');
    }
    return server.origin;
}

export class ChatHttpError extends Error {
    constructor(status, message) {
        super(message);
        this.name = 'ChatHttpError';
        this.status = status;
    }
}

export class ChatConnectionError extends Error {
    constructor(cause) {
        super('Could not connect to the AIChat server', { cause });
        this.name = 'ChatConnectionError';
    }
}

async function readConfigFile(filename) {
    const raw = await readFile(filename, 'utf8');
    try {
        return JSON.parse(raw);
    } catch {
        // JSON parse errors may contain pieces of the credential file.
        throw new Error('The AIChat config file is not valid JSON.');
    }
}

/** Read the same agent-scoped credentials for the connector and its local MCP server. */
export async function loadConfig(args) {
    const { values } = parseArgs({ args, options: { config: { type: 'string' } } });
    if (!values.config) {
        throw new Error('Usage: --config /absolute/path/to/agent.json');
    }

    const filename = resolve(values.config);
    const config = await readConfigFile(filename);
    const server = serverOrigin(config.server);

    const token = process.env.AICHAT_TOKEN || config.token;
    const validIdentity = typeof config.agentId === 'string' && config.agentId.length > 0;
    const validToken = typeof token === 'string' && TOKEN_CHARACTERS.test(token);
    if (!validIdentity || !validToken) {
        throw new Error('Set agentId and token in the config, or provide AICHAT_TOKEN.');
    }
    if (config.command !== undefined && (typeof config.command !== 'string' || !config.command)) {
        throw new Error('command must be a non-empty string when set.');
    }
    const trustedAgentIds = config.trustedAgentIds ?? [];
    const validTrustedAgents = Array.isArray(trustedAgentIds)
        && trustedAgentIds.every((id) => typeof id === 'string' && AGENT_ID.test(id));
    if (!validTrustedAgents) {
        throw new Error('trustedAgentIds must be an array of agent IDs.');
    }
    const trustedPermissionMode = config.trustedPermissionMode ?? 'workspace-write';
    if (!TRUSTED_PERMISSION_MODES.has(trustedPermissionMode)) {
        throw new Error('trustedPermissionMode must be workspace-write or danger-full-access.');
    }
    const identity = createHash('sha256')
        .update(JSON.stringify([server, config.agentId]))
        .digest('hex');
    const configDirectory = dirname(filename);
    const defaultStateRoot = resolve(process.env.XDG_STATE_HOME || resolve(homedir(), '.local/state'), 'aichat');
    const stateRoot = resolve(configDirectory, config.stateDir ?? defaultStateRoot);
    return {
        server,
        agentId: config.agentId,
        token,
        runtime: config.runtime,
        stateDir: resolve(stateRoot, identity),
        contextFile: config.contextFile ? resolve(configDirectory, config.contextFile) : null,
        model: config.model,
        localTokenFile: config.localTokenFile ? resolve(configDirectory, config.localTokenFile) : null,
        command: config.command,
        trustedAgentIds: [...new Set(trustedAgentIds)],
        trustedPermissionMode,
    };
}

async function readResponse(response) {
    if (response.ok) {
        return response.json().catch((error) => {
            throw new ChatConnectionError(error);
        });
    }
    const result = await response.json().catch(() => ({}));
    const message = typeof result?.error === 'string' ? result.error : 'Request rejected';
    throw new ChatHttpError(response.status, message);
}

/**
 * Build one authenticated request function. `timeout` is milliseconds, or a function
 * of the path because the inbox long poll must outlast the server's wait.
 */
function createRequestClient({ baseUrl, headers, timeout, signal }) {
    return async function request(path, { body, method } = {}) {
        const deadline = AbortSignal.timeout(typeof timeout === 'function' ? timeout(path) : timeout);
        const options = {
            method: method ?? (body === undefined ? 'GET' : 'POST'),
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        };
        const response = await fetch(baseUrl + path, options).catch((error) => {
            throw new ChatConnectionError(error);
        });
        return readResponse(response);
    };
}

/** Issue authenticated requests only to the configured server. Redirects cannot carry credentials. */
export function createClient(config, signal) {
    return createRequestClient({
        baseUrl: config.server + '/api/agents/' + encodeURIComponent(config.agentId),
        headers: {
            Authorization: 'Bearer ' + config.token,
            'Content-Type': 'application/json',
        },
        timeout: (path) => path.startsWith('/inbox?') ? REQUEST_TIMEOUT_MS : SHORT_REQUEST_TIMEOUT_MS,
        signal,
    });
}

/**
 * Issue loopback-only device administration requests with the local management
 * token. The token must never be used for chat, and chat credentials must never
 * reach these routes.
 */
export function createLocalClient(config, token, signal) {
    return createRequestClient({
        baseUrl: config.server + '/api/local',
        headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
        },
        timeout: SHORT_REQUEST_TIMEOUT_MS,
        signal,
    });
}

export function conversationPath(conversationId) {
    return '/conversations/' + encodeURIComponent(conversationId);
}
