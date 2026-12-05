#!/usr/bin/env node

const assert = require('node:assert/strict');
const { appendFileSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');

// Windows shims run this file with its .cjs extension; the runtime is the script name.
const runtime = basename(process.argv[1]).replace(/\.cjs$/u, '');
const args = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
const sessionId = runtime === 'codex'
  ? '742ebec8-3bf9-4f66-a023-6ec9c82b8d10'
  : 'cb4baac1-028f-4ac4-ad76-fea50605b675';
const reply = `Test reply from ${runtime}`;

assert.ok(prompt.length, 'Expected connector to pass context over stdin');
appendFileSync(process.env.AI_CHAT_TEST_TRACE, JSON.stringify({ args, prompt, sessionId }) + '\n');

if (runtime === 'claude') {
  console.log(JSON.stringify({ type: 'result', is_error: false, result: reply, session_id: sessionId }));
} else {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: sessionId }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
}
