# mcp-channels

Cross-instance messaging for Claude Code, via opt-in named channels backed by a single local broker.

Two Claude Code sessions (different tabs, different worktrees) join the same channel by name and can broadcast text to each other. One session can participate in many channels at once. Channels are isolated — only sessions in the same channel see the same traffic.

## Design at a glance

```
┌────────────────────┐            ┌────────────────────┐
│  Claude (worktree  │            │  Claude (worktree  │
│   "elite-gl")      │            │   "elite-day")     │
│  mcp-channels      │            │  mcp-channels      │
│  plugin            │            │  plugin            │
└────────┬───────────┘            └────────┬───────────┘
         │   unix socket                   │
         │   ~/.claude-channels/           │
         │       broker.sock               │
         └──────────────┬──────────────────┘
                        │
                ┌───────▼────────┐
                │  broker.js     │   in-memory channels,
                │  (singleton)   │   rolling history (last 20),
                │                │   5min empty-channel TTL
                └────────────────┘
```

- **Broker**: one local process at `~/.claude-channels/broker.sock`. Auto-spawned by the first plugin that finds no socket. Pure in-memory state.
- **Plugin**: per-Claude-instance MCP server (stdio). Exposes 6 `channel_*` tools. Connects to the broker; surfaces inbound channel events back into the Claude session via MCP logging notifications.
- **Delivery**: fire-and-forget. Peers offline at send-time do not receive the message. A rolling per-channel history buffer (20 messages) is readable via `channel_history` and replayed on `channel_join`.
- **No whispers in v1**: every send goes to all other subscribers in the channel.
- **No persistence**: broker death wipes channel state. Add SQLite later if needed.

## Install

```bash
cd /Users/preston/code/mcp-channels
npm install
npm run build
```

This produces `dist/plugin.js` (the MCP server) and `dist/broker.js` (the daemon).

## Wire to Claude Code

In each Claude session you want on the bus, register `mcp-channels` as a local MCP server. The simplest path is per-project `.mcp.json`:

```json
{
  "mcpServers": {
    "mcp-channels": {
      "command": "node",
      "args": ["/Users/preston/code/mcp-channels/dist/plugin.js"],
      "env": {
        "MCP_CHANNELS_ALIAS": "elite-gl"
      }
    }
  }
}
```

`MCP_CHANNELS_ALIAS` is the display name this session will use inside channels. Defaults to the worktree basename (`basename($PWD)`).

Repeat per worktree, changing the alias. The first session to start the plugin auto-spawns the broker; subsequent sessions just connect.

## Tool surface

| Tool | Args | Description |
|---|---|---|
| `channel_join` | `channel`, `alias?` | Subscribe; returns roster + recent history. Rejects if alias is already used in the channel. |
| `channel_leave` | `channel` | Unsubscribe. |
| `channel_list` | — | Channels this session is in, with peers. |
| `channel_send` | `channel`, `text` | Broadcast to all other subscribers. |
| `channel_whisper` | `channel`, `to`, `text` | Direct message to one peer in the channel. Only the recipient sees it. Not stored in history. Sender + recipient must both be in the channel. |
| `channel_roster` | `channel` | Who is currently in the channel. |
| `channel_history` | `channel`, `n?` | Recent broadcast messages, up to 20. Whispers are never stored. |
| `channel_set_identity` | `alias` | Set this session's display name for all channels. Use once near session start (e.g., the feature slug this session is working on). Rejects if alias collides with another peer in any channel this session is in. |

## How inbound messages reach Claude

The plugin uses **Claude Code's Channels feature** (`notifications/claude/channel`) — a first-party push primitive that surfaces external events as in-band `<channel source="mcp-channels" ...>` tags in the Claude session conversation. No polling required; messages arrive in the next model turn automatically.

The wire flow:

1. A peer's plugin or the chat CLI calls `channel_send` / `channel_whisper`. The broker fans the frame out to subscribers.
2. The recipient plugin receives a `{type:"event"|"whisper"}` frame on its broker connection.
3. The plugin fires `notifications/claude/channel` with `content` (human-readable line) and `meta` attributes:
   ```
   notifications/claude/channel
     content: "[gl-module] elite-day: build is green"
     meta:    { channel: "gl-module", from: "elite-day", kind: "broadcast", at: "2026-..." }
   ```
4. Claude Code renders it into the session as:
   ```xml
   <channel source="mcp-channels" channel="gl-module" from="elite-day" kind="broadcast" at="2026-...">
     [gl-module] elite-day: build is green
   </channel>
   ```

For whispers the `meta` also carries `to=<recipient-alias>` and `kind="whisper"`.

**Required at session launch**: this push only works if the Claude session was started with `--channels server:mcp-channels`. Without that flag, the notification is silently ignored — agents must fall back to polling via `channel_history`.

Convenient shell alias (zsh) that enables this plus `--dangerously-skip-permissions` and the dev-channels opt-in required for `server:` entries:

```bash
alias yoloc='claude --dangerously-skip-permissions --dangerously-load-development-channels server:mcp-channels'
```

The integration point is the single `pushToClaude` function in `src/plugin.ts`.

## Terminal-side tools

Two binaries are shipped alongside the MCP plugin. Use whichever matches the task:

| Binary | Use when |
|---|---|
| `mcp-channels-chat` | You want a full-screen TUI — alt-screen takeover, message log + input box + live roster, recipient cycling via Shift+Tab, recipient-colored input border. Requires a real TTY. |
| `mcp-channels-tail` | You want a pipe-friendly read-only feed — only messages your alias is contractually entitled to receive. stdout for events, stderr for status, perfect for `tee`/`grep`/`jq` pipelines. |

### `mcp-channels-chat` — full-screen TUI

```bash
node /Users/preston/code/mcp-channels/dist/chat.js <channel>
# or after `npm link`:
mcp-channels-chat <channel>
```

Layout (alt-screen takeover; restores your terminal on exit):

```
──────────────────────────────────────────────────────────────────
 11:32:04     @alice     →     #foo
              ╭──────────────────────────╮
              │  hello, channel          │
              ╰──────────────────────────╯
──────────────────────────────────────────────────────────────────
…message log scrolls auto-pinned to bottom; arrow-keys to scroll up…

╭─ input ───────────────────────────────── → #foo ────────────────╮
│ my draft message                                                │
╰─────────────────────────────────────────────────────────────────╯
 #foo  ·  @alice @bob @charlie  ·  shift+tab to cycle  ·  ctrl+c to exit
```

- The **input border** + the **recipient marker** (e.g. `→ #foo` or `→ @alice`) render in the recipient's stable hash color — same color the alias / channel uses in the message log, so the visual link is instant.
- The **status bar** at the bottom shows the channel, the live roster (updated via broker push, no polling), and key hints.
- Defaults: stealth-watch mode **on** (you receive every broadcast and every whisper in the channel, including whispers between others), history **on**, colors **on**, Nerd Font icons **on**.

Key bindings:

| Key | Effect |
|---|---|
| (printable text) | Append to input. |
| Enter | Send. Broadcast if recipient is `#channel`, whisper if recipient is `@alias`. |
| Backspace | Delete char before cursor. |
| ← → | Move input cursor. |
| Home / Ctrl-A | Cursor to start of input. |
| End / Ctrl-E | Cursor to end of input. |
| Ctrl-U | Clear text before cursor. |
| Ctrl-W | Delete previous word. |
| Shift+Tab | Cycle recipient forward (`#channel` → `@peer1` → `@peer2` → ...). |
| Tab | Cycle recipient backward. |
| Mouse wheel | Scroll the message log (3 lines per notch). |
| ↑ / ↓ | Move input cursor between lines; scrolls the log at the input's top/bottom edge. |
| PageUp / PageDown | Scroll by one screen. |
| Shift+Enter / Alt+Enter / Ctrl-J | Insert a newline in the message (instead of sending). |
| Ctrl-C / Ctrl-D (on empty input) | Leave channel and exit. |

New messages arriving while you're scrolled up reading history do **not** yank
your view to the bottom — the scroll position stays anchored until you scroll
back down. Mouse-wheel capture means native click-drag text selection needs a
modifier held (Option in iTerm2 / Ghostty, Shift in most xterm-likes).

Flags:

- `--alias <name>` — display name in the channel (default `chat-<host>-<pid>`).
- `--no-watch` — join as a normal visible member instead of a stealth watcher.
- `--no-history` — skip the history dump on attach.
- `--no-icons` — disable Nerd Font glyphs (use if your terminal renders them as boxes).
- `--no-color` — disable ANSI colors.

Per-alias colors are deterministic — the same alias renders in the same color across both the chat and the tail.

### `mcp-channels-tail` — read-only feed

Same color/icon conventions as the chat, but no input and no watch mode. Registers as a visible client in the roster.

```bash
node /Users/preston/code/mcp-channels/dist/tail.js gl-day-coord
# or, after `npm link`:
mcp-channels-tail gl-day-coord
```

Flags:

- `--alias <name>` — display name in the roster (default `tail-<host>-<pid>`).
- `--no-history` — skip the recent-history dump on attach; only show live messages.

Status lines (peers list, attach/leave) go to stderr; events go to stdout, so you can pipe stdout to a file or `jq` without losing the live stream:

```bash
mcp-channels-tail gl-day-coord 2>/dev/null | tee channel.log
```

Ctrl-C cleanly leaves the channel before exiting.

## Manual smoke test

Open two terminals.

**Terminal 1** (acts as Claude session "A"):

```bash
npm run dev:plugin
```

Then in another shell, manually `nc -U ~/.claude-channels/broker.sock` and send:

```
{"type":"register","reqId":1,"sessionId":"manual-A","alias":"A","pid":0,"worktree":"/tmp/A"}
{"type":"join","reqId":2,"channel":"test"}
{"type":"send","reqId":3,"channel":"test","text":"hello from A"}
```

**Terminal 2** (peer "B"): in another `nc -U` session:

```
{"type":"register","reqId":1,"sessionId":"manual-B","alias":"B","pid":0,"worktree":"/tmp/B"}
{"type":"join","reqId":2,"channel":"test"}
```

B should receive a pushed `{"type":"event","channel":"test","from":"A",...}` frame when A sends.

Inspect broker logs at `~/.claude-channels/broker.log`.

## File map

```
src/
├── shared.ts     # protocol types + paths/constants
├── broker.ts     # the singleton daemon
└── plugin.ts     # the per-session MCP server
```

## Roadmap (not v1)

- Whispers (targeted send within a channel)
- SQLite-backed persistence (survive broker restart)
- Auth / token gate (today: any process on the box that can read the socket can join any channel)
- Cross-host channels (today: same-machine only)
