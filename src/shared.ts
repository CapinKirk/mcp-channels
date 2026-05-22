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

// In-memory rolling history per channel. Bumped to 10000 for the paginated-
// history era so archives have substantial recall; broker memory cost is
// trivial (~100 bytes per entry × 10k = ~1 MB per channel). History does not
// survive broker restart (persistence is roadmap).
export const HISTORY_LIMIT = 10000;
// Subchannels are usually more focused — smaller buffer cap.
export const SUBCHANNEL_HISTORY_LIMIT = 5000;
// Default messages returned on channel_join when history_n is not specified.
// Aggressive default to save input tokens on busy channels; chat / tail
// clients explicitly pass HISTORY_LIMIT to get the full dump.
export const DEFAULT_JOIN_HISTORY_N = 10;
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
  // Cap how many recent broadcasts the broker replays on join (default
  // HISTORY_LIMIT). Agents should pass a small number (or 0) to skip the
  // history dump and avoid burning input tokens on context they don't need.
  history_n?: number;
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
  // Cursor-based pagination. `before: S` returns messages with seq < S
  // (newest-first); `after: S` returns messages with seq > S (oldest-first).
  // With neither, returns the newest tail. `limit` caps each response.
  // `n` is kept as a back-compat alias for `limit`.
  before?: number;
  after?: number;
  limit?: number;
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

// --- Subchannel ops --------------------------------------------------------
//
// Subchannels live inside a parent channel. Membership is keyed by alias (not
// sessionId), so a session that restarts under the same alias is auto-reattached
// to all its subchannels in that parent. Admin (invite/kick/dissolve/archive)
// is creator-led (creatorAlias) OR a global admin (MCP_CHANNELS_ADMINS env).

export interface ClientSubchannelCreate {
  type: "subchannel_create";
  reqId: number;
  channel: string;            // parent channel
  name: string;               // unique within parent
  members?: string[];         // initial member aliases (parent-channel members only)
}

export interface ClientSubchannelInvite {
  type: "subchannel_invite";
  reqId: number;
  channel: string;
  name: string;
  alias: string;              // alias of a current parent-channel member
}

export interface ClientSubchannelKick {
  type: "subchannel_kick";
  reqId: number;
  channel: string;
  name: string;
  alias: string;
}

export interface ClientSubchannelLeave {
  type: "subchannel_leave";
  reqId: number;
  channel: string;
  name: string;
}

export interface ClientSubchannelDissolve {
  type: "subchannel_dissolve";
  reqId: number;
  channel: string;
  name: string;
}

export interface ClientSubchannelSend {
  type: "subchannel_send";
  reqId: number;
  channel: string;
  name: string;
  text: string;
}

export interface ClientSubchannelList {
  type: "subchannel_list";
  reqId: number;
  channel: string;
  // Admin-only: include every subchannel under the parent, not just those the
  // caller is a member of. Non-admin requests with all=true are rejected.
  all?: boolean;
}

export interface ClientSubchannelRoster {
  type: "subchannel_roster";
  reqId: number;
  channel: string;
  name: string;
}

export interface ClientSubchannelHistory {
  type: "subchannel_history";
  reqId: number;
  channel: string;
  name: string;
  before?: number;
  after?: number;
  limit?: number;
}

// --- Archive ops -----------------------------------------------------------

export interface ClientChannelArchive {
  type: "channel_archive";
  reqId: number;
  channel: string;
}

export interface ClientChannelUnarchive {
  type: "channel_unarchive";
  reqId: number;
  channel: string;
}

export interface ClientSubchannelArchive {
  type: "subchannel_archive";
  reqId: number;
  channel: string;
  name: string;
}

export interface ClientSubchannelUnarchive {
  type: "subchannel_unarchive";
  reqId: number;
  channel: string;
  name: string;
}

export interface ClientChannelDirectory {
  type: "channel_directory";
  reqId: number;
  include_archived?: boolean;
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
  | ClientWhisper
  | ClientSubchannelCreate
  | ClientSubchannelInvite
  | ClientSubchannelKick
  | ClientSubchannelLeave
  | ClientSubchannelDissolve
  | ClientSubchannelSend
  | ClientSubchannelList
  | ClientSubchannelRoster
  | ClientSubchannelHistory
  | ClientChannelArchive
  | ClientChannelUnarchive
  | ClientSubchannelArchive
  | ClientSubchannelUnarchive
  | ClientChannelDirectory;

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
  seq: number;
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

// Pushed to every active member of a subchannel (and to parent-channel
// observers) on each subchannel send. `audience` is a snapshot of the
// canonical memberAliases at the moment of send — the chat CLI renders this
// so humans see who the message went to (v1 audience-display).
export interface BrokerSubchannelEvent {
  type: "subchannel_event";
  channel: string;       // parent
  subchannel: string;
  from: string;
  text: string;
  at: number;
  seq: number;
  audience: string[];    // aliases of subchannel members at send time
}

// Pushed to subchannel members + parent observers on every membership change.
export interface BrokerSubchannelMembership {
  type: "subchannel_membership";
  channel: string;       // parent
  subchannel: string;
  event: "invite" | "kick" | "leave" | "dissolve" | "create";
  alias: string;         // the alias the event applies to
  memberAliases: string[]; // post-change canonical roster
  creatorAlias: string;
}

export type BrokerMsg =
  | BrokerOk
  | BrokerError
  | BrokerEvent
  | BrokerWhisperEvent
  | BrokerRosterUpdate
  | BrokerSubchannelEvent
  | BrokerSubchannelMembership;

export interface ChannelMessage {
  seq: number;
  from: string;
  text: string;
  at: number;
}

export interface RosterEntry {
  alias: string;
  sessionId: string;
  worktree: string;
  joinedAt: number;
  // True when this alias is in MCP_CHANNELS_ADMINS — has broker-wide bypass on
  // subchannel admin operations. Exposed so all members can see who's admin.
  admin?: boolean;
}

// Returned in the channel_join response, one entry per subchannel the joining
// session's alias is a member of. The session is auto-reattached to each.
export interface SubchannelJoinInfo {
  name: string;
  creatorAlias: string;
  memberAliases: string[];
  archived: boolean;
  history: ChannelMessage[];   // tail of recent (size capped by broker default)
}

export interface SubchannelMemberInfo {
  alias: string;
  online: boolean;
  joinedAt: number;
}

// Returned by subchannel_list — one entry per subchannel.
export interface SubchannelListEntry {
  name: string;
  creatorAlias: string;
  members: SubchannelMemberInfo[];
  messageCount: number;
  lastActivityAt: number;
  archived: boolean;
}
