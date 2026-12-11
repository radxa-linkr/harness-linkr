// Mini App Node service for the Linkr panel.
//
// The page is the same panel the MCP App hosts show; this service is its host. It never opens a
// device session of its own: every action goes through context.tool to the installed `linkr`
// MCP server, so the agent and the person keep sharing one session. The picture, status and
// clipboard reads are proxied from that server's loopback panel bridge, so the page never holds
// the bridge capability or the settings capability.

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const PANEL_LINE = 'linkr-panel: ';
const TOOLS = new Set(['linkr_panel', 'linkr_panel_input', 'linkr_panel_frame', 'linkr_computer_use']);
const READ_ROUTES = new Set(['status.json', 'live.mjpeg', 'frame.jpg', 'clipboard.json', 'settings.json']);
const WRITE_ROUTES = new Set(['settings', 'logout']);
const SETTINGS_HINT = '设备登录请在浏览器面板或 ~/.linkr/config.json 中配置。';

export async function start(context) {
  const clientRoot = join(context.pluginRoot, 'miniapp', 'client');
  const [html, style, host, app] = await Promise.all(
    ['index.html', 'style.css', 'miniapp-host.js', 'app.js'].map((name) => readFile(join(clientRoot, name), 'utf8')),
  );
  const page = html.replace('/* LINKR_STYLE */', () => style).replace('/* LINKR_SCRIPT */', () => `${host}\n${app}`);

  // The page's own path segment for the proxied bridge reads; the Host credential is the real gate.
  const proxyToken = randomBytes(32).toString('hex');
  // The panel expects a settings capability in _meta; the Mini App has none, so this is a placeholder.
  const placeholderToken = randomBytes(32).toString('hex');
  const toolNames = new Map();
  const inFlight = new Set();
  let bridge = '';

  async function toolName(tool) {
    const cached = toolNames.get(tool);
    if (cached) return cached;
    const { tools } = await context.tool.list();
    const found = tools.find((entry) => entry.kind === 'mcp' && entry.tool === tool && String(entry.server ?? '').includes('linkr'));
    if (!found) throw new Error(`已安装的 Linkr MCP 服务没有提供 ${tool}`);
    toolNames.set(tool, found.name);
    return found.name;
  }

  function json(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function readJson(req, limit) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) return null;
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return undefined;
    }
  }

  async function call(name, args, host) {
    if (name === 'linkr_computer_use' && args.action !== 'capture') throw new Error('this tool is not available to the panel');
    const result = await context.tool.call(await toolName(name), args, { signal: context.signal });
    const payload = {
      content: result.content ?? [],
      structuredContent: result.structuredContent,
      isError: result.isError === true,
    };
    if (name !== 'linkr_panel' || payload.isError) return payload;
    const line = payload.content
      .filter((block) => block.type === 'text')
      .map((block) => String(block.text ?? ''))
      .flatMap((text) => text.split('\n'))
      .find((candidate) => candidate.startsWith(PANEL_LINE));
    if (!line) {
      return { content: [{ type: 'text', text: 'Linkr MCP 服务没有返回面板地址（需要插件里的 LINKR_PANEL_URL=1）。' }], isError: true };
    }
    try {
      const state = JSON.parse(line.slice(PANEL_LINE.length));
      if (typeof state.url === 'string' && state.url.startsWith('http://')) bridge = state.url;
    } catch {
      return { content: [{ type: 'text', text: 'Linkr MCP 服务返回的面板状态无法解析。' }], isError: true };
    }
    return { ...payload, _meta: { linkr: { previewUrl: `http://${host}/${proxyToken}/`, settingsToken: placeholderToken, transport: 'miniapp-proxy' } } };
  }

  async function proxy(file, res) {
    if (bridge === '') { json(res, 409, { error: '面板尚未打开。' }); return; }
    const controller = new AbortController();
    const entry = { controller };
    inFlight.add(entry);
    res.on('close', () => { controller.abort(); inFlight.delete(entry); });
    try {
      const response = await fetch(bridge + file, { cache: 'no-store', signal: controller.signal });
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      if (!response.body) { res.end(); return; }
      Readable.fromWeb(response.body).pipe(res);
    } catch {
      if (!res.headersSent) json(res, 502, { error: '本机 Linkr 面板服务暂不可用。' });
      else res.end();
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://miniapp.local');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(302, { location: '/panel' });
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/panel') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/panel/rpc') {
      const body = await readJson(req, 65536);
      if (body === null) { json(res, 413, { ok: false, error: '面板请求过长。' }); return; }
      if (body === undefined || typeof body !== 'object' || body.method !== 'tools/call') {
        json(res, 400, { ok: false, error: 'unsupported panel request' });
        return;
      }
      const name = typeof body.params?.name === 'string' ? body.params.name : '';
      const args = body.params?.arguments ?? {};
      if (!TOOLS.has(name)) { json(res, 400, { ok: false, error: 'this tool is not available to the panel' }); return; }
      const host = req.headers.host ?? `${context.listen.host}:${context.listen.port}`;
      try {
        json(res, 200, await call(name, args, host));
      } catch (error) {
        // Permission, approval and transport failures reach the page as a tool error, like the MCP hosts do.
        json(res, 200, { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true });
      }
      return;
    }
    const parts = url.pathname.split('/').filter((part) => part !== '');
    if (parts.length === 2 && parts[0] === proxyToken) {
      if (req.method === 'GET' && READ_ROUTES.has(parts[1])) { await proxy(parts[1], res); return; }
      if (req.method === 'POST' && WRITE_ROUTES.has(parts[1])) { json(res, 403, { ok: false, error: SETTINGS_HINT }); return; }
    }
    json(res, 404, { error: 'not_found' });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: 'panel request failed' });
      else res.end();
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  context.logger?.info?.('linkr-panel.listening');

  let disposal;
  const dispose = () => {
    if (disposal) return disposal;
    context.signal.removeEventListener('abort', onAbort);
    for (const entry of inFlight) entry.controller.abort();
    inFlight.clear();
    disposal = new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections?.();
    });
    return disposal;
  };
  const onAbort = () => { void dispose().catch(() => undefined); };
  context.signal.addEventListener('abort', onAbort, { once: true });
  if (context.signal.aborted) await dispose();

  return { dispose };
}
