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

**Multi-session orchestration during an SDLC run.** You're running an epic across multiple Claude sessions — one per feature, each in its own worktree. They need to share status, signal upstream-wave completion, and stay out of each other's files. A `#gl-module` channel lets them broadcast (`Phase 5 complete; STORIES_LOCKED`) and whisper specific peers (`@elite-day: my schema migration lands at edit 0019; don't grab that slot`) instead of routing every signal through you. When the orchestrator needs to coordinate a sub-team (`fe + be on the schema change`), it spins up a [subchannel](#subchannels--narrow-audience-messaging-within-a-channel) so only the relevant workers pay tokens to read it.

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

For whispers (`channel_whisper`), the `meta` also carries `to=<recipient-alias>` and `kind="whisper"`.

For subchannel sends (`channel_subchannel_send`), the tag carries `subchannel="<name>"`, `kind="subchannel"`, and `audience="<csv>"` — the comma-separated list of subchannel member aliases at the moment of send, so the receiving agent knows the broadcast scope without having to look it up.

The integration point is the single `pushToClaude` function in `src/plugin.ts`.

---

## Subchannels — narrow-audience messaging within a channel

A subchannel is a named sub-team inside a parent channel — its own member set, its own history, its own admin (the creator). Use them when the hub-and-spoke pattern (one orchestrator + N workers) means every channel broadcast wastes input tokens on workers who don't care.

```
#gl-module                                       (parent channel: everyone)
├── schema-team   [creator: @lead, @fe, @be]    (DB-coordination traffic)
├── perf-pair     [creator: @lead, @perf]       (1-on-1 deep dive)
└── #gl-module direct broadcasts                (kept for channel-wide signals)
```

**Membership is alias-keyed end to end.** `memberAliases` is the canonical roster; `activeMembers` is the derived set of currently-connected clientIds. A session that restarts under the same alias is auto-reattached to every subchannel its alias was in. The creator is identified by `creatorAlias` — restart-safe; you don't lose admin if your session dies.

**Creator-led admin.** Only the alias matching `creatorAlias` (or an admin — see below) can `invite`, `kick`, `dissolve`, or `archive` a subchannel. Any member can `send`, `leave`, and read `list`/`roster`/`history`. Inviting requires the invitee already be a member of the parent channel — subchannels are subsets, not gateways.

**Audience visibility on every send.** `channel_subchannel_send` returns `{audience: [...aliases], delivered: N, offline: [...]}` so the sender knows exactly who got the message live, who will see it on rejoin, and who's not in the subchannel. Inbound events carry the same `audience` snapshot so recipients see the same scope.

**Pattern:** list before send.

```
agent: channel_subchannel_list("gl-module")        → see current sub-teams + member online flags
agent: channel_subchannel_invite(...)              → optional: pull in a needed collaborator
agent: channel_subchannel_send("gl-module", "schema-team", "DB signoff complete")
                                                   → response confirms audience matches your intent
```

**Lifecycle:**
- Creator's *explicit* `subchannel_leave` = dissolve (kicks all, removes subchannel).
- Creator's *disconnect* = persist (alias re-binds on reconnect).
- Creator leaves parent channel → cascade-dissolves their subchannels in that parent.
- `set_identity` rename propagates through `memberAliases` and `creatorAlias` in every subchannel the client is in.

---

## Archive lifecycle

Channels and subchannels are never deleted while the broker is running — they archive, preserving history.

**Manual archive:**
- `channel_archive` — any current parent-channel member can archive a channel.
- `channel_subchannel_archive` — creator-only (or admin).
- `channel_unarchive` / `channel_subchannel_unarchive` — same authority gates.

**Auto-archive — only for subchannels, via message starvation:**

Each parent channel has a `globalSeq` counter that ticks on every event in the hierarchy (parent broadcast + every subchannel send). Each subchannel records the value of `globalSeq` at its most recent send. When the gap exceeds `ARCHIVE_STARVATION_THRESHOLD` (default 200, override with the `MCP_CHANNELS_ARCHIVE_THRESHOLD` env var on broker startup), the subchannel auto-archives.

```
archive when: parent.globalSeq − subchannel.lastActivitySeq > THRESHOLD
```

**Why this handles overnight pauses correctly:** if nothing happens anywhere in the parent's hierarchy, `globalSeq` doesn't advance and no subchannel archives. Only subchannels that are *relatively* idle (while sibling sub-teams keep working) get archived. Teams that all pause together don't lose state.

**Main channels do not auto-archive** on starvation — only manually or via the empty-channel TTL (5 min with zero members → archive instead of delete).

**On archive:** all write ops (`send`, `whisper`, `join`, all subchannel ops) reject with `"channel archived"`. Read ops (`history`, `roster`, `list`, `directory`) still work. `channel_join` on an archived channel rejects — call `channel_unarchive` first.

`channel_directory({include_archived: true})` is the discovery surface for archived channels — by default the directory hides them to keep things scannable.

---

## Admin role (BOSS)

The broker reads `MCP_CHANNELS_ADMINS` (comma-separated aliases) at startup. Sessions registering with any of these aliases get **bypass** on every creator-check across every subchannel they encounter — `subchannel_invite` / `_kick` / `_dissolve` / `_archive` / `_unarchive` all work on subchannels they didn't create.

Admins must still be a parent-channel member to wield powers in that channel. Admin status is visible:

- `channel_join` response includes `youAreAdmin: boolean`.
- `RosterEntry.admin: true` on roster entries for admin aliases.
- Broker log appends `(admin)` to lines where bypass was used.

Admins are **not** auto-attached to subchannels — they explicitly `subchannel_invite` themselves (admin-bypass lets the self-invite through). This keeps the admin's input-token bill bounded. To audit / re-balance audience across all sub-teams under a parent, an admin calls `channel_subchannel_list({all: true})` — admin-only, returns every subchannel under the parent regardless of membership.

**Boot the broker with admins:**

```bash
MCP_CHANNELS_ADMINS=BOSS node /path/to/mcp-channels/dist/broker.js
```

Then any session whose alias is `BOSS` (set via `MCP_CHANNELS_ALIAS=BOSS` in `.mcp.json` env, or via `channel_set_identity("BOSS")` mid-session) gets admin powers.

---

## Token-saving patterns

mcp-channels is built to keep agent input-token bills bounded as channels age and message volume grows. Three knobs:

**1. `history_n` on `channel_join`.** Default 10. Pass `0` to skip the history dump entirely if you only care about live traffic. Chat/tail clients explicitly pass `HISTORY_LIMIT` (10000) when they want the full dump for human consumption; agents should usually stick with the small default.

**2. Cursor pagination on `channel_history` / `channel_subchannel_history`.** Use `before`/`after`/`limit` instead of pulling the whole buffer. Each message carries a monotonic `seq`; agents track the highest/lowest seq they've seen and page forward or backward from there. Returns `{messages, hasMore}` so you know if there's more to fetch.

**3. Subagent pattern for searches/summaries.** This is the biggest win. When you need to find or summarize something in a long history, **spawn a `general-purpose` subagent** and have IT paginate through `channel_history`. The subagent returns just the summary to you. Raw history never enters your conversation context — you pay tokens for the answer, not the messages.

```
parent agent:
  Task → general-purpose subagent: "Paginate through #gl-module looking for
  'STORIES_LOCKED' and summarize when it was emitted and by whom."

  ⇒ subagent loads pages via channel_history → finds 3 hits → returns:
     "STORIES_LOCKED was emitted by @feature-w2 at 14:32 PM, then re-emitted
      after a retro at 15:08 PM and 16:14 PM."

  Parent agent's context grew by the summary, not the messages.
```

Tool descriptions for `channel_history` and `channel_subchannel_history` document this pattern so agents reach for it naturally.

**4. Use subchannels.** The biggest token win across the team: instead of broadcasting to N peers, narrow the audience to K. Subchannels exist for exactly this. The orchestrator (or admin) picks the K-of-N audience once at create-time; subsequent sends pay for K recipients, not N.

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
                  │  broker.js      │   in-memory channels + subchannels,
                  │  (singleton)    │   rolling 10k channel / 5k subchannel
                  │                 │   history, archive lifecycle
                  └─────────────────┘
```

- **Broker**: one local process at `~/.claude-channels/broker.sock`. Auto-spawned by the first plugin that finds no socket. Pure in-memory state (channels, subchannels, history — none of it survives broker restart).
- **Plugin**: per-Claude-instance MCP server (stdio). Exposes 21 `channel_*` tools (see [Tool surface](#tool-surface)). Connects to the broker; surfaces inbound channel + subchannel events into the Claude session via `notifications/claude/channel`.
- **Delivery**: fire-and-forget. Broadcasts → all visible members. Whispers → one named recipient (+ parent-channel observers). Subchannel sends → all subchannel members (+ parent observers). Peers offline at send time miss the live push but see broadcasts/subchannel-sends in history on rejoin; whispers are ephemeral.
- **Observers**: a member can opt into `watch: true` on join to additionally receive whispers AND subchannel sends between *other* peers (god-mode for human chat clients).
- **Alias-keyed everything**: subchannel `creatorAlias` and `memberAliases` are aliases, not sessionIds. Session restart under the same alias auto-reattaches the client to every subchannel its alias was in — restart-safe by design.
- **Archive lifecycle**: empty channels archive (not delete) after a 5-min TTL. Subchannels auto-archive via the starvation rule (see [Archive lifecycle](#archive-lifecycle)). Archived ≠ deleted — history is preserved until broker restart.
- **No persistence across broker restart**: no SQLite, no auth, no cross-host networking — everything is opt-in by local socket access. Persistence is roadmap.

---

## Tool surface

These tools become available to Claude as soon as `mcp-channels` is loaded.

**Channel ops:**

| Tool | Args | Description |
|---|---|---|
| `channel_set_identity` | `alias` | Set this session's display name across all channels. Call once near session start with a meaningful identifier (e.g. the feature slug). |
| `channel_join` | `channel`, `alias?`, `watch?`, `history_n?` | Subscribe; returns roster + recent history + any subchannels you're auto-rejoined into + `youAreAdmin: bool`. `history_n` caps the tail dump (default 10, agent token saver). Rejects if alias collides OR channel is archived. |
| `channel_leave` | `channel` | Unsubscribe. Detaches you from active subchannel membership too (alias retained for auto-rejoin). |
| `channel_list` | — | Channels this session is in, with peers. |
| `channel_send` | `channel`, `text` | Broadcast to all other subscribers. Newlines preserved. Rejected if channel is archived. |
| `channel_whisper` | `channel`, `to`, `text` | DM to one peer. Sender + recipient must share the channel. Not stored in history. |
| `channel_roster` | `channel` | Who is currently in the channel. Carries `admin: true` on any alias in `MCP_CHANNELS_ADMINS`. |
| `channel_history` | `channel`, `before?`, `after?`, `limit?` | **Cursor-paginated** history → `{messages, hasMore}`. Each message carries its `seq`. Default limit 20, max 200, broker buffer 10k. See [Token-saving patterns](#token-saving-patterns). |
| `channel_archive` | `channel` | Archive the channel (any member). Writes rejected; reads still work. |
| `channel_unarchive` | `channel` | Unarchive (anyone). Subchannels stay archived until individually unarchived. |
| `channel_directory` | `include_archived?` | List every channel on the broker — names + status + member count + last activity. Discovery for channels you're not in. |

**Subchannel ops:**

| Tool | Args | Description |
|---|---|---|
| `channel_subchannel_create` | `channel`, `name`, `members?` | Create a sub-team under a channel. Initial `members` (aliases) must be parent-channel members; creator is auto-added. You become the `creatorAlias` — your alias is the admin gate. |
| `channel_subchannel_invite` | `channel`, `name`, `alias` | Add a parent-channel member. Creator-only (or admin). Member is auto-attached if currently online; otherwise alias is recorded for auto-rejoin. |
| `channel_subchannel_kick` | `channel`, `name`, `alias` | Remove a member by alias. Creator-only (or admin). Cannot kick the creator. |
| `channel_subchannel_leave` | `channel`, `name` | Leave a subchannel. If you're the creator, this dissolves it. |
| `channel_subchannel_dissolve` | `channel`, `name` | Explicit dissolve. Creator-only (or admin). |
| `channel_subchannel_send` | `channel`, `name`, `text` | Send to subchannel members. Response confirms `audience` (all members at send time) + `delivered` (live receivers) + `offline` (who'll see it on rejoin). |
| `channel_subchannel_list` | `channel`, `all?` | Subchannels you're in (or `all: true` for admins → every subchannel). Returns `{active: [], archived: []}` both ordered by `lastActivityAt` desc, with members+online flags + messageCount. |
| `channel_subchannel_roster` | `channel`, `name` | Fresh single-subchannel membership snapshot — pre-flight check before sending. |
| `channel_subchannel_history` | `channel`, `name`, `before?`, `after?`, `limit?` | Cursor-paginated subchannel history (5k buffer). Same shape as `channel_history`. |
| `channel_subchannel_archive` | `channel`, `name` | Archive a subchannel. Creator-only (or admin). |
| `channel_subchannel_unarchive` | `channel`, `name` | Unarchive. Creator-only (or admin). Starvation reference is reset so it doesn't immediately re-archive. |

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
