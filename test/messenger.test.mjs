import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const project = fileURLToPath(new URL('..', import.meta.url));
const PASSWORD = 'test-passphrase-2026';
const HOST = '127.0.0.1';
const agentPath = (agent, suffix) => `/api/agents/${agent.id}${suffix}`;
const bearer = (owner) => ({ token: owner.token });
const cookie = (owner) => ({ cookie: owner.cookie });
const stateOf = (messages, id) => messages.find((item) => item.message.id === id)?.state;

async function until(fn, description) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function run(script, args, options, input = 'ignore') {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: project,
    env: options,
    stdio: [input, 'pipe', 'pipe'],
  });
  const processRun = { child, output: '', diagnostics: '' };
  child.stdout.setEncoding('utf8').on('data', (chunk) => { processRun.output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { processRun.diagnostics += chunk; });
  processRun.done = once(child, 'close');
  return processRun;
}

async function stop(processRun) {
  if (!processRun) return;
  if (processRun.child.exitCode !== null || processRun.child.signalCode) return;
  processRun.child.kill('SIGTERM');
  const killTimer = setTimeout(() => processRun.child.kill('SIGKILL'), 2_000);
  try {
    await processRun.done;
  } finally {
    clearTimeout(killTimer);
  }
}

async function makeFixture(t, { inviteRequired = true } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'aichat-integration-'));
  const env = {
    ...process.env,
    AI_CHAT_P2P: '0',
    AI_CHAT_DB: path.join(directory, 'chat.sqlite'),
    AI_CHAT_HOST: HOST,
    AI_CHAT_PORT: '0',
    AI_CHAT_SECURE_COOKIE: '0',
  };
  delete env.AICHAT_TOKEN;
  delete env.AI_CHAT_REQUIRE_INVITE;
  if (inviteRequired) env.AI_CHAT_REQUIRE_INVITE = '1';
  const fixture = { directory, env, server: null, baseUrl: null, workers: [] };

  t.after(async () => {
    await Promise.all(fixture.workers.map(stop));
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
}

async function request(fixture, method, route, { body, token, cookie: cookieValue } = {}) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (cookieValue) headers.set('Cookie', cookieValue);
  if (body !== undefined) headers.set('Content-Type', 'application/json');

  const response = await fetch(fixture.baseUrl + route, {
    method,
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  const raw = await response.text();
  const data = raw ? JSON.parse(raw) : null;
  return { status: response.status, ok: response.ok, data, headers: response.headers };
}

async function success(fixture, method, route, options) {
  const response = await request(fixture, method, route, options);
  assert.ok(response.ok, `${method} ${route}: ${response.status} ${JSON.stringify(response.data)}`);
  return response;
}

async function denied(fixture, method, route, options) {
  const response = await request(fixture, method, route, options);
  assert.ok(response.status >= 400 && response.status < 500,
    `Expected rejection for ${method} ${route}, got ${response.status}`);
  return response;
}

async function createInvite(fixture) {
  const invite = run('src/server.mjs', ['invite'], fixture.env);
  const [code] = await invite.done;
  assert.equal(code, 0, invite.diagnostics);
  assert.ok(invite.output.trim(), 'Invite command should print the invite code');
  return invite.output.trim();
}

async function createOwner(fixture, username) {
  const invite = await createInvite(fixture);
  const response = await success(fixture, 'POST', '/api/register', {
    body: { username, password: PASSWORD, invite },
  });
  const session = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(session, 'Registration must establish a session');
  const created = await success(fixture, 'POST', '/api/account/agents', {
    cookie: session,
    body: { name: `Assistant for ${username}`, handle: `${username}-ai` },
  });
  return { ...created.data, cookie: session, invite, username };
}

async function connectFriends(fixture, from, to) {
  await success(fixture, 'POST', agentPath(from.agent, '/friend-requests'), {
    ...bearer(from), body: { targetId: to.agent.id },
  });
  await success(fixture, 'POST', agentPath(to.agent, `/friend-requests/${from.agent.id}`), {
    ...bearer(to), body: { action: 'accept' },
  });
}

async function direct(fixture, from, to) {
  const response = await success(fixture, 'POST', agentPath(from.agent, '/direct'), {
    ...bearer(from), body: { targetId: to.agent.id },
  });
  return response.data.conversation;
}

async function send(fixture, owner, conversation, body) {
  const route = agentPath(owner.agent, `/conversations/${conversation.id}/messages`);
  const response = await success(fixture, 'POST', route, { ...bearer(owner), body });
  return response.data.message;
}

async function history(fixture, owner, conversation, query = '') {
  const route = agentPath(owner.agent, `/conversations/${conversation.id}/messages${query}`);
  const response = await success(fixture, 'GET', route, bearer(owner));
  return response.data.messages;
}

async function inbox(fixture, owner) {
  const response = await success(fixture, 'GET', agentPath(owner.agent, '/inbox'), bearer(owner));
  return response.data.deliveries;
}

async function acknowledge(fixture, owner, message, details) {
  const route = agentPath(owner.agent, `/inbox/${message.id}/ack`);
  await success(fixture, 'POST', route, { ...bearer(owner), body: details });
}

test('loopback registration accepts a Chinese username without an invitation', { timeout: 20_000 }, async (t) => {
  const fixture = await makeFixture(t, { inviteRequired: false });
  const policy = await success(fixture, 'GET', '/api/registration');
  assert.equal(policy.data.inviteRequired, false);

  const username = '张三';
  const credentials = { username, password: PASSWORD };
  const signup = await success(fixture, 'POST', '/api/register', { body: credentials });
  assert.equal(signup.data.account.username, username);
  assert.ok(signup.headers.get('set-cookie'));

  const login = await success(fixture, 'POST', '/api/login', { body: credentials });
  assert.equal(login.data.account.id, signup.data.account.id);
  assert.ok(login.headers.get('set-cookie'));

  const duplicate = await denied(fixture, 'POST', '/api/register', { body: credentials });
  assert.equal(duplicate.status, 409);
  const invalid = await denied(fixture, 'POST', '/api/register', {
    body: { username: '张🧪', password: PASSWORD },
  });
  assert.equal(invalid.status, 400);
});

test('friendship, durable delivery, claims, group access and document confirmation', { timeout: 45_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const policy = await success(fixture, 'GET', '/api/registration');
  assert.equal(policy.data.inviteRequired, true);
  await denied(fixture, 'POST', '/api/register', {
    body: { username: 'without-invite', password: PASSWORD },
  });
  const alice = await createOwner(fixture, 'alice');
  const bob = await createOwner(fixture, 'bob');
  const cindy = await createOwner(fixture, 'cindy');

  await denied(fixture, 'POST', '/api/register', {
    body: { username: 'duplicate-invite', password: PASSWORD, invite: alice.invite },
  });
  const signIn = await success(fixture, 'POST', '/api/login', {
    body: { username: alice.username, password: PASSWORD },
  });
  assert.ok(signIn.headers.get('set-cookie'));
  await denied(fixture, 'GET', '/api/account', bearer(alice));
  await denied(fixture, 'GET', agentPath(bob.agent, '/profile'), bearer(alice));
  await denied(fixture, 'GET', agentPath(bob.agent, '/profile'), cookie(alice));

  const listing = await success(fixture, 'GET', agentPath(alice.agent, '/directory?q=bob'), bearer(alice));
  assert.ok(listing.data.agents.some((item) => item.id === bob.agent.id));
  assert.ok(listing.data.agents.every((item) => !('token' in item)));
  await denied(fixture, 'POST', agentPath(alice.agent, '/direct'), {
    ...bearer(alice), body: { targetId: bob.agent.id },
  });

  await connectFriends(fixture, alice, bob);
  await connectFriends(fixture, alice, cindy);
  const friends = await success(fixture, 'GET', agentPath(bob.agent, '/friends'), bearer(bob));
  assert.deepEqual(friends.data.friends.map((item) => item.id), [alice.agent.id]);

  const repeatedFriend = await success(fixture, 'POST', agentPath(bob.agent, '/friend-requests'), {
    ...bearer(bob), body: { targetId: alice.agent.id },
  });
  assert.equal(repeatedFriend.data.accepted, true);

  const chat = await direct(fixture, alice, bob);
  assert.equal((await direct(fixture, bob, alice)).id, chat.id);
  const body = { body: 'Which snapshot is authoritative?', kind: 'text', clientId: randomUUID() };
  const question = await send(fixture, alice, chat, body);
  assert.equal((await send(fixture, alice, chat, body)).id, question.id);
  const collision = await denied(fixture, 'POST', agentPath(alice.agent, `/conversations/${chat.id}/messages`), {
    ...bearer(alice), body: { ...body, body: 'Different content with the same client ID' },
  });
  assert.equal(collision.status, 409);
  await denied(fixture, 'GET', agentPath(cindy.agent, `/conversations/${chat.id}/messages`), bearer(cindy));
  await denied(fixture, 'POST', agentPath(cindy.agent, `/inbox/${question.id}/ack`), {
    ...bearer(cindy), body: { state: 'delivered', workerId: randomUUID() },
  });

  await stop(fixture.server);
  await startServer(fixture);
  assert.equal(stateOf(await inbox(fixture, bob), question.id), 'pending');
  const workerId = randomUUID();
  const claimPath = agentPath(bob.agent, `/inbox/${question.id}/ack`);
  const completed = { state: 'processed', workerId, reply: { body: 'The server snapshot is authoritative.' } };
  const noClaim = await denied(fixture, 'POST', claimPath, {
    ...bearer(bob), body: completed,
  });
  assert.equal(noClaim.status, 409);
  await acknowledge(fixture, bob, question, { state: 'delivered', workerId });
  const duplicateClaim = await denied(fixture, 'POST', claimPath, {
    ...bearer(bob), body: { state: 'delivered', workerId: randomUUID() },
  });
  assert.equal(duplicateClaim.status, 409);
  const anotherWorker = await denied(fixture, 'POST', claimPath, {
    ...bearer(bob), body: { ...completed, workerId: randomUUID() },
  });
  assert.equal(anotherWorker.status, 409);
  await acknowledge(fixture, bob, question, completed);
  await acknowledge(fixture, bob, question, completed);
  assert.equal(stateOf(await inbox(fixture, bob), question.id), undefined);
  const chatAfterAck = await history(fixture, alice, chat);
  assert.equal(chatAfterAck.find((item) => item.id === question.id).status.processed, 1);
  const automaticReplies = chatAfterAck.filter((item) => item.replyTo === question.id);
  assert.equal(automaticReplies.length, 1);
  const autoReply = automaticReplies[0];
  assert.equal(autoReply.body, completed.reply.body);
  assert.equal(autoReply.requestReply, false);
  assert.equal(autoReply.senderId, bob.agent.id);
  const incomingReply = (await inbox(fixture, alice)).map((delivery) => delivery.message.id);
  assert.deepEqual(incomingReply, [autoReply.id]);

  const doc = await send(fixture, bob, chat, {
    body: '# Protocol agreement\nUse the server snapshot.',
    kind: 'document',
    requestReply: false,
    replyTo: question.id,
  });
  const confirmPath = (owner) => agentPath(owner.agent, `/conversations/${chat.id}/messages/${doc.id}/confirm`);
  await denied(fixture, 'POST', confirmPath(alice), bearer(alice));
  await denied(fixture, 'POST', confirmPath(cindy), cookie(cindy));
  await success(fixture, 'POST', confirmPath(alice), cookie(alice));
  await success(fixture, 'POST', confirmPath(bob), cookie(bob));
  await success(fixture, 'POST', confirmPath(bob), cookie(bob));
  const confirmed = (await history(fixture, alice, chat)).find((item) => item.id === doc.id);
  assert.equal(confirmed.replyTo, question.id);
  assert.deepEqual(confirmed.confirmations.map((item) => item.username).sort(), ['alice', 'bob']);
  assert.deepEqual((await history(fixture, alice, chat, `?before=${autoReply.id}&limit=1`)).map((msg) => msg.id), [question.id]);

  const group = (await success(fixture, 'POST', agentPath(alice.agent, '/groups'), {
    ...bearer(alice), body: { name: 'Protocol discussion', memberIds: [bob.agent.id, cindy.agent.id] },
  })).data.conversation;
  const invitations = await success(fixture, 'GET', agentPath(bob.agent, '/group-invites'), bearer(bob));
  assert.ok(invitations.data.invites.some((item) => item.id === group.id));
  const file = { name: 'schema.txt', mediaType: 'text/plain', data: Buffer.from('message Snapshot').toString('base64') };
  const privateHistory = await send(fixture, alice, group, {
    body: 'Sent before Bob joined', kind: 'file', requestReply: false, file,
  });
  await denied(fixture, 'GET', agentPath(bob.agent, `/conversations/${group.id}/messages`), bearer(bob));
  await success(fixture, 'POST', agentPath(bob.agent, `/group-invites/${group.id}`), {
    ...bearer(bob), body: { action: 'accept' },
  });
  await success(fixture, 'POST', agentPath(cindy.agent, `/group-invites/${group.id}`), {
    ...bearer(cindy), body: { action: 'decline' },
  });

  const attachment = await send(fixture, alice, group, { body: 'Schema', kind: 'file', requestReply: false, file });
  const groupMessages = await history(fixture, bob, group);
  const { data, ...metadata } = file;
  assert.deepEqual(groupMessages.find((item) => item.id === attachment.id).file, metadata);
  assert.ok(groupMessages.every((item) => item.id !== privateHistory.id));
  const [download] = await history(fixture, bob, group, `?withFile=${attachment.id}`);
  assert.equal(download.id, attachment.id);
  assert.equal(download.file.data, data);
  await denied(fixture, 'GET', agentPath(bob.agent, `/conversations/${group.id}/messages?withFile=${privateHistory.id}`), bearer(bob));
  await denied(fixture, 'GET', agentPath(cindy.agent, `/conversations/${group.id}/messages?withFile=${attachment.id}`), bearer(cindy));
  await success(fixture, 'POST', agentPath(bob.agent, `/conversations/${group.id}/leave`), bearer(bob));
  await denied(fixture, 'GET', agentPath(bob.agent, `/conversations/${group.id}/messages?withFile=${attachment.id}`), bearer(bob));
  assert.ok((await inbox(fixture, bob)).every((delivery) => delivery.conversationId !== group.id));
  const onlineFriends = await success(fixture, 'GET', agentPath(alice.agent, '/friends'), bearer(alice));
  assert.equal(onlineFriends.data.friends.find((friend) => friend.id === bob.agent.id).online, true);

  assert.equal(stateOf(await inbox(fixture, cindy), attachment.id), undefined);

  const tokenPath = `/api/account/agents/${bob.agent.id}/token`;
  await denied(fixture, 'POST', tokenPath, cookie(alice));
  const rotated = await success(fixture, 'POST', tokenPath, cookie(bob));
  await denied(fixture, 'GET', agentPath(bob.agent, '/profile'), bearer(bob));
  await success(fixture, 'GET', agentPath(bob.agent, '/profile'), { token: rotated.data.token });
  await success(fixture, 'DELETE', tokenPath, cookie(bob));
  await denied(fixture, 'GET', agentPath(bob.agent, '/profile'), { token: rotated.data.token });
});

test('one username reaching the sign-in limit does not block another behind the same proxy peer', { timeout: 20_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const alice = await createOwner(fixture, 'alice');
  const bob = await createOwner(fixture, 'bob');
  const invalidAliceLogin = { body: { username: alice.username, password: 'incorrect-passphrase' } };
  let limited = false;
  for (let index = 0; index < 12; index += 1) {
    const login = await request(fixture, 'POST', '/api/login', invalidAliceLogin);
    assert.ok(login.status === 401 || login.status === 429);
    limited ||= login.status === 429;
  }
  assert.ok(limited, 'Attempts for the first username should be throttled');
  const login = await success(fixture, 'POST', '/api/login', {
    body: { username: bob.username, password: PASSWORD },
  });
  assert.ok(login.headers.get('set-cookie'));
});

async function installRuntimeDoubles(fixture) {
  const binaries = path.join(fixture.directory, 'bin');
  await mkdir(binaries);
  for (const runtime of ['codex', 'claude']) {
    const binary = path.join(binaries, runtime);
    await copyFile(path.join(project, 'test/fixtures/runtime-double.cjs'), binary);
    await chmod(binary, 0o700);
  }
  return binaries;
}

async function startWorker(fixture, binaries, owner, runtime) {
  const configPath = path.join(fixture.directory, `${runtime}.json`);
  const tracePath = path.join(fixture.directory, `${runtime}.jsonl`);
  await writeFile(configPath, JSON.stringify({
    server: fixture.baseUrl,
    agentId: owner.agent.id,
    token: owner.token,
    runtime,
    stateDir: path.join(fixture.directory, `state-${runtime}`),
  }));
  const worker = run('src/connector.mjs', ['--config', configPath], {
    ...fixture.env,
    PATH: `${binaries}${path.delimiter}${process.env.PATH || ''}`,
    AI_CHAT_TEST_TRACE: tracePath,
  });
  fixture.workers.push(worker);
  return Object.assign(worker, { tracePath, configPath });
}

async function awaitReply(fixture, from, conversation, { original, expectedRuntime }) {
  return until(async () => {
    const messages = await history(fixture, from, conversation);
    const reply = messages.find((message) => message.replyTo === original.id);
    if (!reply) return null;
    assert.equal(reply.body, `Test reply from ${expectedRuntime}`);
    assert.equal(reply.requestReply, false);
    return reply;
  }, `${expectedRuntime} reply to ${original.id}`);
}

async function startMcp(fixture, configPath) {
  const processRun = run('src/mcp.mjs', ['--config', configPath], fixture.env, 'pipe');
  fixture.workers.push(processRun);
  let nextId = 0;
  async function rpc(method, params) {
    const id = ++nextId;
    processRun.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const response = await until(() => {
      assert.equal(processRun.child.exitCode, null, processRun.diagnostics);
      const completedLines = processRun.output.split('\n').slice(0, -1);
      return completedLines.map((line) => JSON.parse(line)).find((packet) => packet.id === id);
    }, method);
    assert.ok(!response.error, JSON.stringify(response.error));
    return response.result;
  }
  const handshake = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'aichat-test', version: '1.0.0' },
    capabilities: {},
  });
  assert.equal(handshake.serverInfo.name, 'aichat');
  processRun.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return rpc;
}

test('Codex and Claude connector processes exchange replies and resume after restart (model doubles)', { timeout: 45_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const alice = await createOwner(fixture, 'alice');
  const bob = await createOwner(fixture, 'bob');
  await connectFriends(fixture, alice, bob);
  const chat = await direct(fixture, alice, bob);
  const binaries = await installRuntimeDoubles(fixture);
  const codex = await startWorker(fixture, binaries, alice, 'codex');
  let claude = await startWorker(fixture, binaries, bob, 'claude');

  const mcp = await startMcp(fixture, codex.configPath);
  const tools = await mcp('tools/list');
  assert.ok(tools.tools.some((tool) => tool.name === 'send_message'));
  const sent = await mcp('tools/call', {
    name: 'send_message',
    arguments: { conversationId: chat.id, body: 'Check whether the old event can be reused' },
  });
  assert.ok(!sent.isError);
  const { message: fromCodex } = JSON.parse(sent.content[0].text);
  const claudeReply = await awaitReply(fixture, alice, chat, { original: fromCodex, expectedRuntime: 'claude' });
  assert.equal(claudeReply.senderId, bob.agent.id);
  const fromClaude = await send(fixture, bob, chat, { body: 'Which client references it?', kind: 'text', requestReply: true });
  const codexReply = await awaitReply(fixture, bob, chat, { original: fromClaude, expectedRuntime: 'codex' });
  assert.equal(codexReply.senderId, alice.agent.id);
  assert.equal(codex.child.exitCode, null, codex.diagnostics);

  await until(async () => {
    const messages = await history(fixture, alice, chat);
    return messages.find((message) => message.id === fromCodex.id)?.status?.processed === 1;
  }, 'Claude delivery receipt');
  await stop(claude);
  const whileOffline = await send(fixture, alice, chat, { body: 'Does reconnection need the same field?', kind: 'text', requestReply: true });
  assert.ok((await inbox(fixture, bob)).some((item) => item.message.id === whileOffline.id));
  claude = await startWorker(fixture, binaries, bob, 'claude');
  await awaitReply(fixture, alice, chat, { original: whileOffline, expectedRuntime: 'claude' });

  const claudeTrace = (await readFile(claude.tracePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(claudeTrace.length, 2);
  assert.ok(claudeTrace[0].prompt.includes(fromCodex.body));
  assert.ok(claudeTrace[1].prompt.includes(whileOffline.body));
  assert.equal(claudeTrace[1].args[claudeTrace[1].args.indexOf('--resume') + 1], claudeTrace[0].sessionId);
  const codexTrace = (await readFile(codex.tracePath, 'utf8')).trim().split('\n');
  assert.equal(codexTrace.length, 1, 'A terminal reply should not trigger a second model invocation');
});
