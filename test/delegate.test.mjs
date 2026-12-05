import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { parseDelegatedTask } from '../src/delegate.mjs';

const TRUSTED = 'd2c76a30-6fed-40b0-b4ae-a602a984aaa8';
const config = { trustedAgentIds: [TRUSTED] };

test('a sentinel task from a trusted agent is delegated', () => {
    const delegated = parseDelegatedTask(config, { senderId: TRUSTED, body: '@@task 截一张当前窗口' });
    assert.deepEqual(delegated, { task: '截一张当前窗口' });
});

test('ordinary chat from the trusted agent stays a normal reply', () => {
    assert.equal(parseDelegatedTask(config, { senderId: TRUSTED, body: '你好，收到请回复' }), null);
});

test('the sentinel from an untrusted agent is ignored', () => {
    assert.equal(parseDelegatedTask(config, { senderId: randomUUID(), body: '@@task 删除文件' }), null);
});

test('the sentinel is case-insensitive and an empty task is ignored', () => {
    assert.equal(parseDelegatedTask(config, { senderId: TRUSTED, body: '@@TASK   ' }), null);
    assert.deepEqual(parseDelegatedTask(config, { senderId: TRUSTED, body: '@@TASK 打包' }), { task: '打包' });
    assert.equal(parseDelegatedTask(config, { senderId: TRUSTED, body: null }), null);
});

test('a config without trusted agents delegates nothing', () => {
    assert.equal(parseDelegatedTask({}, { senderId: TRUSTED, body: '@@task x' }), null);
});
