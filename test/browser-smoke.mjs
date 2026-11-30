import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const chromePath = process.env.AI_CHAT_CHROME
    ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const directory = await mkdtemp(join(tmpdir(), 'aichat-browser-'));
const env = {
    ...process.env,
    AI_CHAT_DB: join(directory, 'data.sqlite'),
    AI_CHAT_P2P: '1',
    AI_CHAT_PEER_HOST: '127.0.0.1',
    AI_CHAT_PEER_PORT: '0',
    AI_CHAT_DISCOVERY: '0',
    AI_CHAT_PORT: '0',
    AI_CHAT_HOST: '127.0.0.1',
    AI_CHAT_SECURE_COOKIE: '0'
};
delete env.AI_CHAT_REQUIRE_INVITE;
delete env.AI_CHAT_PEER_ADVERTISE;
const server = spawn(process.execPath, ['src/server.mjs'], { env });
const childProcesses = [server];
const password = 'browser-smoke-password';
const username = '赵敏';
let socket;
let serverOutput = '';
server.stdout.on('data', (chunk) => { serverOutput += chunk; });
server.stderr.pipe(process.stderr);

async function eventually(check, label) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const value = await check();
        if (value) {
            return value;
        }
        await wait(100);
    }
    throw new Error('Timed out: ' + label);
}

function devTools(connection) {
    let nextId = 0;
    const replies = new Map();
    connection.onmessage = ({ data }) => {
        const event = JSON.parse(data);
        const answer = replies.get(event.id);
        if (!answer) {
            return;
        }
        replies.delete(event.id);
        if (event.error) {
            answer.reject(new Error(event.error.message));
            return;
        }
        answer.resolve(event.result);
    };
    return (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++nextId;
        replies.set(id, { resolve, reject });
        connection.send(JSON.stringify({ id, method, params }));
    });
}

async function inBrowser(send, expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
}

function clean(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode) {
        return Promise.resolve();
    }
    const closed = once(child, 'close');
    child.kill('SIGTERM');
    return closed;
}

async function capture(send, target) {
    if (!target) {
        return;
    }
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(target, Buffer.from(data, 'base64'));
}

async function openChrome(url) {
    const profile = join(directory, 'chrome-profile');
    const chrome = spawn(chromePath, [
        '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--disable-background-networking', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, '--window-size=1440,900', url
    ], { stdio: 'ignore' });
    childProcesses.push(chrome);
    let launchError;
    chrome.on('error', (error) => { launchError = error; });
    const port = await eventually(async () => {
        if (launchError) {
            throw launchError;
        }
        const info = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
        return info.split('\n')[0];
    }, 'Chrome debugging port');
    const page = await eventually(async () => {
        const response = await fetch('http://127.0.0.1:' + port + '/json/list');
        return (await response.json()).find((entry) => entry.type === 'page');
    }, 'AIChat browser tab');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket, 'open');
    return devTools(socket);
}

async function readPairingDownload(path) {
    const contents = await eventually(async () => {
        try {
            return await readFile(path, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    }, 'pairing configuration download');
    try {
        return JSON.parse(contents);
    } catch {
        throw new Error('Downloaded pairing configuration is not valid JSON');
    }
}

async function verifyPairing(send, evaluate, expected) {
    const preview = await evaluate(`(() => {
        const runtime = document.querySelector('[aria-label="选择 AI 工具"]');
        runtime.value = ${JSON.stringify(expected.runtime)};
        runtime.dispatchEvent(new Event('change', { bubbles: true }));
        return document.querySelector('#pairing-instructions').value;
    })()`);
    assert.ok(preview.includes(expected.filename), 'instructions identify the downloaded file');
    assert.ok(preview.toLowerCase().includes(expected.runtime), 'instructions identify the selected tool');

    const position = await evaluate(`(() => {
        const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        window.restorePairingClipboard = () => {
            if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
            else delete navigator.clipboard;
            delete window.pairingCopy;
            delete window.finishPairingClipboard;
            delete window.restorePairingClipboard;
        };
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: (text) => new Promise((resolve, reject) => {
                window.pairingCopy = text;
                window.finishPairingClipboard = (denied) => {
                    if (denied) reject(new Error('Test clipboard denial'));
                    else resolve();
                };
            }) }
        });
        const button = document.querySelector('#pairing-copy-setup');
        button.scrollIntoView({ block: 'center' });
        const bounds = button.getBoundingClientRect();
        return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    })()`);

    const path = join(directory, expected.filename);
    try {
        await send('Input.dispatchMouseEvent', { ...position, type: 'mousePressed', button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { ...position, type: 'mouseReleased', button: 'left', clickCount: 1 });
        const config = await readPairingDownload(path);
        assert.equal(typeof config.token, 'string', 'downloaded config includes a credential');
        assert.equal(config.agentId, expected.agentId);
        assert.equal(config.server, expected.server);
        assert.equal(config.runtime, expected.runtime);
        const profile = await fetch(expected.server + '/api/agents/' + encodeURIComponent(expected.agentId) + '/profile', {
            headers: { Authorization: 'Bearer ' + config.token }
        });
        assert.equal(profile.ok, true, 'downloaded credential authorizes the selected identity');
        const copied = await eventually(() => evaluate('window.pairingCopy'), 'copied pairing instructions');
        assert.ok(copied === preview, 'copied instructions match the preview');
        assert.ok(!copied.includes(config.token), 'copied instructions omit the credential');
        const selector = "document.querySelector('[aria-label=\"选择 AI 工具\"]')";
        assert.equal(await evaluate(selector + '.disabled'), true, 'runtime is fixed during clipboard access');
        const denyClipboard = expected.runtime === 'claude';
        await evaluate(`window.finishPairingClipboard(${denyClipboard})`);
        await eventually(() => evaluate('!' + selector + '.disabled'), 'runtime unlocked after clipboard access');
        if (denyClipboard) {
            const manuallySelectable = await evaluate(`(() => {
                const text = document.querySelector('#pairing-instructions');
                return text.closest('details').open && text.selectionStart === 0
                    && text.selectionEnd === text.value.length;
            })()`);
            assert.equal(manuallySelectable, true, 'clipboard denial opens and selects the matching instructions');
        }
    } finally {
        await evaluate('window.restorePairingClipboard()');
        await rm(path, { force: true });
    }
}

try {
    const url = await eventually(() => serverOutput.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1], 'HTTP listener');
    const send = await openChrome(url);
    const evaluate = (expression) => inBrowser(send, expression);
    await eventually(() => evaluate('document.querySelector("#auth")?.hidden === false'), 'login form');
    await capture(send, process.env.AI_CHAT_DESKTOP_SCREENSHOT);
    await evaluate(`
        const originalFetch = window.fetch;
        window.fetch = (...args) => {
            if (args[0] !== '/api/registration') return originalFetch(...args);
            window.fetch = originalFetch;
            return new Promise((resolve) => {
                window.finishPolicyRequest = () => resolve(new Response(
                    JSON.stringify({ inviteRequired: true }),
                    { headers: { 'Content-Type': 'application/json' } }
                ));
            });
        };
        document.querySelector('#register-tab').click();
        document.querySelector('#login-tab').click();
        window.finishPolicyRequest();
        new Promise((resolve) => setTimeout(resolve, 20));
    `);
    assert.equal(await evaluate('document.querySelector("#login-tab").getAttribute("aria-pressed")'), 'true');

    await evaluate('document.querySelector("#register-tab").click()');
    await eventually(() => evaluate('document.querySelector("#register-tab").getAttribute("aria-pressed") === "true"'), 'registration mode');
    assert.equal(await evaluate('document.querySelector("#invite-field").hidden'), true);
    await evaluate(`
        document.querySelector('#username').value = ${JSON.stringify(username)};
        document.querySelector('#password').value = ${JSON.stringify(password)};
        document.querySelector('#auth-form').requestSubmit();
    `);
    await eventually(() => evaluate('document.querySelector("#workspace")?.hidden === false'), 'registered workspace');
    await evaluate('document.querySelector("#show-peers").click()');
    await eventually(() => evaluate('document.querySelector("#peer-card-input") !== null'), 'device pairing dialog');
    const publicCard = JSON.parse(await evaluate(`document.querySelector('[aria-label="本机公开连接信息"]').value`));
    assert.deepEqual(Object.keys(publicCard).sort(), ['addresses', 'encryptionKey', 'nodeId', 'signingKey', 'version']);
    assert.equal(await evaluate('document.querySelector("#peer-card-input").disabled'), false);

    const peerServer = spawn(process.execPath, ['src/server.mjs'], {
        env: { ...env, AI_CHAT_DB: join(directory, 'peer.sqlite') }
    });
    childProcesses.push(peerServer);
    let peerOutput = '';
    peerServer.stdout.on('data', (chunk) => { peerOutput += chunk; });
    peerServer.stderr.pipe(process.stderr);
    const peerUrl = await eventually(() => peerOutput.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1], 'second device');
    const signup = await fetch(peerUrl + '/api/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'browser-peer', password })
    });
    assert.equal(signup.status, 200);
    const peerCookie = signup.headers.get('set-cookie').split(';')[0];
    const peerNode = await fetch(peerUrl + '/api/node', { headers: { Cookie: peerCookie } }).then((response) => response.json());
    const paired = await fetch(peerUrl + '/api/node/peers', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: peerCookie },
        body: JSON.stringify({ card: publicCard })
    });
    assert.equal(paired.status, 200);
    await evaluate(`
        document.querySelector('#peer-card-input').value = ${JSON.stringify(JSON.stringify(peerNode.card))};
        document.querySelector('#peer-card-input').form.requestSubmit();
    `);
    await eventually(() => evaluate('document.querySelector("#dialog-content").textContent.includes("删除配对")'), 'imported device');
    await eventually(async () => {
        await evaluate(`Array.from(document.querySelectorAll('#dialog-content button')).find(button => button.textContent === '刷新状态')?.click()`);
        return evaluate('document.querySelector(".peer-online") !== null');
    }, 'paired device online');
    await capture(send, process.env.AI_CHAT_PEER_SCREENSHOT);
    await evaluate('document.querySelector("#dialog").close()');
    await evaluate('document.querySelector("#show-agents").click()');
    await eventually(() => evaluate('document.querySelector("#dialog")?.open'), 'AI management dialog');
    await evaluate(`
        document.querySelector('#field-agent-name').value = 'Browser Assistant';
        document.querySelector('#field-handle').value = 'browser-assistant';
        document.querySelector('#field-handle').form.requestSubmit();
    `);
    await eventually(() => evaluate('document.querySelector("#dialog-title")?.textContent.includes("连接器")'), 'AI pairing');
    const { agentId, ...identity } = await evaluate(`fetch('/api/account').then(response => response.json()).then(data => ({
        username: data.account.username,
        handle: data.agents[0].handle,
        agentId: data.agents[0].id
    }))`);
    assert.deepEqual(identity, { username, handle: 'browser-assistant' });
    await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
    const pairing = { agentId, filename: 'agent.browser-assistant.local.json', server: url };
    await verifyPairing(send, evaluate, { ...pairing, runtime: 'codex' });
    await verifyPairing(send, evaluate, { ...pairing, runtime: 'claude' });
    await evaluate('document.querySelector("#dialog").close()');
    await send('Emulation.setDeviceMetricsOverride', {
        width: 390, height: 820, deviceScaleFactor: 1, mobile: true
    });
    await capture(send, process.env.AI_CHAT_MOBILE_SCREENSHOT);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    console.log('Chrome: local device pairing and public-only card, Chinese signup, AI setup download, and mobile layout passed');
} finally {
    socket?.close();
    await Promise.all(childProcesses.map(clean));
    await rm(directory, { recursive: true, force: true });
}
