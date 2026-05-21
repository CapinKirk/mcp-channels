#!/usr/bin/env node
// Interactive shell for mcp-channels. Joins a channel (by default in stealth
// watch mode), prints every broadcast and every whisper visible to the
// session, and accepts user input on the bottom-line prompt. Plain text is
// broadcast to the channel; slash commands route to whisper, roster, history,
// quit, help.
//
// Usage:
//   mcp-channels-chat <channel> [--alias <name>] [--no-watch] [--no-history]
//                               [--no-icons] [--no-color]

import { hostname } from "node:os";
import readline from "node:readline";
import { ensureConnected, makeClient } from "./broker-client.js";
import {
  ANSI,
  fmtTime,
  icon,
  paintAlias,
  paintChannel,
  rep,
  setColorEnabled,
  setIconsEnabled,
  visibleLen,
} from "./colors.js";
import type { BrokerMsg, ChannelMessage, RosterEntry } from "./shared.js";

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

function usage(code: number): never {
  process.stderr.write(
    `usage: mcp-channels-chat <channel> [--alias <name>] [--no-watch] [--no-history] [--no-icons] [--no-color]\n`,
  );
  process.exit(code);
}

const argv = process.argv.slice(2);
let channel = "";
let alias = `chat-${hostname()}-${process.pid}`;
let watch = true;
let printHistory = true;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--no-watch") watch = false;
  else if (a === "--no-history") printHistory = false;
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

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Boxed-message renderer
// ---------------------------------------------------------------------------
//
// Visual structure per message:
//
//     ─────────────────────────────────────────────────────────────────
//      21:32:01     @elite-gl     →     #gl-module
//                   ╭───────────────────────────────────────╮
//                   │  build is green on main               │
//                   ╰───────────────────────────────────────╯
//
// - Top separator (full terminal width) groups consecutive messages visually.
// - Header has wide spacing between time / sender / arrow / destination.
// - Body sits in a rounded box, indented under the sender, with 2 spaces of
//   horizontal padding inside.
// - Long lines wrap at word boundaries to fit the box width.
//
// Status lines (/help output, roster dumps, join confirmations, errors) stay
// as single dim lines — never boxed.

const HEADER_INDENT = " ";
const BOX_INDENT = "             "; // visually aligns under the sender column
const BOX_MIN_WIDTH = 32;
const BOX_MAX_WIDTH = 100;

function termWidth(): number {
  return process.stdout.columns ?? 80;
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (rawLine.length === 0) {
      out.push("");
      continue;
    }
    const words = rawLine.split(/(\s+)/);
    let cur = "";
    for (const w of words) {
      if (cur.length + w.length <= width) {
        cur += w;
      } else if (w.trim() === "") {
        if (cur) {
          out.push(cur);
          cur = "";
        }
      } else if (cur === "") {
        // single word longer than width — hard-break it
        let rest = w;
        while (rest.length > width) {
          out.push(rest.slice(0, width));
          rest = rest.slice(width);
        }
        cur = rest;
      } else {
        out.push(cur);
        cur = w.trimStart();
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

function padRight(s: string, target: number): string {
  const v = visibleLen(s);
  return v >= target ? s : s + " ".repeat(target - v);
}

function topSeparator(): string {
  return ANSI.dim(rep("─", termWidth()));
}

function renderMessage(opts: {
  ts: number;
  fromAlias: string;
  destination: { kind: "channel" | "alias"; name: string };
  text: string;
}): string {
  const fromTag = paintAlias(opts.fromAlias);
  const destTag =
    opts.destination.kind === "channel"
      ? paintChannel(opts.destination.name)
      : paintAlias(opts.destination.name);
  const arrow = ANSI.dim("→");
  const ts = ANSI.dim(fmtTime(opts.ts));

  // Wide spacing between the header components.
  const header = `${HEADER_INDENT}${ts}     ${fromTag}     ${arrow}     ${destTag}`;

  // Box body — determine width. Layout per line:
  //
  //     │  <padded text to `inner` chars>  │
  //
  // Two-space padding each side of the text. Top/bottom rules span the same
  // visible width as the body, so the box stays rectangular.
  const PAD = 2;
  const innerCap = Math.max(
    BOX_MIN_WIDTH,
    Math.min(BOX_MAX_WIDTH, termWidth() - BOX_INDENT.length - 2 - PAD * 2),
  );
  const wrapped = wrap(opts.text, innerCap);
  const longest = wrapped.reduce((m, l) => Math.max(m, l.length), 0);
  const inner = Math.max(BOX_MIN_WIDTH, Math.min(innerCap, longest));
  const barWidth = inner + PAD * 2;
  const top = `${BOX_INDENT}${ANSI.dim("╭" + rep("─", barWidth) + "╮")}`;
  const bottom = `${BOX_INDENT}${ANSI.dim("╰" + rep("─", barWidth) + "╯")}`;
  const sides = ANSI.dim("│");
  const padSpaces = " ".repeat(PAD);
  const body = wrapped
    .map((line) => `${BOX_INDENT}${sides}${padSpaces}${padRight(line, inner)}${padSpaces}${sides}`)
    .join("\n");

  return `${topSeparator()}\n${header}\n${top}\n${body}\n${bottom}`;
}

function broadcastBox(ts: number, fromAlias: string, channel: string, text: string): string {
  return renderMessage({
    ts,
    fromAlias,
    destination: { kind: "channel", name: channel },
    text,
  });
}

function whisperBox(ts: number, fromAlias: string, toAlias: string, text: string): string {
  return renderMessage({
    ts,
    fromAlias,
    destination: { kind: "alias", name: toAlias },
    text,
  });
}

function statusLine(text: string): string {
  return `${ANSI.dim(icon("info"))} ${ANSI.dim(text)}`;
}

function errorLine(text: string): string {
  return `${ANSI.red(icon("error"))} ${ANSI.red(text)}`;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const sock = await ensureConnected();
  const client = makeClient(sock);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
    prompt: `${paintAlias(alias)}${ANSI.dim(" ›")} `,
  });

  let closed = false;

  // Emit a line above the prompt without corrupting whatever the user is
  // currently typing. Standard Node.js pattern: clear the input line, write
  // the message, re-render the prompt with the buffered input restored.
  function emit(text: string): void {
    if (closed) {
      process.stdout.write(text + "\n");
      return;
    }
    readline.cursorTo(process.stdout, 0);
    readline.clearLine(process.stdout, 0);
    process.stdout.write(text + "\n");
    try {
      rl.prompt(true);
    } catch {
      // readline may be in the process of closing
    }
  }

  client.onPush((msg: BrokerMsg) => {
    if (msg.type === "event") {
      emit(broadcastBox(msg.at, msg.from, msg.channel, msg.text));
    } else if (msg.type === "whisper") {
      // Destination of a whisper is always the recipient alias, regardless of
      // whether we sent it, received it, or are observing it via watch mode.
      emit(whisperBox(msg.at, msg.from, msg.to, msg.text));
    }
  });

  sock.on("close", () => {
    emit(errorLine("broker connection closed"));
    process.exit(1);
  });

  // Register + join.
  await client.call({
    type: "register",
    sessionId: `chat-${process.pid}`,
    alias,
    pid: process.pid,
    worktree: process.cwd(),
  });

  const joinResult = await client.call<{
    channel: string;
    watch: boolean;
    roster: RosterEntry[];
    history: ChannelMessage[];
  }>({ type: "join", channel, alias, watch });

  const verb = joinResult.watch ? "watching" : "joined";
  emit(statusLine(`${verb} ${paintChannel(channel)} as ${paintAlias(alias)}`));
  if (joinResult.roster.length > 0) {
    const names = joinResult.roster.map((r) => paintAlias(r.alias)).join(", ");
    emit(statusLine(`roster: ${names}`));
  } else {
    emit(statusLine("roster: (empty)"));
  }
  if (printHistory && joinResult.history.length > 0) {
    emit(ANSI.dim(`--- ${joinResult.history.length} historical message(s) ---`));
    for (const m of joinResult.history) emit(broadcastBox(m.at, m.from, channel, m.text));
    emit(ANSI.dim(`--- live ---`));
  }
  emit(statusLine(`type a message to broadcast, or /help for commands`));

  // -------------------------------------------------------------------------
  // input dispatch
  // -------------------------------------------------------------------------

  async function handleInput(raw: string): Promise<void> {
    const line = raw.trim();
    if (!line) return;

    if (!line.startsWith("/")) {
      try {
        await client.call({ type: "send", channel, text: line });
        // Echo our own broadcast locally — the broker doesn't echo to sender.
        emit(broadcastBox(Date.now(), alias, channel, line));
      } catch (err) {
        emit(errorLine((err as Error).message));
      }
      return;
    }

    const parts = line.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    switch (cmd) {
      case "/help":
      case "/?": {
        emit(statusLine("commands:"));
        emit(ANSI.dim("  <text>                 broadcast to the channel"));
        emit(ANSI.dim("  /w <alias> <text>      whisper to one peer"));
        emit(ANSI.dim("  /whisper <alias> <text>  alias for /w"));
        emit(ANSI.dim("  /who                   show channel roster"));
        emit(ANSI.dim("  /roster                alias for /who"));
        emit(ANSI.dim("  /history [n]           show last n broadcasts (default 20)"));
        emit(ANSI.dim("  /quit                  leave and exit (also Ctrl-C / Ctrl-D)"));
        return;
      }
      case "/w":
      case "/whisper": {
        const to = parts[1];
        const text = line.slice(cmd.length + 1).replace(/^\S+\s*/, "");
        if (!to || !text) {
          emit(errorLine("usage: /w <alias> <text>"));
          return;
        }
        try {
          await client.call({ type: "whisper", channel, to, text });
          // Echo our own whisper locally too.
          emit(whisperBox(Date.now(), alias, to, text));
        } catch (err) {
          emit(errorLine((err as Error).message));
        }
        return;
      }
      case "/who":
      case "/roster": {
        try {
          const r = await client.call<{ roster: RosterEntry[] }>({ type: "roster", channel });
          if (r.roster.length === 0) emit(statusLine("(empty)"));
          else emit(statusLine(`roster: ${r.roster.map((e) => paintAlias(e.alias)).join(", ")}`));
        } catch (err) {
          emit(errorLine((err as Error).message));
        }
        return;
      }
      case "/history": {
        const n = parts[1] ? Math.max(1, Math.min(20, parseInt(parts[1], 10) || 20)) : 20;
        try {
          const h = await client.call<{ history: ChannelMessage[] }>({ type: "history", channel, n });
          if (h.history.length === 0) emit(statusLine("(no history)"));
          else {
            emit(ANSI.dim(`--- last ${h.history.length} ---`));
            for (const m of h.history) emit(broadcastBox(m.at, m.from, channel, m.text));
            emit(ANSI.dim(`--- end ---`));
          }
        } catch (err) {
          emit(errorLine((err as Error).message));
        }
        return;
      }
      case "/quit":
      case "/exit":
      case "/leave": {
        rl.close();
        return;
      }
      default: {
        emit(errorLine(`unknown command: ${cmd} (try /help)`));
        return;
      }
    }
  }

  function safePrompt(): void {
    if (closed) return;
    try {
      rl.prompt();
    } catch {
      // readline closed mid-flight; ignore
    }
  }

  rl.on("line", (raw) => {
    handleInput(raw).then(safePrompt);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    closed = true;
    emit(ANSI.dim(`leaving ${channel}…`));
    client
      .call({ type: "leave", channel })
      .catch(() => undefined)
      .finally(() => {
        sock.end();
        process.exit(0);
      });
  };

  rl.on("close", shutdown);
  process.on("SIGTERM", shutdown);

  safePrompt();
}

main().catch((err) => {
  process.stderr.write(ANSI.red(`chat failed: ${(err as Error).message}\n`));
  process.exit(1);
});
