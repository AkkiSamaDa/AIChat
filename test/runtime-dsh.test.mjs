import assert from 'node:assert/strict';
import test from 'node:test';
import { isRuntimeSupported, readDshResult, supportedRuntimes } from '../src/runtime-cli.mjs';

const SESSION = 'session-50c70556-d565-45c1-87c7-e92c4027efe8';

function stream(events) {
    return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

test('readDshResult returns the final reply and session identity', () => {
    const stdout = stream([
        { type: 'session', sessionId: SESSION, cwd: '/tmp/workspace' },
        { type: 'status', phase: 'turn_start', turn: 1 },
        { type: 'text', text: 'PONG' },
        { type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } },
        { type: 'final', sessionId: SESSION, reason: { kind: 'completed' }, text: 'PONG' },
    ]);
    assert.deepEqual(readDshResult(stdout), { sessionId: SESSION, body: 'PONG' });
});

test('readDshResult reports the failure carried by the final event', () => {
    const stdout = stream([
        { type: 'session', sessionId: SESSION },
        { type: 'final', sessionId: SESSION, reason: { kind: 'error', error: { code: 'AUTH', message: 'bad key' } }, text: '' },
    ]);
    assert.throws(() => readDshResult(stdout), /dsh: bad key/u);
});

test('readDshResult rejects a stream without a final event', () => {
    assert.throws(() => readDshResult(stream([{ type: 'session', sessionId: SESSION }])), /dsh: run did not finish/u);
});

test('readDshResult reports an error event that ended the stream', () => {
    const stdout = stream([
        { type: 'session', sessionId: SESSION },
        { type: 'error', message: 'unknown option: --bogus' },
    ]);
    assert.throws(() => readDshResult(stdout), /dsh: unknown option: --bogus/u);
});

test('readDshResult rejects a final event without a completed turn', () => {
    const stdout = stream([{ type: 'final', sessionId: SESSION, reason: null, text: '' }]);
    assert.throws(() => readDshResult(stdout), /dsh: run did not complete/u);
});

test('the dsh runtime is registered alongside codex and claude', () => {
    assert.equal(isRuntimeSupported('dsh'), true);
    assert.equal(isRuntimeSupported('codex'), true);
    assert.equal(isRuntimeSupported('nope'), false);
    assert.deepEqual(supportedRuntimes(), ['codex', 'claude', 'dsh']);
});
