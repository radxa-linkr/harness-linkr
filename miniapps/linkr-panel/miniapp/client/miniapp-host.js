/* Mini App host shim: the Linkr panel page talking to this Mini App's Node service.
 *
 * The panel speaks JSON-RPC to its host over window.parent.postMessage. Inside a Mini App the
 * page is its own parent, so this shim answers those messages: tool calls become POSTs to the
 * Node service's /panel/rpc, which drives the installed Linkr MCP server through the Host.
 */
(() => {
  // The Mini App has no settings capability: the device login stays with the browser panel.
  window.__LINKR_NO_SETTINGS__ = true;
  const rpc = location.pathname.replace(/\/+$/, '') + '/rpc';
  const dark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const reply = (id, result) => window.postMessage({ jsonrpc: '2.0', id, result }, location.origin);
  const fail = (id, message) => window.postMessage({ jsonrpc: '2.0', id, error: { code: -32000, message } }, location.origin);

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const message = event.data;
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return;
    if (message.id === undefined || message.id === null) return; // a notification from the panel
    try {
      if (message.method === 'ui/initialize') {
        reply(message.id, {
          protocolVersion: '2026-01-26',
          hostContext: { theme: dark ? 'dark' : 'light', styles: { variables: {} }, safeAreaInsets: {} },
        });
      } else if (message.method === 'tools/call') {
        const response = await fetch(rpc, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: 'tools/call', params: message.params ?? {} }),
          cache: 'no-store',
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || '面板服务拒绝了请求。');
        reply(message.id, payload);
      } else if (message.method === 'ui/open-link') {
        window.open(String(message.params?.url ?? ''), '_blank', 'noopener');
        reply(message.id, {});
      } else if (message.method === 'ping' || message.method === 'ui/resource-teardown') {
        reply(message.id, {});
      } else {
        fail(message.id, 'unsupported host method ' + message.method);
      }
    } catch (error) {
      fail(message.id, error && error.message ? error.message : String(error));
    }
  });
})();
