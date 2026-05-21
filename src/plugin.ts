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
  { capabilities: { tools: {}, logging: {} } },
);

// Push inbound channel pushes into the Claude session. MCP logging
// notifications are the standard surface that Claude Code listens on for
// channel-style pushes; if a future Claude Code release exposes a dedicated
// channel-publish API, swap this single function.
function pushToClaude(push: InboundPush): void {
  if (push.kind === "broadcast") {
    server
      .sendLoggingMessage({
        level: "info",
        logger: `channel:${push.channel}`,
        data: {
          channel: push.channel,
          from: push.from,
          text: push.text,
          at: new Date(push.at).toISOString(),
        },
      })
      .catch(() => undefined);
  } else {
    server
      .sendLoggingMessage({
        level: "info",
        logger: `whisper:${push.channel}`,
        data: {
          kind: "whisper",
          channel: push.channel,
          from: push.from,
          to: push.to,
          text: push.text,
          at: new Date(push.at).toISOString(),
        },
      })
      .catch(() => undefined);
  }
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
      "Subscribe this Claude session to a named channel. Creates the channel if it is new. Returns the current roster and recent history.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel name." },
        alias: {
          type: "string",
          description:
            "Optional display name for this session inside the channel. Defaults to the worktree basename.",
        },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_leave",
    description: "Unsubscribe this session from a channel.",
    inputSchema: {
      type: "object",
      properties: { channel: { type: "string" } },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_list",
    description: "List channels this session is currently subscribed to, with peers in each.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "channel_send",
    description:
      "Broadcast a message to every other subscriber in the channel. Fire-and-forget — peers offline at send time do not receive it.",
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
    description: "List who is currently subscribed to a channel.",
    inputSchema: {
      type: "object",
      properties: { channel: { type: "string" } },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_history",
    description: `Fetch recent messages from a channel (up to ${HISTORY_LIMIT}).`,
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string" },
        n: { type: "integer", minimum: 1, maximum: HISTORY_LIMIT },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "channel_whisper",
    description:
      "Send a direct message to one specific peer inside a channel. Both sender and recipient must currently be in the channel. The message is not stored in history and is delivered only to the named recipient (other channel members do not see it). Fire-and-forget — if the recipient is offline at send-time, the whisper is rejected. Use channel_roster first to confirm the target alias is present.",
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
      "Set this session's display name (alias) for all channels. Call once near session start so peers see a meaningful identity (e.g., the feature slug this session is working on) instead of the worktree-derived default. Fails if the alias collides with another peer in any channel this session is already in.",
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
        if (!channel) return err("channel is required");
        if (alias) broker.alias = alias;
        const data = await broker.call({ type: "join", channel, alias });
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
        const n = args.n ? Number(args.n) : undefined;
        if (!channel) return err("channel is required");
        const data = await broker.call({ type: "history", channel, n });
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
