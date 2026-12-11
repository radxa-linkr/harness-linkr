#!/usr/bin/env node
/**
 * Refresh the MiniMax Code Mini App package from the shared panel sources.
 *
 *   node scripts/sync-minimax-miniapp.mjs
 *
 * The Mini App page is the same panel the MCP App hosts show, so its client payload is copied
 * from mcp-linkr/panel/ instead of being maintained twice. The package itself lives at the Host's
 * workspace path (miniapps/linkr-panel/) and is published from there.
 */

import { cp, lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'mcp-linkr', 'panel');
const pkg = join(root, 'miniapps', 'linkr-panel');
const client = join(pkg, 'miniapp', 'client');

await mkdir(client, { recursive: true });
for (const name of ['index.html', 'app.js', 'style.css']) {
  await cp(join(source, name), join(client, name));
}

const problems = [];
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

const manifest = await readJson(join(pkg, '.minimax-plugin', 'plugin.json'));
const miniapp = await readJson(join(pkg, 'miniapp', 'miniapp.json'));
const pkgJson = await readJson(join(pkg, 'package.json'));

if (manifest.name !== 'linkr-panel') problems.push(`unexpected plugin name ${manifest.name}`);
if (pkgJson.mcode?.miniApp !== './miniapp/miniapp.json') problems.push('package.json must point at ./miniapp/miniapp.json');
if (pkgJson.mcode?.schemaVersion !== 2) problems.push('package.json must declare mcode.schemaVersion 2');
if (miniapp.schemaVersion !== 1) problems.push('miniapp.json schemaVersion must be 1');
if (!Array.isArray(miniapp.artifacts?.client) || miniapp.artifacts.client.length === 0) problems.push('artifacts.client is required');
if (!Array.isArray(miniapp.artifacts?.node) || miniapp.artifacts.node.length === 0) problems.push('artifacts.node is required');
if (miniapp.mcpEndpoints?.length) problems.push('the panel calls the installed linkr server; it declares no MCP endpoint');
if (!miniapp.permissions?.tool?.includes('call')) problems.push('permissions.tool must include "call"');
if (!miniapp.surface?.path?.startsWith('/')) problems.push('surface.path must be a route');

for (const path of [...(miniapp.artifacts?.client ?? []), ...(miniapp.artifacts?.node ?? []), miniapp.runtime?.entry]) {
  if (typeof path !== 'string' || path.startsWith('/') || path.includes('..')) { problems.push(`bad payload path ${path}`); continue; }
  try { await lstat(join(pkg, path)); } catch { problems.push(`missing payload ${path}`); }
}

async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) problems.push(`symlink: ${relative(pkg, full)}`);
    if (info.isDirectory()) await walk(full);
  }
}
await walk(pkg);

for (const name of ['index.html', 'app.js', 'style.css', 'miniapp-host.js']) {
  try { await lstat(join(client, name)); } catch { problems.push(`missing client file ${name}`); }
}
const app = await readFile(join(client, 'app.js'), 'utf8');
if (!app.includes('__LINKR_NO_SETTINGS__')) problems.push('the panel must honour __LINKR_NO_SETTINGS__');

if (problems.length > 0) {
  console.error(`sync-minimax-miniapp: ${problems.length} problem(s)\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  process.exit(1);
}

console.log(`Mini App package ready: ${pkg}`);
console.log(`  plugin ${manifest.name} ${manifest.version}, surface ${miniapp.surface.path}, tools: ${miniapp.permissions.tool.join(', ')}`);
