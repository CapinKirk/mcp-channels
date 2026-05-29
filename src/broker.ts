#!/usr/bin/env node
// Singleton local broker. Auto-spawned by the first plugin that finds no
// broker.sock to connect to. Pure in-memory state — broker death wipes channels.

import { createServer, Socket } from "node:net";
import { mkdirSync, existsSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  BROKER_SOCK,
  BROKER_PID,
  BROKER_LOG,
  HISTORY_LIMIT,
  SUBCHANNEL_HISTORY_LIMIT,
  DEFAULT_JOIN_HISTORY_N,
  EMPTY_CHANNEL_TTL_MS,
  CLIENT_GRACE_MS,
  type BrokerMsg,
  type ChannelMessage,
  type ClientMsg,
  type RosterEntry,
  type SubchannelJoinInfo,
  type SubchannelListEntry,
  type SubchannelMemberInfo,
} from "./shared.js";

// Admin aliases — declared by the broker operator via MCP_CHANNELS_ADMINS env
// (comma-separated). Sessions registering with any of these aliases get
// bypass on every creator-check on subchannel ops in any parent channel they
// join. Empty if env unset → no admins, pure creator-led model.
const BROKER_ADMINS = new Set(
  (process.env.MCP_CHANNELS_ADMINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
function isAdmin(alias: string): boolean {
  return BROKER_ADMINS.has(alias);
}

// Default subchannel history dump when the joiner is auto-reattached by alias.
// Aggressive token saving; agents call subchannel_history for more.
const DEFAULT_SUBCHANNEL_REJOIN_HISTORY_N = 5;

// Subchannel auto-archive trigger: when the parent channel's globalSeq has
// advanced this far past a subchannel's lastActivitySeq (a "starvation" rule
// over the parent's hierarchy-wide message volume), the broker auto-archives
// it. This naturally skips overnight pauses (no messages anywhere → globalSeq
// doesn't advance → no archives), and naturally archives subchannels whose
// teams have finished while others continue. Tunable via env.
const ARCHIVE_STARVATION_THRESHOLD = Math.max(
  1,
  parseInt(process.env.MCP_CHANNELS_ARCHIVE_THRESHOLD || "", 10) || 200,
);

// Max messages returned in a single channel_history request. Pagination is
// the agent's tool for going further.
const HISTORY_PAGE_MAX = 200;
const HISTORY_PAGE_DEFAULT = 20;

interface Client {
  id: string;
  socket: Socket;
  sessionId: string;
  alias: string;
  worktree: string;
  pid: number;
  channels: Set<string>;
  registered: boolean;
  // Set true the instant the socket closes, before the grace-period cleanup
  // timer fires. A `closing` client is a zombie holding its alias/membership
  // until cleanup; alias-collision checks evict it on demand so a returning
  // client (e.g. the same person reopening their chat terminal) can reclaim
  // the alias without waiting out the grace window.
  closing: boolean;
}

interface Channel {
  name: string;
  members: Set<string>;
  // Archive lifecycle. When archived, every mutating op (send, whisper, join,
  // subchannel_*) rejects with "channel archived". Reads (history, roster,
  // list, directory) still work. Anyone can unarchive.
  archived: boolean;
  archivedAt?: number;
  // Updated on every send / subchannel_send / membership change. Used by
  // channel_directory ordering.
  lastActivityAt: number;
  // Subset of `members` that opted into "observer" mode (`watch: true` on
  // join). Observers receive whispers between OTHER members in addition to
  // whispers addressed to themselves. They are otherwise indistinguishable
  // from regular members: visible in roster, subject to alias-collision
  // checks, can send broadcasts and whispers. This unifies the prior
  // stealth-watcher concept into a member capability so the chat CLI can
  // both observe everything and participate.
  observers: Set<string>;
  history: ChannelMessage[];
  // Monotonic counter incremented on every event in this channel's hierarchy
  // (parent broadcast + every subchannel send). Used to stamp `seq` on each
  // ChannelMessage and to drive subchannel archive starvation in commit 3.
  globalSeq: number;
  // Named sub-teams within this channel. Membership is alias-keyed; admin is
  // creator-led (+ MCP_CHANNELS_ADMINS bypass).
  subchannels: Map<string, Subchannel>;
  evictTimer?: NodeJS.Timeout;
  joinedAt: Map<string, number>;
}

interface Subchannel {
  parent: string;
  name: string;
  // Archive lifecycle. Same semantics as Channel.archived: writes rejected,
  // reads still allowed.
  archived: boolean;
  archivedAt?: number;
  // Whoever created the subchannel. Admin checks compare client.alias against
  // this at call time, so creator-session restart under the same alias
  // transparently regains admin.
  creatorAlias: string;
  // Canonical roster — survives sessions disconnecting/reconnecting. A
  // re-joining client whose alias is here is auto-reattached to activeMembers.
  memberAliases: Set<string>;
  // ClientIds of currently-connected members. Derived view: every active
  // clientId's alias must be in memberAliases.
  activeMembers: Set<string>;
  // Per-alias join timestamp (persists across reconnects).
  joinedAt: Map<string, number>;
  // Rolling history (subchannel sends). Smaller cap than parent channel.
  history: ChannelMessage[];
  // Lifetime sends in this subchannel (NOT capped by the rolling buffer; used
  // for the "ordered by recency / message count" UI in subchannel_list).
  messageCount: number;
  lastActivityAt: number;
  // The parent channel's globalSeq value at the moment of this subchannel's
  // most recent send. Used by commit 3's starvation auto-archive rule.
  lastActivitySeq: number;
}

const clients = new Map<string, Client>();
const channels = new Map<string, Channel>();
let nextClientId = 1;

function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stderr.write(line);
  try {
    appendFileSync(BROKER_LOG, line);
  } catch {
    // log file may not be writable; ignore
  }
}

function getOrCreateChannel(name: string): Channel {
  let ch = channels.get(name);
  if (!ch) {
    ch = {
      name,
      members: new Set(),
      observers: new Set(),
      history: [],
      globalSeq: 0,
      subchannels: new Map(),
      joinedAt: new Map(),
      archived: false,
      lastActivityAt: Date.now(),
    };
    channels.set(name, ch);
    log(`channel created: ${name}`);
  }
  if (ch.evictTimer) {
    clearTimeout(ch.evictTimer);
    ch.evictTimer = undefined;
  }
  return ch;
}

function scheduleChannelEvictionIfEmpty(name: string): void {
  const ch = channels.get(name);
  if (!ch || ch.members.size > 0 || ch.archived) return;
  if (ch.evictTimer) return;
  // Soft-evict: after the TTL, mark archived instead of deleting. History is
  // preserved for the lifetime of the broker process. Anyone can unarchive.
  ch.evictTimer = setTimeout(() => {
    if (ch.members.size === 0 && !ch.archived) {
      archiveChannel(ch, "auto: empty");
    }
  }, EMPTY_CHANNEL_TTL_MS);
}

// Mark a channel archived. Cascades to all its subchannels — archived
// subchannels reject writes too. Members are NOT auto-removed (their alias
// state stays for potential unarchive); active clientIds also retained so
// post-unarchive joins are coherent (but actually members.size is what TTL
// checked — so by the time we get here it's already 0). Observers cleared.
function archiveChannel(ch: Channel, reason: string): void {
  if (ch.archived) return;
  ch.archived = true;
  ch.archivedAt = Date.now();
  for (const sub of ch.subchannels.values()) {
    if (!sub.archived) {
      sub.archived = true;
      sub.archivedAt = Date.now();
    }
  }
  log(`channel archived: ${ch.name} (${reason})`);
}

function unarchiveChannel(ch: Channel): void {
  if (!ch.archived) return;
  ch.archived = false;
  ch.archivedAt = undefined;
  log(`channel unarchived: ${ch.name}`);
}

function archiveSubchannel(parent: Channel, sub: Subchannel, reason: string): void {
  if (sub.archived) return;
  sub.archived = true;
  sub.archivedAt = Date.now();
  log(`subchannel archived: ${parent.name}/${sub.name} (${reason})`);
}

function unarchiveSubchannel(parent: Channel, sub: Subchannel): void {
  if (!sub.archived) return;
  sub.archived = false;
  sub.archivedAt = undefined;
  log(`subchannel unarchived: ${parent.name}/${sub.name}`);
}

// Walk subchannels in this parent and auto-archive any whose lastActivitySeq
// is too far behind the parent's globalSeq. Called after every parent send +
// every subchannel send (both tick parent.globalSeq).
function checkSubchannelStarvation(parent: Channel): void {
  for (const sub of parent.subchannels.values()) {
    if (sub.archived) continue;
    if (parent.globalSeq - sub.lastActivitySeq > ARCHIVE_STARVATION_THRESHOLD) {
      archiveSubchannel(parent, sub, `auto: starvation (gap=${parent.globalSeq - sub.lastActivitySeq} > ${ARCHIVE_STARVATION_THRESHOLD})`);
    }
  }
}

function send(client: Client, msg: BrokerMsg): void {
  try {
    client.socket.write(JSON.stringify(msg) + "\n");
  } catch (err) {
    log(`write failed to client ${client.id}: ${(err as Error).message}`);
  }
}

// Immediately remove a client from all its channels and the clients map.
// Used both by the grace-period cleanup and by on-demand eviction of zombie
// (closing) clients during alias-collision checks. Any pending grace timer
// for this client becomes a no-op (its guard checks clients.has(id)).
//
// Subchannel handling: detach the clientId from every subchannel's
// activeMembers (so future fan-outs skip the dead clientId), but KEEP
// memberAliases intact so the alias auto-rejoins on reconnect. Disconnect is
// transient by design.
function evictClient(client: Client): void {
  for (const name of client.channels) {
    const ch = channels.get(name);
    if (!ch) continue;
    detachClientFromSubchannels(client, ch);
    const wasMember = ch.members.delete(client.id);
    ch.observers.delete(client.id);
    ch.joinedAt.delete(client.id);
    scheduleChannelEvictionIfEmpty(name);
    if (wasMember) broadcastRosterUpdate(ch, "leave", client.alias, client.id);
  }
  client.channels.clear();
  clients.delete(client.id);
  log(`evicted ${client.id} (${client.alias})`);
}

function aliasCollides(
  channelName: string,
  alias: string,
  excludingClientId: string,
): { collides: boolean; with?: string } {
  const ch = channels.get(channelName);
  if (!ch) return { collides: false };
  // Snapshot members — evictClient mutates ch.members mid-iteration.
  for (const memberId of [...ch.members]) {
    if (memberId === excludingClientId) continue;
    const peer = clients.get(memberId);
    if (!peer || peer.alias !== alias) continue;
    // A zombie holder (socket already closed, pending grace cleanup) shouldn't
    // block a returning client — evict it now and let the join proceed.
    if (peer.closing) {
      evictClient(peer);
      continue;
    }
    return { collides: true, with: peer.sessionId };
  }
  return { collides: false };
}

// Fan a roster_update event out to every member of a channel EXCEPT the
// client that triggered the change (they already know via the reqId response
// or by virtue of having disconnected). Observers are a subset of members,
// so they are reached by this loop automatically.
function broadcastRosterUpdate(
  channel: Channel,
  event: "join" | "leave",
  alias: string,
  excludeClientId?: string,
): void {
  const frame = {
    type: "roster_update" as const,
    channel: channel.name,
    roster: rosterOf(channel),
    event,
    alias,
  };
  for (const memberId of channel.members) {
    if (memberId === excludeClientId) continue;
    const peer = clients.get(memberId);
    if (peer) send(peer, frame);
  }
}

function rosterOf(channel: Channel): RosterEntry[] {
  const out: RosterEntry[] = [];
  for (const clientId of channel.members) {
    const c = clients.get(clientId);
    if (!c) continue;
    out.push({
      alias: c.alias,
      sessionId: c.sessionId,
      worktree: c.worktree,
      joinedAt: channel.joinedAt.get(clientId) ?? 0,
      admin: isAdmin(c.alias) ? true : undefined,
    });
  }
  return out;
}

// Look up a subchannel under a parent channel. Returns undefined if either
// the parent or the named subchannel doesn't exist.
function getSubchannel(channelName: string, subName: string): Subchannel | undefined {
  return channels.get(channelName)?.subchannels.get(subName);
}

// Are any active members of this subchannel connected with the given alias?
function aliasIsOnlineInChannel(channelName: string, alias: string): boolean {
  const ch = channels.get(channelName);
  if (!ch) return false;
  for (const memberId of ch.members) {
    const peer = clients.get(memberId);
    if (peer && !peer.closing && peer.alias === alias) return true;
  }
  return false;
}

// Format a Subchannel for a subchannel_list response entry.
function subchannelListEntry(sub: Subchannel): SubchannelListEntry {
  const members: SubchannelMemberInfo[] = [];
  for (const alias of sub.memberAliases) {
    members.push({
      alias,
      online: aliasIsOnlineInChannel(sub.parent, alias),
      joinedAt: sub.joinedAt.get(alias) ?? 0,
    });
  }
  return {
    name: sub.name,
    creatorAlias: sub.creatorAlias,
    members,
    messageCount: sub.messageCount,
    lastActivityAt: sub.lastActivityAt,
    archived: sub.archived,
  };
}

// Format a Subchannel for the channel_join response's `subchannels[]` array.
// Archived subchannels return EMPTY history regardless of historyN — agents
// must call subchannel_history (paginated) to drill into archived content,
// saving input tokens on every parent-rejoin.
function subchannelJoinInfo(sub: Subchannel, historyN: number): SubchannelJoinInfo {
  const cappedN = Math.max(0, Math.min(historyN, SUBCHANNEL_HISTORY_LIMIT));
  return {
    name: sub.name,
    creatorAlias: sub.creatorAlias,
    memberAliases: [...sub.memberAliases],
    archived: sub.archived,
    history: sub.archived || cappedN === 0 ? [] : sub.history.slice(-cappedN),
  };
}

// Find a clientId currently connected with the given alias in the parent
// channel. Used by subchannel send to fan out to the right peers.
function clientIdInChannelByAlias(channelName: string, alias: string): string | undefined {
  const ch = channels.get(channelName);
  if (!ch) return undefined;
  for (const memberId of ch.members) {
    const peer = clients.get(memberId);
    if (peer && !peer.closing && peer.alias === alias) return memberId;
  }
  return undefined;
}

// Fan a subchannel_membership event to all current activeMembers + parent
// observers. Reflects the post-change state.
function broadcastSubchannelMembership(
  parent: Channel,
  sub: Subchannel,
  event: "invite" | "kick" | "leave" | "dissolve" | "create",
  alias: string,
): void {
  const frame = {
    type: "subchannel_membership" as const,
    channel: parent.name,
    subchannel: sub.name,
    event,
    alias,
    memberAliases: [...sub.memberAliases],
    creatorAlias: sub.creatorAlias,
  };
  // Active members of the subchannel.
  for (const memberId of sub.activeMembers) {
    const peer = clients.get(memberId);
    if (peer) send(peer, frame);
  }
  // Parent-channel observers also see subchannel activity.
  for (const obsId of parent.observers) {
    if (sub.activeMembers.has(obsId)) continue; // already sent above
    const peer = clients.get(obsId);
    if (peer) send(peer, frame);
  }
}

// Dissolve a subchannel: clear members + remove from parent. Notifies all
// active members via membership push first.
function dissolveSubchannel(parent: Channel, sub: Subchannel, byAlias: string): void {
  broadcastSubchannelMembership(parent, sub, "dissolve", byAlias);
  sub.memberAliases.clear();
  sub.activeMembers.clear();
  sub.joinedAt.clear();
  parent.subchannels.delete(sub.name);
  log(`subchannel dissolved: ${parent.name}/${sub.name} (by ${byAlias})`);
}

// Auto-attach a client to every subchannel in `ch` whose memberAliases
// includes the client's alias. Returns the join-info array to bundle into the
// channel_join response.
function autoRejoinSubchannels(
  client: Client,
  ch: Channel,
): SubchannelJoinInfo[] {
  const out: SubchannelJoinInfo[] = [];
  for (const sub of ch.subchannels.values()) {
    if (!sub.memberAliases.has(client.alias)) continue;
    sub.activeMembers.add(client.id);
    if (!sub.joinedAt.has(client.alias)) {
      sub.joinedAt.set(client.alias, Date.now());
    }
    out.push(subchannelJoinInfo(sub, DEFAULT_SUBCHANNEL_REJOIN_HISTORY_N));
    log(`${client.alias} auto-rejoined ${ch.name}/${sub.name} (active=${sub.activeMembers.size})`);
  }
  return out;
}

// On any client leaving / disconnecting from a parent channel, drop their
// clientId from every subchannel's activeMembers under that parent. Keeps
// memberAliases intact so the canonical roster persists.
function detachClientFromSubchannels(client: Client, ch: Channel): void {
  for (const sub of ch.subchannels.values()) {
    sub.activeMembers.delete(client.id);
  }
}

// When a member (creator) explicitly leaves the PARENT channel, dissolve
// every subchannel they created in that parent.
function dissolveCreatorSubchannelsInChannel(client: Client, ch: Channel): void {
  for (const sub of [...ch.subchannels.values()]) {
    if (sub.creatorAlias === client.alias) {
      dissolveSubchannel(ch, sub, client.alias);
    }
  }
}

function handleMessage(client: Client, msg: ClientMsg): void {
  switch (msg.type) {
    case "register": {
      client.sessionId = msg.sessionId;
      client.alias = msg.alias;
      client.worktree = msg.worktree;
      client.pid = msg.pid;
      client.registered = true;
      log(`registered: ${client.alias} (session ${client.sessionId}, worktree ${client.worktree})`);
      send(client, { type: "ok", reqId: msg.reqId, data: { clientId: client.id } });
      return;
    }

    case "join": {
      if (!client.registered) {
        send(client, { type: "error", reqId: msg.reqId, message: "must register before join" });
        return;
      }
      // Archived channels reject joins. Call channel_unarchive first (anyone
      // can) to bring it back online.
      const maybeArchived = channels.get(msg.channel);
      if (maybeArchived?.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived — call channel_unarchive first` });
        return;
      }
      // `watch: true` no longer means stealth — it means the joiner is a
      // visible member who additionally observes whispers between other
      // peers. Alias-collision rules apply uniformly because all joins are
      // now visible members.
      const proposedAlias = msg.alias ?? client.alias;
      const channelsToCheck = new Set<string>([msg.channel, ...client.channels]);
      for (const name of channelsToCheck) {
        const hit = aliasCollides(name, proposedAlias, client.id);
        if (hit.collides) {
          send(client, {
            type: "error",
            reqId: msg.reqId,
            message: `alias "${proposedAlias}" is already in use in channel "${name}"`,
          });
          return;
        }
      }
      if (msg.alias) client.alias = msg.alias;
      const ch = getOrCreateChannel(msg.channel);
      ch.members.add(client.id);
      if (msg.watch === true) ch.observers.add(client.id);
      ch.joinedAt.set(client.id, Date.now());
      client.channels.add(msg.channel);
      log(
        `${client.alias} joined ${msg.channel}${msg.watch === true ? " (observing)" : ""} ` +
          `(members=${ch.members.size}, observers=${ch.observers.size})`,
      );
      // Honor history_n on the join response. Default is small
      // (DEFAULT_JOIN_HISTORY_N=10) to save input tokens on busy channels;
      // chat/tail callers explicitly pass HISTORY_LIMIT to get the full dump.
      const requestedHistoryN =
        typeof msg.history_n === "number" ? msg.history_n : DEFAULT_JOIN_HISTORY_N;
      const cappedHistoryN = Math.max(0, Math.min(requestedHistoryN, HISTORY_LIMIT));
      // Auto-reattach to any subchannels under this parent that already have
      // this client's alias as a member (creator-by-alias / member-by-alias).
      const rejoinedSubchannels = autoRejoinSubchannels(client, ch);
      send(client, {
        type: "ok",
        reqId: msg.reqId,
        data: {
          channel: msg.channel,
          watch: msg.watch === true,
          roster: rosterOf(ch),
          history: cappedHistoryN === 0 ? [] : ch.history.slice(-cappedHistoryN),
          subchannels: rejoinedSubchannels,
          youAreAdmin: isAdmin(client.alias),
        },
      });
      broadcastRosterUpdate(ch, "join", client.alias, client.id);
      // No subchannel_membership push on auto-rejoin: the alias was already a
      // canonical member; only its online state changed. Peers learn that via
      // the roster_update above or by polling subchannel_roster.
      return;
    }

    case "set_identity": {
      if (!client.registered) {
        send(client, { type: "error", reqId: msg.reqId, message: "must register before set_identity" });
        return;
      }
      if (!msg.alias) {
        send(client, { type: "error", reqId: msg.reqId, message: "alias is required" });
        return;
      }
      // Validate across every channel this client is in — all-or-nothing.
      for (const name of client.channels) {
        const hit = aliasCollides(name, msg.alias, client.id);
        if (hit.collides) {
          send(client, {
            type: "error",
            reqId: msg.reqId,
            message: `alias "${msg.alias}" is already in use in channel "${name}"`,
          });
          return;
        }
      }
      const previous = client.alias;
      client.alias = msg.alias;
      // Propagate rename through every subchannel under any channel this
      // client is in. memberAliases and creatorAlias are alias-keyed, so a
      // rename without this step would silently orphan the client.
      for (const name of client.channels) {
        const ch = channels.get(name);
        if (!ch) continue;
        for (const sub of ch.subchannels.values()) {
          if (sub.memberAliases.delete(previous)) {
            sub.memberAliases.add(msg.alias);
            const joinedAt = sub.joinedAt.get(previous);
            sub.joinedAt.delete(previous);
            if (joinedAt !== undefined) sub.joinedAt.set(msg.alias, joinedAt);
          }
          if (sub.creatorAlias === previous) {
            sub.creatorAlias = msg.alias;
          }
        }
      }
      log(`identity: ${previous} → ${msg.alias} (session ${client.sessionId})`);
      send(client, { type: "ok", reqId: msg.reqId, data: { alias: msg.alias, previous } });
      return;
    }

    case "leave": {
      const ch = channels.get(msg.channel);
      if (ch) {
        // Creator's explicit parent leave dissolves all their subchannels
        // here. Non-creator leave just detaches the clientId from active
        // membership (memberAliases preserved for auto-rejoin later).
        dissolveCreatorSubchannelsInChannel(client, ch);
        detachClientFromSubchannels(client, ch);
        const wasMember = ch.members.delete(client.id);
        ch.observers.delete(client.id);
        ch.joinedAt.delete(client.id);
        scheduleChannelEvictionIfEmpty(msg.channel);
        if (wasMember) {
          log(`${client.alias} left ${msg.channel} (members=${ch.members.size})`);
          broadcastRosterUpdate(ch, "leave", client.alias, client.id);
        }
      }
      client.channels.delete(msg.channel);
      send(client, { type: "ok", reqId: msg.reqId });
      return;
    }

    case "list": {
      const out: Record<string, RosterEntry[]> = {};
      for (const name of client.channels) {
        const ch = channels.get(name);
        if (ch) out[name] = rosterOf(ch);
      }
      send(client, { type: "ok", reqId: msg.reqId, data: { channels: out } });
      return;
    }

    case "roster": {
      const ch = channels.get(msg.channel);
      if (!ch) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown channel: ${msg.channel}` });
        return;
      }
      send(client, { type: "ok", reqId: msg.reqId, data: { roster: rosterOf(ch) } });
      return;
    }

    case "send": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, {
          type: "error",
          reqId: msg.reqId,
          message: `not joined to channel: ${msg.channel}`,
        });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      ch.globalSeq++;
      const entry: ChannelMessage = {
        seq: ch.globalSeq,
        from: client.alias,
        text: msg.text,
        at: Date.now(),
      };
      ch.history.push(entry);
      ch.lastActivityAt = entry.at;
      if (ch.history.length > HISTORY_LIMIT) {
        ch.history.splice(0, ch.history.length - HISTORY_LIMIT);
      }
      const frame = {
        type: "event" as const,
        channel: msg.channel,
        from: client.alias,
        text: msg.text,
        at: entry.at,
        seq: entry.seq,
      };
      let delivered = 0;
      for (const memberId of ch.members) {
        if (memberId === client.id) continue;
        const peer = clients.get(memberId);
        if (!peer) continue;
        send(peer, frame);
        delivered++;
      }
      log(`send to ${msg.channel} seq=${entry.seq} from ${client.alias} → ${delivered} peer(s)`);
      // Subchannel starvation check after every globalSeq tick.
      checkSubchannelStarvation(ch);
      send(client, { type: "ok", reqId: msg.reqId, data: { delivered, seq: entry.seq } });
      return;
    }

    case "whisper": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, {
          type: "error",
          reqId: msg.reqId,
          message: `not joined to channel: ${msg.channel}`,
        });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      if (msg.to === client.alias) {
        send(client, { type: "error", reqId: msg.reqId, message: "cannot whisper to self" });
        return;
      }
      let target: Client | undefined;
      for (const memberId of ch.members) {
        if (memberId === client.id) continue;
        const peer = clients.get(memberId);
        if (peer && peer.alias === msg.to) {
          target = peer;
          break;
        }
      }
      if (!target) {
        send(client, {
          type: "error",
          reqId: msg.reqId,
          message: `no peer "${msg.to}" in channel "${msg.channel}"`,
        });
        return;
      }
      const at = Date.now();
      const frame = {
        type: "whisper" as const,
        channel: msg.channel,
        from: client.alias,
        to: msg.to,
        text: msg.text,
        at,
      };
      send(target, frame);
      // Observers see the whisper too — excluding sender (already knows what
      // they sent) and the named recipient (already received above).
      for (const obsId of ch.observers) {
        if (obsId === client.id) continue;
        if (obsId === target.id) continue;
        const obs = clients.get(obsId);
        if (obs) send(obs, frame);
      }
      log(`whisper in ${msg.channel}: ${client.alias} → ${msg.to}`);
      send(client, { type: "ok", reqId: msg.reqId, data: { delivered: 1, to: msg.to } });
      return;
    }

    case "history": {
      const ch = channels.get(msg.channel);
      if (!ch) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown channel: ${msg.channel}` });
        return;
      }
      // Cursor pagination. `before: S` → tail of messages with seq < S
      // (newest-first orientation). `after: S` → head of messages with
      // seq > S (oldest-first). Neither → tail-N newest. `n` is the legacy
      // alias for `limit`.
      const limit = Math.max(
        1,
        Math.min(HISTORY_PAGE_MAX, msg.limit ?? msg.n ?? HISTORY_PAGE_DEFAULT),
      );
      let messages: ChannelMessage[];
      let hasMore: boolean;
      if (typeof msg.before === "number") {
        const filtered = ch.history.filter((m) => m.seq < msg.before!);
        messages = filtered.slice(-limit);
        hasMore = filtered.length > messages.length;
      } else if (typeof msg.after === "number") {
        const filtered = ch.history.filter((m) => m.seq > msg.after!);
        messages = filtered.slice(0, limit);
        hasMore = filtered.length > messages.length;
      } else {
        messages = ch.history.slice(-limit);
        hasMore = ch.history.length > messages.length;
      }
      send(client, { type: "ok", reqId: msg.reqId, data: { messages, hasMore } });
      return;
    }

    // ---- Subchannel ops -----------------------------------------------
    //
    // Common preconditions for every subchannel op: parent channel exists
    // AND the sender is a current member of it. Op-specific guards below.

    case "subchannel_create": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      if (!msg.name || ch.subchannels.has(msg.name)) {
        send(client, {
          type: "error",
          reqId: msg.reqId,
          message: ch.subchannels.has(msg.name)
            ? `subchannel already exists: ${msg.channel}/${msg.name}`
            : `subchannel name required`,
        });
        return;
      }
      // Initial members must already be parent-channel members.
      const parentAliases = new Set(
        [...ch.members].map((id) => clients.get(id)?.alias).filter(Boolean) as string[],
      );
      const initialMembers = new Set<string>([client.alias]);
      for (const invitee of msg.members ?? []) {
        if (!parentAliases.has(invitee)) {
          send(client, {
            type: "error",
            reqId: msg.reqId,
            message: `cannot invite "${invitee}" — not a member of parent channel "${msg.channel}"`,
          });
          return;
        }
        initialMembers.add(invitee);
      }
      const now = Date.now();
      const sub: Subchannel = {
        parent: msg.channel,
        name: msg.name,
        archived: false,
        creatorAlias: client.alias,
        memberAliases: initialMembers,
        activeMembers: new Set(),
        joinedAt: new Map(),
        history: [],
        messageCount: 0,
        lastActivityAt: now,
        lastActivitySeq: ch.globalSeq,
      };
      // Initialize joinedAt + activeMembers for any currently-online member aliases.
      for (const alias of initialMembers) {
        sub.joinedAt.set(alias, now);
        const cid = clientIdInChannelByAlias(msg.channel, alias);
        if (cid) sub.activeMembers.add(cid);
      }
      ch.subchannels.set(msg.name, sub);
      log(`subchannel created: ${msg.channel}/${msg.name} by ${client.alias} (members=${sub.memberAliases.size})`);
      broadcastSubchannelMembership(ch, sub, "create", client.alias);
      send(client, {
        type: "ok",
        reqId: msg.reqId,
        data: { ...subchannelListEntry(sub) },
      });
      return;
    }

    case "subchannel_invite": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      if (sub.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `subchannel "${msg.channel}/${msg.name}" is archived` });
        return;
      }
      // Creator-or-admin only. Subchannel membership is the siloing primitive:
      // a coordinator (creator/BOSS) decides exactly who is in each silo, so a
      // non-creator member must not be able to pull additional peers in. This
      // matches subchannel_dissolve's guard and the documented contract
      // ("only the creator or an admin can invite/kick/dissolve/archive").
      if (client.alias !== sub.creatorAlias && !isAdmin(client.alias)) {
        send(client, {
          type: "error",
          reqId: msg.reqId,
          message: `only the creator (or an admin) can invite to ${msg.channel}/${msg.name}`,
        });
        return;
      }
      const adminAnnotation = isAdmin(client.alias) ? " (admin)" : "";
      // Invitee must be a current parent-channel member.
      const parentAliases = new Set(
        [...ch.members].map((id) => clients.get(id)?.alias).filter(Boolean) as string[],
      );
      if (!parentAliases.has(msg.alias)) {
        send(client, {
          type: "error",
          reqId: msg.reqId,
          message: `cannot invite "${msg.alias}" — not a member of parent channel "${msg.channel}"`,
        });
        return;
      }
      const alreadyMember = sub.memberAliases.has(msg.alias);
      sub.memberAliases.add(msg.alias);
      if (!sub.joinedAt.has(msg.alias)) sub.joinedAt.set(msg.alias, Date.now());
      // If invitee is currently online, also activate them.
      const cid = clientIdInChannelByAlias(msg.channel, msg.alias);
      if (cid) sub.activeMembers.add(cid);
      log(
        `${client.alias}${adminAnnotation} invited ${msg.alias} to ${msg.channel}/${msg.name}` +
          (alreadyMember ? " [already member]" : ""),
      );
      if (!alreadyMember) broadcastSubchannelMembership(ch, sub, "invite", msg.alias);
      send(client, {
        type: "ok",
        reqId: msg.reqId,
        data: { ...subchannelListEntry(sub) },
      });
      return;
    }

    case "subchannel_kick": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      if (sub.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `subchannel "${msg.channel}/${msg.name}" is archived` });
        return;
      }
      // Creator-or-admin only (see subchannel_invite for rationale). Keeps the
      // silo roster under the coordinator's sole control.
      if (client.alias !== sub.creatorAlias && !isAdmin(client.alias)) {
        send(client, {
          type: "error",
          reqId: msg.reqId,
          message: `only the creator (or an admin) can kick from ${msg.channel}/${msg.name}`,
        });
        return;
      }
      const adminAnnotation = isAdmin(client.alias) ? " (admin)" : "";
      if (msg.alias === sub.creatorAlias) {
        send(client, { type: "error", reqId: msg.reqId, message: `cannot kick the creator; use subchannel_dissolve instead` });
        return;
      }
      if (!sub.memberAliases.has(msg.alias)) {
        send(client, { type: "error", reqId: msg.reqId, message: `"${msg.alias}" is not a member of ${msg.channel}/${msg.name}` });
        return;
      }
      sub.memberAliases.delete(msg.alias);
      sub.joinedAt.delete(msg.alias);
      // Drop any active clientIds for that alias.
      for (const aid of [...sub.activeMembers]) {
        const peer = clients.get(aid);
        if (peer && peer.alias === msg.alias) sub.activeMembers.delete(aid);
      }
      log(
        `${client.alias}${adminAnnotation} kicked ${msg.alias} from ${msg.channel}/${msg.name}`,
      );
      broadcastSubchannelMembership(ch, sub, "kick", msg.alias);
      send(client, { type: "ok", reqId: msg.reqId, data: { ...subchannelListEntry(sub) } });
      return;
    }

    case "subchannel_leave": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      if (!sub.memberAliases.has(client.alias)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not a member of ${msg.channel}/${msg.name}` });
        return;
      }
      // Creator's explicit leave = dissolve.
      if (client.alias === sub.creatorAlias) {
        dissolveSubchannel(ch, sub, client.alias);
        send(client, { type: "ok", reqId: msg.reqId, data: { dissolved: true } });
        return;
      }
      sub.memberAliases.delete(client.alias);
      sub.activeMembers.delete(client.id);
      sub.joinedAt.delete(client.alias);
      log(`${client.alias} left ${msg.channel}/${msg.name}`);
      broadcastSubchannelMembership(ch, sub, "leave", client.alias);
      send(client, { type: "ok", reqId: msg.reqId, data: { left: msg.name } });
      return;
    }

    case "subchannel_dissolve": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      if (sub.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `subchannel "${msg.channel}/${msg.name}" is archived` });
        return;
      }
      const adminBypass = isAdmin(client.alias);
      if (client.alias !== sub.creatorAlias && !adminBypass) {
        send(client, { type: "error", reqId: msg.reqId, message: `only the creator (or an admin) can dissolve ${msg.channel}/${msg.name}` });
        return;
      }
      log(
        `${client.alias}${adminBypass && client.alias !== sub.creatorAlias ? " (admin)" : ""} dissolving ${msg.channel}/${msg.name}`,
      );
      dissolveSubchannel(ch, sub, client.alias);
      send(client, { type: "ok", reqId: msg.reqId, data: { dissolved: msg.name } });
      return;
    }

    case "subchannel_send": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      if (sub.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `subchannel "${msg.channel}/${msg.name}" is archived` });
        return;
      }
      if (!sub.activeMembers.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not a member of ${msg.channel}/${msg.name}` });
        return;
      }
      ch.globalSeq++;
      ch.lastActivityAt = Date.now();
      const at = ch.lastActivityAt;
      const entry: ChannelMessage = { seq: ch.globalSeq, from: client.alias, text: msg.text, at };
      sub.history.push(entry);
      if (sub.history.length > SUBCHANNEL_HISTORY_LIMIT) {
        sub.history.splice(0, sub.history.length - SUBCHANNEL_HISTORY_LIMIT);
      }
      sub.messageCount++;
      sub.lastActivityAt = at;
      sub.lastActivitySeq = ch.globalSeq;
      const audience = [...sub.memberAliases];
      const frame = {
        type: "subchannel_event" as const,
        channel: msg.channel,
        subchannel: msg.name,
        from: client.alias,
        text: msg.text,
        at,
        seq: entry.seq,
        audience,
      };
      let delivered = 0;
      for (const memberId of sub.activeMembers) {
        if (memberId === client.id) continue;
        const peer = clients.get(memberId);
        if (!peer) continue;
        send(peer, frame);
        delivered++;
      }
      // Parent-channel observers also see subchannel sends (god-mode view).
      for (const obsId of ch.observers) {
        if (obsId === client.id) continue;
        if (sub.activeMembers.has(obsId)) continue; // already sent above
        const peer = clients.get(obsId);
        if (peer) send(peer, frame);
      }
      const offline = audience.filter((a) => a !== client.alias && !aliasIsOnlineInChannel(ch.name, a));
      log(`subchannel_send ${msg.channel}/${msg.name} seq=${entry.seq} from ${client.alias} → ${delivered} active peer(s), ${offline.length} offline`);
      // Starvation check fires here too: every subchannel send advances the
      // parent's globalSeq, so other (idle) subchannels may auto-archive.
      checkSubchannelStarvation(ch);
      send(client, {
        type: "ok",
        reqId: msg.reqId,
        data: { delivered, seq: entry.seq, audience, offline },
      });
      return;
    }

    case "subchannel_list": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      const wantAll = msg.all === true;
      // {all:true} is the cross-silo audit surface — admin-only. A regular
      // member sees only the subchannels (silos) it belongs to; only an admin
      // (BOSS) may enumerate every silo under the parent. This preserves the
      // "siloed by default, only the coordinator sees everything" model.
      if (wantAll && !isAdmin(client.alias)) {
        send(client, {
          type: "error",
          reqId: msg.reqId,
          message: `subchannel_list({all:true}) requires admin`,
        });
        return;
      }
      const active: SubchannelListEntry[] = [];
      const archived: SubchannelListEntry[] = [];
      for (const sub of ch.subchannels.values()) {
        if (!wantAll && !sub.memberAliases.has(client.alias)) continue;
        const entry = subchannelListEntry(sub);
        (entry.archived ? archived : active).push(entry);
      }
      // Most-recent-first for both lists.
      active.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
      archived.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
      send(client, { type: "ok", reqId: msg.reqId, data: { active, archived } });
      return;
    }

    case "subchannel_roster": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      if (!sub.memberAliases.has(client.alias) && !isAdmin(client.alias)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not a member of ${msg.channel}/${msg.name}` });
        return;
      }
      send(client, { type: "ok", reqId: msg.reqId, data: subchannelListEntry(sub) });
      return;
    }

    case "subchannel_history": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      if (!sub.memberAliases.has(client.alias) && !isAdmin(client.alias)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not a member of ${msg.channel}/${msg.name}` });
        return;
      }
      const limit = Math.max(1, Math.min(HISTORY_PAGE_MAX, msg.limit ?? HISTORY_PAGE_DEFAULT));
      let messages: ChannelMessage[];
      let hasMore: boolean;
      if (typeof msg.before === "number") {
        const filtered = sub.history.filter((m) => m.seq < msg.before!);
        messages = filtered.slice(-limit);
        hasMore = filtered.length > messages.length;
      } else if (typeof msg.after === "number") {
        const filtered = sub.history.filter((m) => m.seq > msg.after!);
        messages = filtered.slice(0, limit);
        hasMore = filtered.length > messages.length;
      } else {
        messages = sub.history.slice(-limit);
        hasMore = sub.history.length > messages.length;
      }
      send(client, { type: "ok", reqId: msg.reqId, data: { messages, hasMore } });
      return;
    }

    case "channel_archive": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is already archived` });
        return;
      }
      archiveChannel(ch, `manual by ${client.alias}`);
      send(client, { type: "ok", reqId: msg.reqId, data: { archived: msg.channel } });
      return;
    }

    case "channel_unarchive": {
      const ch = channels.get(msg.channel);
      if (!ch) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown channel: ${msg.channel}` });
        return;
      }
      if (!ch.archived) {
        send(client, { type: "ok", reqId: msg.reqId, data: { channel: msg.channel, archived: false } });
        return;
      }
      unarchiveChannel(ch);
      log(`channel unarchived: ${msg.channel} by ${client.alias}`);
      send(client, { type: "ok", reqId: msg.reqId, data: { channel: msg.channel, archived: false } });
      return;
    }

    case "subchannel_archive": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      if (sub.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `subchannel already archived: ${msg.channel}/${msg.name}` });
        return;
      }
      const adminBypass = isAdmin(client.alias);
      if (client.alias !== sub.creatorAlias && !adminBypass) {
        send(client, { type: "error", reqId: msg.reqId, message: `only the creator (or an admin) can archive ${msg.channel}/${msg.name}` });
        return;
      }
      archiveSubchannel(ch, sub, `manual by ${client.alias}${adminBypass && client.alias !== sub.creatorAlias ? " (admin)" : ""}`);
      send(client, { type: "ok", reqId: msg.reqId, data: { archived: msg.name } });
      return;
    }

    case "subchannel_unarchive": {
      const ch = channels.get(msg.channel);
      if (!ch || !ch.members.has(client.id)) {
        send(client, { type: "error", reqId: msg.reqId, message: `not joined to channel: ${msg.channel}` });
        return;
      }
      if (ch.archived) {
        send(client, { type: "error", reqId: msg.reqId, message: `channel "${msg.channel}" is archived` });
        return;
      }
      const sub = ch.subchannels.get(msg.name);
      if (!sub) {
        send(client, { type: "error", reqId: msg.reqId, message: `unknown subchannel: ${msg.channel}/${msg.name}` });
        return;
      }
      const adminBypass = isAdmin(client.alias);
      if (client.alias !== sub.creatorAlias && !adminBypass) {
        send(client, { type: "error", reqId: msg.reqId, message: `only the creator (or an admin) can unarchive ${msg.channel}/${msg.name}` });
        return;
      }
      unarchiveSubchannel(ch, sub);
      // Reset starvation reference so the channel doesn't immediately re-archive.
      sub.lastActivitySeq = ch.globalSeq;
      send(client, { type: "ok", reqId: msg.reqId, data: { subchannel: msg.name, archived: false } });
      return;
    }

    case "channel_directory": {
      const includeArchived = msg.include_archived === true;
      const entries: Array<{
        name: string;
        archived: boolean;
        memberCount: number;
        subchannelCount: number;
        lastActivityAt: number;
      }> = [];
      for (const ch of channels.values()) {
        if (!includeArchived && ch.archived) continue;
        entries.push({
          name: ch.name,
          archived: ch.archived,
          memberCount: ch.members.size,
          subchannelCount: ch.subchannels.size,
          lastActivityAt: ch.lastActivityAt,
        });
      }
      entries.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
      send(client, { type: "ok", reqId: msg.reqId, data: { channels: entries } });
      return;
    }

    default: {
      // Defensive: catch protocol skew (new plugin against old broker). Sending
      // an explicit error beats hanging the caller's promise.
      const unknown = msg as { type?: string; reqId?: number };
      log(`unknown message type from client ${client.id}: ${unknown.type}`);
      if (typeof unknown.reqId === "number") {
        send(client, {
          type: "error",
          reqId: unknown.reqId,
          message: `unknown message type: ${unknown.type ?? "<missing>"}`,
        });
      }
      return;
    }
  }
}

function onConnection(socket: Socket): void {
  const id = String(nextClientId++);
  const client: Client = {
    id,
    socket,
    sessionId: "",
    alias: `client-${id}`,
    worktree: "",
    pid: 0,
    channels: new Set(),
    registered: false,
    closing: false,
  };
  clients.set(id, client);
  log(`client connected: ${id}`);

  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as ClientMsg;
        handleMessage(client, msg);
      } catch (err) {
        log(`bad json from client ${id}: ${(err as Error).message}`);
      }
    }
  });

  const cleanup = () => {
    // Mark the client a zombie immediately so alias-collision checks can evict
    // it on demand before the grace window elapses.
    client.closing = true;
    if (!clients.has(id)) return;
    setTimeout(() => {
      if (!clients.has(id)) return; // already evicted on-demand
      evictClient(client);
    }, CLIENT_GRACE_MS);
  };

  socket.on("close", cleanup);
  socket.on("error", (err) => log(`socket error for client ${id}: ${err.message}`));
}

function start(): void {
  mkdirSync(dirname(BROKER_SOCK), { recursive: true });
  if (existsSync(BROKER_SOCK)) {
    try {
      unlinkSync(BROKER_SOCK);
    } catch (err) {
      log(`could not remove stale socket: ${(err as Error).message}`);
    }
  }
  const server = createServer(onConnection);
  server.listen(BROKER_SOCK, () => {
    log(`broker listening on ${BROKER_SOCK} (pid ${process.pid})`);
    try {
      writeFileSync(BROKER_PID, String(process.pid));
    } catch {
      // pid file is informational only
    }
  });
  server.on("error", (err) => {
    log(`server error: ${err.message}`);
    process.exit(1);
  });

  const shutdown = () => {
    log(`broker shutting down`);
    server.close(() => {
      try {
        if (existsSync(BROKER_PID)) unlinkSync(BROKER_PID);
      } catch {
        /* ignore */
      }
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start();
