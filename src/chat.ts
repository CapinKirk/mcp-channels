#!/usr/bin/env node
// Full-screen interactive TUI for mcp-channels. Takes over the terminal via
// alternate-screen buffer and renders a three-region layout:
//
//   ──────────────────────────────────────────────────────────────────
//    11:32:04     @alice     →     #foo
//                 ╭──────────────────────────╮
//                 │  hello, channel          │
//                 ╰──────────────────────────╯
//   ──────────────────────────────────────────────────────────────────
//   ...more messages above (auto-scroll to bottom)...
//
//   ╭─ input ──────────────────────────────────── → #foo ─────────────╮
//   │ > my draft message                                              │
//   ╰─────────────────────────────────────────────────────────────────╯
//    #foo   roster: @alice @bob @charlie   shift+tab to cycle
//
// The input border + the "→ #foo" marker render in the recipient's stable
// hash color. shift+tab cycles the recipient through { channel } ∪ peers.
//
// Keys: plain text → input; enter → send (broadcast or whisper by recipient);
// backspace → delete; left/right → input cursor; shift+tab → recipient
// forward; tab → recipient backward; pageup/pagedown/up/down → scroll
// messages; ctrl-c / ctrl-d → exit.

import { hostname } from "node:os";
import { ensureConnected, makeClient } from "./broker-client.js";
import {
  ANSI,
  colorCodeForAlias,
  fmtTime,
  paintAlias,
  paintChannel,
  rep,
  setColorEnabled,
  setIconsEnabled,
  visibleLen,
} from "./colors.js";
import type {
  BrokerMsg,
  ChannelMessage,
  RosterEntry,
} from "./shared.js";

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

if (!process.stdout.isTTY) {
  process.stderr.write("mcp-channels-chat requires a TTY (use mcp-channels-tail for pipe-friendly output)\n");
  process.exit(2);
}

// ---------------------------------------------------------------------------
// ANSI primitives
// ---------------------------------------------------------------------------

const ALT_SCREEN_ON = "\x1b[?1049h";
const ALT_SCREEN_OFF = "\x1b[?1049l";
const CURSOR_HIDE = "\x1b[?25l";
const CURSOR_SHOW = "\x1b[?25h";
const CLEAR_LINE = "\x1b[2K";
const RESET = "\x1b[0m";

function moveTo(col: number, row: number): string {
  return `\x1b[${row};${col}H`;
}

function out(s: string): void {
  process.stdout.write(s);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface Recipient {
  kind: "channel" | "alias";
  name: string;
}

// Pre-rendered visible lines for the message log (each broker event expands
// to multiple lines via renderMessageBlock). We keep raw frames in `frames`
// so we can re-render on resize.
interface Frame {
  kind: "broadcast" | "whisper";
  at: number;
  from: string;
  to: string; // channel name for broadcasts, recipient alias for whispers
  text: string;
}

let frames: Frame[] = [];
let renderedLines: string[] = []; // flat, derived from frames + current width
let roster: RosterEntry[] = [];
let recipient: Recipient = { kind: "channel", name: channel };
let input = "";
let inputCursor = 0;
let scrollFromBottom = 0; // 0 = pinned to newest
let statusFlash: string | null = null; // transient error / info line, expires
let statusFlashTimer: NodeJS.Timeout | null = null;

// ---------------------------------------------------------------------------
// Layout constants
// ---------------------------------------------------------------------------

const INPUT_HEIGHT = 3; // top border + 1 content row + bottom border
const STATUS_HEIGHT = 1;
const BOX_INDENT = "             ";
const BOX_MIN_WIDTH = 32;
const BOX_MAX_WIDTH = 100;
const HEADER_INDENT = " ";
const MSG_PAD = 2;

function termWidth(): number {
  return process.stdout.columns ?? 80;
}
function termHeight(): number {
  return process.stdout.rows ?? 24;
}
function messagesHeight(): number {
  return Math.max(1, termHeight() - INPUT_HEIGHT - STATUS_HEIGHT);
}

// ---------------------------------------------------------------------------
// Message rendering (re-used and adapted from the previous pass)
// ---------------------------------------------------------------------------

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

function renderMessageBlock(f: Frame): string[] {
  const sep = ANSI.dim(rep("─", termWidth()));
  const fromTag = paintAlias(f.from);
  const destTag = f.kind === "broadcast" ? paintChannel(f.to) : paintAlias(f.to);
  const arrow = ANSI.dim("→");
  const ts = ANSI.dim(fmtTime(f.at));
  const header = `${HEADER_INDENT}${ts}     ${fromTag}     ${arrow}     ${destTag}`;

  const innerCap = Math.max(
    BOX_MIN_WIDTH,
    Math.min(BOX_MAX_WIDTH, termWidth() - BOX_INDENT.length - 2 - MSG_PAD * 2),
  );
  const wrapped = wrap(f.text, innerCap);
  const longest = wrapped.reduce((m, l) => Math.max(m, l.length), 0);
  const inner = Math.max(BOX_MIN_WIDTH, Math.min(innerCap, longest));
  const barWidth = inner + MSG_PAD * 2;
  const top = `${BOX_INDENT}${ANSI.dim("╭" + rep("─", barWidth) + "╮")}`;
  const bottom = `${BOX_INDENT}${ANSI.dim("╰" + rep("─", barWidth) + "╯")}`;
  const sides = ANSI.dim("│");
  const padSp = " ".repeat(MSG_PAD);
  const body = wrapped.map((line) => `${BOX_INDENT}${sides}${padSp}${padRight(line, inner)}${padSp}${sides}`);

  return [sep, header, top, ...body, bottom];
}

function rebuildRenderedLines(): void {
  renderedLines = [];
  for (const f of frames) {
    for (const line of renderMessageBlock(f)) renderedLines.push(line);
  }
}

// ---------------------------------------------------------------------------
// Recipient cycling
// ---------------------------------------------------------------------------

function recipientOptions(): Recipient[] {
  // Channel first; then each visible peer alias, in roster order, excluding self.
  const opts: Recipient[] = [{ kind: "channel", name: channel }];
  for (const r of roster) {
    if (r.alias !== alias) opts.push({ kind: "alias", name: r.alias });
  }
  return opts;
}

function cycleRecipient(direction: 1 | -1): void {
  const opts = recipientOptions();
  let idx = opts.findIndex((o) => o.kind === recipient.kind && o.name === recipient.name);
  if (idx < 0) idx = 0;
  idx = (idx + direction + opts.length) % opts.length;
  recipient = opts[idx];
  paint();
}

// Keep recipient valid when a peer leaves. If our current recipient is an
// alias and that alias is no longer in the roster, fall back to the channel.
function reconcileRecipient(): void {
  if (recipient.kind === "channel") return;
  const present = roster.some((r) => r.alias === recipient.name);
  if (!present) {
    recipient = { kind: "channel", name: channel };
    flashStatus(`@${recipient.name} left — recipient reset to #${channel}`);
  }
}

// ---------------------------------------------------------------------------
// Painting
// ---------------------------------------------------------------------------

function paint(): void {
  const w = termWidth();
  const h = termHeight();
  const msgH = messagesHeight();

  // Hide cursor while we redraw, show it at the input cursor at the end.
  out(CURSOR_HIDE);

  // --- Messages pane ---
  // Show the tail of renderedLines, offset by scrollFromBottom.
  const totalLines = renderedLines.length;
  const startIdx = Math.max(0, totalLines - msgH - scrollFromBottom);
  const endIdx = Math.min(totalLines, startIdx + msgH);
  const visible = renderedLines.slice(startIdx, endIdx);
  for (let row = 1; row <= msgH; row++) {
    out(moveTo(1, row));
    out(CLEAR_LINE);
    const lineIdx = row - 1;
    if (lineIdx < visible.length) {
      // Clip line to terminal width (visibleLen-aware truncation skipped;
      // ANSI escapes count zero, so terminal handles overflow gracefully).
      out(visible[lineIdx]);
    }
  }

  // --- Input box ---
  const inputTop = msgH + 1;
  const code = colorCodeForAlias(recipient.name);
  const colorOn = `\x1b[38;5;${code}m`;
  const colorOff = RESET;
  const recipientTag =
    recipient.kind === "channel" ? `#${recipient.name}` : `@${recipient.name}`;
  const leftLabel = " input ";
  const arrow = " → ";
  const rightLabel = `${arrow}${recipientTag} `;
  // Border: ╭─ input ─...─ → #channel ─╮
  const middleLen = w - leftLabel.length - rightLabel.length - 2; // 2 corners
  const middle = rep("─", Math.max(0, middleLen));
  const topBorder = `${colorOn}╭${RESET}${ANSI.dim(leftLabel)}${colorOn}${middle}${rightLabel}╮${RESET}`;
  const bottomBorder = `${colorOn}╰${rep("─", w - 2)}╯${RESET}`;
  const sideLeft = `${colorOn}│${RESET}`;
  const sideRight = `${colorOn}│${RESET}`;

  out(moveTo(1, inputTop));
  out(CLEAR_LINE);
  out(topBorder);

  // Content row — single row, slide if input is wider than available cols.
  const innerWidth = w - 4; // │ <text> │ with 1 space padding each side
  const visibleInput = sliceWindow(input, inputCursor, innerWidth);
  out(moveTo(1, inputTop + 1));
  out(CLEAR_LINE);
  out(`${sideLeft} ${padRight(visibleInput.text, innerWidth)} ${sideRight}`);

  out(moveTo(1, inputTop + 2));
  out(CLEAR_LINE);
  out(bottomBorder);

  // --- Status bar ---
  out(moveTo(1, h));
  out(CLEAR_LINE);
  if (statusFlash) {
    out(ANSI.yellow(statusFlash));
  } else {
    const channelTag = paintChannel(channel);
    const rosterStr = roster.length
      ? roster.map((r) => paintAlias(r.alias)).join(" ")
      : ANSI.dim("(empty)");
    const hint = ANSI.dim("shift+tab to cycle  ·  ctrl+c to exit");
    // Compose status; truncate roster to fit if needed.
    const left = `${channelTag}  ·  ${rosterStr}`;
    const status = `${left}  ${hint}`;
    out(status);
  }

  // --- Cursor placement: position at input cursor inside the input box ---
  out(moveTo(2 + visibleInput.cursorCol, inputTop + 1));
  out(CURSOR_SHOW);
}

// Slide a horizontal viewport of `width` over `text` such that the cursor is
// always visible. Returns the visible substring and the cursor column within
// it (0-indexed).
function sliceWindow(
  text: string,
  cursor: number,
  width: number,
): { text: string; cursorCol: number } {
  if (text.length <= width) {
    return { text, cursorCol: cursor };
  }
  // Keep cursor at ~75% of the window when possible.
  const tail = Math.max(0, cursor - Math.floor(width * 0.75));
  const start = Math.min(tail, text.length - width);
  return { text: text.slice(start, start + width), cursorCol: cursor - start };
}

// ---------------------------------------------------------------------------
// Status flash
// ---------------------------------------------------------------------------

function flashStatus(msg: string, ms = 3000): void {
  statusFlash = msg;
  if (statusFlashTimer) clearTimeout(statusFlashTimer);
  statusFlashTimer = setTimeout(() => {
    statusFlash = null;
    statusFlashTimer = null;
    paint();
  }, ms);
  paint();
}

// ---------------------------------------------------------------------------
// Key parsing
// ---------------------------------------------------------------------------

interface Key {
  name: string;
  ctrl?: boolean;
  shift?: boolean;
  text?: string; // present for printable characters (includes pasted runs)
}

function parseKey(seq: string): Key {
  // Multi-byte escape sequences first
  if (seq === "\x1b[Z") return { name: "tab", shift: true };
  if (seq === "\x1b[A") return { name: "up" };
  if (seq === "\x1b[B") return { name: "down" };
  if (seq === "\x1b[C") return { name: "right" };
  if (seq === "\x1b[D") return { name: "left" };
  if (seq === "\x1b[H") return { name: "home" };
  if (seq === "\x1b[F") return { name: "end" };
  if (seq === "\x1b[5~") return { name: "pageup" };
  if (seq === "\x1b[6~") return { name: "pagedown" };
  if (seq === "\x1b") return { name: "escape" };
  // Single bytes
  if (seq === "\r" || seq === "\n") return { name: "enter" };
  if (seq === "\x7f" || seq === "\b") return { name: "backspace" };
  if (seq === "\t") return { name: "tab" };
  if (seq === "\x03") return { name: "c", ctrl: true };
  if (seq === "\x04") return { name: "d", ctrl: true };
  if (seq === "\x01") return { name: "a", ctrl: true };
  if (seq === "\x05") return { name: "e", ctrl: true };
  if (seq === "\x15") return { name: "u", ctrl: true };
  if (seq === "\x17") return { name: "w", ctrl: true };
  if (seq.length === 1 && seq.charCodeAt(0) >= 32) {
    return { name: "char", text: seq };
  }
  // Multi-char paste of printable text
  if (seq.length > 1 && !seq.startsWith("\x1b")) {
    const cleaned = seq.replace(/[\r\n]+/g, " ").replace(/[\x00-\x1f]/g, "");
    if (cleaned) return { name: "char", text: cleaned };
  }
  return { name: "unknown" };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const sock = await ensureConnected();
  const client = makeClient(sock);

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

  roster = joinResult.roster;
  if (printHistory) {
    for (const h of joinResult.history) {
      frames.push({ kind: "broadcast", at: h.at, from: h.from, to: channel, text: h.text });
    }
  }
  rebuildRenderedLines();

  // Inbound pushes
  client.onPush((msg: BrokerMsg) => {
    if (msg.type === "event") {
      frames.push({ kind: "broadcast", at: msg.at, from: msg.from, to: msg.channel, text: msg.text });
      const lines = renderMessageBlock(frames[frames.length - 1]);
      renderedLines.push(...lines);
      paint();
    } else if (msg.type === "whisper") {
      frames.push({ kind: "whisper", at: msg.at, from: msg.from, to: msg.to, text: msg.text });
      const lines = renderMessageBlock(frames[frames.length - 1]);
      renderedLines.push(...lines);
      paint();
    } else if (msg.type === "roster_update") {
      roster = msg.roster;
      reconcileRecipient();
      paint();
    }
  });

  // Set up TUI: alternate screen, raw stdin, resize handler.
  out(ALT_SCREEN_ON);
  out(CURSOR_HIDE);
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  process.stdout.on("resize", () => {
    rebuildRenderedLines();
    paint();
  });

  let shuttingDown = false;
  function shutdown(code = 0): void {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdin.setRawMode?.(false);
    out(CURSOR_SHOW);
    out(ALT_SCREEN_OFF);
    client
      .call({ type: "leave", channel })
      .catch(() => undefined)
      .finally(() => {
        sock.end();
        process.exit(code);
      });
  }

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("uncaughtException", (err) => {
    process.stdin.setRawMode?.(false);
    out(ALT_SCREEN_OFF);
    process.stderr.write(`crash: ${(err as Error).message}\n${(err as Error).stack ?? ""}\n`);
    process.exit(1);
  });

  sock.on("close", () => {
    process.stdin.setRawMode?.(false);
    out(ALT_SCREEN_OFF);
    process.stderr.write("broker connection closed\n");
    process.exit(1);
  });

  process.stdin.on("data", (chunk) => {
    const seq = chunk.toString("utf8");
    const key = parseKey(seq);
    handleKey(key);
  });

  // ---- key dispatch ----

  async function submit(): Promise<void> {
    const text = input.trim();
    if (!text) return;
    input = "";
    inputCursor = 0;
    paint();
    try {
      if (recipient.kind === "channel") {
        await client.call({ type: "send", channel: recipient.name, text });
        const f: Frame = { kind: "broadcast", at: Date.now(), from: alias, to: channel, text };
        frames.push(f);
        renderedLines.push(...renderMessageBlock(f));
      } else {
        await client.call({ type: "whisper", channel, to: recipient.name, text });
        const f: Frame = { kind: "whisper", at: Date.now(), from: alias, to: recipient.name, text };
        frames.push(f);
        renderedLines.push(...renderMessageBlock(f));
      }
      paint();
    } catch (err) {
      flashStatus(`send failed: ${(err as Error).message}`);
    }
  }

  function handleKey(key: Key): void {
    if (key.name === "c" && key.ctrl) return shutdown(0);
    if (key.name === "d" && key.ctrl && input.length === 0) return shutdown(0);
    if (key.name === "tab" && key.shift) return cycleRecipient(1);
    if (key.name === "tab") return cycleRecipient(-1);
    if (key.name === "enter") {
      submit();
      return;
    }
    if (key.name === "backspace") {
      if (inputCursor > 0) {
        input = input.slice(0, inputCursor - 1) + input.slice(inputCursor);
        inputCursor--;
      }
      paint();
      return;
    }
    if (key.name === "left") {
      inputCursor = Math.max(0, inputCursor - 1);
      paint();
      return;
    }
    if (key.name === "right") {
      inputCursor = Math.min(input.length, inputCursor + 1);
      paint();
      return;
    }
    if (key.name === "home" || (key.ctrl && key.name === "a")) {
      inputCursor = 0;
      paint();
      return;
    }
    if (key.name === "end" || (key.ctrl && key.name === "e")) {
      inputCursor = input.length;
      paint();
      return;
    }
    if (key.ctrl && key.name === "u") {
      input = input.slice(inputCursor);
      inputCursor = 0;
      paint();
      return;
    }
    if (key.ctrl && key.name === "w") {
      // Delete word before cursor
      const before = input.slice(0, inputCursor);
      const m = before.match(/^(.*?)(\S+\s*)$/);
      const newBefore = m ? m[1] : "";
      input = newBefore + input.slice(inputCursor);
      inputCursor = newBefore.length;
      paint();
      return;
    }
    if (key.name === "up") {
      scrollFromBottom = Math.min(
        Math.max(0, renderedLines.length - messagesHeight()),
        scrollFromBottom + 1,
      );
      paint();
      return;
    }
    if (key.name === "down") {
      scrollFromBottom = Math.max(0, scrollFromBottom - 1);
      paint();
      return;
    }
    if (key.name === "pageup") {
      scrollFromBottom = Math.min(
        Math.max(0, renderedLines.length - messagesHeight()),
        scrollFromBottom + messagesHeight(),
      );
      paint();
      return;
    }
    if (key.name === "pagedown") {
      scrollFromBottom = Math.max(0, scrollFromBottom - messagesHeight());
      paint();
      return;
    }
    if (key.name === "char" && key.text) {
      input = input.slice(0, inputCursor) + key.text + input.slice(inputCursor);
      inputCursor += key.text.length;
      paint();
      return;
    }
  }

  // Initial paint
  paint();
}

main().catch((err) => {
  process.stdin.setRawMode?.(false);
  out(ALT_SCREEN_OFF);
  process.stderr.write(`chat failed: ${(err as Error).message}\n`);
  process.exit(1);
});
