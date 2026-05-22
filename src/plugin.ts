#!/usr/bin/env node
// Per-Claude-instance MCP plugin. Exposes 6 channel_* tools, connects to the
// local broker (auto-spawning it if missing), and surfaces inbound channel
// events back into the Claude session via MCP logging notifications.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Socket } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  BROKER_DIR,
  BROKER_SOCK,
  HISTORY_LIMIT,
  type BrokerEvent,
  type BrokerMsg,
  type BrokerWhisperEvent,
  type ClientMsgInit,
} from "./shared.js";

type InboundPush =
  | (Omit<BrokerEvent, "type"> & { kind: "broadcast" })
  | (Omit<BrokerWhisperEvent, "type"> & { kind: "whisper" });

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ---------------------------------------------------------------------------
// Broker client
// ---------------------------------------------------------------------------

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

class BrokerClient {
  private socket: Socket | null = null;
  private buf = "";
  private nextReqId = 1;
  private pending = new Map<number, PendingRequest>();
  private onPush: (push: InboundPush) => void;
  private connecting: Promise<void> | null = null;

  readonly sessionId: string;
  readonly worktree: string;
  alias: string;

  constructor(opts: {
    onPush: (push: InboundPush) => void;
    alias: string;
    worktree: string;
  }) {
    this.onPush = opts.onPush;
    this.alias = opts.alias;
    this.worktree = opts.worktree;
    this.sessionId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  }

  async ensureConnected(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        await this.tryConnect();
      } catch {
        await this.spawnBroker();
        await this.waitForSocket();
        await this.tryConnect();
      }
      await this.register();
    })();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private tryConnect(): Promise<void> {
    return new Promise((resolveP, rejectP) => {
      const sock = new Socket();
      const onError = (err: Error) => {
        sock.removeAllListeners();
        rejectP(err);
      };
      sock.once("error", onError);
      sock.connect(BROKER_SOCK, () => {
        sock.removeListener("error", onError);
        this.attach(sock);
        resolveP();
      });
    });
  }

  private attach(sock: Socket): void {
    this.socket = sock;
    sock.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        try {
          this.onMsg(JSON.parse(line) as BrokerMsg);
        } catch {
          // malformed line — ignore
        }
      }
    });
    sock.on("close", () => {
      this.socket = null;
      for (const [, p] of this.pending) p.reject(new Error("broker connection closed"));
      this.pending.clear();
    });
    sock.on("error", () => {
      /* handled via close */
    });
  }

  private onMsg(msg: BrokerMsg): void {
    if (msg.type === "event") {
      this.onPush({
        kind: "broadcast",
        channel: msg.channel,
        from: msg.from,
        text: msg.text,
        at: msg.at,
        seq: msg.seq,
      });
      return;
    }
    if (msg.type === "whisper") {
      this.onPush({
        kind: "whisper",
        channel: msg.channel,
        from: msg.from,
        to: msg.to,
        text: msg.text,
        at: msg.at,
      });
      return;
    }
    // The plugin (Claude-side) does not currently surface roster_update
    // pushes into the agent — those are consumed by the chat CLI for live
    // roster display. Agents can call channel_roster on demand.
    if (msg.type === "roster_update") return;
    const p = this.pending.get(msg.reqId);
    if (!p) return;
    this.pending.delete(msg.reqId);
    if (msg.type === "ok") p.resolve(msg.data);
    else p.reject(new Error(msg.message));
  }

  private async spawnBroker(): Promise<void> {
    mkdirSync(BROKER_DIR, { recursive: true });
    const brokerJs = resolve(__dirname, "broker.js");
    const target = existsSync(brokerJs) ? brokerJs : resolve(__dirname, "broker.ts");
    const cmd = target.endsWith(".ts") ? "tsx" : process.execPath;
    const args = target.endsWith(".ts") ? [target] : [target];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
  }

  private waitForSocket(timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    return new Promise((resolveP, rejectP) => {
      const tick = () => {
        if (existsSync(BROKER_SOCK)) return resolveP();
        if (Date.now() - start > timeoutMs) return rejectP(new Error("broker did not start in time"));
        setTimeout(tick, 50);
      };
      tick();
    });
  }

  private send<T = unknown>(msg: ClientMsgInit): Promise<T> {
    if (!this.socket) return Promise.reject(new Error("not connected"));
    const reqId = this.nextReqId++;
    return new Promise<T>((resolveP, rejectP) => {
      this.pending.set(reqId, {
        resolve: (data) => resolveP(data as T),
        reject: rejectP,
      });
      this.socket!.write(JSON.stringify({ ...msg, reqId }) + "\n");
    });
  }

  private async register(): Promise<void> {
    await this.send({
      type: "register",
      sessionId: this.sessionId,
      alias: this.alias,
      pid: process.pid,
      worktree: this.worktree,
    } as ClientMsgInit);
  }

  async call<T = unknown>(msg: ClientMsgInit): Promise<T> {
    await this.ensureConnected();
    return this.send<T>(msg);
  }
}

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

const defaultAlias = (() => {
  const cwd = process.cwd();
  const base = cwd.split("/").pop() || "claude";
  return process.env.MCP_CHANNELS_ALIAS || base;
})();

const server = new Server(
  { name: "mcp-channels", version: "0.1.0" },
  {
    capabilities: {
      tools: {},
      // Claude Code's Channels feature: enables this MCP server to push
      // asynchronous events as in-band `<channel source="mcp-channels" ...>`
      // tags into the running Claude session, provided the session was
      // started with `claude --channels server:mcp-channels` (or the `yoloc`
      // alias which sets it). Per Claude Code docs, channels are an
      // experimental capability keyed under "claude/channel".
      experimental: { "claude/channel": {} },
    },
  },
);

// Push inbound channel traffic into the Claude session via the Claude Code
// Channels feature. The MCP server emits a `notifications/claude/channel`
// notification; Claude Code converts it into a `<channel>` tag visible to
// the model in the current turn — no polling required.
//
// `content` is the human-readable line; `meta` becomes XML attributes
// (channel, from, to?, kind, at) so the model can route on structure.
//
// Falls back to a no-op if --channels was not enabled at session start (the
// notification is silently ignored by Claude Code). In that case, agents can
// still poll via channel_history.
function pushToClaude(push: InboundPush): void {
  const at = new Date(push.at).toISOString();
  const params =
    push.kind === "broadcast"
      ? {
          content: `[${push.channel}] ${push.from}: ${push.text}`,
          meta: {
            channel: push.channel,
            from: push.from,
            kind: "broadcast",
            seq: String(push.seq),
            at,
          },
        }
      : {
          content: `[${push.channel}] ${push.from} → ${push.to}: ${push.text}`,
          meta: {
            channel: push.channel,
            from: push.from,
            to: push.to,
            kind: "whisper",
            at,
          },
        };
  // Cast to any: notifications/claude/channel is a Claude-Code-specific
  // method not in the MCP base spec, so the SDK's ServerNotification union
  // doesn't include it. The transport layer accepts arbitrary JSON-RPC
  // notifications regardless.
  server
    .notification({
      method: "notifications/claude/channel",
      params,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    .catch(() => undefined);
}

const broker = new BrokerClient({
  onPush: pushToClaude,
  alias: defaultAlias,
  worktree: process.cwd(),
});

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "channel_join",
    description:
      "Subscribe this Claude session to a named channel for cross-session coordination (intra-worktree teammates, sibling Claude sessions, or terminal-side observers). Creates the channel if new. Returns the current roster (other sessions present) and the tail of recent broadcast history (default last 10 messages; pass history_n to change).\n\n" +
      "INBOUND TRAFFIC ARRIVES AUTOMATICALLY. After joining, every broadcast and every whisper addressed to this session is delivered IN-BAND as a `<channel source=\"mcp-channels\" channel=\"<name>\" from=\"<alias>\" kind=\"broadcast|whisper\" [to=\"<alias>\"] seq=\"<n>\" at=\"<iso8601>\">...</channel>` tag in the conversation context. Treat each `<channel>` tag as a fresh message from a teammate — read it, decide if it needs acknowledgement or action, and respond inline. DO NOT poll channel_history in a loop; the push is automatic.\n\n" +
      "Push requires the session to have been started with `claude --channels server:mcp-channels` (e.g. via the `yoloc` shell alias). If pushes are not arriving, the session was launched without the flag — channel_history is then the only way to read traffic.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel name. Use a stable, descriptive slug (e.g. 'gl-module', 'spartan-revamp')." },
        alias: {
          type: "string",
          description:
            "Optional display name for this session inside the channel. Prefer setting it once up-front via channel_set_identity rather than per-join.",
        },
        history_n: {
          type: "integer",
          minimum: 0,
          description:
            "How many recent broadcasts to replay on join. Default 10 (low to save input tokens). Pass 0 to skip the dump entirely (useful when you only care about live traffic going forward). Pass a higher number for catch-up.",
        },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_leave",
    description: "Unsubscribe this session from a channel. After leaving, no further inbound `<channel>` tags for this channel will arrive.",
    inputSchema: {
      type: "object",
      properties: { channel: { type: "string" } },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_list",
    description: "List channels this session is currently subscribed to, with peers in each. Useful for confirming which channels are wired up before sending.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "channel_send",
    description:
      "Broadcast a message to every other subscriber in the channel. Fire-and-forget — peers offline at send time do not receive it (they will see it in channel_history if they join later, since broadcasts are kept in a rolling 10000-message buffer). Subscribers see your message arrive as a `<channel kind=\"broadcast\" from=\"<your-alias>\" seq=\"<n>\">` tag in their conversation.\n\n" +
      "USE NEWLINES (`\\n`) for multi-paragraph or structured updates. The text is delivered verbatim and rendered with paragraph breaks — without `\\n` your message becomes a wall of word-wrapped text that's hard to scan. For status updates, prefer short paragraphs separated by blank lines, e.g. `Phase 5 complete.\\n\\nNext: PO arbitrate.\\n\\nNo blockers.` instead of one long sentence.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        text: { type: "string" },
      },
      required: ["channel", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_roster",
    description: "List who is currently subscribed to a channel (their aliases and session IDs). Call this before channel_whisper to confirm the target peer is present, or to discover which feature-aliases are active for intra-worktree coordination.",
    inputSchema: {
      type: "object",
      properties: { channel: { type: "string" } },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_history",
    description:
      `Fetch broadcast messages from a channel with cursor-based pagination. Returns ` +
      `{messages: ChannelMessage[], hasMore: boolean}. Each message carries its broker-assigned ` +
      `seq (monotonic per channel) so you can page without re-fetching.\n\n` +
      `USAGE PATTERNS:\n` +
      `- Newest tail: call with just {channel, limit:N} → returns the latest N.\n` +
      `- Page back from a known point: {channel, before: <lowestSeqSeen>, limit:N}.\n` +
      `- Forward catch-up (you were offline): {channel, after: <highestSeqSeen>, limit:N}.\n\n` +
      `Defaults: limit=20, max=200 per call. Broker keeps up to ${HISTORY_LIMIT} messages per channel in memory.\n\n` +
      `THIS IS A FALLBACK / DRILL-DOWN TOOL. Under normal operation, inbound traffic arrives ` +
      `automatically as <channel> tags after channel_join — don't poll in a loop. Use channel_history ` +
      `to look up something specific OR catch up after a session restart.\n\n` +
      `TOKEN-SAVING PATTERN: for searches or summaries over large history, **spawn a general-purpose ` +
      `subagent** and have IT call channel_history with pagination. The subagent loads, searches/summarizes, ` +
      `and returns just the summary to you — raw history never enters your conversation context, so you ` +
      `pay tokens only for the answer, not the messages. Whispers are never stored in history.`,
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        before: { type: "integer", minimum: 1, description: "Return messages with seq < before (newest-first slice; use for backward paging)." },
        after: { type: "integer", minimum: 0, description: "Return messages with seq > after (oldest-first slice; use for forward catch-up from a known seq)." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Cap on messages returned. Default 20, max 200." },
        n: { type: "integer", minimum: 1, maximum: 200, description: "Back-compat alias for `limit`." },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_whisper",
    description:
      "Send a direct message to one specific peer inside a channel — like a Slack DM scoped to channel co-membership. Both sender and recipient must currently be in the channel. The message is delivered to the named recipient and to any observers (members who joined with watch=true). It is NOT stored in history (ephemeral). The recipient sees your message arrive as a `<channel kind=\"whisper\" from=\"<your-alias>\" to=\"<their-alias>\">` tag in their conversation. Use channel_roster first to confirm the target alias is present — sending to an absent alias is rejected with an error.\n\n" +
      "USE NEWLINES (`\\n`) for multi-line content. Newlines are preserved end-to-end.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        to: { type: "string", description: "The recipient's alias as shown in channel_roster." },
        text: { type: "string" },
      },
      required: ["channel", "to", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_set_identity",
    description:
      "Set this session's display name (alias) for all channels. Call this ONCE near session start, before joining any channels, with a name that identifies what this session represents — typically the feature slug being worked on (e.g. 'w0-gl-foundation', 'spartan-revamp'). Peers in any joined channel will see this name as the `from` attribute on your broadcasts and whispers.\n\n" +
      "Recommended setup sequence for intra-worktree coordination: (1) channel_set_identity('<feature-slug>'), (2) channel_join('<team-channel>'), (3) listen for inbound `<channel>` tags and respond via channel_send / channel_whisper.\n\n" +
      "Fails if the alias collides with another peer already in any channel this session is in. The broker enforces alias uniqueness per channel to prevent two sessions impersonating the same identity.",
    inputSchema: {
      type: "object",
      properties: {
        alias: { type: "string", minLength: 1 },
      },
      required: ["alias"],
      additionalProperties: false,
    },
  },
] as const;

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

function ok(data: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function err(message: string) {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments || {}) as Record<string, unknown>;
  try {
    switch (req.params.name) {
      case "channel_join": {
        const channel = String(args.channel || "");
        const alias = args.alias ? String(args.alias) : undefined;
        const history_n =
          typeof args.history_n === "number" ? args.history_n : undefined;
        if (!channel) return err("channel is required");
        if (alias) broker.alias = alias;
        const data = await broker.call({ type: "join", channel, alias, history_n });
        return ok(data);
      }
      case "channel_leave": {
        const channel = String(args.channel || "");
        if (!channel) return err("channel is required");
        const data = await broker.call({ type: "leave", channel });
        return ok(data ?? { left: channel });
      }
      case "channel_list": {
        const data = await broker.call({ type: "list" });
        return ok(data);
      }
      case "channel_send": {
        const channel = String(args.channel || "");
        const text = String(args.text || "");
        if (!channel || !text) return err("channel and text are required");
        const data = await broker.call({ type: "send", channel, text });
        return ok(data);
      }
      case "channel_roster": {
        const channel = String(args.channel || "");
        if (!channel) return err("channel is required");
        const data = await broker.call({ type: "roster", channel });
        return ok(data);
      }
      case "channel_history": {
        const channel = String(args.channel || "");
        const before = typeof args.before === "number" ? args.before : undefined;
        const after = typeof args.after === "number" ? args.after : undefined;
        const limit = typeof args.limit === "number" ? args.limit : undefined;
        const n = typeof args.n === "number" ? args.n : undefined;
        if (!channel) return err("channel is required");
        const data = await broker.call({
          type: "history",
          channel,
          before,
          after,
          limit,
          n,
        });
        return ok(data);
      }
      case "channel_whisper": {
        const channel = String(args.channel || "");
        const to = String(args.to || "");
        const text = String(args.text || "");
        if (!channel || !to || !text) return err("channel, to, and text are required");
        const data = await broker.call({ type: "whisper", channel, to, text });
        return ok(data);
      }
      case "channel_set_identity": {
        const alias = String(args.alias || "");
        if (!alias) return err("alias is required");
        const data = await broker.call({ type: "set_identity", alias });
        broker.alias = alias;
        return ok(data);
      }
      default:
        return err(`unknown tool: ${req.params.name}`);
    }
  } catch (e) {
    return err((e as Error).message);
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Eagerly connect to the broker so the first tool call doesn't pay startup latency.
  broker.ensureConnected().catch(() => {
    // first tool call will retry and surface the error
  });
}

main().catch((err) => {
  process.stderr.write(`mcp-channels plugin failed to start: ${(err as Error).message}\n`);
  process.exit(1);
});
