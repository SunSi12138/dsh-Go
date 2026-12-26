// Exercise the vendored backend through its public API, without a Codex install or account.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeAllCodexHubs, codexBackend } from '../agent-host/lib/vendor/agent-backends/agent-backends.mjs';

// The stub rejects unsafe requests instead of writing a >96 MiB RPC response.
// Echo the requested view as a saved message so we also check replay.
const server = `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { join } = require('node:path');
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.177.4');
  process.exit(0);
}
createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id } = JSON.parse(line);
  if (id === undefined) return;
  const cwd = process.cwd();
  const thread = { id: params.threadId, cwd, path: join(cwd, params.threadId + '.jsonl'), status: { type: 'idle' } };
  let result = {};
  if (method === 'initialize') result = { codexHome: cwd };
  if (method === 'config/read') result = { config: {} };
  if (method === 'thread/read') result = { thread };
  if (method === 'thread/resume') {
    const text = params.initialTurnsPage.itemsView;
    if (!params.excludeTurns || (thread.id === 'large' && text === 'full')) {
      console.log(JSON.stringify({ id, error: { code: -32603, message: 'oversized history' } }));
      return;
    }
    const item = { type: 'agentMessage', id: 'reply', text, phase: 'final_answer' };
    result = { thread, cwd, model: 'fixture', initialTurnsPage: {
      data: [{ id: 'turn', status: 'completed', items: [item] }], nextCursor: null,
    } };
  }
  console.log(JSON.stringify({ id, result }));
});
`;

test('Codex resume selects a compact view for a large rollout and retains full history for small ones', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'codex-history-'));
  t.after(async () => {
    await closeAllCodexHubs();
    rmSync(cwd, { recursive: true, force: true });
  });
  const windows = process.platform === 'win32';
  const cli = join(cwd, windows ? 'codex.cmd' : 'codex');
  if (windows) {
    writeFileSync(join(cwd, 'stub.cjs'), server);
    writeFileSync(cli, `@echo off\r\n"${process.execPath}" "%~dp0stub.cjs" %*\r\n`);
  } else writeFileSync(cli, server, { mode: 0o755 });

  const host = { cwd, executableOverride: cli, env: { CODEX_HOME: cwd }, debug() {}, warn() {}, locale: () => 'en' };
  for (const [sessionId, expected] of [['large', 'summary'], ['small', 'full']]) {
    const path = join(cwd, sessionId + '.jsonl');
    writeFileSync(path, '{}');
    if (sessionId === 'large') truncateSync(path, 128 * 1024 * 1024);
    const session = await codexBackend.open({ kind: 'resume', sessionId, cwd }, host);
    try {
      const reply = (await session.history()).find(event => event.type === 'assistant.message');
      assert.equal(reply?.blocks[0]?.text, expected);
    } finally { await session.dispose(); }
  }
});
