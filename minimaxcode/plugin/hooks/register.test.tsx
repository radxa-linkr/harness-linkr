import { expect, find, mount, press, test } from '@minimax/mcode-plugin-extension/testing';

import { register } from './register';

function panel(overrides: Record<string, unknown> = {}) {
  return {
    url: 'http://localhost:51234/0123456789abcdef/',
    connected: false,
    stopped: false,
    configured: true,
    authenticated: true,
    device: 'Linkr',
    origin: 'http://linkr.local',
    codec: 'h264',
    width: 0,
    height: 0,
    fps: 0,
    control: '',
    error: '',
    ...overrides,
  };
}

function reply(value: Record<string, unknown>) {
  return {
    content: [
      { type: 'text', text: 'Linkr screen panel ready.' },
      { type: 'text', text: `linkr-panel: ${JSON.stringify(value)}` },
    ],
  };
}

test('the pane opens at session start and links the browser panel', async () => {
  const site = await mount({ register, site: 'pane', id: 'linkr', mcp: async () => reply(panel()) });

  expect(site.effects.some((effect) => effect.type === 'ui.open' && effect.id === 'linkr')).toBe(true);
  expect(site.state().paneOpen).toBe(true);
  expect(find(site, { text: 'Linkr 被控机' })).toBeDefined();
  expect(find(site, { text: '未连接' })).toBeDefined();
  expect(find(site, { type: 'Link' })).toBeDefined();
});

test('the pane connects the session and reports the frame size', async () => {
  const site = await mount({
    register,
    site: 'pane',
    id: 'linkr',
    mcp: async (server, tool, args) =>
      args && (args as Record<string, unknown>).action === 'start'
        ? reply(panel({ connected: true, width: 1920, height: 1080, fps: 20 }))
        : reply(panel()),
  });

  expect(find(site, { text: 'Linkr 被控机' })).toBeDefined();
  expect(find(site, { text: '未连接' })).toBeDefined();

  await press(site, { label: '连接' });

  expect(find(site, { text: '实时' })).toBeDefined();
  expect(find(site, { text: 'H.264 · 1920×1080 · 20 fps' })).toBeDefined();
  expect(site.effects.some((effect) => effect.type === 'ui.toast')).toBe(true);
});

test('a failed call shows the reason and keeps a retry', async () => {
  const site = await mount({
    register,
    site: 'pane',
    id: 'linkr',
    mcp: async () => ({ content: [{ type: 'text', text: 'device unreachable' }], isError: true }),
  });

  expect(find(site, { label: '读取失败' })).toBeDefined();
  expect(find(site, { text: 'device unreachable' })).toBeDefined();

  await press(site, { label: '重试' });

  expect(site.effects.some((effect) => effect.type === 'ui.toast')).toBe(true);
  expect(find(site, { text: 'device unreachable' })).toBeDefined();
});
