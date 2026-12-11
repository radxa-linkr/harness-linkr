#!/usr/bin/env node
/**
 * Doctor: one read-only command that says why Linkr is not working.
 *
 *   node scripts/doctor.mjs            checks this machine and the device
 *   node scripts/doctor.mjs --no-device  skip the network/device checks
 *   node scripts/doctor.mjs --json       machine-readable report
 *   node scripts/doctor.mjs --fix        apply the safe fixes (chmod the password
 *                                        file, heal a stale restore journal)
 *
 * Read-only by default: no config writes, no session, no device setting. The
 * only things --fix changes are the two above; everything else is still printed
 * as the command a person should run.
 */

import { spawn } from 'node:child_process';
import { access, chmod, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readJournals, recoverStaleSession } from '../mcp-linkr/device-mode.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = join(ROOT, 'mcp-linkr', 'index.js');
const ARGS = process.argv.slice(2);
const JSON_OUT = ARGS.includes('--json');
const NO_DEVICE = ARGS.includes('--no-device');
const FIX = ARGS.includes('--fix');

const stateDir = process.env.LINKR_STATE_DIR || join(homedir(), '.linkr');
const passwordFile = process.env.LINKR_PASSWORD_FILE || join(stateDir, 'password');
const usernameFile = join(stateDir, 'username');
const baseUrl = process.env.LINKR_BASE_URL || 'http://linkr.local';

const report = [];

function add(level, name, detail = '', fix = '') {
  report.push({ level, name, detail, fix });
  if (!JSON_OUT) {
    const tail = [detail, fix ? `fix: ${fix}` : ''].filter(Boolean).join('  ');
    console.log(`${level.toUpperCase().padEnd(4)}  ${name}${tail ? `  ${tail}` : ''}`);
  }
}

function run(command, args, options = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => (stderr += chunk.toString('utf8')));
    child.on('error', () => resolveRun({ ok: false, stdout, stderr: `${stderr}${command} not found` }));
    child.on('exit', (code) => resolveRun({ ok: code === 0, code: code ?? 0, stdout, stderr }));
  });
}

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function hasCommand(name) {
  const result = await run('/bin/sh', ['-c', `command -v ${name} >/dev/null 2>&1`]);
  return result.ok;
}

function clean(text) {
  return String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '').trim();
}

/* ---------------- checks ---------------- */

async function checkRuntime() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22) add('PASS', 'node', `v${process.versions.node}`);
  else add('FAIL', 'node', `v${process.versions.node} is too old; the MCP server needs >=22`, 'install Node 22+');

  const ffmpeg = await run('ffmpeg', ['-version']);
  if (ffmpeg.ok) {
    const first = clean(ffmpeg.stdout).split('\n')[0];
    add('PASS', 'ffmpeg', first.slice(0, 60));
  } else {
    add('WARN', 'ffmpeg', 'not found - H.264 decoding needs it; MJPEG still works', 'brew install ffmpeg, or set LINKR_FFMPEG_PATH');
  }

  const serverPresent = await exists(SERVER);
  if (serverPresent) add('PASS', 'mcp-linkr server', SERVER);
  else add('FAIL', 'mcp-linkr server', 'missing', 'run from the harness-linkr repository');
}

async function checkCredentials() {
  if (await exists(passwordFile)) {
    const info = await stat(passwordFile);
    const mode = info.mode & 0o777;
    if ((mode & 0o077) === 0) {
      add('PASS', 'device password file', `${passwordFile} (mode ${mode.toString(8)})`);
    } else if (FIX) {
      try {
        await chmod(passwordFile, 0o600);
        add('PASS', 'device password file', `${passwordFile} (fixed mode ${mode.toString(8)} -> 600)`);
      } catch (error) {
        add('WARN', 'device password file', `${passwordFile} is readable by others and could not be fixed: ${error.message}`, `chmod 600 ${passwordFile}`);
      }
    } else {
      add('WARN', 'device password file', `${passwordFile} is readable by others (mode ${mode.toString(8)})`, `chmod 600 ${passwordFile} (or rerun with --fix)`);
    }
  } else {
    add('WARN', 'device password file', `${passwordFile} is missing`, 'node scripts/setup.mjs --harness codex --username <account> --password-file <file> (or export LINKR_PASSWORD once)');
  }

  if (await exists(usernameFile)) {
    const username = (await readFile(usernameFile, 'utf8')).trim();
    add('PASS', 'device account', username);
  } else {
    add('WARN', 'device account', 'no saved account name', 'the setup script saves it, or pass --username');
  }
}

async function checkJournal() {
  const journals = await readJournals();
  if (journals.length === 0) {
    add('PASS', 'restore journal', 'clean');
    return;
  }
  for (const journal of journals) await checkJournalEntry(journal);
}

async function checkJournalEntry(journal) {
  const alive = Number.isInteger(journal.pid) ? isAlive(journal.pid) : false;
  if (alive) {
    add('WARN', 'restore journal', `owned by a live process (pid ${journal.pid})`, 'nothing to do; it clears when that process exits cleanly');
    return;
  }
  if (!FIX) {
    add('WARN', 'restore journal', `left behind by pid ${journal.pid}; the device may still be in mode ${journal.mode ?? '?'}`, `node ${join('mcp-linkr', 'index.js')} --restore-mode (or rerun with --fix)`);
    return;
  }
  const healed = await healJournal(journal);
  if (healed.ok) add('PASS', 'restore journal', `healed a journal left by pid ${journal.pid}; device back to mode ${healed.mode}`);
  else add('WARN', 'restore journal', `left behind by pid ${journal.pid}; could not heal: ${healed.reason}`, `node ${join('mcp-linkr', 'index.js')} --restore-mode once the device is reachable`);
}

/** Restore the device mode from the journal using the saved credentials. */
async function healJournal(journal) {
  if (NO_DEVICE) return { ok: false, reason: 'device checks are off (--no-device)' };
  if (!(await exists(passwordFile))) return { ok: false, reason: 'no password file' };
  const password = (await readFile(passwordFile, 'utf8')).replace(/\r?\n$/, '');
  const username = (await exists(usernameFile)) ? (await readFile(usernameFile, 'utf8')).trim() : process.env.LINKR_USERNAME ?? '';
  if (username === '') return { ok: false, reason: 'no device account name' };
  try {
    const result = await recoverStaleSession(
      { baseUrl: baseUrl || journal.origin, username, password },
      () => {},
    );
    return result.recovered ? { ok: true, mode: result.mode } : { ok: false, reason: result.reason };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

async function checkDevice() {
  if (NO_DEVICE) {
    add('SKIP', 'device', 'skipped (--no-device)');
    return;
  }
  if (!(await exists(passwordFile))) {
    add('SKIP', 'device', 'no password file, cannot log in');
    return;
  }
  const env = {
    LINKR_BASE_URL: baseUrl,
    LINKR_PASSWORD_FILE: passwordFile,
    LINKR_STATE_DIR: stateDir,
  };
  if (process.env.LINKR_USERNAME) env.LINKR_USERNAME = process.env.LINKR_USERNAME;
  const result = await run(process.execPath, [SERVER, '--status'], { env });
  const text = clean(result.stdout);
  if (result.ok) {
    const deviceLine = text.split('\n').find((line) => line.startsWith('  device:')) ?? '';
    add('PASS', 'device', deviceLine.trim() || text.split('\n')[0] || baseUrl);
  } else {
    const problem = text.split('\n').find((line) => line.startsWith('problem:')) ?? text.split('\n')[0] ?? `${baseUrl} unreachable`;
    add('FAIL', 'device', `cannot read ${baseUrl}: ${problem.replace(/^problem:\s*/, '').slice(0, 160)}`, 'check LINKR_BASE_URL and the password file');
  }
}

async function checkHarnesses() {
  // Codex
  if (await hasCommand('codex')) {
    const list = await run('codex', ['mcp', 'list']);
    const text = clean(`${list.stdout}\n${list.stderr}`);
    if (/^linkr\s/m.test(text)) add('PASS', 'codex', 'linkr MCP server configured');
    else add('WARN', 'codex', 'installed but no linkr MCP entry', 'node scripts/setup.mjs --harness codex --username <account> --password-file <file>');
  } else {
    add('SKIP', 'codex', 'not installed');
  }

  // OpenCode 2.x no longer reports project config in `mcp list`, so read the
  // config it loads: project opencode.json/.jsonc, then the global one.
  {
    const candidates = [
      join(process.cwd(), 'opencode.json'),
      join(process.cwd(), 'opencode.jsonc'),
      join(homedir(), '.config', 'opencode', 'opencode.json'),
      join(homedir(), '.config', 'opencode', 'opencode.jsonc'),
    ];
    const hasLinkr = async (file) => {
      const text = await readFile(file, 'utf8');
      try {
        const config = JSON.parse(text);
        return Boolean(config?.mcp?.servers?.linkr ?? config?.mcp?.linkr);
      } catch {
        // JSONC: a text check is enough to say the entry is there.
        return /"linkr"\s*:/.test(text);
      }
    };
    if (await hasCommand('opencode')) {
      const version = clean((await run('opencode', ['--version'])).stdout ?? '');
      let found = '';
      for (const file of candidates) {
        if (!(await exists(file))) continue;
        try {
          if (await hasLinkr(file)) {
            found = file;
            break;
          }
        } catch {
          // unreadable config: keep looking
        }
      }
      if (found !== '') add('PASS', 'opencode', `linkr MCP server configured in ${found}${version ? ` (${version.trim()})` : ''}`);
      else add('WARN', 'opencode', 'installed but no linkr MCP entry', 'node scripts/setup.mjs --harness opencode --username <account> --project .');
    } else {
      let found = '';
      for (const file of candidates) if (await exists(file)) found = file;
      if (found !== '') add('WARN', 'opencode', `config found (${found}) but opencode is not on PATH`);
      else add('SKIP', 'opencode', 'not installed');
    }
  }

  // MiMoCode: project config plus `mcp list`.
  if (!(await hasCommand('mimo'))) {
    if (await exists(join(process.cwd(), 'mimocode.json'))) add('WARN', 'mimocode', 'installed config found (mimocode.json) but mimo is not on PATH');
    else add('SKIP', 'mimocode', 'not installed');
  } else {
    const list = await run('mimo', ['mcp', 'list'], { cwd: process.cwd() });
    const text = clean(`${list.stdout}\n${list.stderr}`);
    if (/\blinkr\b/.test(text) && /connected/i.test(text)) add('PASS', 'mimocode', 'linkr MCP server configured and connected');
    else if (/\blinkr\b/.test(text)) add('WARN', 'mimocode', 'linkr configured but not connected', 'check the device and run mimo mcp list again');
    else add('WARN', 'mimocode', 'installed but no linkr MCP entry', 'node scripts/setup.mjs --harness mimocode --username <account> --project .');
  }

  // MiniMaxCode: no `mcp list` command (0.7.x); only its files can be checked.
  {
    const dataDir = process.env.MINIMAX_DATA_DIR || join(homedir(), '.minimax');
    const userFile = join(dataDir, 'mcp.json');
    const projectFile = join(process.cwd(), '.mcp.json');
    const pluginDir = join(dataDir, 'plugins', 'linkr');
    const installed = (await exists(join(pluginDir, '.minimax-plugin', 'plugin.json')))
      && (await exists(join(pluginDir, 'server', 'mcp-linkr', 'index.js')));
    if (installed) {
      add('PASS', 'minimaxcode', `plugin package ${pluginDir}`);
      // The bundled server takes no environment: it reads the device login from this file.
      const deviceConfig = join(homedir(), '.linkr', 'config.json');
      if (!(await exists(deviceConfig))) {
        add('WARN', 'minimaxcode', `plugin installed but ${deviceConfig} is missing`,
          'node scripts/setup.mjs --harness minimaxcode --plugin --username <account> --base-url <device>');
      }
    } else if (await exists(userFile)) add('PASS', 'minimaxcode', `user config ${userFile}`);
    else if (await exists(projectFile)) add('PASS', 'minimaxcode', `project config ${projectFile}`);
    else add('WARN', 'minimaxcode', 'no plugin package and no mcp.json found', 'node scripts/setup.mjs --harness minimaxcode --plugin --username <account>');
  }
}

/* ---------------- main ---------------- */

async function main() {
  add('PASS', 'harness-linkr repository', ROOT);
  await checkRuntime();
  await checkCredentials();
  await checkJournal();
  await checkDevice();
  await checkHarnesses();

  const counts = report.reduce((acc, entry) => ({ ...acc, [entry.level]: (acc[entry.level] ?? 0) + 1 }), {});
  if (JSON_OUT) {
    console.log(JSON.stringify({ ok: !counts.FAIL, counts, report }, null, 2));
  } else {
    console.log(`\n${counts.PASS ?? 0} pass, ${counts.WARN ?? 0} warn, ${counts.FAIL ?? 0} fail, ${counts.SKIP ?? 0} skipped`);
    const fixes = report.filter((entry) => entry.fix);
    if (fixes.length > 0) {
      console.log('\nNext steps:');
      for (const entry of fixes) console.log(`  - ${entry.name}: ${entry.fix}`);
    }
  }
  process.exit(counts.FAIL ? 1 : 0);
}

main().catch((error) => {
  console.error(`doctor failed: ${error.message}`);
  process.exit(1);
});
