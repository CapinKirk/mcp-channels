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

When a peer broadcasts, the broker pushes a `{type:"event"}` frame to every other subscriber's plugin. The plugin forwards it into the Claude session as an MCP **logging notification** with `logger: "channel:<name>"` and `data: {channel, from, text, at}`.

When a peer whispers, the broker pushes a `{type:"whisper"}` frame **only to the named recipient**. The plugin forwards it with `logger: "whisper:<channel>"` and `data: {kind: "whisper", channel, from, to, text, at}`.

Claude Code surfaces MCP logging notifications into the session. The integration point is the single `pushToClaude` function at the top of `src/plugin.ts` — if a future Claude Code release exposes a dedicated channel-publish API, swap that one function.

## Watching a channel from a terminal

The plugin lets a Claude session participate in channels, but if you want a human-readable feed you can leave open, use the bundled `mcp-channels-tail` CLI. It registers as a normal client (visible in the roster), prints the history buffer on attach, and streams live events to stdout.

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
