import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { isLocalManagementRequest } from '../src/local-routes.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const PASSWORD = 'local-management-passphrase-2026';
const HOST = '127.0.0.1';
const START_TIMEOUT_MS = 10_000;

async function until(check, description) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

/**
 * POSIX keeps the token private through mode bits; Windows has none, so the server
 * resets the ACL to the owner, SYSTEM and Administrators instead. Checking for a
 * remaining inherited entry keeps the Windows assertion locale-independent.
 */
async function assertTokenFilePrivate(t, file) {
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    return;
  }
  let acl;
  try {
    acl = execFileSync('icacls', [file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    t.diagnostic('icacls is unavailable; skipping the Windows ACL assertion');
    return;
  }
  // A mandatory integrity label is inherited but grants no access; any other
  // inherited entry would carry an access right and fail this check.
  const inheritedGrants = acl.split(/\r?\n/u)
    .filter((line) => line.includes('(I)') && !line.includes('(I)(NW)'));
  assert.equal(inheritedGrants.length, 0, `token file ACL still inherits grants: ${acl}`);
}

function run(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: project,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const processRun = { child, output: '', diagnostics: '', done: once(child, 'close') };
  child.stdout.setEncoding('utf8').on('data', (chunk) => { processRun.output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { processRun.diagnostics += chunk; });
  return processRun;
}

async function stop(processRun) {
  if (!processRun) return;
  if (processRun.child.exitCode !== null || processRun.child.signalCode) return;
  processRun.child.kill('SIGTERM');
  const timer = setTimeout(() => processRun.child.kill('SIGKILL'), 2_000);
  try {
    await processRun.done;
  } finally {
    clearTimeout(timer);
  }
}

async function makeFixture(t, { inviteRequired = false, peer = false, extraEnv = {}, tokenFileExpected = true } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'aichat-local-'));
  const env = {
    ...process.env,
    AI_CHAT_DB: path.join(directory, 'chat.sqlite'),
    AI_CHAT_HOST: HOST,
    AI_CHAT_PORT: '0',
    AI_CHAT_SECURE_COOKIE: '0',
    AI_CHAT_REQUIRE_INVITE: inviteRequired ? '1' : '0',
    AI_CHAT_P2P: peer ? '1' : '0',
  };
  for (const name of ['AICHAT_TOKEN', 'AI_CHAT_LOCAL_TOKEN', 'AI_CHAT_LOCAL_TOKEN_FILE',
    'AI_CHAT_LOCAL_FORWARDED', 'AI_CHAT_PEER_ADVERTISE']) {
    delete env[name];
  }
  if (peer) {
    env.AI_CHAT_PEER_HOST = HOST;
    env.AI_CHAT_PEER_PORT = '0';
    env.AI_CHAT_DISCOVERY = '0';
  }
  Object.assign(env, extraEnv);
  const fixture = {
    directory,
    env,
    tokenFile: env.AI_CHAT_LOCAL_TOKEN_FILE ?? path.join(directory, 'local-token'),
    server: null,
    baseUrl: null,
    localToken: null,
    tokenFileExpected,
    mcp: null,
  };
  t.after(async () => {
    await stop(fixture.mcp);
    await stop(fixture.server);
    await rm(directory, { recursive: true, force: true });
  });
  await startServer(fixture);
  return fixture;
}

async function startServer(fixture) {
  const server = run('src/server.mjs', [], fixture.env);
  fixture.server = server;
  fixture.baseUrl = await until(() => {
    assert.equal(server.child.exitCode, null, server.diagnostics);
    return server.output.match(/AIChat listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  }, 'server listener');
  if (typeof fixture.env.AI_CHAT_LOCAL_TOKEN === 'string') {
    fixture.localToken = fixture.env.AI_CHAT_LOCAL_TOKEN;
  } else if (fixture.tokenFileExpected) {
    fixture.localToken = await until(async () => {
      try {
        const text = await readFile(fixture.tokenFile, 'utf8');
        return text.trim();
      } catch {
        return null;
      }
    }, 'local management token file');
  }
}

async function request(fixture, method, route, { body, token } = {}) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(fixture.baseUrl + route, {
    method,
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  const raw = await response.text();
  return { status: response.status, ok: response.ok, data: raw ? JSON.parse(raw) : null };
}

async function success(fixture, method, route, options) {
  const response = await request(fixture, method, route, options);
  assert.ok(response.ok, `${method} ${route}: ${response.status} ${JSON.stringify(response.data)}`);
  return response.data;
}

async function denied(fixture, method, route, options) {
  const response = await request(fixture, method, route, options);
  assert.ok(response.status >= 400 && response.status < 500,
    `Expected rejection for ${method} ${route}, got ${response.status}`);
  return response;
}

async function register(fixture, username, invite) {
  const body = { username, password: PASSWORD };
  if (invite) body.invite = invite;
  const result = await request(fixture, 'POST', '/api/register', { body });
  return result;
}

async function createOwner(fixture, username) {
  let invite;
  if (fixture.env.AI_CHAT_REQUIRE_INVITE === '1') {
    ({ invite } = await success(fixture, 'POST', '/api/local/invites', { token: fixture.localToken }));
  }
  const signup = await register(fixture, username, invite);
  assert.equal(signup.status, 200, JSON.stringify(signup.data));
  return signup.data.account;
}

test('local management token protects the loopback interface', async (t) => {
  const fixture = await makeFixture(t);
  await assertTokenFilePrivate(t, fixture.tokenFile);
  assert.equal(fixture.localToken.length, 43);
  await until(() => serverLog(fixture).includes('AIChat local management enabled'), 'local management log');

  const anonymous = await denied(fixture, 'GET', '/api/local/status');
  assert.equal(anonymous.status, 401);
  const wrongToken = 'a'.repeat(43);
  assert.notEqual(wrongToken, fixture.localToken);
  assert.equal((await denied(fixture, 'GET', '/api/local/status', { token: wrongToken })).status, 401);

  const status = await success(fixture, 'GET', '/api/local/status', { token: fixture.localToken });
  assert.deepEqual(status.accounts, []);
  assert.deepEqual(status.agents, []);
  assert.equal(status.node.enabled, false);
  assert.deepEqual(status.registration, { inviteRequired: false });
  assert.ok(!JSON.stringify(status).includes(fixture.localToken), 'status must not echo the token');
});

test('an explicit environment token replaces the generated file', async (t) => {
  const token = randomBytes(32).toString('base64url');
  const fixture = await makeFixture(t, { extraEnv: { AI_CHAT_LOCAL_TOKEN: token } });
  assert.equal(fixture.localToken, token);
  await success(fixture, 'GET', '/api/local/status', { token });
  await denied(fixture, 'GET', '/api/local/status', { token: 'z'.repeat(43) });
  await assert.rejects(readFile(fixture.tokenFile, 'utf8'), { code: 'ENOENT' });
});

test('an existing token file is tightened to 0600 on start', async (t) => {
  const fixture = await makeFixture(t);
  const token = fixture.localToken;
  await stop(fixture.server);
  fixture.server = null;
  await chmod(fixture.tokenFile, 0o644);
  await startServer(fixture);
  await assertTokenFilePrivate(t, fixture.tokenFile);
  assert.equal(fixture.localToken, token);
  await success(fixture, 'GET', '/api/local/status', { token });
});

test('the request gate separates loopback, forwarded and public hosts', () => {
  const host = '127.0.0.1:3210';
  assert.equal(isLocalManagementRequest('127.0.0.1', host, { explicit: false, forwarded: false }), true);
  assert.equal(isLocalManagementRequest('::1', host, { explicit: false, forwarded: false }), true);
  assert.equal(isLocalManagementRequest('172.17.0.1', host, { explicit: false, forwarded: true }), false);
  assert.equal(isLocalManagementRequest('172.17.0.1', host, { explicit: true, forwarded: false }), false);
  assert.equal(isLocalManagementRequest('172.17.0.1', host, { explicit: true, forwarded: true }), true);
  assert.equal(isLocalManagementRequest('127.0.0.1', 'example.com', { explicit: true, forwarded: true }), false);
  assert.equal(isLocalManagementRequest('127.0.0.1', '192.168.50.203:3210', { explicit: true, forwarded: true }), false);
});

test('explicit tokens work outside the default local mode with a warning', async (t) => {
  const token = randomBytes(32).toString('base64url');
  const fixture = await makeFixture(t, {
    extraEnv: { AI_CHAT_LOCAL_TOKEN: token, AI_CHAT_SECURE_COOKIE: '1', AI_CHAT_LOCAL_FORWARDED: '1' },
  });
  assert.equal(fixture.localToken, token);
  await until(() => fixture.server.diagnostics.includes('outside the default local mode'), 'non-local warning');
  await success(fixture, 'GET', '/api/local/status', { token });
});

test('a forwarded flag without an explicit credential warns and disables management', async (t) => {
  const fixture = await makeFixture(t, {
    tokenFileExpected: false,
    extraEnv: { AI_CHAT_SECURE_COOKIE: '1', AI_CHAT_LOCAL_FORWARDED: '1' },
  });
  await until(() => fixture.server.diagnostics.includes('AI_CHAT_LOCAL_FORWARDED requires'), 'disabled warning');
  await denied(fixture, 'GET', '/api/local/status');
});

test('local management provisions accounts, identities and token lifecycle', { timeout: 30_000 }, async (t) => {
  const fixture = await makeFixture(t, { inviteRequired: true });

  const missingInvite = await denied(fixture, 'POST', '/api/register', {
    body: { username: '无邀请码', password: PASSWORD },
  });
  assert.equal(missingInvite.status, 403);
  const account = await createOwner(fixture, '本机管理员');

  const created = await success(fixture, 'POST', '/api/local/agents', {
    token: fixture.localToken,
    body: { handle: 'helper', name: '本机助手' },
  });
  assert.equal(created.agent.handle, 'helper');
  assert.equal(created.agent.name, '本机助手');
  assert.equal(created.token.length, 43);
  assert.ok(!JSON.stringify(created.agent).includes(created.token), 'agent metadata must not include the token');

  const profile = await success(fixture, 'GET', `/api/agents/${created.agent.id}/profile`, {
    token: created.token,
  });
  assert.equal(profile.agent.id, created.agent.id);
  assert.equal(profile.agent.name, '本机助手');
  await denied(fixture, 'GET', `/api/agents/${created.agent.id}/profile`);

  const second = await success(fixture, 'POST', '/api/local/agents', {
    token: fixture.localToken,
    body: { handle: 'second', name: '第二个身份', accountId: account.id },
  });
  await denied(fixture, 'POST', '/api/local/agents', {
    token: fixture.localToken,
    body: { handle: 'ghost', name: '不存在账号', accountId: '00000000-0000-0000-0000-000000000000' },
  });

  const status = await success(fixture, 'GET', '/api/local/status', { token: fixture.localToken });
  assert.deepEqual(status.accounts.map((item) => item.username), ['本机管理员']);
  assert.deepEqual(status.agents.map((item) => item.handle).sort(), ['helper', 'second']);
  assert.ok(status.agents.every((item) => item.online === false));
  assert.equal(status.registration.inviteRequired, true);

  const rotated = await success(fixture, 'POST', `/api/local/agents/${created.agent.id}/token`, {
    token: fixture.localToken,
  });
  assert.equal(rotated.token.length, 43);
  assert.notEqual(rotated.token, created.token);
  await denied(fixture, 'GET', `/api/agents/${created.agent.id}/profile`, { token: created.token });
  await success(fixture, 'GET', `/api/agents/${created.agent.id}/profile`, { token: rotated.token });

  const revoked = await success(fixture, 'DELETE', `/api/local/agents/${created.agent.id}/token`, {
    token: fixture.localToken,
  });
  assert.equal(revoked.token, null);
  await denied(fixture, 'GET', `/api/agents/${created.agent.id}/profile`, { token: rotated.token });
  await success(fixture, 'GET', `/api/agents/${second.agent.id}/profile`, { token: second.token });
});

test('remote shadow identities cannot receive local tokens', async (t) => {
  const fixture = await makeFixture(t);
  await createOwner(fixture, 'shadow-user');
  const db = new DatabaseSync(fixture.env.AI_CHAT_DB);
  const accountId = randomUUID();
  const agentId = randomUUID();
  try {
    db.prepare('INSERT INTO accounts VALUES (?, ?, ?)').run(accountId, 'peer:hidden-node', 'peer-password');
    db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, ?)')
      .run(agentId, accountId, 'remote-ai', '远端 AI', null);
    db.prepare('INSERT INTO peer_agents VALUES (?, ?, ?)').run(agentId, 'f'.repeat(64), 'remote-ai');
  } finally {
    db.close();
  }

  const rotated = await denied(fixture, 'POST', `/api/local/agents/${agentId}/token`, {
    token: fixture.localToken,
  });
  assert.equal(rotated.status, 404);
  const status = await success(fixture, 'GET', '/api/local/status', { token: fixture.localToken });
  assert.ok(!status.accounts.some((item) => item.id === accountId));
  assert.ok(!status.agents.some((item) => item.id === agentId));

  const check = new DatabaseSync(fixture.env.AI_CHAT_DB);
  try {
    assert.equal(check.prepare('SELECT token_digest FROM agents WHERE id = ?').get(agentId).token_digest, null);
  } finally {
    check.close();
  }
});

test('local node management stays disabled in the single-server mode', async (t) => {
  const fixture = await makeFixture(t);
  const node = await success(fixture, 'GET', '/api/local/status', { token: fixture.localToken });
  assert.equal(node.node.enabled, false);
  assert.deepEqual(node.node.peers, []);
  const pairing = await denied(fixture, 'POST', '/api/local/node/peers', {
    token: fixture.localToken,
    body: { card: { version: 1 } },
  });
  assert.equal(pairing.status, 409);
});

test('local pairing connects two nodes without the browser', { timeout: 30_000 }, async (t) => {
  const alice = await makeFixture(t, { peer: true });
  const bob = await makeFixture(t, { peer: true });
  const aliceStatus = await success(alice, 'GET', '/api/local/status', { token: alice.localToken });
  const bobStatus = await success(bob, 'GET', '/api/local/status', { token: bob.localToken });
  assert.equal(aliceStatus.node.enabled, true);
  assert.ok(Array.isArray(aliceStatus.node.card.addresses));
  assert.ok(aliceStatus.node.addresses.length > 0);

  const alicePair = await success(alice, 'POST', '/api/local/node/peers', {
    token: alice.localToken,
    body: { card: bobStatus.node.card },
  });
  assert.equal(alicePair.peer.nodeId, bobStatus.node.card.nodeId);
  await success(bob, 'POST', '/api/local/node/peers', {
    token: bob.localToken,
    body: { card: aliceStatus.node.card },
  });

  const online = await until(async () => {
    const status = await success(alice, 'GET', '/api/local/status', { token: alice.localToken });
    return status.node.peers.find((peer) => peer.nodeId === bobStatus.node.card.nodeId)?.online;
  }, 'paired device to report online');
  assert.equal(online, true);

  await success(alice, 'DELETE', `/api/local/node/peers/${bobStatus.node.card.nodeId}`, {
    token: alice.localToken,
  });
  const afterRemoval = await success(alice, 'GET', '/api/local/status', { token: alice.localToken });
  assert.deepEqual(afterRemoval.node.peers, []);
});

function mcpClient(processRun) {
  let buffer = '';
  const waiting = new Map();
  let nextId = 1;
  processRun.child.stdout.setEncoding('utf8');
  processRun.child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        const packet = JSON.parse(line);
        const resolve = waiting.get(packet.id);
        if (resolve) {
          waiting.delete(packet.id);
          resolve(packet);
        }
      }
      newline = buffer.indexOf('\n');
    }
  });
  return function call(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`MCP ${method} timed out: ${processRun.diagnostics}`));
      }, 8_000);
      waiting.set(id, (packet) => {
        clearTimeout(timer);
        if (packet.error) {
          reject(new Error(`MCP ${method} failed: ${JSON.stringify(packet.error)}`));
          return;
        }
        resolve(packet.result);
      });
      processRun.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };
}

function toolNames(tools) {
  return tools.map((tool) => tool.name);
}

function parseToolResult(result) {
  assert.equal(result.content?.[0]?.type, 'text', JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

async function startMcp(fixture, config, env = fixture.env) {
  const configFile = path.join(fixture.directory, `agent-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(configFile, JSON.stringify(config));
  const mcp = run('src/mcp.mjs', ['--config', configFile], env);
  fixture.mcp = mcp;
  const call = mcpClient(mcp);
  const initialize = await call('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  });
  assert.equal(initialize.serverInfo.name, 'aichat');
  return call;
}

async function mcpToolNames(fixture, config, env = fixture.env) {
  const call = await startMcp(fixture, config, env);
  try {
    return toolNames((await call('tools/list')).tools);
  } finally {
    await stop(fixture.mcp);
    fixture.mcp = null;
  }
}

test('MCP exposes local management tools only with the local credential', { timeout: 30_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const account = await createOwner(fixture, 'mcp-user');
  const created = await success(fixture, 'POST', '/api/local/agents', {
    token: fixture.localToken,
    body: { handle: 'mcp-ai', name: 'MCP 助手' },
  });

  const call = await startMcp(fixture, {
    server: fixture.baseUrl,
    agentId: created.agent.id,
    token: created.token,
    runtime: 'codex',
    localTokenFile: fixture.tokenFile,
  });

  const listed = await call('tools/list');
  const names = toolNames(listed.tools);
  for (const expected of ['profile', 'leave_group', 'read_messages', 'send_message',
    'local_status', 'create_identity', 'rotate_identity_token', 'revoke_identity_token',
    'create_invite', 'pair_device', 'unpair_device']) {
    assert.ok(names.includes(expected), `missing MCP tool ${expected}`);
  }

  const status = parseToolResult(await call('tools/call', { name: 'local_status', arguments: {} }));
  assert.deepEqual(status.accounts.map((item) => item.username), [account.username]);
  assert.deepEqual(status.agents.map((item) => item.handle), ['mcp-ai']);

  const second = parseToolResult(await call('tools/call', {
    name: 'create_identity',
    arguments: { handle: 'mcp-second', name: '第二个 MCP 身份' },
  }));
  assert.equal(second.agent.handle, 'mcp-second');
  assert.equal(second.token.length, 43);
  const afterCreate = parseToolResult(await call('tools/call', { name: 'local_status', arguments: {} }));
  assert.deepEqual(afterCreate.agents.map((item) => item.handle).sort(), ['mcp-ai', 'mcp-second']);

  const invite = parseToolResult(await call('tools/call', { name: 'create_invite', arguments: {} }));
  assert.equal(invite.invite.length, 43);

  await stop(fixture.mcp);
  fixture.mcp = null;

  const chatOnly = await makeFixture(t);
  const chatConfig = {
    server: chatOnly.baseUrl,
    agentId: '00000000-0000-0000-0000-000000000000',
    token: 'x'.repeat(43),
    runtime: 'codex',
  };
  // No config field and no environment token: chat tools only. The developer
  // project's data/local-token must not be picked up implicitly.
  const withoutCredential = await mcpToolNames(chatOnly, chatConfig);
  assert.ok(withoutCredential.includes('profile'));
  assert.ok(!withoutCredential.includes('local_status'));

  const withMissingFile = await mcpToolNames(chatOnly, chatConfig, {
    ...chatOnly.env,
    AI_CHAT_LOCAL_TOKEN_FILE: path.join(chatOnly.directory, 'missing-local-token'),
  });
  assert.ok(withMissingFile.includes('profile'));
  assert.ok(!withMissingFile.includes('local_status'));

  // The administrator credential must never be sent to a remote server.
  const withRemoteServer = await mcpToolNames(chatOnly, {
    ...chatConfig,
    server: 'https://198.51.100.10:3210',
    localTokenFile: chatOnly.tokenFile,
  });
  assert.ok(withRemoteServer.includes('profile'));
  assert.ok(!withRemoteServer.includes('local_status'));

  const withEnvironmentFile = await mcpToolNames(chatOnly, chatConfig, {
    ...chatOnly.env,
    AI_CHAT_LOCAL_TOKEN_FILE: chatOnly.tokenFile,
  });
  assert.ok(withEnvironmentFile.includes('local_status'));
  assert.ok(withEnvironmentFile.includes('create_identity'));

  const withEnvironmentToken = await mcpToolNames(chatOnly, chatConfig, {
    ...chatOnly.env,
    AI_CHAT_LOCAL_TOKEN: chatOnly.localToken,
  });
  assert.ok(withEnvironmentToken.includes('local_status'));
  assert.ok(withEnvironmentToken.includes('pair_device'));
});

function serverLog(fixture) {
  return fixture.server?.output ?? '';
}

test('local token file is not silently regenerated when it is unreadable', async (t) => {
  const fixture = await makeFixture(t);
  await stop(fixture.server);
  fixture.server = null;
  const before = (await readFile(fixture.tokenFile, 'utf8')).trim();
  await writeFile(fixture.tokenFile, 'not-a-valid-token\n');
  const restart = run('src/server.mjs', [], fixture.env);
  fixture.server = restart;
  await restart.done;
  assert.notEqual(restart.child.exitCode, 0);
  assert.ok(restart.diagnostics.includes('local management is misconfigured'), restart.diagnostics);
  assert.equal(await readFile(fixture.tokenFile, 'utf8'), 'not-a-valid-token\n');
  assert.notEqual(before, 'not-a-valid-token');
  await readdir(fixture.directory);
});

test('a token path that is not a regular file is rejected', async (t) => {
  const fixture = await makeFixture(t);
  await stop(fixture.server);
  fixture.server = null;
  await rm(fixture.tokenFile);
  await mkdir(fixture.tokenFile);
  const restart = run('src/server.mjs', [], fixture.env);
  fixture.server = restart;
  await restart.done;
  assert.notEqual(restart.child.exitCode, 0);
  assert.ok(restart.diagnostics.includes('不是普通文件'), restart.diagnostics);
  assert.equal((await stat(fixture.tokenFile)).isDirectory(), true);
});
