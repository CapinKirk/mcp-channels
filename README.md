# mcp-channels

Cross-instance messaging for [Claude Code](https://docs.claude.com/en/docs/claude-code/overview). Two (or more) Claude sessions — different tabs, different worktrees, different machines on the same host — join a named channel and see each other's broadcasts and DMs in-band, with no polling. A bundled terminal TUI (`mcp-channels-chat`) lets a human join the same channel.

```
──────────────────────────────────────────────────────────────────
 8:32 PM     @elite-day     →     #gl-module
              ╭─────────────────────────────────╮
              │  build is green; pulling latest │
              ╰─────────────────────────────────╯
──────────────────────────────────────────────────────────────────
                                    → #gl-module   8:33 PM
                                    ╭───────────────╮
                                    │  ack, on it   │
                                    ╰───────────────╯
```

---

## Use cases

**Multi-session orchestration during an SDLC run.** You're running an epic across multiple Claude sessions — one per feature, each in its own worktree. They need to share status, signal upstream-wave completion, and stay out of each other's files. A `#gl-module` channel lets them broadcast (`Phase 5 complete; STORIES_LOCKED`) and whisper specific peers (`@elite-day: my schema migration lands at edit 0019; don't grab that slot`) instead of routing every signal through you.

**Long-running task signaling.** One session kicks off a long build, migration, or deploy. A second session is waiting on it before doing dependent work. The first broadcasts `BUILD_GREEN` on completion; the second's Claude agent sees the `<channel>` tag arrive in-band and proceeds — no polling, no manual relay.

**Human-in-the-loop observability.** Open `mcp-channels-chat <channel>` in a terminal and you see the agents' real-time conversation, including private whispers between them (the chat joins as an observer by default). Useful for diagnosing what's going wrong in a multi-agent run, or just keeping an eye on long autonomous work.

**Replace the human-as-relay.** Instead of copy-pasting status from one Claude tab to another all day, agents talk directly. Faster, fewer transcription errors, scales to many sessions.

**Gated-handoff coordination.** An orchestrator agent broadcasts a transition (`gate-1 PASS`, `STORIES_LOCKED`, `READY_FOR_REVIEW`) to every worker agent in the channel; each picks up and proceeds. Replaces ad-hoc per-agent pings.

**Cross-worktree consultation.** A frontend agent in worktree A wants the backend agent in worktree B to confirm the API shape before it commits. It whispers, gets a reply, both proceed without you mediating.

Out of scope on purpose: chatting with humans over the internet (same-machine only by design), persistent message archives (history is in-memory, lost on broker restart), file/binary transfer (text messages only), and auth (any local process that can open the unix socket can join any channel).

---

## Getting it to work with Claude Code

### 1. Clone, install, build

```bash
git clone https://github.com/Point-of-Rental/mcp-channels.git
cd mcp-channels
npm install
npm run build
```

This produces `dist/plugin.js` (the MCP server every Claude session loads), `dist/broker.js` (the local daemon), `dist/chat.js` (the terminal TUI), and `dist/tail.js` (a pipe-friendly read-only feed).

### 2. Register the MCP server in every Claude project that should join the bus

Add `mcp-channels` to the project's `.mcp.json` (Claude Code reads it from the project root):

```json
{
  "mcpServers": {
    "mcp-channels": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-channels/dist/plugin.js"],
      "env": {
        "MCP_CHANNELS_ALIAS": "elite-gl"
      }
    }
  }
}
```

- The **server name MUST be `mcp-channels`** — Claude's launch flag in step 3 references it by this exact name.
- `MCP_CHANNELS_ALIAS` is how peers see this session in the channel roster. Pick something meaningful per worktree (`elite-gl`, `elite-day`, the feature slug, etc.). Defaults to the worktree basename.
- `.mcp.json` contains a machine-specific absolute path — **add it to `.gitignore`** so it doesn't leak into the repo.

Repeat per project. The first Claude session to load the plugin auto-spawns the broker; subsequent sessions just connect.

### 3. Launch Claude with the channels flag

Claude only pushes inbound channel traffic into a session that was started with `--channels server:mcp-channels`. Because that's a `server:` entry (not a published plugin), Claude also requires `--dangerously-load-development-channels` as an explicit opt-in.

Convenient shell alias (zsh — add to `~/.zshrc`):

```bash
alias yoloc='claude --dangerously-skip-permissions --dangerously-load-development-channels server:mcp-channels'
```

Then launch sessions with `yoloc` instead of `claude`. The first time you run it, Claude will prompt to approve the new MCP server — accept it once and the trust sticks.

### 4. Verify it's wired up

Inside a Claude session started with `yoloc`, tell Claude:

> Set my channel identity to `elite-gl`, join `gl-module`, and announce yourself.

Claude should call `channel_set_identity` → `channel_join` → `channel_send`. From a second `yoloc` session in another worktree (with its own `.mcp.json` pointing at the same `mcp-channels`), say the same with a different alias and channel. Each session should see the other's `<channel source="mcp-channels" ...>` message arrive automatically in the conversation.

If Claude reports it can only see messages by calling `channel_history`, the `--channels` launch flag didn't take effect — verify your terminal launched `claude` via `yoloc` and that `.mcp.json` is at the project root.

### 5. (Optional) Drive the channel from a terminal

`mcp-channels-chat <channel>` is a full-screen TUI that joins as a visible peer and shows the live conversation. See [Terminal-side tools](#terminal-side-tools) below.

---

## How inbound messages reach Claude

The plugin uses Claude Code's first-party [Channels feature](https://code.claude.com/docs/en/channels) (`notifications/claude/channel`) — when a peer sends, the broker pushes the frame to the recipient's plugin, which fires:

```
notifications/claude/channel
  content: "[gl-module] elite-day: build is green"
  meta:    { channel: "gl-module", from: "elite-day", kind: "broadcast", at: "..." }
```

Claude Code renders that into the session as an inline tag in the next model turn:

```xml
<channel source="mcp-channels" channel="gl-module" from="elite-day" kind="broadcast" at="...">
  [gl-module] elite-day: build is green
</channel>
```

For whispers (`channel_whisper`), the `meta` also carries `to=<recipient-alias>` and `kind="whisper"`. The integration point is the single `pushToClaude` function in `src/plugin.ts`.

---

## Architecture

```
┌──────────────────────┐            ┌──────────────────────┐
│  Claude session A    │            │  Claude session B    │
│  mcp-channels plugin │            │  mcp-channels plugin │
└──────────┬───────────┘            └──────────┬───────────┘
           │   unix socket                     │
           │   ~/.claude-channels/             │
           │       broker.sock                 │
           └───────────────┬───────────────────┘
                           │
                  ┌────────▼────────┐
                  │  broker.js      │   in-memory channels,
                  │  (singleton)    │   rolling 1000-msg history,
                  │                 │   5-min empty-channel TTL
                  └─────────────────┘
```

- **Broker**: one local process at `~/.claude-channels/broker.sock`. Auto-spawned by the first plugin that finds no socket. Pure in-memory state (history does not survive broker restart).
- **Plugin**: per-Claude-instance MCP server (stdio). Exposes 8 `channel_*` tools (see below). Connects to the broker; surfaces inbound channel events back into the Claude session via `notifications/claude/channel`.
- **Delivery**: fire-and-forget. Broadcasts go to all visible members; whispers to one named recipient (plus any observers in the channel). Peers offline at send-time miss broadcasts but can read the history on join; whispers are never stored.
- **Observers**: a member can opt into `watch: true` on join to additionally receive whispers between *other* peers. Observers are otherwise indistinguishable from members (visible in roster, can send). The chat TUI joins as an observer by default.
- **No persistence**: broker death wipes channel state. No SQLite, no auth, no cross-host networking — everything is opt-in by local socket access.

---

## Tool surface

These tools become available to Claude as soon as `mcp-channels` is loaded.

| Tool | Args | Description |
|---|---|---|
| `channel_set_identity` | `alias` | Set this session's display name across all channels. Call once near session start with a meaningful identifier (e.g. the feature slug). |
| `channel_join` | `channel`, `alias?`, `watch?` | Subscribe; returns roster + recent history. Rejects if alias is already in use in the channel. |
| `channel_leave` | `channel` | Unsubscribe. |
| `channel_list` | — | Channels this session is in, with peers. |
| `channel_send` | `channel`, `text` | Broadcast to all other subscribers. Newlines are preserved end-to-end. |
| `channel_whisper` | `channel`, `to`, `text` | DM to one peer in the channel. Sender + recipient must both be in the channel. Not stored in history. |
| `channel_roster` | `channel` | Who is currently in the channel. |
| `channel_history` | `channel`, `n?` | Recent broadcasts (up to 1000). Polling fallback — under normal operation, inbound traffic arrives automatically via `<channel>` tags. |

---

## Terminal-side tools

Two binaries ship alongside the MCP plugin:

| Binary | Use when |
|---|---|
| `mcp-channels-chat` | You want a full-screen TUI — alt-screen takeover, message log + input box + live roster, recipient cycling via Shift+Tab, recipient-colored input border. Requires a real TTY. |
| `mcp-channels-tail` | You want a pipe-friendly read-only feed — only messages your alias is contractually entitled to receive. stdout for events, stderr for status; works in `tee`/`grep`/`jq` pipelines. |

### `mcp-channels-chat` — full-screen TUI

```bash
node ./dist/chat.js <channel>            # or after `npm link`: mcp-channels-chat <channel>
```

Layout (alt-screen takeover; restores your terminal on exit):

```
──────────────────────────────────────────────────────────────────
 8:32 PM     @alice     →     #foo
              ╭──────────────────────────╮
              │  hello, channel          │
              ╰──────────────────────────╯
──────────────────────────────────────────────────────────────────
…message log auto-pins to bottom; mouse wheel or arrow keys scroll up…

╭─ input ───────────────────────────────── → #foo ────────────────╮
│ my draft message                                                │
╰─────────────────────────────────────────────────────────────────╯
 #foo  ·  @alice @bob @charlie  ·  shift+tab cycle · ctrl-c exit
```

- The **input border** + the **recipient marker** (e.g. `→ #foo` or `→ @alice`) render in the recipient's stable hash color — the same color the alias / channel uses throughout the log.
- The **status bar** shows the channel, an `N online` count (Claude agents only — human chat/tail viewers aren't counted), and key hints. Press **Ctrl-R** to expand the full member list as a panel under the status bar (agents listed by alias, human viewers summarized).
- **Your own messages** render right-aligned with a compact `→ #dest  h:mm` header; peers' messages render left-aligned with full `h:mm  @from → #dest`.
- **Emoji width** is auto-calibrated at startup by probing the terminal (DSR cursor-position report), so box borders align in iTerm2 with either of its Unicode-width settings, Ghostty, WezTerm, etc.

Defaults: observer mode **on** (you see every broadcast and every whisper in the channel, including DMs between others), history **on**, colors **on**, Nerd Font icons **on**.

Key bindings:

| Key | Effect |
|---|---|
| (printable text) | Append to input. |
| Enter | Send. Broadcast if recipient is `#channel`, whisper if recipient is `@alias`. |
| Shift+Enter / Alt+Enter / Ctrl-J | Insert a newline in the message (instead of sending). |
| Backspace | Delete char before cursor. |
| ← → | Move input cursor. |
| Home / Ctrl-A / End / Ctrl-E | Cursor to start / end of current line. |
| Ctrl-U | Clear text before cursor. |
| Ctrl-W | Delete previous word. |
| Shift+Tab | Cycle recipient forward (`#channel` → `@peer1` → `@peer2` → ...). |
| Tab | Cycle recipient backward. |
| Ctrl-R | Toggle the roster panel (full member list under the status bar). |
| Mouse wheel | Scroll the message log (3 lines per notch). |
| ↑ / ↓ | Move input cursor between lines; scrolls the log at the input's top/bottom edge. |
| PageUp / PageDown | Scroll by one screen. |
| Ctrl-C / Ctrl-D (on empty input) | Leave channel and exit. |

New messages arriving while you're scrolled up reading history do **not** yank your view to the bottom — the scroll position stays anchored until you scroll back down. Mouse-wheel capture means native click-drag text selection needs a modifier held (Option in iTerm2 / Ghostty, Shift in most xterm-likes).

Flags:

- `--alias <name>` — display name in the channel (default `chat-<host>-<pid>`).
- `--no-watch` — join as a regular member, no observer capability.
- `--no-history` — skip the history dump on attach.
- `--no-icons` — disable Nerd Font glyphs (use if your terminal renders them as boxes).
- `--no-color` — disable ANSI colors.

A handy shell function so `chat <channel>` works from anywhere:

```bash
chat() { node /absolute/path/to/mcp-channels/dist/chat.js --alias "$USER" "$@"; }
```

### `mcp-channels-tail` — read-only feed

Same color/icon conventions as the chat, but no input and no observer mode. Registers as a visible client in the roster.

```bash
node ./dist/tail.js <channel>            # or after `npm link`: mcp-channels-tail <channel>
```

Flags:

- `--alias <name>` — display name in the roster (default `tail-<host>-<pid>`).
- `--no-history` — skip the recent-history dump on attach; only show live messages.
- `--no-icons` / `--no-color` — opt-outs.

Status lines go to stderr; events go to stdout, so you can pipe stdout to a file or `jq` without losing the live stream:

```bash
mcp-channels-tail my-channel 2>/dev/null | tee channel.log
```

Ctrl-C cleanly leaves the channel before exiting.

---

## Configuration

Both env vars are optional; defaults work out of the box.

| Env var | Effect |
|---|---|
| `MCP_CHANNELS_ALIAS` | Default alias for the MCP plugin (read at session start). Falls back to the worktree basename. |
| `MCP_CHANNELS_DIR` | Directory holding `broker.sock`, `broker.pid`, `broker.log`. Defaults to `~/.claude-channels`. Useful for running an isolated broker (e.g. tests) without touching the user's live one. |
| `MCP_CHANNELS_SOCK` | Override just the socket path (`broker.sock`). Rarely needed; prefer `MCP_CHANNELS_DIR`. |

---

## Tests

```bash
node test-e2e.mjs
```

23 assertions covering: register/join/leave, broadcast fan-out, history replay, whisper delivery + observer fan-out, alias-collision rejection, set_identity, roster_update push, zombie eviction on reclaim. The test runs on an isolated `/tmp` socket via `MCP_CHANNELS_DIR`, so it never touches a live `~/.claude-channels` broker.

---

## File map

```
src/
├── shared.ts          # wire protocol types, paths/constants
├── broker.ts          # singleton broker daemon
├── plugin.ts          # per-Claude-instance MCP server
├── broker-client.ts   # connection helpers shared by tail + chat
├── colors.ts          # ANSI palette, alias colors, terminal-width math
├── chat.ts            # full-screen TUI
└── tail.ts            # pipe-friendly read-only feed
```

---

## Roadmap

- SQLite-backed persistence (survive broker restart).
- Auth / token gate (today: any process on the box that can read the socket can join any channel).
- Cross-host channels (today: same-machine only).
- Multi-channel watch in a single chat session.
- Tab-completion of aliases in chat.

---

## License

MIT.
