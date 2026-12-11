#!/usr/bin/env node
/**
 * Build the MiniMax Code plugin package and prove it runs on its own.
 *
 *   node scripts/minimax-plugin-smoke.mjs
 *
 * The bundled server is started from the package with a throwaway device
 * configuration, so nothing here reaches a real Linkr device: `linkr_panel`
 * with action "open" only observes, and the panel bridge answers from memory.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = join(root, 'build', 'linkr');

execFileSync(process.execPath, [join(root, 'scripts', 'build-minimax-plugin.mjs')], { stdio: 'inherit' });

const manifest = JSON.parse(await readFile(join(pkg, '.minimax-plugin', 'plugin.json'), 'utf8'));
const mcp = JSON.parse(await readFile(join(pkg, 'linkr.mcp.json'), 'utf8'));
const entry = mcp.mcpServers.linkr;
assert.equal(entry.command, 'node', 'the package must launch node from PATH');
assert.equal(manifest.name, 'linkr');
assert.equal(manifest.hooks?.[0], 'hooks/hooks.json');

const scratch = await mkdtemp(join(tmpdir(), 'linkr-minimax-smoke-'));
await writeFile(join(scratch, 'config.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:9', username: 'smoke' }));

function start(extra) {
  const child = spawn(process.execPath, entry.args, {
    cwd: pkg,
    env: {
      ...process.env,
      LINKR_CONFIG_FILE: join(scratch, 'config.json'),
      LINKR_STATE_DIR: join(scratch, 'state'),
      LINKR_SAVE_DIR: join(scratch, 'captures'),
      ...extra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (line.trim() === '') return;
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  return {
    request(method, params) {
      const next = ++id;
      return new Promise((resolvePromise, reject) => {
        pending.set(next, { resolve: resolvePromise, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`);
      });
    },
    async close() {
      child.stdin.end();
      await new Promise((resolveExit) => child.once('exit', resolveExit));
    },
  };
}

const panelLineOf = (result) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .flatMap((text) => text.split('\n'))
    .find((line) => line.startsWith('linkr-panel: '));

let server = start({ LINKR_PANEL_URL: '1' });
try {
  const init = await server.request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.serverInfo.name, 'linkr');
  const tools = await server.request('tools/list', {});
  for (const name of ['linkr_status', 'linkr_computer_use', 'linkr_panel']) {
    assert.ok(tools.tools.some((tool) => tool.name === name), `missing tool ${name}`);
  }

  const opened = await server.request('tools/call', { name: 'linkr_panel', arguments: { action: 'open' } });
  const line = panelLineOf(opened);
  assert.ok(line, 'LINKR_PANEL_URL=1 must add the panel line');
  const panel = JSON.parse(line.slice('linkr-panel: '.length));
  assert.match(panel.url, /^http:\/\/localhost:\d+\/[a-f0-9]{64}\/$/);
  assert.equal(panel.connected, false);
  assert.equal(panel.configured, false);

  const page = await fetch(panel.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  assert.match(html, /Linkr 电脑/, 'the page must be the full panel');
  assert.match(html, /ui\/initialize/, 'the page must carry the standalone host shim');

  const status = await fetch(`${panel.url}status.json`);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).state.connected, false);

  const refused = await fetch(panel.url.replace(/[a-f0-9]{64}/, 'f'.repeat(64)));
  assert.equal(refused.status, 403, 'a wrong capability must be refused');

  // The panel page may drive the device; a client that is not a browser page of this origin may not.
  const rpc = (body, headers = {}) => fetch(`${panel.url}rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const open = { method: 'tools/call', params: { name: 'linkr_panel', arguments: { action: 'open' } } };
  assert.equal((await rpc(open)).status, 403, 'a client without Sec-Fetch-Site must be refused');
  const allowed = await rpc(open, { 'sec-fetch-site': 'same-origin' });
  assert.equal(allowed.status, 200);
  const payload = await allowed.json();
  assert.match(payload._meta.linkr.previewUrl, /^http:\/\/localhost:\d+\/[a-f0-9]{64}\/$/);
  assert.match(payload._meta.linkr.settingsToken, /^[a-f0-9]{64}$/);
  assert.equal(payload.structuredContent.ok, true);
  const sameOrigin = { 'sec-fetch-site': 'same-origin' };
  assert.equal((await rpc({ method: 'tools/call', params: { name: 'linkr_computer_use', arguments: { action: 'click' } } }, sameOrigin)).status, 400, 'the panel may only capture');
  assert.equal((await rpc({ method: 'tools/call', params: { name: 'linkr_status', arguments: {} } }, sameOrigin)).status, 400, 'only the panel tools are reachable');
} finally {
  await server.close();
}

server = start({});
try {
  await server.request('initialize', { protocolVersion: '2025-06-18' });
  const opened = await server.request('tools/call', { name: 'linkr_panel', arguments: { action: 'open' } });
  assert.equal(panelLineOf(opened), undefined, 'without the flag the result text stays unchanged');
} finally {
  await server.close();
}

await rm(scratch, { recursive: true, force: true });
console.log('minimax plugin smoke: package builds, starts and serves the full panel');
