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
  setColorEnabled,
  setIconsEnabled,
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

function broadcastLine(ts: number, from: string, text: string): string {
  return `${ANSI.dim(fmtTime(ts))}  ${icon("broadcast")} ${paintAlias(from)}  ${text}`;
}

function whisperLine(ts: number, from: string, to: string, text: string, kind: "in" | "out" | "observed"): string {
  const glyph = kind === "in" ? icon("whisperIn") : kind === "out" ? icon("whisperOut") : icon("observe");
  const arrow = ANSI.magenta("→");
  return `${ANSI.dim(fmtTime(ts))}  ${glyph} ${paintAlias(from)} ${arrow} ${paintAlias(to)}  ${text}`;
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
      emit(broadcastLine(msg.at, msg.from, msg.text));
    } else if (msg.type === "whisper") {
      // Three possible relationships to a whisper we received:
      //   - we sent it: from === self
      //   - we are the recipient: to === self
      //   - we're observing it: neither (only possible with watch=true)
      const kind: "in" | "out" | "observed" =
        msg.from === alias ? "out" : msg.to === alias ? "in" : "observed";
      emit(whisperLine(msg.at, msg.from, msg.to, msg.text, kind));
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
  emit(statusLine(`${verb} ${ANSI.bold(channel)} as ${paintAlias(alias)}`));
  if (joinResult.roster.length > 0) {
    const names = joinResult.roster.map((r) => paintAlias(r.alias)).join(", ");
    emit(statusLine(`roster: ${names}`));
  } else {
    emit(statusLine("roster: (empty)"));
  }
  if (printHistory && joinResult.history.length > 0) {
    emit(ANSI.dim(`--- ${joinResult.history.length} historical message(s) ---`));
    for (const m of joinResult.history) emit(broadcastLine(m.at, m.from, m.text));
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
        emit(broadcastLine(Date.now(), alias, line));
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
          emit(whisperLine(Date.now(), alias, to, text, "out"));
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
            for (const m of h.history) emit(broadcastLine(m.at, m.from, m.text));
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
