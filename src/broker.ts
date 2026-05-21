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
  EMPTY_CHANNEL_TTL_MS,
  CLIENT_GRACE_MS,
  type BrokerMsg,
  type ChannelMessage,
  type ClientMsg,
  type RosterEntry,
} from "./shared.js";

interface Client {
  id: string;
  socket: Socket;
  sessionId: string;
  alias: string;
  worktree: string;
  pid: number;
  channels: Set<string>;
  registered: boolean;
}

interface Channel {
  name: string;
  members: Set<string>;
  // Stealth shadow subscribers. Receive every broadcast and every whisper in
  // this channel; never appear in roster output; never participate in
  // alias-collision checks. Cleaned up alongside members on leave/disconnect.
  watchers: Set<string>;
  history: ChannelMessage[];
  evictTimer?: NodeJS.Timeout;
  joinedAt: Map<string, number>;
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
      watchers: new Set(),
      history: [],
      joinedAt: new Map(),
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
  if (!ch || ch.members.size > 0 || ch.watchers.size > 0) return;
  if (ch.evictTimer) return;
  ch.evictTimer = setTimeout(() => {
    if (ch.members.size === 0 && ch.watchers.size === 0) {
      channels.delete(name);
      log(`channel evicted: ${name}`);
    }
  }, EMPTY_CHANNEL_TTL_MS);
}

function send(client: Client, msg: BrokerMsg): void {
  try {
    client.socket.write(JSON.stringify(msg) + "\n");
  } catch (err) {
    log(`write failed to client ${client.id}: ${(err as Error).message}`);
  }
}

function aliasCollides(
  channelName: string,
  alias: string,
  excludingClientId: string,
): { collides: boolean; with?: string } {
  const ch = channels.get(channelName);
  if (!ch) return { collides: false };
  for (const memberId of ch.members) {
    if (memberId === excludingClientId) continue;
    const peer = clients.get(memberId);
    if (peer && peer.alias === alias) return { collides: true, with: peer.sessionId };
  }
  return { collides: false };
}

// Fan a roster_update event out to every member + every watcher of a channel
// EXCEPT the client that triggered the change (they already know via the
// reqId response or by virtue of having disconnected).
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
  for (const watcherId of channel.watchers) {
    if (watcherId === excludeClientId) continue;
    const watcher = clients.get(watcherId);
    if (watcher) send(watcher, frame);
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
    });
  }
  return out;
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
      // Stealth-watch branch: client joins as a shadow subscriber, invisible
      // to the roster and to alias-collision checks. They receive broadcasts
      // and whispers but cannot otherwise be observed by peers.
      if (msg.watch === true) {
        if (msg.alias) client.alias = msg.alias;
        const ch = getOrCreateChannel(msg.channel);
        ch.watchers.add(client.id);
        client.channels.add(msg.channel);
        log(`${client.alias} watching ${msg.channel} (watchers=${ch.watchers.size})`);
        send(client, {
          type: "ok",
          reqId: msg.reqId,
          data: {
            channel: msg.channel,
            watch: true,
            roster: rosterOf(ch),
            history: ch.history.slice(-HISTORY_LIMIT),
          },
        });
        return;
      }
      const proposedAlias = msg.alias ?? client.alias;
      // Reject if the alias is already taken by another member in this channel,
      // or in any channel this client is currently in (a join with a new alias
      // is effectively changing the session identity).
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
      ch.joinedAt.set(client.id, Date.now());
      client.channels.add(msg.channel);
      log(`${client.alias} joined ${msg.channel} (members=${ch.members.size})`);
      send(client, {
        type: "ok",
        reqId: msg.reqId,
        data: {
          channel: msg.channel,
          watch: false,
          roster: rosterOf(ch),
          history: ch.history.slice(-HISTORY_LIMIT),
        },
      });
      broadcastRosterUpdate(ch, "join", client.alias, client.id);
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
      log(`identity: ${previous} → ${msg.alias} (session ${client.sessionId})`);
      send(client, { type: "ok", reqId: msg.reqId, data: { alias: msg.alias, previous } });
      return;
    }

    case "leave": {
      const ch = channels.get(msg.channel);
      if (ch) {
        const wasMember = ch.members.delete(client.id);
        const wasWatcher = ch.watchers.delete(client.id);
        ch.joinedAt.delete(client.id);
        scheduleChannelEvictionIfEmpty(msg.channel);
        if (wasMember) {
          log(`${client.alias} left ${msg.channel} (members=${ch.members.size})`);
          broadcastRosterUpdate(ch, "leave", client.alias, client.id);
        } else if (wasWatcher) {
          log(`${client.alias} stopped watching ${msg.channel} (watchers=${ch.watchers.size})`);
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
      const entry: ChannelMessage = { from: client.alias, text: msg.text, at: Date.now() };
      ch.history.push(entry);
      if (ch.history.length > HISTORY_LIMIT) {
        ch.history.splice(0, ch.history.length - HISTORY_LIMIT);
      }
      const frame = {
        type: "event" as const,
        channel: msg.channel,
        from: client.alias,
        text: msg.text,
        at: entry.at,
      };
      let delivered = 0;
      for (const memberId of ch.members) {
        if (memberId === client.id) continue;
        const peer = clients.get(memberId);
        if (!peer) continue;
        send(peer, frame);
        delivered++;
      }
      // Stealth fan-out to watchers (do not count in `delivered` — sender's
      // visibility into the room should be limited to actual participants).
      for (const watcherId of ch.watchers) {
        if (watcherId === client.id) continue;
        const watcher = clients.get(watcherId);
        if (watcher) send(watcher, frame);
      }
      log(`send to ${msg.channel} from ${client.alias} → ${delivered} peer(s)`);
      send(client, { type: "ok", reqId: msg.reqId, data: { delivered } });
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
      // Stealth fan-out: every watcher of the channel sees the whisper too,
      // with the same frame. The recipient can't tell who else saw it.
      for (const watcherId of ch.watchers) {
        if (watcherId === client.id) continue;
        const watcher = clients.get(watcherId);
        if (watcher) send(watcher, frame);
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
      const n = Math.min(msg.n ?? HISTORY_LIMIT, HISTORY_LIMIT);
      send(client, { type: "ok", reqId: msg.reqId, data: { history: ch.history.slice(-n) } });
      return;
    }

    default: {
      const _exhaustive: never = msg;
      void _exhaustive;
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
    if (!clients.has(id)) return;
    setTimeout(() => {
      if (!clients.has(id)) return;
      for (const name of client.channels) {
        const ch = channels.get(name);
        if (!ch) continue;
        const wasMember = ch.members.delete(id);
        ch.watchers.delete(id);
        ch.joinedAt.delete(id);
        scheduleChannelEvictionIfEmpty(name);
        if (wasMember) {
          broadcastRosterUpdate(ch, "leave", client.alias, id);
        }
      }
      clients.delete(id);
      log(`client gone: ${id} (${client.alias})`);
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
