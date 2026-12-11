import type { McpResult, Register } from '@minimax/mcode-plugin-extension';
import { Box, Button, Link, Spinner, Tag, Text } from '@minimax/mcode-plugin-extension/ui';

export { state } from './state';

/** The bundled server appends this line to every `linkr_panel` result when the package sets LINKR_PANEL_URL. */
const PANEL_LINE = 'linkr-panel: ';

type Panel = {
  url: string;
  connected: boolean;
  stopped: boolean;
  configured: boolean;
  authenticated: boolean;
  device: string;
  origin: string;
  codec: string;
  width: number;
  height: number;
  fps: number;
  control: string;
  error: string;
};

function textOf(result: McpResult): string {
  return result.content
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter((text) => text !== '')
    .join('\n');
}

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message === '' ? 'Linkr 调用失败' : message;
}

/** The one machine-readable line of a `linkr_panel` result, or null when the server sent none. */
function panelOf(result: McpResult): Panel | null {
  const line = textOf(result)
    .split('\n')
    .find((candidate) => candidate.startsWith(PANEL_LINE));
  if (line === undefined) return null;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(line.slice(PANEL_LINE.length)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const text = (key: string): string => (typeof value[key] === 'string' ? (value[key] as string) : '');
  const count = (key: string): number =>
    typeof value[key] === 'number' && Number.isFinite(value[key]) ? (value[key] as number) : 0;
  return {
    url: text('url'),
    connected: value.connected === true,
    stopped: value.stopped === true,
    configured: value.configured === true,
    authenticated: value.authenticated === true,
    device: text('device'),
    origin: text('origin'),
    codec: text('codec'),
    width: count('width'),
    height: count('height'),
    fps: count('fps'),
    control: text('control'),
    error: text('error'),
  };
}

function sessionLabel(panel: Panel): string {
  if (panel.connected) return '实时';
  if (panel.stopped) return '已断开';
  return '未连接';
}

function frameLabel(panel: Panel): string {
  if (!panel.connected || panel.width <= 0 || panel.height <= 0) return '尚无画面';
  return `${panel.codec === 'h264' ? 'H.264' : 'MJPEG'} · ${panel.width}×${panel.height} · ${panel.fps} fps`;
}

export const register: Register = (on) => {
  on('session.start', async (ctx) => {
    try {
      await ctx.command.register({ name: 'linkr', description: '打开 Linkr 被控机面板' });
    } catch (error) {
      // A built-in, a skill or another plugin may hold the name; the band button still opens the pane.
      console.warn(String(error));
    }
    // The panel is a tab of the side panel from the start; it never steals the focus.
    await ctx.ui.open({ id: 'linkr', title: 'Linkr' });
    await ctx.state.set('paneOpen', true);
    await ctx.state.set('phase', 'loading');
    try {
      const result = await ctx.mcp.call('linkr/linkr', 'linkr_panel', { action: 'open' });
      if (result.isError) throw new Error(textOf(result));
      const panel = panelOf(result);
      if (panel === null) throw new Error('Linkr 服务没有返回面板状态');
      await ctx.state.set('panel', panel);
      await ctx.state.set('problem', panel.error);
      await ctx.state.set('phase', 'ready');
    } catch (error) {
      await ctx.state.set('problem', reasonOf(error));
      await ctx.state.set('phase', 'error');
    }
  });

  // The agent's own Linkr calls change the session behind the panel's back; refresh while it is open.
  on('turn.complete', async (ctx) => {
    if (ctx.state.get('paneOpen') !== true) return;
    try {
      const result = await ctx.mcp.call('linkr/linkr', 'linkr_panel', { action: 'open' });
      if (result.isError) throw new Error(textOf(result));
      const panel = panelOf(result);
      if (panel === null) return;
      await ctx.state.set('panel', panel);
      await ctx.state.set('problem', panel.error);
      await ctx.state.set('phase', 'ready');
    } catch (error) {
      await ctx.state.set('problem', reasonOf(error));
      await ctx.state.set('phase', 'error');
    }
  });

  on('ui.close', { id: 'linkr' }, async (ctx) => {
    await ctx.state.set('paneOpen', false);
  });

  on('command.run', { command: 'linkr' }, async (ctx) => {
    await ctx.ui.open({ id: 'linkr', title: 'Linkr', focus: true });
    await ctx.state.set('paneOpen', true);
    return { text: '已打开 Linkr 面板' };
  });

  // No band row above the message box: the Mini App entry and this pane tab are the way in.
  on('ui.render', { site: 'pane', id: 'linkr' }, async (ctx, e, next) => {
    const phase = ctx.state.get('phase');
    const busy = ctx.state.get('busy');
    const problem = ctx.state.get('problem');
    const panel = ctx.state.get('panel');

    const start = async () => {
      await ctx.state.set('busy', 'start');
      try {
        const result = await ctx.mcp.call('linkr/linkr', 'linkr_panel', { action: 'start' });
        if (result.isError) throw new Error(textOf(result));
        const updated = panelOf(result);
        if (updated === null) throw new Error('Linkr 服务没有返回面板状态');
        await ctx.state.set('panel', updated);
        await ctx.state.set('problem', updated.error);
        await ctx.state.set('phase', 'ready');
        await ctx.ui.toast('已连接被控机', { tone: 'success' });
      } catch (error) {
        await ctx.state.set('problem', reasonOf(error));
        await ctx.state.set('phase', 'error');
        await ctx.ui.toast(reasonOf(error), { tone: 'danger' });
      }
      await ctx.state.set('busy', '');
    };

    const stop = async () => {
      await ctx.state.set('busy', 'stop');
      try {
        const result = await ctx.mcp.call('linkr/linkr', 'linkr_panel', { action: 'stop' });
        if (result.isError) throw new Error(textOf(result));
        const updated = panelOf(result);
        if (updated === null) throw new Error('Linkr 服务没有返回面板状态');
        await ctx.state.set('panel', updated);
        await ctx.state.set('problem', updated.error);
        await ctx.state.set('phase', 'ready');
        await ctx.ui.toast('已断开，设备视频模式已恢复', { tone: 'success' });
      } catch (error) {
        await ctx.state.set('problem', reasonOf(error));
        await ctx.state.set('phase', 'error');
        await ctx.ui.toast(reasonOf(error), { tone: 'danger' });
      }
      await ctx.state.set('busy', '');
    };

    const refresh = async () => {
      await ctx.state.set('busy', 'refresh');
      try {
        const result = await ctx.mcp.call('linkr/linkr', 'linkr_panel', { action: 'open' });
        if (result.isError) throw new Error(textOf(result));
        const updated = panelOf(result);
        if (updated === null) throw new Error('Linkr 服务没有返回面板状态');
        await ctx.state.set('panel', updated);
        await ctx.state.set('problem', updated.error);
        await ctx.state.set('phase', 'ready');
        await ctx.ui.toast('已刷新 Linkr 状态', { tone: 'success' });
      } catch (error) {
        await ctx.state.set('problem', reasonOf(error));
        await ctx.state.set('phase', 'error');
        await ctx.ui.toast(reasonOf(error), { tone: 'danger' });
      }
      await ctx.state.set('busy', '');
    };

    const row = (key: string, label: string, value: string) =>
      Box({
        key,
        direction: 'row',
        align: 'center',
        justify: 'between',
        padding: '2',
        radius: 'sm',
        hover: { background: 'secondary' },
        children: [
          Text({ size: 'sm', tone: 'secondary', children: label }),
          Text({ size: 'sm', tabular: true, children: value }),
        ],
      });

    let status;
    if (phase === 'loading') {
      status = Spinner({ label: '正在读取 Linkr 状态…' });
    } else if (phase === 'error') {
      status = [
        Tag({ label: '读取失败', tone: 'danger' }),
        Text({ size: 'base', children: problem === '' ? 'Linkr 调用失败' : problem }),
        Button({ key: 'retry', label: '重试', icon: 'refresh', onPress: refresh }),
      ];
    } else if (phase === 'idle') {
      status = [
        Text({ size: 'base', tone: 'secondary', children: '还没有读取 Linkr 状态。' }),
        Button({ key: 'read', label: '读取状态', icon: 'refresh', onPress: refresh }),
      ];
    } else {
      status = [
        row('device', '设备', panel.device === '' ? '未读取' : panel.device),
        row('session', '会话', sessionLabel(panel)),
        row('frame', '画面', frameLabel(panel)),
        row('control', '接管', panel.control === '' ? '无' : '有人接管中'),
      ];
    }

    return Box({
      direction: 'column',
      gap: '4',
      children: [
        Text({ size: 'lg', weight: 'semibold', children: 'Linkr 被控机' }),
        Text({ size: 'sm', tone: 'secondary', children: '通过 Linkr KVM 设备查看并操作另一台真实电脑。' }),
        Box({
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children: [Text({ size: 'sm', weight: 'medium', children: '状态' }), status],
        }),
        Box({
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children: [
            Text({ size: 'sm', weight: 'medium', children: '操作' }),
            busy === ''
              ? null
              : Spinner({ label: busy === 'start' ? '正在连接…' : busy === 'stop' ? '正在断开…' : '正在刷新…' }),
            Button({
              key: 'start',
              label: '连接',
              icon: 'play',
              tone: 'primary',
              disabled: busy !== '' || panel.connected,
              onPress: start,
            }),
            Button({
              key: 'stop',
              label: '断开',
              icon: 'stop',
              disabled: busy !== '' || !panel.connected,
              onPress: stop,
            }),
            Button({
              key: 'refresh',
              label: '刷新',
              icon: 'refresh',
              variant: 'plain',
              disabled: busy !== '',
              onPress: refresh,
            }),
          ],
        }),
        Box({
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children: [
            Text({ size: 'sm', weight: 'medium', children: '实时画面' }),
            panel.url === ''
              ? Text({ size: 'sm', tone: 'tertiary', children: '读取状态后这里会出现实时画面的链接。' })
              : Link({ href: panel.url, children: '在内置浏览器打开 Linkr 面板' }),
            Text({
              size: 'sm',
              tone: 'secondary',
              children: '面板在右侧浏览器标签里打开：实时画面、连接与断开、人工接管、截图和设备登录都在里面。',
            }),
          ],
        }),
        await next(),
      ],
    });
  });
};
