#!/usr/bin/env node
// Read-only viewer for a channel. Connects to the broker as a normal client
// (visible in the roster as "tail-<host>-<pid>") and prints every inbound
// event to stdout. History is printed once on attach, then live events stream
// as they arrive. Ctrl-C exits cleanly.
//
// Usage:
//   mcp-channels-tail <channel> [--no-history] [--alias <name>]

import { Socket } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostname } from "node:os";
import {
  BROKER_DIR,
  BROKER_SOCK,
  type BrokerMsg,
  type ChannelMessage,
} from "./shared.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

function usage(code: number): never {
  process.stderr.write(
    `usage: mcp-channels-tail <channel> [--no-history] [--alias <name>]\n`,
  );
  process.exit(code);
}

const argv = process.argv.slice(2);
let channel = "";
let printHistory = true;
let alias = `tail-${hostname()}-${process.pid}`;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--no-history") printHistory = false;
  else if (a === "--alias") alias = argv[++i] ?? usage(2);
  else if (a === "-h" || a === "--help") usage(0);
  else if (a.startsWith("--")) {
    process.stderr.write(`unknown flag: ${a}\n`);
    usage(2);
  } else if (!channel) channel = a;
  else usage(2);
}

if (!channel) usage(2);

// ---------------------------------------------------------------------------
// ANSI styling
// ---------------------------------------------------------------------------

const useColor = process.stdout.isTTY;
const c = {
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  magenta: (s: string) => (useColor ? `\x1b[35m${s}\x1b[0m` : s),
};

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function printLine(ts: number, from: string, text: string): void {
  process.stdout.write(
    `${c.dim(fmtTime(ts))}  ${c.cyan(c.bold(from))}  ${text}\n`,
  );
}

function printWhisper(ts: number, from: string, to: string, text: string): void {
  process.stdout.write(
    `${c.dim(fmtTime(ts))}  ${c.magenta(c.bold(from))} ${c.magenta("→")} ${c.magenta(c.bold(to))}  ${text}\n`,
  );
}

// ---------------------------------------------------------------------------
// broker auto-spawn (in case nothing is listening yet)
// ---------------------------------------------------------------------------

async function spawnBroker(): Promise<void> {
  mkdirSync(BROKER_DIR, { recursive: true });
  const brokerJs = resolve(__dirname, "broker.js");
  const target = existsSync(brokerJs) ? brokerJs : resolve(__dirname, "broker.ts");
  const cmd = target.endsWith(".ts") ? "tsx" : process.execPath;
  const child = spawn(cmd, [target], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (existsSync(BROKER_SOCK)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("broker did not start within 3s");
}

// ---------------------------------------------------------------------------
// connect + register + join + stream
// ---------------------------------------------------------------------------

function connect(): Promise<Socket> {
  return new Promise((resolveP, rejectP) => {
    const sock = new Socket();
    const onErr = (err: Error) => {
      sock.removeAllListeners();
      rejectP(err);
    };
    sock.once("error", onErr);
    sock.connect(BROKER_SOCK, () => {
      sock.removeListener("error", onErr);
      resolveP(sock);
    });
  });
}

async function ensureConnected(): Promise<Socket> {
  try {
    return await connect();
  } catch {
    await spawnBroker();
    return await connect();
  }
}

interface Pending {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

async function main(): Promise<void> {
  const sock = await ensureConnected();
  let buf = "";
  let nextId = 1;
  const pending = new Map<number, Pending>();

  sock.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: BrokerMsg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "event") {
        printLine(msg.at, msg.from, msg.text);
      } else if (msg.type === "whisper") {
        printWhisper(msg.at, msg.from, msg.to, msg.text);
      } else {
        const p = pending.get(msg.reqId);
        if (!p) continue;
        pending.delete(msg.reqId);
        if (msg.type === "ok") p.resolve(msg.data);
        else p.reject(new Error(msg.message));
      }
    }
  });

  sock.on("close", () => {
    process.stderr.write(c.red("broker connection closed\n"));
    process.exit(1);
  });

  function call<T = unknown>(body: object): Promise<T> {
    const reqId = nextId++;
    return new Promise<T>((resolveP, rejectP) => {
      pending.set(reqId, {
        resolve: (d) => resolveP(d as T),
        reject: rejectP,
      });
      sock.write(JSON.stringify({ ...body, reqId }) + "\n");
    });
  }

  await call({
    type: "register",
    sessionId: `tail-${process.pid}`,
    alias,
    pid: process.pid,
    worktree: process.cwd(),
  });

  const joinResult = await call<{
    channel: string;
    roster: { alias: string }[];
    history: ChannelMessage[];
  }>({ type: "join", channel });

  const peers = joinResult.roster.map((r) => r.alias).filter((a) => a !== alias);
  process.stderr.write(
    c.dim(
      `tailing ${c.bold(channel)} as ${c.bold(alias)} (peers: ${peers.length ? peers.join(", ") : "none"})\n`,
    ),
  );

  if (printHistory && joinResult.history.length > 0) {
    process.stderr.write(c.dim(`--- ${joinResult.history.length} historical message(s) ---\n`));
    for (const m of joinResult.history) printLine(m.at, m.from, m.text);
    process.stderr.write(c.dim(`--- live ---\n`));
  } else {
    process.stderr.write(c.dim(`(waiting for messages — Ctrl-C to exit)\n`));
  }

  const shutdown = () => {
    process.stderr.write(c.dim(`\nleaving ${channel}…\n`));
    call({ type: "leave", channel })
      .catch(() => undefined)
      .finally(() => {
        sock.end();
        process.exit(0);
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  process.stderr.write(c.red(`tail failed: ${(err as Error).message}\n`));
  process.exit(1);
});
