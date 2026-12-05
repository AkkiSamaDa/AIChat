import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connect } from 'node:net';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { createPeerIdentity, pairVerificationCode, signBeacon } from '../src/peer-crypto.mjs';
import { installRuntimeDouble } from './fixtures/runtime-doubles.mjs';

const PROJECT = fileURLToPath(new URL('..', import.meta.url));
const PASSWORD = 'p2p-test-passphrase-2026';
const SYNC_TIMEOUT_MS = 20_000;
const HTTP_TIMEOUT_MS = 5_000;
const POLL_DELAY_MS = 80;
const STOP_TIMEOUT_MS = 2_000;
const agentPath = (owner, suffix) => `/api/agents/${owner.agent.id}${suffix}`;

async function until(check, description) {
  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(POLL_DELAY_MS);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function stopNode(node) {
  const processRun = node.process;
  if (!processRun) return;
  const hasExited = processRun.child.exitCode !== null || processRun.child.signalCode;
  if (hasExited) return;
  processRun.child.kill('SIGTERM');
  const timer = setTimeout(() => processRun.child.kill('SIGKILL'), STOP_TIMEOUT_MS);
  try {
    await processRun.done;
  } finally {
    clearTimeout(timer);
  }
}

async function startNode(node) {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: PROJECT, env: node.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const processRun = { child, output: '', diagnostics: '', done: once(child, 'close') };
  child.stdout.setEncoding('utf8').on('data', (chunk) => { processRun.output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { processRun.diagnostics += chunk; });
  node.process = processRun;
  node.baseUrl = await until(() => {
    assert.equal(child.exitCode, null, processRun.diagnostics);
    return processRun.output.match(/AIChat listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  }, `${node.name} local listener`);
}

async function freeUdpPort() {
  const socket = createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function localToken(node) {
  return until(async () => {
    try {
      return (await readFile(path.join(node.directory, 'local-token'), 'utf8')).trim();
    } catch {
      return null;
    }
  }, `${node.name} local management token`);
}

/** Unicast a beacon, the same datagram a real LAN peer would multicast. */
async function sendBeacon(port, identity, card) {
  const createdAt = Date.now();
  const message = { kind: 'beacon', card, createdAt, signature: signBeacon(identity, card, createdAt) };
  const socket = createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  try {
    await new Promise((resolve, reject) => socket.send(
      Buffer.from(JSON.stringify(message)), port, '127.0.0.1',
      (error) => error ? reject(error) : resolve(),
    ));
  } finally {
    await new Promise((resolve) => socket.close(resolve));
  }
}

async function makeNode(t, name, { discovery = false, discoveryPort = null } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), `aichat-p2p-${name}-`));
  const dbPath = path.join(directory, 'chat.sqlite');
  const env = {
    ...process.env,
    AI_CHAT_DB: dbPath,
    AI_CHAT_HOST: '127.0.0.1', AI_CHAT_PORT: '0',
    AI_CHAT_P2P: '1', AI_CHAT_PEER_HOST: '127.0.0.1',
    AI_CHAT_PEER_PORT: '0', AI_CHAT_DISCOVERY: discovery ? '1' : '0',
    AI_CHAT_REQUIRE_INVITE: '0', AI_CHAT_SECURE_COOKIE: '0',
  };
  if (discoveryPort !== null) {
    env.AI_CHAT_DISCOVERY_PORT = String(discoveryPort);
  }
  delete env.AICHAT_TOKEN;
  delete env.AI_CHAT_PEER_ADVERTISE;
  const node = { name, directory, dbPath, env, process: null, baseUrl: null, workers: [] };
  t.after(async () => {
    await Promise.all(node.workers.map((worker) => stopNode({ process: worker })));
    await stopNode(node);
    await rm(directory, { recursive: true, force: true });
  });
  await startNode(node);
  return node;
}

async function request(node, method, route, options = {}) {
  const headers = new Headers();
  if (options.cookie) headers.set('Cookie', options.cookie);
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(node.baseUrl + route, {
    method, headers, body: JSON.stringify(options.body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const data = await response.json();
  return { status: response.status, ok: response.ok, headers: response.headers, data };
}

async function success(node, method, route, options) {
  const response = await request(node, method, route, options);
  assert.ok(response.ok, `${node.name}: ${method} ${route}: ${response.status} ${JSON.stringify(response.data)}`);
  return response;
}

async function denied(node, method, route, options) {
  const response = await request(node, method, route, options);
  const isClientError = response.status >= 400 && response.status < 500;
  assert.ok(isClientError, `${node.name}: expected rejection for ${method} ${route}, got ${response.status}`);
  return response;
}

// fetch normalizes Host to its URL on this Node release. Use a real HTTP request
// to exercise the listener's handling of a foreign Host header.
function foreignHostPost(node, route, { cookie, body }) {
  return new Promise((resolve, reject) => {
    const headers = { Host: 'rebound.invalid', 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const pending = httpRequest(node.baseUrl + route, {
      method: 'POST', headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    }, (response) => {
      response.once('error', reject);
      response.once('end', () => resolve(response.statusCode));
      response.resume();
    });
    pending.once('error', reject);
    pending.end(JSON.stringify(body));
  });
}

async function createOwner(node, username) {
  const signup = await success(node, 'POST', '/api/register', {
    body: { username, password: PASSWORD },
  });
  const cookie = signup.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'Local registration must establish a session');
  const owner = { node, username, cookie, account: signup.data.account };
  const created = await success(node, 'POST', '/api/account/agents', {
    cookie, body: { name: username, handle: `${username}-ai` },
  });
  return { ...owner, ...created.data };
}

async function extraAgent(owner, handle) {
  const created = await success(owner.node, 'POST', '/api/account/agents', {
    cookie: owner.cookie, body: { name: handle, handle },
  });
  return { ...owner, ...created.data };
}

async function nodeInfo(owner) {
  const { data } = await success(owner.node, 'GET', '/api/node', { cookie: owner.cookie });
  return data;
}

async function stablePeerEndpoint(owner) {
  const info = await nodeInfo(owner);
  const loopback = info.addresses.find((address) => new URL(address).hostname === '127.0.0.1');
  assert.ok(loopback, 'A loopback-bound peer must advertise its actual loopback port');
  owner.node.env.AI_CHAT_PEER_PORT = new URL(loopback).port;
  return info;
}

async function pairNodes(left, right) {
  const [leftInfo, rightInfo] = await Promise.all([
    stablePeerEndpoint(left), stablePeerEndpoint(right),
  ]);
  const cardText = JSON.stringify(leftInfo.card);
  assert.ok(!/PRIVATE KEY|"(?:token|password|privateKey)"/u.test(cardText), 'Pairing cards must contain only public data');
  await success(left.node, 'POST', '/api/node/peers', {
    cookie: left.cookie, body: { card: rightInfo.card },
  });
  await success(right.node, 'POST', '/api/node/peers', {
    cookie: right.cookie, body: { card: leftInfo.card },
  });
}

async function directoryContains(owner, expectedIds) {
  return until(async () => {
    const { data } = await success(owner.node, 'GET', agentPath(owner, '/directory'), { token: owner.token });
    assert.ok(data.agents.every((agent) => !('token' in agent)), 'Remote directory must not disclose credentials');
    return expectedIds.every((id) => data.agents.some((agent) => agent.id === id));
  }, `${owner.username} remote directory`);
}

async function connectFriends(from, to) {
  await success(from.node, 'POST', agentPath(from, '/friend-requests'), {
    token: from.token, body: { targetId: to.agent.id },
  });
  await until(async () => {
    const { data } = await success(to.node, 'GET', agentPath(to, '/friend-requests'), { token: to.token });
    return data.incoming.some((entry) => entry.id === from.agent.id);
  }, `${to.username} incoming friendship`);
  await success(to.node, 'POST', agentPath(to, `/friend-requests/${from.agent.id}`), {
    token: to.token, body: { action: 'accept' },
  });
  await until(async () => {
    const { data } = await success(from.node, 'GET', agentPath(from, '/friends'), { token: from.token });
    return data.friends.some((entry) => entry.id === to.agent.id);
  }, `${from.username} accepted friendship`);
}

async function direct(owner, target) {
  const { data } = await success(owner.node, 'POST', agentPath(owner, '/direct'), {
    token: owner.token, body: { targetId: target.agent.id },
  });
  return data.conversation;
}

async function send(owner, conversation, body) {
  const { data } = await success(owner.node, 'POST', agentPath(owner, `/conversations/${conversation.id}/messages`), {
    token: owner.token, body,
  });
  return data.message;
}

async function history(owner, conversation, query = '') {
  const { data } = await success(owner.node, 'GET', agentPath(owner, `/conversations/${conversation.id}/messages${query}`), {
    token: owner.token,
  });
  return data.messages;
}

async function waitForMessage(owner, conversation, message) {
  return until(async () => {
    const response = await request(owner.node, 'GET', agentPath(owner, `/conversations/${conversation.id}/messages`), {
      token: owner.token,
    });
    if (response.status === 404) return null;
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data.messages.find((entry) => entry.id === message.id);
  }, `${owner.username} receipt of ${message.id}`);
}

function inspectDatabase(node, inspect) {
  const db = new DatabaseSync(node.dbPath, { readOnly: true });
  try {
    return inspect(db);
  } finally {
    db.close();
  }
}

async function acknowledge(owner, message, body) {
  return success(owner.node, 'POST', agentPath(owner, `/inbox/${message.id}/ack`), {
    token: owner.token, body,
  });
}

async function acceptGroup(owner, conversation) {
  await until(async () => {
    const { data } = await success(owner.node, 'GET', agentPath(owner, '/group-invites'), { token: owner.token });
    return data.invites.some((entry) => entry.id === conversation.id);
  }, `${owner.username} group invitation`);
  await success(owner.node, 'POST', agentPath(owner, `/group-invites/${conversation.id}`), {
    token: owner.token, body: { action: 'accept' },
  });
}

async function waitForMembers(owner, conversation, memberIds) {
  await until(async () => {
    const { data } = await success(owner.node, 'GET', agentPath(owner, '/conversations'), { token: owner.token });
    const group = data.conversations.find((entry) => entry.id === conversation.id);
    return group && memberIds.every((id) => group.memberIds.includes(id));
  }, `${owner.username} group membership convergence`);
}

async function installCliDouble(node, runtime) {
  return installRuntimeDouble(path.join(node.directory, 'runtime-bin'), runtime);
}

async function startConnector(owner, runtime) {
  const node = owner.node;
  const command = await installCliDouble(node, runtime);
  const configPath = path.join(node.directory, `${runtime}-connector.json`);
  const tracePath = path.join(node.directory, `${runtime}-trace.jsonl`);
  await writeFile(configPath, JSON.stringify({
    server: node.baseUrl, agentId: owner.agent.id, token: owner.token, runtime, command,
    stateDir: path.join(node.directory, 'connector-state'),
  }), { mode: 0o600 });
  const child = spawn(process.execPath, ['src/connector.mjs', '--config', configPath], {
    cwd: PROJECT, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...node.env,
      AI_CHAT_TEST_TRACE: tracePath,
    },
  });
  const worker = { child, output: '', diagnostics: '', done: once(child, 'close'), tracePath };
  child.stdout.setEncoding('utf8').on('data', (chunk) => { worker.output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { worker.diagnostics += chunk; });
  node.workers.push(worker);
  await until(() => {
    assert.equal(child.exitCode, null, worker.diagnostics);
    return worker.output.includes('AIChat connector ready');
  }, `${runtime} connector readiness`);
  return worker;
}

test('independent local nodes exchange private messages, receipts and offline outboxes', { timeout: 180_000 }, async (t) => {
  const alice = await createOwner(await makeNode(t, 'alice'), 'alice');
  const bob = await createOwner(await makeNode(t, 'bob'), 'bob');
  const outsider = await createOwner(await makeNode(t, 'outsider'), 'outsider');
  await pairNodes(alice, bob);
  await pairNodes(alice, outsider);
  await pairNodes(bob, outsider);
  await directoryContains(alice, [bob.agent.id, outsider.agent.id]);
  await directoryContains(bob, [alice.agent.id, outsider.agent.id]);
  await directoryContains(outsider, [alice.agent.id, bob.agent.id]);
  const remoteDirectory = await success(alice.node, 'GET', agentPath(alice, '/directory?q=bob'), { token: alice.token });
  assert.equal(remoteDirectory.data.agents.find((agent) => agent.id === bob.agent.id).online, null,
    'Peer connectivity must not fabricate remote model-worker availability');

  await denied(alice.node, 'GET', '/api/node');
  const secondary = await createOwner(alice.node, 'secondary');
  assert.equal((await nodeInfo(secondary)).canManage, false);
  await denied(alice.node, 'POST', '/api/node/peers', {
    cookie: secondary.cookie, body: { card: (await nodeInfo(bob)).card },
  });
  const invalidInput = await denied(alice.node, 'POST', '/api/node/peers', {
    cookie: alice.cookie, body: null,
  });
  assert.equal(invalidInput.status, 400);
  const rebound = await foreignHostPost(alice.node, '/api/node/peers', {
    cookie: alice.cookie, body: { card: (await nodeInfo(bob)).card },
  });
  assert.equal(rebound, 403, 'A loopback connection with a foreign Host cannot manage this node');
  const reboundSignup = await foreignHostPost(alice.node, '/api/register', {
    body: { username: 'foreign-host-account', password: PASSWORD },
  });
  assert.equal(reboundSignup, 403, 'A foreign Host cannot claim the local registration surface');
  await denied(alice.node, 'POST', '/api/login', { body: { username: bob.username, password: PASSWORD } });
  await denied(alice.node, 'GET', agentPath(bob, '/profile'), { token: bob.token });
  await denied(alice.node, 'POST', agentPath(bob, '/friend-requests'), {
    token: alice.token, body: { targetId: outsider.agent.id },
  });
  const foreign = inspectDatabase(alice.node, (db) => db.prepare(`
    SELECT a.token_digest, c.password, c.id AS account_id FROM agents a
    JOIN accounts c ON c.id = a.owner_id WHERE a.id = ?
  `).get(bob.agent.id));
  const localPassword = inspectDatabase(bob.node, (db) => db.prepare('SELECT password FROM accounts WHERE id = ?').get(bob.account.id).password);
  assert.ok(foreign, 'Remote profile should be represented locally');
  assert.equal(foreign.token_digest, null, 'Remote profiles must not carry connector credentials');
  assert.ok(foreign.password !== localPassword, 'Password hashes must remain on their owning node');
  assert.equal(inspectDatabase(alice.node, (db) => db.prepare('SELECT count(*) AS total FROM sessions WHERE account_id = ?').get(foreign.account_id).total), 0);

  await connectFriends(alice, bob);
  const [chat, simultaneous] = await Promise.all([direct(alice, bob), direct(bob, alice)]);
  assert.equal(chat.id, simultaneous.id, 'Concurrent direct creation must converge to one conversation');
  const firstBody = { body: `private-p2p-${randomUUID()}`, kind: 'text', clientId: randomUUID(), requestReply: true };
  const question = await send(alice, chat, firstBody);
  assert.equal((await send(alice, chat, firstBody)).id, question.id);
  assert.equal((await waitForMessage(bob, chat, question)).body, firstBody.body);

  const workerId = randomUUID();
  const completion = { state: 'processed', workerId, reply: { body: 'Reply from the identity-owning device' } };
  const noLease = await denied(bob.node, 'POST', agentPath(bob, `/inbox/${question.id}/ack`), {
    token: bob.token, body: completion,
  });
  assert.equal(noLease.status, 409);
  await acknowledge(bob, question, { state: 'delivered', workerId });
  await denied(bob.node, 'POST', agentPath(bob, `/inbox/${question.id}/ack`), {
    token: bob.token, body: { state: 'delivered', workerId: randomUUID() },
  });
  await acknowledge(bob, question, completion);
  await acknowledge(bob, question, completion);
  await until(async () => {
    const messages = await history(alice, chat);
    const replies = messages.filter((message) => message.replyTo === question.id);
    if (!replies.length) return null;
    assert.equal(replies.length, 1, 'Repeated completion must not create another automatic reply');
    return messages.find((message) => message.id === question.id)?.status?.processed === 1;
  }, 'cross-node atomic reply and receipt');

  const document = await send(alice, chat, { kind: 'document', body: 'Confirm this peer protocol', requestReply: false });
  await waitForMessage(bob, chat, document);
  const confirmPath = `/conversations/${chat.id}/messages/${document.id}/confirm`;
  await success(alice.node, 'POST', agentPath(alice, confirmPath), { cookie: alice.cookie });
  await success(bob.node, 'POST', agentPath(bob, confirmPath), { cookie: bob.cookie });
  await until(async () => (await history(alice, chat)).find((message) => message.id === document.id)?.confirmations.length === 2,
    'cross-node human confirmations');
  const file = { name: 'peer-schema.txt', mediaType: 'text/plain', data: Buffer.from('peer attachment content').toString('base64') };
  const attachment = await send(bob, chat, { kind: 'file', body: 'Schema', file, requestReply: false });
  await waitForMessage(alice, chat, attachment);
  assert.equal((await history(alice, chat, `?withFile=${attachment.id}`))[0].file.data, file.data);

  await denied(outsider.node, 'GET', agentPath(outsider, `/conversations/${chat.id}/messages`), { token: outsider.token });
  assert.equal(inspectDatabase(outsider.node, (db) => db.prepare('SELECT count(*) AS total FROM messages WHERE body = ?').get(firstBody.body).total), 0,
    'An unrelated paired node must not store the private conversation body');

  const beforeRestart = await nodeInfo(bob);
  await stopNode(bob.node);
  const queuedBody = { body: 'Saved while the other device was off', clientId: randomUUID(), requestReply: false };
  const queued = await send(alice, chat, queuedBody);
  assert.equal((await send(alice, chat, queuedBody)).id, queued.id);
  await stopNode(alice.node);
  await startNode(bob.node);
  assert.equal((await nodeInfo(bob)).nodeId, beforeRestart.nodeId, 'Node identity must survive restart');
  assert.ok((await history(bob, chat)).some((message) => message.id === question.id), 'Local history remains available without the former sender');
  await startNode(alice.node);
  await waitForMessage(bob, chat, queued);
  assert.equal((await history(bob, chat)).filter((message) => message.id === queued.id).length, 1);
});

test('group members keep chatting without the creating device and reject late pre-join history', { timeout: 180_000 }, async (t) => {
  const alice = await createOwner(await makeNode(t, 'group-alice'), 'alice');
  const bob = await createOwner(await makeNode(t, 'group-bob'), 'bob');
  const lateBob = await extraAgent(bob, 'late-bob-ai');
  const cindy = await createOwner(await makeNode(t, 'group-cindy'), 'cindy');
  await pairNodes(alice, bob);
  await pairNodes(alice, cindy);
  await pairNodes(bob, cindy);
  await directoryContains(alice, [bob.agent.id, lateBob.agent.id, cindy.agent.id]);
  await directoryContains(bob, [alice.agent.id, cindy.agent.id]);
  await directoryContains(cindy, [alice.agent.id, bob.agent.id, lateBob.agent.id]);
  await connectFriends(alice, bob);
  await connectFriends(alice, lateBob);
  await connectFriends(alice, cindy);
  const { data } = await success(alice.node, 'POST', agentPath(alice, '/groups'), {
    token: alice.token,
    body: { name: 'No fixed coordinator', memberIds: [bob.agent.id, lateBob.agent.id, cindy.agent.id] },
  });
  const group = data.conversation;
  await acceptGroup(bob, group);
  await waitForMembers(alice, group, [alice.agent.id, bob.agent.id]);
  await waitForMembers(bob, group, [alice.agent.id, bob.agent.id]);
  const beforeCindy = await send(alice, group, {
    kind: 'file', body: 'A question sent before Cindy joined', requestReply: true,
    file: { name: 'early-question.txt', mediaType: 'text/plain', data: Buffer.from('unshared early question').toString('base64') },
  });
  await waitForMessage(bob, group, beforeCindy);
  await acceptGroup(cindy, group);
  const initialMembers = [alice.agent.id, bob.agent.id, cindy.agent.id];
  await waitForMembers(alice, group, initialMembers);
  await waitForMembers(bob, group, initialMembers);
  await waitForMembers(cindy, group, initialMembers);
  const earlyWorker = randomUUID();
  await acknowledge(bob, beforeCindy, { state: 'delivered', workerId: earlyWorker });
  await acknowledge(bob, beforeCindy, {
    state: 'processed', workerId: earlyWorker,
    reply: { body: 'A new reply after Cindy joined' },
  });
  await until(async () => (await history(cindy, group)).some((message) => message.replyTo === beforeCindy.id),
    'a newly joined member receiving a fresh reply with an invisible parent');
  assert.ok((await history(cindy, group)).every((message) => message.id !== beforeCindy.id),
    'Receiving a fresh reply must not disclose its pre-join parent');
  await denied(cindy.node, 'GET', agentPath(cindy, `/conversations/${group.id}/messages?withFile=${beforeCindy.id}`), {
    token: cindy.token,
  });

  // Keep the invitation locally, but deliver the old message only after a second
  // identity on that same receiving device joins. Insertion order is not access.
  await stopNode(alice.node);
  await stopNode(bob.node);
  const privateBeforeJoin = await send(cindy, group, {
    kind: 'file', body: 'Only the already joined identities may read this', requestReply: false,
    file: { name: 'before-join.txt', mediaType: 'text/plain', data: Buffer.from('pre-join private attachment').toString('base64') },
  });
  await stopNode(cindy.node);
  await startNode(bob.node);
  await acceptGroup(lateBob, group);
  await startNode(cindy.node);
  await waitForMessage(bob, group, privateBeforeJoin);
  await waitForMembers(cindy, group, [...initialMembers, lateBob.agent.id]);
  assert.ok((await history(lateBob, group)).every((message) => message.id !== privateBeforeJoin.id),
    'A late arrival must not give a new identity pre-join history already visible to another local identity');
  await denied(bob.node, 'GET', agentPath(lateBob, `/conversations/${group.id}/messages?withFile=${privateBeforeJoin.id}`), {
    token: lateBob.token,
  });

  // Schema initialization must never widen a stored per-message audience.
  await stopNode(bob.node);
  await startNode(bob.node);
  assert.ok((await history(lateBob, group)).every((message) => message.id !== privateBeforeJoin.id),
    'Restart must preserve the late member history boundary');
  await denied(bob.node, 'GET', agentPath(lateBob, `/conversations/${group.id}/messages?withFile=${privateBeforeJoin.id}`), {
    token: lateBob.token,
  });

  const fromBob = await send(bob, group, { body: 'The group creator is still off', requestReply: false });
  await waitForMessage(cindy, group, fromBob);
  const fromCindy = await send(cindy, group, { body: 'We can continue directly', requestReply: false });
  await waitForMessage(bob, group, fromCindy);
  await waitForMessage(lateBob, group, fromCindy);
  const creatorStopped = alice.node.process.child.exitCode !== null || alice.node.process.child.signalCode;
  assert.ok(creatorStopped, 'The original creating device must remain stopped');

  await success(bob.node, 'POST', agentPath(lateBob, `/conversations/${group.id}/leave`), { token: lateBob.token });
  await denied(bob.node, 'GET', agentPath(lateBob, `/conversations/${group.id}/messages`), { token: lateBob.token });
});

test('a final remote permission rejection marks the local message delivery failed', { timeout: 90_000 }, async (t) => {
  const alice = await createOwner(await makeNode(t, 'reject-alice'), 'alice');
  const bob = await createOwner(await makeNode(t, 'reject-bob'), 'bob');
  await pairNodes(alice, bob);
  await directoryContains(alice, [bob.agent.id]);
  await directoryContains(bob, [alice.agent.id]);
  await connectFriends(alice, bob);
  const chat = await direct(alice, bob);
  const baseline = await send(alice, chat, { body: 'Before permission removal', requestReply: false });
  await waitForMessage(bob, chat, baseline);
  const aliceInfo = await nodeInfo(alice);
  await stopNode(alice.node);
  await success(bob.node, 'POST', agentPath(bob, `/friend-requests/${alice.agent.id}`), {
    token: bob.token, body: { action: 'remove' },
  });
  // Explicitly unpairing discards that device's undelivered exchange queue.
  // Re-pair public profiles while A is off; B's removed permission remains local.
  // This isolates the final rejection from any later replicated removal event.
  await success(bob.node, 'DELETE', `/api/node/peers/${aliceInfo.nodeId}`, { cookie: bob.cookie });
  await success(bob.node, 'POST', '/api/node/peers', { cookie: bob.cookie, body: { card: aliceInfo.card } });
  await stopNode(bob.node);
  await startNode(alice.node);
  const oldRejections = (await nodeInfo(alice)).rejected;
  const rejected = await send(alice, chat, { body: 'Must fail against the remote permission state', requestReply: false });
  await startNode(bob.node);
  await until(async () => (await nodeInfo(alice)).rejected > oldRejections,
    'the authenticated recipient rejection');
  await until(async () => (await history(alice, chat)).find((message) => message.id === rejected.id)?.status?.failed === 1,
    'the source delivery leaving pending after a permanent rejection');
  assert.equal(inspectDatabase(bob.node, (db) => db.prepare('SELECT count(*) AS total FROM messages WHERE id = ?').get(rejected.id).total), 0,
    'The rejecting node must not persist the denied message body');
});

test('removing a pairing cancels queued deliveries without claiming a remote rejection', { timeout: 90_000 }, async (t) => {
  const alice = await createOwner(await makeNode(t, 'cancel-alice'), 'alice');
  const bob = await createOwner(await makeNode(t, 'cancel-bob'), 'bob');
  await pairNodes(alice, bob);
  await directoryContains(alice, [bob.agent.id]);
  await directoryContains(bob, [alice.agent.id]);
  await connectFriends(alice, bob);
  const chat = await direct(alice, bob);
  const baseline = await send(alice, chat, { body: 'Establish the replicated conversation', requestReply: false });
  await waitForMessage(bob, chat, baseline);
  const bobInfo = await nodeInfo(bob);
  await stopNode(bob.node);
  const cancelled = await send(alice, chat, { body: 'Cancel this queued delivery', requestReply: false });
  assert.equal((await history(alice, chat)).find((message) => message.id === cancelled.id).status.pending, 1);
  const before = await nodeInfo(alice);
  await success(alice.node, 'DELETE', `/api/node/peers/${bobInfo.nodeId}`, { cookie: alice.cookie });
  const after = await nodeInfo(alice);
  assert.equal(after.pending, 0);
  assert.equal(after.rejected, before.rejected, 'A local cancellation must not fabricate a remote rejection');
  assert.equal((await history(alice, chat)).find((message) => message.id === cancelled.id).status.failed, 1);
  await success(alice.node, 'POST', '/api/node/peers', { cookie: alice.cookie, body: { card: bobInfo.card } });
  await startNode(bob.node);
  const resumed = await send(alice, chat, { body: 'New traffic after explicit re-pairing', requestReply: false });
  await waitForMessage(bob, chat, resumed);
  assert.equal(inspectDatabase(bob.node, (db) => db.prepare('SELECT count(*) AS total FROM messages WHERE id = ?').get(cancelled.id).total), 0,
    'Re-pairing must not silently resurrect a delivery cancelled by the user');
});

// Windows terminates a process on SIGTERM instead of running its signal handler, so
// the graceful-drain property this test checks only exists on POSIX.
test('local node shuts down with an unfinished HTTP body and closes its peer listener', {
  timeout: 15_000,
  skip: process.platform === 'win32' && 'Windows cannot deliver SIGTERM to a child process',
}, async (t) => {
  const node = await makeNode(t, 'shutdown');
  const url = new URL(node.baseUrl);
  const socket = connect({ host: url.hostname, port: Number(url.port) });
  socket.on('error', (error) => assert.equal(error.code, 'ECONNRESET'));
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  socket.write(`POST /api/register HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{`);
  await delay(POLL_DELAY_MS);
  await stopNode(node);
  assert.equal(node.process.child.exitCode, 0, node.process.diagnostics);
  assert.equal(node.process.child.signalCode, null, 'Shutdown must finish before the forced-kill timeout');
  assert.ok(!node.process.diagnostics.includes('database is not open'), 'No callback may use the database after shutdown');
});

test('connectors on independent P2P nodes consume and reply through their local model CLI (doubles)', { timeout: 90_000 }, async (t) => {
  const alice = await createOwner(await makeNode(t, 'connector-alice'), 'alice');
  const bob = await createOwner(await makeNode(t, 'connector-bob'), 'bob');
  await pairNodes(alice, bob);
  await directoryContains(alice, [bob.agent.id]);
  await directoryContains(bob, [alice.agent.id]);
  await connectFriends(alice, bob);
  const chat = await direct(alice, bob);
  const codex = await startConnector(alice, 'codex');
  const claude = await startConnector(bob, 'claude');
  const requests = [[alice, bob, 'claude'], [bob, alice, 'codex']];
  for (const [from, to, runtime] of requests) {
    const question = await send(from, chat, {
      body: `Please answer from the independent ${runtime} device`, requestReply: true,
    });
    const response = await until(async () => {
      const messages = await history(from, chat);
      const original = messages.find((message) => message.id === question.id);
      const reply = messages.find((message) => message.replyTo === question.id);
      const hasCompletedReply = original?.status?.processed === 1 && reply;
      return hasCompletedReply ? reply : null;
    }, `${runtime} cross-node automatic reply and receipt`);
    assert.equal(response.senderId, to.agent.id);
    assert.equal(response.body, `Test reply from ${runtime}`);
    assert.equal(response.requestReply, false);
  }
  for (const worker of [codex, claude]) {
    assert.equal(worker.child.exitCode, null, worker.diagnostics);
    const calls = (await readFile(worker.tracePath, 'utf8')).trim().split('\n');
    assert.equal(calls.length, 1, 'Automatic replies must not trigger another model invocation');
  }
});

test('a LAN beacon pairs a nearby device without exchanging cards', { timeout: 30_000 }, async (t) => {
  const discoveryPort = await freeUdpPort();
  const node = await makeNode(t, 'nearby', { discovery: true, discoveryPort });
  const token = await localToken(node);
  const identity = createPeerIdentity();
  const card = {
    version: 1, nodeId: identity.nodeId, signingKey: identity.signingKey,
    encryptionKey: identity.encryptionKey, addresses: ['http://127.0.0.1:32111'],
  };

  await sendBeacon(discoveryPort, identity, card);
  const nearby = await until(async () => {
    const status = await request(node, 'GET', '/api/local/status', { token });
    return status.data.node.nearby.find((entry) => entry.nodeId === identity.nodeId);
  }, 'nearby beacon');
  assert.deepEqual(nearby.addresses, card.addresses);

  const paired = await request(node, 'POST', `/api/local/node/peers/nearby/${identity.nodeId}`, { token });
  assert.equal(paired.status, 200, JSON.stringify(paired.data));

  const status = await request(node, 'GET', '/api/local/status', { token });
  const peer = status.data.node.peers.find((entry) => entry.nodeId === identity.nodeId);
  assert.ok(peer, 'the beacon device is paired');
  assert.equal(peer.code, pairVerificationCode(status.data.node.card.nodeId, identity.nodeId));
});
