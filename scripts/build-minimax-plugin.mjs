#!/usr/bin/env node
/**
 * Build the self-contained MiniMax Code plugin package.
 *
 *   node scripts/build-minimax-plugin.mjs
 *
 * The package must not reach outside itself (a copied directory loses its
 * siblings), so the shared transport and the MCP server are copied in under
 * server/, keeping the relative imports mcp-linkr already uses. The result has
 * no symlinks, no credentials and no install scripts: the device login stays in
 * ~/.linkr/config.json, which the server reads on its own.
 */

import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'minimaxcode', 'plugin');
const target = join(root, 'build', 'linkr');

// dsh-linkr/lib is materialized from core/ (see scripts/sync-core.mjs); a fresh
// clone has no lib/, so build it from the source of truth first.
execFileSync(process.execPath, [join(root, 'scripts', 'sync-core.mjs')], { stdio: 'inherit' });

const manifest = JSON.parse(await readFile(join(source, '.minimax-plugin', 'plugin.json'), 'utf8'));
const serverFiles = ['index.js', 'tools.js', 'config.js', 'settings.js', 'device-mode.js', 'device-lease.js', 'panel.js', 'panel'];

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
for (const name of ['.minimax-plugin', 'hooks', 'skills', 'linkr.mcp.json', 'icon.png']) {
  await cp(join(source, name), join(target, name), { recursive: true });
}
// Host-managed editor types are not part of a package.
await rm(join(target, '.minimax-plugin', 'types'), { recursive: true, force: true });

await mkdir(join(target, 'server', 'mcp-linkr'), { recursive: true });
for (const name of serverFiles) {
  await cp(join(root, 'mcp-linkr', name), join(target, 'server', 'mcp-linkr', name), { recursive: true });
}
await cp(join(root, 'dsh-linkr', 'lib'), join(target, 'server', 'dsh-linkr', 'lib'), { recursive: true });
// Node resolves the module type from the nearest package.json; the package root has none.
await writeFile(join(target, 'server', 'package.json'), `${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`);
await cp(join(root, 'LICENSE'), join(target, 'LICENSE'));

/* ---------------- validation ---------------- */

const problems = [];
const LIMITS = { entries: 2048, files: 1024, fileBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, pathBytes: 512, segmentBytes: 128, depth: 16 };
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const seen = new Map();
let entries = 0;
let files = 0;
let totalBytes = 0;

async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    const path = relative(target, full).split('\\').join('/');
    entries += 1;
    const info = await lstat(full);
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
      problems.push(`not a regular file or directory: ${path}`);
      continue;
    }
    const segments = path.split('/');
    if (segments.length > LIMITS.depth) problems.push(`path too deep: ${path}`);
    if (Buffer.byteLength(path) > LIMITS.pathBytes) problems.push(`path too long: ${path}`);
    for (const segment of segments) {
      if (!SEGMENT.test(segment) || segment.endsWith('.')) problems.push(`bad path segment: ${path}`);
      if (Buffer.byteLength(segment) > LIMITS.segmentBytes) problems.push(`segment too long: ${path}`);
      if (RESERVED.test(segment)) problems.push(`reserved name: ${path}`);
    }
    const key = path.toLowerCase();
    if (seen.has(key)) problems.push(`case-insensitive collision: ${path} and ${seen.get(key)}`);
    seen.set(key, path);
    if (info.isDirectory()) {
      await walk(full);
      continue;
    }
    files += 1;
    totalBytes += info.size;
    if (info.size > LIMITS.fileBytes) problems.push(`file too large: ${path}`);
  }
}

await walk(target);
if (entries > LIMITS.entries) problems.push(`${entries} entries (limit ${LIMITS.entries})`);
if (files > LIMITS.files) problems.push(`${files} files (limit ${LIMITS.files})`);
if (totalBytes > LIMITS.totalBytes) problems.push(`${totalBytes} bytes (limit ${LIMITS.totalBytes})`);

async function exists(path) {
  try {
    await lstat(join(target, path));
    return true;
  } catch {
    return false;
  }
}

for (const field of ['schemaVersion', 'name', 'version', 'description', 'author', 'icon', 'category', 'exampleQueries', 'apps', 'mcpServers', 'skills']) {
  if (manifest[field] === undefined) problems.push(`manifest is missing ${field}`);
}
for (const field of ['mcpServers', 'skills', 'hooks']) {
  for (const path of manifest[field] ?? []) {
    if (!(await exists(path))) problems.push(`manifest references a missing file: ${path}`);
  }
}
if (!(await exists(manifest.icon))) problems.push(`icon ${manifest.icon} is missing`);

const mcp = JSON.parse(await readFile(join(target, 'linkr.mcp.json'), 'utf8'));
for (const [name, entry] of Object.entries(mcp.mcpServers ?? {})) {
  if (entry.type !== 'stdio') problems.push(`${name}: only stdio is bundled here`);
  if (typeof entry.command !== 'string' || /[\\/]/.test(entry.command)) problems.push(`${name}: command must be a PATH name`);
  for (const arg of entry.args ?? []) {
    if (typeof arg !== 'string' || arg.startsWith('/') || arg.includes('..')) problems.push(`${name}: args must stay inside the package (${arg})`);
  }
  for (const [key, value] of Object.entries(entry.env ?? {})) {
    if (typeof value !== 'string') problems.push(`${name}: env.${key} must be a string`);
    if (/PASSWORD|SECRET|TOKEN|KEY/i.test(key)) problems.push(`${name}: env.${key} must not carry a credential`);
  }
  if (!(await exists(String((entry.args ?? [])[0] ?? '').replace(/^\.\//, '')))) problems.push(`${name}: server file is missing`);
}

const hooks = JSON.parse(await readFile(join(target, 'hooks', 'hooks.json'), 'utf8'));
if (JSON.stringify(hooks.modules) !== JSON.stringify(['./register.tsx'])) problems.push('hooks/hooks.json must list exactly ./register.tsx');

for (const path of manifest.skills ?? []) {
  const text = await readFile(join(target, path), 'utf8');
  const name = /^---\nname: (.+)$/m.exec(text)?.[1]?.trim();
  const directory = path.split('/').at(-2);
  if (name !== directory) problems.push(`${path}: frontmatter name ${name} does not match ${directory}`);
  if (!/^description: \S/m.test(text)) problems.push(`${path}: description is missing`);
}

// The bundled server must start from the package alone.
const version = execFileSync(process.execPath, [join(target, 'server', 'mcp-linkr', 'index.js'), '--version'], { encoding: 'utf8' }).trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`the bundled server did not report a version: ${version}`);

if (problems.length > 0) {
  console.error(`build-minimax-plugin: ${problems.length} problem(s)\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  process.exit(1);
}

console.log(`Built ${manifest.name} ${manifest.version}: ${target}`);
console.log(`  ${files} files, ${entries} entries, ${Math.round(totalBytes / 1024)} KiB, bundled server ${version}`);
