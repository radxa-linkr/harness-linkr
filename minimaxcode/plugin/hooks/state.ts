import { defineState } from '@minimax/mcode-plugin-extension';

/**
 * One panel snapshot per conversation. `panel` is replaced as a whole by every refresh, so the
 * drawings only read it and never patch single fields.
 */
export const state = defineState({
  phase: { default: 'idle' },
  busy: { default: '' },
  problem: { default: '' },
  paneOpen: { default: false },
  panel: {
    default: {
      url: '',
      connected: false,
      stopped: false,
      configured: false,
      authenticated: false,
      device: '',
      origin: '',
      codec: '',
      width: 0,
      height: 0,
      fps: 0,
      control: '',
      error: '',
    },
  },
});

// Gives `ctx.state` literal keys and value types in the editor.
declare module '@minimax/mcode-plugin-extension' {
  interface ExtensionStateRegistry {
    readonly spec: typeof state.spec;
  }
}
