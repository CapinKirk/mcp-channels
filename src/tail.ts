#!/usr/bin/env node
// Read-only viewer for a channel. Connects to the broker as a normal client
// (visible in the roster as "tail-<host>-<pid>") and prints every inbound
// event to stdout. History is printed once on attach, then live events stream
// as they arrive. Ctrl-C exits cleanly.
//
// Usage:
//   mcp-channels-tail <channel> [--no-history] [--alias <name>] [--no-icons] [--no-color]

import { hostname } from "node:os";
import { ensureConnected, makeClient } from "./broker-client.js";
import {
  ANSI,
  applyMarkdown,
  fmtTime,
  icon,
  paintAlias,
  setColorEnabled,
  setIconsEnabled,
} from "./colors.js";
import { HISTORY_LIMIT, type ChannelMessage } from "./shared.js";

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

function usage(code: number): never {
  process.stderr.write(
    `usage: mcp-channels-tail <channel> [--no-history] [--alias <name>] [--no-icons] [--no-color]\n`,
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
  else if (a === "--no-icons") setIconsEnabled(false);
  else if (a === "--no-color") setColorEnabled(false);
  else if (a === "--alias") alias = argv[++i] ?? usage(2);
  else if (a === "-h" || a === "--help") usage(0);
  else if (a.startsWith("--")) {
    process.stderr.write(`unknown flag: ${a}\n`);
    usage(2);
  } else if (!channel) channel = a;
  else usage(2);
}

if (!channel) usage(2);

function printLine(ts: number, from: string, text: string): void {
  process.stdout.write(`${ANSI.dim(fmtTime(ts))}  ${icon("broadcast")} ${paintAlias(from)}  ${applyMarkdown(text)}\n`);
}

function printWhisper(ts: number, from: string, to: string, text: string): void {
  // In tail (no watch mode), the only whispers received are ones addressed to
  // the tail's own alias — render with the inbound-whisper glyph.
  process.stdout.write(
    `${ANSI.dim(fmtTime(ts))}  ${icon("whisperIn")} ${paintAlias(from)} ${ANSI.magenta("→")} ${paintAlias(to)}  ${applyMarkdown(text)}\n`,
  );
}

function printSubchannel(ts: number, parent: string, subname: string, from: string, text: string, audience: string[]): void {
  const aud = audience.length
    ? ANSI.dim(`  (audience: ${audience.map((a) => "@" + a).join(", ")})`)
    : "";
  process.stdout.write(
    `${ANSI.dim(fmtTime(ts))}  ${icon("broadcast")} ${paintAlias(from)} → #${parent}/${subname}  ${applyMarkdown(text)}${aud}\n`,
  );
}

async function main(): Promise<void> {
  const sock = await ensureConnected();
  const client = makeClient(sock);

  client.onPush((msg) => {
    if (msg.type === "event") printLine(msg.at, msg.from, msg.text);
    else if (msg.type === "whisper") printWhisper(msg.at, msg.from, msg.to, msg.text);
    else if (msg.type === "subchannel_event") {
      printSubchannel(msg.at, msg.channel, msg.subchannel, msg.from, msg.text, msg.audience);
    }
    // subchannel_membership: read-only feed has no live roster to update; ignore.
  });

  sock.on("close", () => {
    process.stderr.write(ANSI.red("broker connection closed\n"));
    process.exit(1);
  });

  await client.call({
    type: "register",
    sessionId: `tail-${process.pid}`,
    alias,
    pid: process.pid,
    worktree: process.cwd(),
  });

  // Tail is human-facing — pull the full history unless --no-history was set.
  // Broker default is small (token-saving for agents); tail explicitly opts
  // in for the full dump.
  const joinResult = await client.call<{
    channel: string;
    roster: { alias: string }[];
    history: ChannelMessage[];
  }>({ type: "join", channel, history_n: printHistory ? HISTORY_LIMIT : 0 });

  const peers = joinResult.roster.map((r) => r.alias).filter((a) => a !== alias);
  process.stderr.write(
    ANSI.dim(
      `${icon("info")} tailing ${ANSI.bold(channel)} as ${ANSI.bold(alias)} (peers: ${peers.length ? peers.join(", ") : "none"})\n`,
    ),
  );

  if (printHistory && joinResult.history.length > 0) {
    process.stderr.write(ANSI.dim(`--- ${joinResult.history.length} historical message(s) ---\n`));
    for (const m of joinResult.history) printLine(m.at, m.from, m.text);
    process.stderr.write(ANSI.dim(`--- live ---\n`));
  } else {
    process.stderr.write(ANSI.dim(`(waiting for messages — Ctrl-C to exit)\n`));
  }

  const shutdown = () => {
    process.stderr.write(ANSI.dim(`\nleaving ${channel}…\n`));
    client
      .call({ type: "leave", channel })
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
  process.stderr.write(ANSI.red(`tail failed: ${(err as Error).message}\n`));
  process.exit(1);
});
