// Wire protocol between the per-Claude-instance plugin and the singleton broker.
// Newline-delimited JSON over a Unix domain socket at ~/.claude-channels/broker.sock.

import { homedir } from "node:os";
import { join } from "node:path";

// All broker state lives under BROKER_DIR. Override with MCP_CHANNELS_DIR to
// run an isolated broker (e.g. tests) that won't touch the user's live
// ~/.claude-channels socket. MCP_CHANNELS_SOCK overrides just the socket path.
export const BROKER_DIR = process.env.MCP_CHANNELS_DIR || join(homedir(), ".claude-channels");
export const BROKER_SOCK = process.env.MCP_CHANNELS_SOCK || join(BROKER_DIR, "broker.sock");
export const BROKER_PID = join(BROKER_DIR, "broker.pid");
export const BROKER_LOG = join(BROKER_DIR, "broker.log");

// In-memory rolling history per channel. Bumped to 1000 so a fresh chat
// session can read effectively "all" prior broadcast traffic (memory cost is
// trivial — ~100 bytes per entry). History does not survive broker restart.
export const HISTORY_LIMIT = 1000;
export const EMPTY_CHANNEL_TTL_MS = 5 * 60 * 1000;
export const CLIENT_GRACE_MS = 30 * 1000;

export type ClientId = string;

export interface ClientRegister {
  type: "register";
  reqId: number;
  sessionId: string;
  alias: string;
  pid: number;
  worktree: string;
}

export interface ClientJoin {
  type: "join";
  reqId: number;
  channel: string;
  alias?: string;
  // If true, the client joins as a stealth shadow subscriber: receives every
  // broadcast AND every whisper in the channel, but is not present in any
  // roster output and does not appear to other members. Used by the chat CLI
  // to enable a god-mode observer view for debugging agent conversations.
  watch?: boolean;
}

export interface ClientLeave {
  type: "leave";
  reqId: number;
  channel: string;
}

export interface ClientList {
  type: "list";
  reqId: number;
}

export interface ClientRoster {
  type: "roster";
  reqId: number;
  channel: string;
}

export interface ClientSend {
  type: "send";
  reqId: number;
  channel: string;
  text: string;
}

export interface ClientHistory {
  type: "history";
  reqId: number;
  channel: string;
  n?: number;
}

export interface ClientSetIdentity {
  type: "set_identity";
  reqId: number;
  alias: string;
}

export interface ClientWhisper {
  type: "whisper";
  reqId: number;
  channel: string;
  to: string;
  text: string;
}

export type ClientMsg =
  | ClientRegister
  | ClientJoin
  | ClientLeave
  | ClientList
  | ClientRoster
  | ClientSend
  | ClientHistory
  | ClientSetIdentity
  | ClientWhisper;

// Distributive Omit so each variant of ClientMsg keeps its own discriminator
// (`type`) and payload fields after stripping `reqId`.
export type ClientMsgInit = ClientMsg extends infer T
  ? T extends { reqId: number }
    ? Omit<T, "reqId">
    : never
  : never;

export interface BrokerOk {
  type: "ok";
  reqId: number;
  data?: unknown;
}

export interface BrokerError {
  type: "error";
  reqId: number;
  message: string;
}

export interface BrokerEvent {
  type: "event";
  channel: string;
  from: string;
  text: string;
  at: number;
}

export interface BrokerWhisperEvent {
  type: "whisper";
  channel: string;
  from: string;
  to: string;
  text: string;
  at: number;
}

// Fired by the broker to all members + watchers of a channel whenever the
// member roster changes (someone joined or left). Recipients use this to
// keep a live view of who is currently in the channel without polling.
export interface BrokerRosterUpdate {
  type: "roster_update";
  channel: string;
  roster: RosterEntry[];
  event: "join" | "leave";
  alias: string; // the alias of whoever just joined or left
}

export type BrokerMsg =
  | BrokerOk
  | BrokerError
  | BrokerEvent
  | BrokerWhisperEvent
  | BrokerRosterUpdate;

export interface ChannelMessage {
  from: string;
  text: string;
  at: number;
}

export interface RosterEntry {
  alias: string;
  sessionId: string;
  worktree: string;
  joinedAt: number;
}
