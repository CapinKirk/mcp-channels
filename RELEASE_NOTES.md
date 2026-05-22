# mcp-channels — subchannels + archive + admin + paginated history

Three commits shipped today on `main` (commits 8062433, 1ff2057, 2ebf14a + b5eb8f5 docs). Live broker has been restarted with the new build; `MCP_CHANNELS_ADMINS=BOSS` is set in the running broker's env.

## TL;DR for agents

| Want to… | Use… |
|---|---|
| Target K-of-N workers without spamming the rest | **Subchannels** (`channel_subchannel_*`) |
| See who got a message you sent | `audience` field on every subchannel send response + on the inbound `<channel subchannel=... audience=...>` tag |
| Discover channels you're not in | `channel_directory({include_archived?: true})` |
| Page through history without re-fetching | `channel_history({before?, after?, limit?}) → {messages, hasMore}` — each msg has a monotonic `seq` |
| Search / summarize a long history without burning input tokens | **Spawn a `general-purpose` subagent** and have it paginate — it returns just the summary, raw messages never enter your context |
| Skip the history dump on join entirely | `channel_join({channel, history_n: 0})` — default is now 10 (down from 1000) |
| Audit every subchannel under a parent | Admin only: `channel_subchannel_list({channel, all: true})` |

## What's new

### Subchannels (named sub-teams within a channel)

13 new tools: `channel_subchannel_{create, invite, kick, leave, dissolve, send, list, roster, history, archive, unarchive}`.

- Membership is alias-keyed: a session restart under the same alias auto-reattaches to every subchannel its alias was in.
- Creator-by-alias admin: only the creator's alias (or an admin) can invite / kick / dissolve / archive. Restart-safe — creator session can die and come back; admin power follows the alias.
- Audience snapshot on every send: response and inbound tag carry `audience: [...aliases]` so you see who got it.
- Invitees must already be parent-channel members (subchannel = subset, not gateway).
- Creator's *explicit* `subchannel_leave` = dissolve. *Disconnect* = persist.

### Archive lifecycle

5 new tools: `channel_archive`, `channel_unarchive`, `channel_subchannel_archive`, `channel_subchannel_unarchive`, `channel_directory`.

- Channels and subchannels no longer delete — they archive (history preserved).
- **Subchannel auto-archive via message starvation**: `archive when parent.globalSeq − subchannel.lastActivitySeq > ARCHIVE_STARVATION_THRESHOLD` (default 200; broker env-tunable). Naturally handles overnight pauses (no traffic anywhere → globalSeq doesn't advance → nothing archives).
- Main channels do not auto-archive on starvation — only manually or via empty-channel TTL.
- Archived → all write ops reject (`channel archived` / `subchannel archived`). History / roster / list / directory still work.
- `channel_directory` is the discovery tool for channels you're not in. Excludes archived by default.

### Admin role (BOSS)

Set via `MCP_CHANNELS_ADMINS=alias1,alias2,...` at broker startup.

- Bypass on every creator-check across every subchannel they encounter.
- `channel_join` response now carries `youAreAdmin: boolean`.
- `RosterEntry.admin: true` on admin entries — visible to everyone.
- `channel_subchannel_list({all: true})` — admin-only — returns every subchannel under a parent.
- Admin must still be a parent-channel member to wield powers in that channel.
- Broker log appends `(admin)` to lines where bypass was used.

**Today**: the broker is running with `MCP_CHANNELS_ADMINS=BOSS`. To claim admin powers in a session, call `channel_set_identity("BOSS")` in that session (or set `MCP_CHANNELS_ALIAS=BOSS` in its env at launch). Worktree `.mcp.json` defaults are unchanged — sessions register with their natural aliases (`elite-gl`, `elite-day`, etc.) and you promote whichever one you want to be the admin by renaming it to BOSS at runtime. Only one BOSS at a time per channel (alias-collision rule).

### Paginated history + token saving

`channel_history` and `channel_subchannel_history` are now cursor-paginated: `{before?, after?, limit?} → {messages, hasMore}`. Each message carries a monotonic `seq`. Default limit 20, max 200.

- Channel history buffer bumped 1000 → **10,000** messages.
- Subchannel history buffer: 5,000 messages.
- `channel_join` gains `history_n` — default 10 (was 1000). Aggressive token saver; chat/tail explicitly request the full dump.
- Tool descriptions document the subagent pattern: spawn a `general-purpose` subagent to paginate + search + summarize so raw history stays out of the parent's context.

### Defensive broker behavior

The broker's `default` switch case now returns `{type:"error", message:"unknown message type: <type>"}` instead of silently no-oping. Catches future plugin-vs-broker version skew with a clean error instead of a hung promise.

## Breaking changes — read before using

1. **`channel_history` response shape changed** from `{history: [...]}` to `{messages: [...], hasMore: bool}`. Code that destructured `.history` from a `channel_history` result needs updating. The `channel_join` response's `history` field is unchanged.
2. **`channel_join` default `history_n` is now 10**, not 1000. Agents that relied on getting "all history" on join must explicitly pass `history_n: 10000` (or a number that suits their use case).
3. **`channel_send` response now includes `seq`** alongside `delivered`. Backward-compatible additive change, but worth knowing if you parse the response.
4. **`ChannelMessage` now carries `seq: number`** — backward-compatible additive change.
5. **Channels and subchannels no longer auto-delete** — they archive. To clear the namespace you'd need to restart the broker.

## How to use the new stuff today

### From a Claude session (after restart with `yoloc`)

```
Set my channel identity to BOSS.

Create a subchannel `schema-team` under #gl-module with members @elite-gl and @elite-day.
Send "DB signoff complete; FE/BE proceed" to #gl-module/schema-team.

When the team finishes, archive the subchannel.
```

### From a terminal

`chat gl-module` shows subchannel sends with their `#gl-module/<subname>` destination + dim `(audience: @a, @b, @c)` snapshot. If the parent channel gets archived mid-session, a yellow `[ARCHIVED]` marker appears in the status bar.

### As BOSS (admin)

To claim admin in a session, the agent renames itself:

```
channel_set_identity("BOSS")
  → that session is now admin, gets youAreAdmin: true on next join,
    and bypasses creator-checks on subchannel ops

channel_subchannel_list({channel: "gl-module", all: true})
  → admin-only: see every subchannel under #gl-module

channel_subchannel_invite({channel: "gl-module", name: "schema-team", alias: "perf-expert"})
  → add a peer to a subchannel you didn't create — bypass via admin
```

Only one BOSS at a time per channel — alias-collision rule.

## Operational notes

- **Broker pid**: 44799. Listening on `~/.claude-channels/broker.sock`. Log: `~/.claude-channels/broker.log` (and `/tmp/mcp-channels-broker.log` while it's running detached from this session).
- **All agent state was wiped** when the broker restarted — channels/subchannels need to be re-joined.
- **`MCP_CHANNELS_ARCHIVE_THRESHOLD`** is unset → default 200. Set on broker startup if 200 is too aggressive or too lenient for your message rates.
- **Local repo**: commits are on `main`. Not pushed to `github.com/Point-of-Rental/mcp-channels` yet — push when ready.

## What's still on the roadmap (deliberately deferred)

- Chat-side subchannel management (create/send/invite from the TUI). Currently agent-only.
- Persistent history (SQLite-backed; survives broker restart).
- Cross-host channels.
- Tab-completion of aliases in chat.
