# Harness verification status

Device names, addresses and serials in these records are redacted (`admin` / `linkr.local` are placeholders).

What has been proven, on which harness, and what is still blocked by the environment rather than by
the code. The device in every check was a Radxa Linkr at `http://linkr.local` (fw 1.6.0) with a
1920×1080 host behind it.

| Harness | Config recognised by the CLI | Tools discovered | Real model run | Detail |
| --- | --- | --- | --- | --- |
| DeepSeek Harness | yes (plugin) | yes | yes | right-column panel + agent tools verified since the first round |
| Codex 0.166.0 | yes (`codex mcp list`) | yes (during the run) | **yes** — `DEVICE=admin`, `FRAME=1920x1080` | [E2E-CODEX.md](E2E-CODEX.md) · [adapter](../codex/README.md) |
| OpenCode 2.2.7 | yes (`opencode --standalone debug config` shows `mcp.servers.linkr`) | yes (`tools/list` observed) | **yes** — `DEVICE=admin`, `FRAME=1920x1080` | [E2E-OPENCODE.md](E2E-OPENCODE.md) · [adapter](../opencode/README.md) |
| MiMoCode 0.1.15 | yes (`mimo mcp list` → connected) | yes (`tools/list` observed) | **blocked** — `Invalid API Key` from this machine's MiMo credentials | below · [adapter](../mimocode/README.md) |
| MiniMax Code (desktop) | yes — the plugin package in `~/.minimax/plugins/linkr/` | yes — the host registered the bundled server with all five tools | **not run** — no model call was made through Linkr here | below · [adapter](../minimaxcode/README.md) |

Protocol-level evidence for the shared server itself: `mcp-linkr/test/mcp-smoke.mjs` (hand-written
MCP client), `scripts/mcp-compliance.mjs` (official SDK client) and the real-device runs above.

## MiMoCode attempt (2026-11-08)

```sh
cd /tmp/mimo-e2e                                   # mimocode.json from scripts/setup.mjs
mimo mcp list                                      # ● ✓ linkr connected opencode:/tmp/mimo-e2e/mimocode.json
mimo run -m xiaomi/mimo-v2.6-flash "Use the linkr MCP tools. Call linkr_status first, …"
# Error: Invalid API Key: Please provide valid API Key
```

`mimo providers list` shows one stored "Xiaomi Token Plan (China)" credential, while
`mimo providers whoami` reports "Not logged in" — the credential on this machine is not usable. The
server side needed no change: the harness connected to it, listed the tools and started the run; it
stopped at the provider. Once `mimo auth login` has been run, the same command is the e2e check (the
adapter README documents it).

## MiniMax Code plugin (2026-12-11)

```sh
node scripts/minimax-plugin-smoke.mjs
# Built linkr 0.1.0: build/linkr (30 files, bundled server 0.3.1)
# minimax plugin smoke: package builds, starts and serves the read-only panel
```

- The package starts from `build/linkr/` alone, `linkr_panel` returns the panel line, the full
  panel page is served over `http://localhost`, a wrong capability gets 403, and the panel's tool
  calls are refused to any client that is not a same-origin browser page. No device is touched.
- The extension passed validation and its three tests in the real extension host, and a preview in
  the desktop app registered the bundled server (five tools) and started the panel bridge on the
  first `linkr_panel` call.
- A read-only `--status` against the real device (fw 1.6.0, H.264) reported the device and a stopped
  session.

The panel is the one Codex and OpenCode show (live picture, connect/disconnect, capture,
human takeover, clipboard, Linkrd guide, activity, device login), plus the DSH panel's double-click
rule. Its tool calls go through the bridge's `/rpc` endpoint, which only answers a browser page of
the panel's own origin.

Not verified: a model run that drives the controlled machine through the plugin, the panel's own
rendering inside the in-app browser tab, and a human takeover that injects input (the takeover
handshake was exercised, no input was sent).

## MiniMax Code Mini App panel (2026-12-11)

The panel also ships as a Mini App (`miniapps/linkr-panel/`), published with the `miniapp` tool and
opened in the right-hand panel:

- `publish` → runtime ready; `open` → the page renders the full panel with no console errors and
  without the settings form (the Mini App has no write capability).
- Connect → the panel shows 实时, the picture streams through the service proxy
  (`H.264 · 1920×1080`), takeover handshake (已接管 → 只观看) and disconnect all worked against the
  real device; no journal was left behind.

The page drives the installed `linkr` MCP server through `context.tool.call()`, so the agent and the
person keep sharing one device session.

## How to finish the blocked rows

- **MiMoCode**: `mimo auth login`, then `mimo run -m <model> "call linkr_status and capture"`.
- **MiniMax Code**: install the plugin with
  `node scripts/setup.mjs --harness minimaxcode --plugin --username <account> --base-url <device>`,
  then ask the agent to call `linkr_status` and capture the controlled host.


## Kill-mid-session recovery (2026-11-19, fake device)

`node scripts/recovery-e2e.mjs` starts a local fake device plus an MCP server, captures once
(switching the fake's codec 0 → 1 and writing `~/.linkr/mcp-session-<origin>.json` with baseline 0),
SIGKILLs the server, then runs `mcp-linkr/index.js --restore-mode`:

```
baseline codec: 0
after capture codec: 1 | journal: 0
after SIGKILL codec: 1 | journal exists: true
restore exit: 0 | stdout: {"recovered":true,"mode":0}
after recovery codec: 0 | journal exists: false
```

The same journal/restore path is used by the DSH plugin (`dsh-linkr/test/recovery.test.mjs` covers
its hooks and the in-process reload case). The suite runs in `node scripts/test-all.mjs`.
