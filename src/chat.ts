#!/usr/bin/env node
// Full-screen interactive TUI for mcp-channels.
//
// Layout (alt-screen takeover; restored on exit):
//
//   ───────────────────────────────────────────────────────────
//    8:32 PM   @alice     →     #foo
//              ╭─────────────────╮
//              │  hello, channel │
//              ╰─────────────────╯
//   ───────────────────────────────────────────────────────────
//                                   → #foo   8:33 PM
//                                   ╭─────────────────╮
//                                   │  hi back        │
//                                   ╰─────────────────╯
//
//   ╭─ input ───────────────── → #foo ───────╮
//   │ first line                              │
//   │ second line                             │
//   ╰─────────────────────────────────────────╯
//    #foo  ·  @alice @bob  ·  shift+enter newline · ctrl-c exit
//
// Own messages render RIGHT-aligned with sender label suppressed (just
// `→ #channel` and timestamp). Peers' messages render LEFT-aligned with full
// `@sender → #channel` header. Input box auto-grows up to MAX_INPUT_ROWS as
// you type. Shift+Enter / Alt+Enter / Ctrl+J insert a newline; Enter sends.

import { hostname } from "node:os";
import { ensureConnected, makeClient } from "./broker-client.js";
import {
  ANSI,
  ANSI_BOLD_OFF,
  ANSI_BOLD_ON,
  ANSI_ITALIC_OFF,
  ANSI_ITALIC_ON,
  applyMarkdown,
  colorCodeForAlias,
  fmtTime,
  paintAlias,
  paintChannel,
  rep,
  setColorEnabled,
  setIconsEnabled,
  setSymbolsWide,
  visibleLen,
} from "./colors.js";
import { HISTORY_LIMIT } from "./shared.js";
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
let watch = true; // observer mode by default — see all whispers in the channel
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
const AUTOWRAP_OFF = "\x1b[?7l";
const AUTOWRAP_ON = "\x1b[?7h";
// Mouse reporting: 1000 = button events (includes wheel), 1006 = SGR extended
// encoding (robust for terminals wider/taller than 223 columns/rows). With
// these on, the wheel scrolls the message pane. Trade-off: native click-drag
// text selection requires holding Option (iTerm2 / Ghostty) or Shift (most
// xterm-likes) to bypass mouse capture.
const MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
const MOUSE_OFF = "\x1b[?1006l\x1b[?1000l";
const WHEEL_LINES = 3; // message lines scrolled per wheel event
// Kitty progressive keyboard enhancement — when terminal supports it, gives
// us distinct escape sequences for shift+enter, ctrl+enter, etc.
const KITTY_KBD_ON = "\x1b[>1u";
const KITTY_KBD_OFF = "\x1b[<u";
const RESET = "\x1b[0m";

function moveTo(col: number, row: number): string {
  return `\x1b[${row};${col}H`;
}

function out(s: string): void {
  process.stdout.write(s);
}

// Measure how many columns the terminal actually advances for an emoji-
// presentation BMP symbol. Print it at a scratch cell, ask the terminal for
// the cursor column (DSR `\x1b[6n` → `\x1b[<row>;<col>R`), and return
// col-1. Must run in raw mode before the main key handler is attached so the
// DSR reply isn't swallowed. Falls back to 2 (spec) on timeout.
function probeAmbiguousWidth(): Promise<number> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (w: number) => {
      if (done) return;
      done = true;
      process.stdin.removeListener("data", onData);
      clearTimeout(timer);
      resolve(w);
    };
    const onData = (chunk: Buffer | string) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const m = s.match(/\x1b\[(\d+);(\d+)R/);
      if (m) finish(Math.max(1, parseInt(m[2], 10) - 1));
    };
    const timer = setTimeout(() => finish(2), 300);
    process.stdin.on("data", onData);
    // Scratch row 1 col 1: clear line, print probe symbol, request position.
    out("\x1b[1;1H\x1b[2K✅\x1b[6n");
  });
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface Recipient {
  kind: "channel" | "alias";
  name: string;
}

interface Frame {
  kind: "broadcast" | "whisper" | "subchannel";
  at: number;
  from: string;
  // For broadcast: channel name. For whisper: recipient alias.
  // For subchannel: the subchannel name (parent is always the chat's joined channel).
  to: string;
  text: string;
  // Only set on subchannel frames — the alias list at send time (v1 audience
  // display). Rendered as a dim "(audience: @a, @b, @c)" annotation under the
  // header so humans see who the message went to.
  audience?: string[];
}

let frames: Frame[] = [];
let renderedLines: string[] = [];
let roster: RosterEntry[] = [];
let recipient: Recipient = { kind: "channel", name: channel };
let input = "";
let inputCursor = 0;
let scrollFromBottom = 0;
let statusFlash: string | null = null;
let statusFlashTimer: NodeJS.Timeout | null = null;
let showRoster = false; // toggled with ctrl-r: expand the full member list
// Sticky [ARCHIVED] indicator. The chat can't join an archived channel (the
// broker rejects), so this only flips true if archive happens mid-session and
// we detect it via a send-failure error. Reverts to false on a successful
// send (someone unarchived).
let parentArchived = false;

// A roster entry is a terminal client (chat / tail viewer), not a Claude
// agent, if its sessionId carries the client prefix. Used to keep human
// viewers out of the "online" count and mark them as observers in the panel.
function isViewerSession(sessionId: string): boolean {
  return sessionId.startsWith("chat-") || sessionId.startsWith("tail-");
}

function agentPeers(): RosterEntry[] {
  return roster.filter((r) => r.alias !== alias && !isViewerSession(r.sessionId));
}
function viewerPeers(): RosterEntry[] {
  return roster.filter((r) => r.alias !== alias && isViewerSession(r.sessionId));
}

// ---------------------------------------------------------------------------
// Layout constants
// ---------------------------------------------------------------------------

const STATUS_HEIGHT = 1;
const INPUT_MIN_CONTENT = 1;
const INPUT_MAX_CONTENT = 6; // top + N + bottom
const BOX_MIN_WIDTH = 28;
const BOX_MAX_WIDTH = 100;
const BOX_PAD = 2;
const SIDE_MARGIN = 1;

function termWidth(): number {
  return process.stdout.columns ?? 80;
}
function termHeight(): number {
  return process.stdout.rows ?? 24;
}

// Determine how many content rows the input box will need based on input.
function inputContentRows(): number {
  const logical = input.split("\n");
  const n = logical.length;
  return Math.min(INPUT_MAX_CONTENT, Math.max(INPUT_MIN_CONTENT, n));
}
function inputBoxHeight(): number {
  return inputContentRows() + 2; // top + content + bottom
}

// The expandable roster panel (ctrl-r). Rendered below the status bar. Lists
// every agent peer one per line (color-coded), capped at a fraction of the
// screen with a "+N more" overflow line, plus a dim summary of any human
// viewers. Returns [] when collapsed.
function rosterPanelLines(): string[] {
  if (!showRoster) return [];
  const agents = agentPeers();
  const viewers = viewerPeers();
  const lines: string[] = [];
  lines.push(ANSI.dim(`── online: ${agents.length} ` + rep("─", Math.max(0, termWidth() - 14))));
  const maxRows = Math.max(3, Math.floor(termHeight() / 3));
  const shown = agents.slice(0, maxRows);
  for (const a of shown) lines.push(`  ${paintAlias(a.alias)}`);
  if (agents.length > shown.length) {
    lines.push(ANSI.dim(`  +${agents.length - shown.length} more`));
  }
  if (viewers.length) {
    lines.push(ANSI.dim(`  ${viewers.length} watching: ${viewers.map((v) => v.alias).join(", ")}`));
  }
  return lines;
}
function rosterPanelHeight(): number {
  return rosterPanelLines().length;
}

function messagesHeight(): number {
  return Math.max(1, termHeight() - inputBoxHeight() - STATUS_HEIGHT - rosterPanelHeight());
}

// ---------------------------------------------------------------------------
// Markdown inline styling — applyMarkdown lives in colors.ts (shared with
// tail). ensureStyleContinuity below patches up wrap boundaries.
// ---------------------------------------------------------------------------

// After word-wrap, an ANSI style span that started on one line and didn't
// close before the line break will be killed by the box's RESET-bearing
// border on the next line. Walk the wrapped lines tracking open bold/italic
// state; prepend opening escapes on every line where a style is still open
// from the previous line, and append the matching close before the line ends
// so each rendered line is self-contained.
function ensureStyleContinuity(lines: string[]): string[] {
  let openBold = false;
  let openItalic = false;
  return lines.map((line) => {
    const prefix = (openBold ? ANSI_BOLD_ON : "") + (openItalic ? ANSI_ITALIC_ON : "");
    // Update state by walking the escapes on this line.
    const re = /\x1b\[(\d+)m/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const code = parseInt(m[1], 10);
      if (code === 1) openBold = true;
      else if (code === 22 || code === 0) openBold = false;
      if (code === 3) openItalic = true;
      else if (code === 23 || code === 0) openItalic = false;
    }
    const suffix = (openItalic ? ANSI_ITALIC_OFF : "") + (openBold ? ANSI_BOLD_OFF : "");
    return prefix + line + suffix;
  });
}

// ---------------------------------------------------------------------------
// Wrapping helpers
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
      if (visibleLen(cur) + visibleLen(w) <= width) {
        cur += w;
      } else if (w.trim() === "") {
        if (cur) {
          out.push(cur);
          cur = "";
        }
      } else if (cur === "") {
        // Single word wider than the box — hard-break by code point so we
        // never split a multi-unit emoji across the boundary.
        let chars = [...w];
        while (true) {
          let acc = "";
          while (chars.length && visibleLen(acc) + codePointDisplay(chars[0]) <= width) {
            acc += chars.shift();
          }
          if (chars.length) {
            out.push(acc);
          } else {
            cur = acc;
            break;
          }
        }
      } else {
        out.push(cur);
        cur = w.trimStart();
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

function codePointDisplay(ch: string): number {
  return visibleLen(ch);
}

function padRight(s: string, target: number): string {
  const v = visibleLen(s);
  return v >= target ? s : s + " ".repeat(target - v);
}

function padLeft(s: string, target: number): string {
  const v = visibleLen(s);
  return v >= target ? s : " ".repeat(target - v) + s;
}

// Truncate a string (which may contain ANSI escapes) so its display width
// fits in `width`. Code-point aware so multi-unit emoji aren't split; counts
// terminal columns (wide chars = 2) via visibleLen on each glyph.
function clipVisible(s: string, width: number): string {
  if (visibleLen(s) <= width) return s;
  let cols = 0;
  let result = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b" && s[i + 1] === "[") {
      const end = s.indexOf("m", i);
      if (end < 0) break;
      result += s.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    // Take a full code point (handles surrogate pairs) plus a trailing VS16.
    const cp = s.codePointAt(i)!;
    let glyph = String.fromCodePoint(cp);
    let advance = cp > 0xffff ? 2 : 1;
    if (s.codePointAt(i + advance) === 0xfe0f) {
      glyph += "️";
      advance += 1;
    }
    const gw = visibleLen(glyph);
    if (cols + gw > width) break;
    result += glyph;
    cols += gw;
    i += advance;
  }
  return result + RESET;
}

// ---------------------------------------------------------------------------
// Message rendering — left/right alignment
// ---------------------------------------------------------------------------

function renderMessageBlock(f: Frame, isSelf: boolean): string[] {
  const w = termWidth();
  const sep = ANSI.dim(rep("─", w));
  const fromTag = paintAlias(f.from);
  // Destination tag varies by frame kind:
  //   broadcast → #channel
  //   whisper   → @alias
  //   subchannel → #channel/subname  (parent's color over the full path)
  let destTag: string;
  if (f.kind === "broadcast") destTag = paintChannel(f.to);
  else if (f.kind === "whisper") destTag = paintAlias(f.to);
  else destTag = paintChannel(`${channel}/${f.to}`);
  const arrow = ANSI.dim("→");
  const ts = ANSI.dim(fmtTime(f.at));

  // Audience line — only for subchannel frames (v1 read-only audience display).
  // Lists the canonical roster at the moment of send so humans see who the
  // message went to.
  const audienceLine =
    f.kind === "subchannel" && f.audience && f.audience.length
      ? ANSI.dim(`(audience: ${f.audience.map((a) => "@" + a).join(", ")})`)
      : null;

  // Box body sizing.
  const innerCap = Math.max(
    BOX_MIN_WIDTH,
    Math.min(BOX_MAX_WIDTH, w - SIDE_MARGIN * 2 - BOX_PAD * 2 - 2),
  );
  // Apply inline markdown (bold/italic) before wrap so the wrap sees the
  // ANSI-laden text and width math via visibleLen stays correct.
  // ensureStyleContinuity then patches up any style span that got split
  // across a wrap boundary so each output line is self-contained.
  const wrapped = ensureStyleContinuity(wrap(applyMarkdown(f.text), innerCap));
  const longest = wrapped.reduce((m, l) => Math.max(m, visibleLen(l)), 0);
  const inner = Math.max(BOX_MIN_WIDTH, Math.min(innerCap, longest));
  const barWidth = inner + BOX_PAD * 2;
  const boxOuter = barWidth + 2; // include corner glyphs

  const top = ANSI.dim("╭" + rep("─", barWidth) + "╮");
  const bottom = ANSI.dim("╰" + rep("─", barWidth) + "╯");
  const sides = ANSI.dim("│");
  const padSp = " ".repeat(BOX_PAD);
  const bodyLines = wrapped.map((line) => `${sides}${padSp}${padRight(line, inner)}${padSp}${sides}`);

  // Header & alignment.
  if (isSelf) {
    // Header: blank left; "→ #dest    h:mm AM" pushed right; box pushed right.
    const headerContent = `${arrow} ${destTag}     ${ts}`;
    const headerIndent = " ".repeat(Math.max(0, w - SIDE_MARGIN - visibleLen(headerContent)));
    const boxIndent = " ".repeat(Math.max(0, w - SIDE_MARGIN - boxOuter));
    const lines = [sep, `${headerIndent}${headerContent}`];
    if (audienceLine) {
      const audIndent = " ".repeat(Math.max(0, w - SIDE_MARGIN - visibleLen(audienceLine)));
      lines.push(`${audIndent}${audienceLine}`);
    }
    lines.push(`${boxIndent}${top}`);
    bodyLines.forEach((b) => lines.push(`${boxIndent}${b}`));
    lines.push(`${boxIndent}${bottom}`);
    return lines;
  } else {
    // Header: " h:mm AM     @from     →     #dest" left-aligned.
    const header = ` ${ts}     ${fromTag}     ${arrow}     ${destTag}`;
    const boxIndent = " ".repeat(Math.min(13, Math.max(0, w - boxOuter - SIDE_MARGIN)));
    const lines = [sep, header];
    if (audienceLine) lines.push(`${boxIndent}${audienceLine}`);
    lines.push(`${boxIndent}${top}`);
    bodyLines.forEach((b) => lines.push(`${boxIndent}${b}`));
    lines.push(`${boxIndent}${bottom}`);
    return lines;
  }
}

function rebuildRenderedLines(): void {
  renderedLines = [];
  for (const f of frames) {
    for (const line of renderMessageBlock(f, f.from === alias)) renderedLines.push(line);
  }
}

function maxScroll(): number {
  return Math.max(0, renderedLines.length - messagesHeight());
}

// Append a frame's rendered lines. If the user is scrolled up reading history
// (scrollFromBottom > 0), bump the offset by the number of new lines so the
// view stays anchored on what they're reading instead of jumping.
function appendFrame(f: Frame): void {
  const lines = renderMessageBlock(f, f.from === alias);
  renderedLines.push(...lines);
  if (scrollFromBottom > 0) {
    scrollFromBottom = Math.min(maxScroll(), scrollFromBottom + lines.length);
  }
}

// ---------------------------------------------------------------------------
// Recipient cycling
// ---------------------------------------------------------------------------

function recipientOptions(): Recipient[] {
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

function reconcileRecipient(): void {
  if (recipient.kind === "channel") return;
  const present = roster.some((r) => r.alias === recipient.name);
  if (!present) {
    recipient = { kind: "channel", name: channel };
    flashStatus(`@${recipient.name} left — recipient reset to #${channel}`);
  }
}

// ---------------------------------------------------------------------------
// Input — cursor (offset into `input`, which may contain `\n`)
// ---------------------------------------------------------------------------

function inputLogicalLines(): string[] {
  return input.split("\n");
}

function inputCursorRowCol(): { row: number; col: number } {
  let row = 0;
  let col = 0;
  for (let i = 0; i < inputCursor; i++) {
    if (input[i] === "\n") {
      row++;
      col = 0;
    } else {
      col++;
    }
  }
  return { row, col };
}

// ---------------------------------------------------------------------------
// Painting
// ---------------------------------------------------------------------------

function paint(): void {
  const w = termWidth();
  const h = termHeight();
  const msgH = messagesHeight();
  const inputH = inputBoxHeight();
  const inputContent = inputContentRows();

  out(CURSOR_HIDE);

  // --- Messages pane ---
  const totalLines = renderedLines.length;
  const startIdx = Math.max(0, totalLines - msgH - scrollFromBottom);
  const endIdx = Math.min(totalLines, startIdx + msgH);
  const visible = renderedLines.slice(startIdx, endIdx);
  for (let row = 1; row <= msgH; row++) {
    out(moveTo(1, row));
    out(CLEAR_LINE);
    const lineIdx = row - 1;
    if (lineIdx < visible.length) out(clipVisible(visible[lineIdx], w));
  }

  // --- Input box ---
  const inputTop = msgH + 1;
  const code = colorCodeForAlias(recipient.name);
  const colorOn = `\x1b[38;5;${code}m`;
  const recipientTag = recipient.kind === "channel" ? `#${recipient.name}` : `@${recipient.name}`;
  const leftLabel = " input ";
  const rightLabel = ` → ${recipientTag} `;
  const middleLen = w - leftLabel.length - rightLabel.length - 2;
  const middle = rep("─", Math.max(0, middleLen));
  const topBorder = `${colorOn}╭${RESET}${ANSI.dim(leftLabel)}${colorOn}${middle}${rightLabel}╮${RESET}`;
  const bottomBorder = `${colorOn}╰${rep("─", w - 2)}╯${RESET}`;
  const sideL = `${colorOn}│${RESET}`;
  const sideR = `${colorOn}│${RESET}`;

  out(moveTo(1, inputTop));
  out(CLEAR_LINE);
  out(clipVisible(topBorder, w));

  // Content rows: show inputContent logical lines.
  const innerWidth = w - 4; // sides + 1 pad each side
  const logical = inputLogicalLines();
  const cursor = inputCursorRowCol();

  // If logical exceeds inputContent rows, scroll so cursor row is visible.
  let firstVisible = 0;
  if (logical.length > inputContent) {
    firstVisible = Math.max(0, cursor.row - inputContent + 1);
    firstVisible = Math.min(firstVisible, logical.length - inputContent);
  }

  for (let i = 0; i < inputContent; i++) {
    const lineIdx = firstVisible + i;
    const line = logical[lineIdx] ?? "";
    let display: string;
    let displayCursorCol = 0;
    if (lineIdx === cursor.row) {
      const slid = sliceWindow(line, cursor.col, innerWidth);
      display = slid.text;
      displayCursorCol = slid.cursorCol;
    } else {
      display = line.length > innerWidth ? line.slice(0, innerWidth) : line;
    }
    out(moveTo(1, inputTop + 1 + i));
    out(CLEAR_LINE);
    out(`${sideL} ${padRight(display, innerWidth)} ${sideR}`);
    if (lineIdx === cursor.row) {
      // Remember where to leave the cursor at the end of paint.
      cursorPlacement = { col: 2 + displayCursorCol + 1, row: inputTop + 1 + i };
    }
  }

  out(moveTo(1, inputTop + inputContent + 1));
  out(CLEAR_LINE);
  out(clipVisible(bottomBorder, w));

  // --- Status bar ---
  // Sits just above the (optional) roster panel; not necessarily the last row.
  const panelLines = rosterPanelLines();
  const statusRow = h - panelLines.length;
  out(moveTo(1, statusRow));
  out(CLEAR_LINE);
  if (statusFlash) {
    out(clipVisible(ANSI.yellow(statusFlash), w));
  } else {
    const channelTag = paintChannel(channel);
    const n = agentPeers().length;
    const onlineStr = `${n} online`;
    const toggleHint = showRoster ? "ctrl-r hide" : "ctrl-r names";
    const hint = ANSI.dim(`${toggleHint} · shift+tab cycle · shift+enter newline · ctrl-c exit`);
    const archMark = parentArchived ? `${ANSI.yellow("[ARCHIVED]")}  ·  ` : "";
    const status = `${archMark}${channelTag}  ·  ${onlineStr}  ·  ${hint}`;
    out(clipVisible(status, w));
  }

  // --- Roster panel (ctrl-r) — below the status bar ---
  for (let i = 0; i < panelLines.length; i++) {
    out(moveTo(1, statusRow + 1 + i));
    out(CLEAR_LINE);
    out(clipVisible(panelLines[i], w));
  }

  // --- Cursor placement ---
  if (cursorPlacement) {
    out(moveTo(cursorPlacement.col, cursorPlacement.row));
  }
  out(CURSOR_SHOW);
}

let cursorPlacement: { col: number; row: number } | null = null;

function sliceWindow(
  text: string,
  cursor: number,
  width: number,
): { text: string; cursorCol: number } {
  if (text.length <= width) {
    return { text, cursorCol: cursor };
  }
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
  alt?: boolean;
  text?: string;
}

function parseKey(seq: string): Key {
  // Kitty keyboard protocol CSI-u: `\x1b[<codepoint>;<mods>u` (mods optional;
  // optional `:event` suffix). Because we enable disambiguate mode, Ctrl/Alt
  // combos AND special keys arrive in this form rather than as raw bytes —
  // this is REQUIRED for ctrl-c to work when the terminal supports the
  // protocol. mods = 1 + bitmask(shift=1, alt=2, ctrl=4, ...).
  const csiU = seq.match(/^\x1b\[(\d+)(?:;(\d+))?(?::\d+)?u$/);
  if (csiU) {
    const cp = parseInt(csiU[1], 10);
    const mods = csiU[2] ? parseInt(csiU[2], 10) - 1 : 0;
    const shift = (mods & 1) !== 0;
    const alt = (mods & 2) !== 0;
    const ctrl = (mods & 4) !== 0;
    if (cp === 13) return { name: "enter", shift, alt, ctrl };
    if (cp === 9) return { name: "tab", shift };
    if (cp === 127 || cp === 8) return { name: "backspace" };
    if (cp === 27) return { name: "escape" };
    const ch = String.fromCodePoint(cp);
    if (ctrl) return { name: ch.toLowerCase(), ctrl: true };
    if (cp >= 32) return { name: "char", text: ch, shift, alt };
    return { name: "unknown" };
  }

  // Legacy (non-kitty) explicit shift+enter forms.
  if (seq === "\x1b[27;2;13~") return { name: "enter", shift: true };

  // Alt+Enter (or shift+enter in some terminals like Ghostty) — also "newline".
  if (seq === "\x1b\r" || seq === "\x1b\n") return { name: "enter", alt: true };

  // Standard sequences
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
  if (seq === "\r") return { name: "enter" };
  if (seq === "\n") return { name: "enter", ctrl: true }; // ctrl+j sends \n; treat as newline-in-input
  if (seq === "\x7f" || seq === "\b") return { name: "backspace" };
  if (seq === "\t") return { name: "tab" };
  if (seq === "\x03") return { name: "c", ctrl: true };
  if (seq === "\x04") return { name: "d", ctrl: true };
  if (seq === "\x01") return { name: "a", ctrl: true };
  if (seq === "\x05") return { name: "e", ctrl: true };
  if (seq === "\x12") return { name: "r", ctrl: true };
  if (seq === "\x15") return { name: "u", ctrl: true };
  if (seq === "\x17") return { name: "w", ctrl: true };

  if (seq.length === 1 && seq.charCodeAt(0) >= 32) {
    return { name: "char", text: seq };
  }

  // Multi-char paste of printable text (may include newlines — preserve them).
  if (seq.length > 1 && !seq.startsWith("\x1b")) {
    // Strip only carriage returns (used by terminals as CRLF). Preserve \n
    // and other printable chars.
    const cleaned = seq.replace(/\r/g, "");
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

  await client.call({
    type: "register",
    sessionId: `chat-${process.pid}`,
    alias,
    pid: process.pid,
    worktree: process.cwd(),
  });

  // Chat is a human-facing consumer — explicitly request the full history
  // (broker default is now low, optimized for agents). printHistory=false
  // (chat's --no-history flag) maps to history_n=0.
  const joinResult = await client.call<{
    channel: string;
    watch: boolean;
    roster: RosterEntry[];
    history: ChannelMessage[];
  }>({ type: "join", channel, alias, watch, history_n: printHistory ? HISTORY_LIMIT : 0 });

  roster = joinResult.roster;
  if (printHistory) {
    for (const h of joinResult.history) {
      frames.push({ kind: "broadcast", at: h.at, from: h.from, to: channel, text: h.text });
    }
  }
  rebuildRenderedLines();

  client.onPush((msg: BrokerMsg) => {
    if (msg.type === "event") {
      const f: Frame = { kind: "broadcast", at: msg.at, from: msg.from, to: msg.channel, text: msg.text };
      frames.push(f);
      appendFrame(f);
      paint();
    } else if (msg.type === "whisper") {
      const f: Frame = { kind: "whisper", at: msg.at, from: msg.from, to: msg.to, text: msg.text };
      frames.push(f);
      appendFrame(f);
      paint();
    } else if (msg.type === "roster_update") {
      roster = msg.roster;
      reconcileRecipient();
      paint();
    } else if (msg.type === "subchannel_event") {
      // v1 read-only render: show the subchannel send with audience snapshot.
      const f: Frame = {
        kind: "subchannel",
        at: msg.at,
        from: msg.from,
        to: msg.subchannel,
        text: msg.text,
        audience: msg.audience,
      };
      frames.push(f);
      appendFrame(f);
      paint();
    }
    // subchannel_membership pushes intentionally ignored in v1 — no chat-side
    // subchannel UI changes; full subchannel management is agent-driven via
    // the MCP plugin tools.
  });

  // Enter the TUI.
  out(ALT_SCREEN_ON);
  out(CURSOR_HIDE);
  out(AUTOWRAP_OFF);
  out(MOUSE_ON);
  out(KITTY_KBD_ON);
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  // Calibrate ambiguous emoji width to THIS terminal before the first paint,
  // then re-render any history with the corrected metric. Runs before the
  // main key handler is attached so the DSR reply isn't consumed as input.
  const ambiguousWidth = await probeAmbiguousWidth();
  setSymbolsWide(ambiguousWidth >= 2);
  rebuildRenderedLines();

  process.stdout.on("resize", () => {
    rebuildRenderedLines();
    paint();
  });

  let shuttingDown = false;
  function shutdown(code = 0): void {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdin.setRawMode?.(false);
    out(MOUSE_OFF);
    out(KITTY_KBD_OFF);
    out(AUTOWRAP_ON);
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
  // Terminal window closed → SIGHUP. Leave the channel cleanly so the broker
  // frees the alias immediately instead of holding it for the grace window.
  process.on("SIGHUP", () => shutdown(0));
  process.on("uncaughtException", (err) => {
    process.stdin.setRawMode?.(false);
    out(MOUSE_OFF);
    out(KITTY_KBD_OFF);
    out(AUTOWRAP_ON);
    out(ALT_SCREEN_OFF);
    process.stderr.write(`crash: ${(err as Error).message}\n${(err as Error).stack ?? ""}\n`);
    process.exit(1);
  });

  sock.on("close", () => {
    process.stdin.setRawMode?.(false);
    out(MOUSE_OFF);
    out(KITTY_KBD_OFF);
    out(AUTOWRAP_ON);
    out(ALT_SCREEN_OFF);
    process.stderr.write("broker connection closed\n");
    process.exit(1);
  });

  // SGR mouse events arrive as `\x1b[<btn;col;rowM` (press) / `m` (release),
  // and several can batch in one data chunk during fast/inertial scroll. We
  // pull every wheel event out of the chunk and scroll per event. Non-mouse
  // chunks fall through to single-key parsing.
  const MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

  process.stdin.on("data", (chunk) => {
    const seq = chunk.toString("utf8");
    // Ignore any stray cursor-position reports (e.g. a late probe reply).
    if (/\x1b\[\d+;\d+R/.test(seq)) return;
    if (seq.includes("\x1b[<")) {
      MOUSE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      let handledMouse = false;
      while ((m = MOUSE_RE.exec(seq)) !== null) {
        const btn = parseInt(m[1], 10);
        if ((btn & 0x40) !== 0) {
          handledMouse = true;
          handleKey({ name: btn & 1 ? "wheeldown" : "wheelup" });
        } else {
          handledMouse = true; // swallow clicks/drags (no action yet)
        }
      }
      if (handledMouse) return;
    }
    handleKey(parseKey(seq));
  });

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
        appendFrame(f);
      } else {
        await client.call({ type: "whisper", channel, to: recipient.name, text });
        const f: Frame = { kind: "whisper", at: Date.now(), from: alias, to: recipient.name, text };
        frames.push(f);
        appendFrame(f);
      }
      // Successful send → channel is live; clear any sticky archived marker.
      if (parentArchived) {
        parentArchived = false;
      }
      paint();
    } catch (err) {
      const msg = (err as Error).message;
      // Sticky [ARCHIVED] indicator — channel was archived mid-session.
      if (/channel.*archived/i.test(msg)) parentArchived = true;
      flashStatus(`send failed: ${msg}`);
    }
  }

  function insertNewline(): void {
    input = input.slice(0, inputCursor) + "\n" + input.slice(inputCursor);
    inputCursor++;
    paint();
  }

  function handleKey(key: Key): void {
    if (key.name === "c" && key.ctrl) return shutdown(0);
    if (key.name === "d" && key.ctrl && input.length === 0) return shutdown(0);
    if (key.name === "wheelup") {
      scrollFromBottom = Math.min(maxScroll(), scrollFromBottom + WHEEL_LINES);
      paint();
      return;
    }
    if (key.name === "wheeldown") {
      scrollFromBottom = Math.max(0, scrollFromBottom - WHEEL_LINES);
      paint();
      return;
    }
    if (key.name === "tab" && key.shift) return cycleRecipient(1);
    if (key.name === "tab") return cycleRecipient(-1);
    if (key.name === "r" && key.ctrl) {
      showRoster = !showRoster;
      paint();
      return;
    }

    // Enter handling: plain enter submits; shift / alt / ctrl variants insert a newline.
    if (key.name === "enter") {
      if (key.shift || key.alt || key.ctrl) {
        insertNewline();
        return;
      }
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
      // Move to start of current logical line.
      let p = inputCursor;
      while (p > 0 && input[p - 1] !== "\n") p--;
      inputCursor = p;
      paint();
      return;
    }
    if (key.name === "end" || (key.ctrl && key.name === "e")) {
      // Move to end of current logical line.
      let p = inputCursor;
      while (p < input.length && input[p] !== "\n") p++;
      inputCursor = p;
      paint();
      return;
    }
    if (key.ctrl && key.name === "u") {
      // Clear to start of current line.
      let lineStart = inputCursor;
      while (lineStart > 0 && input[lineStart - 1] !== "\n") lineStart--;
      input = input.slice(0, lineStart) + input.slice(inputCursor);
      inputCursor = lineStart;
      paint();
      return;
    }
    if (key.ctrl && key.name === "w") {
      const before = input.slice(0, inputCursor);
      const m = before.match(/^(.*?)(\S+\s*)$/);
      const newBefore = m ? m[1] : "";
      input = newBefore + input.slice(inputCursor);
      inputCursor = newBefore.length;
      paint();
      return;
    }
    if (key.name === "up") {
      // Move cursor to previous logical line if possible; otherwise scroll messages.
      const cursor = inputCursorRowCol();
      if (cursor.row > 0) {
        const lines = inputLogicalLines();
        const prev = lines[cursor.row - 1];
        const newCol = Math.min(prev.length, cursor.col);
        let off = 0;
        for (let i = 0; i < cursor.row - 1; i++) off += lines[i].length + 1;
        inputCursor = off + newCol;
        paint();
        return;
      }
      scrollFromBottom = Math.min(
        Math.max(0, renderedLines.length - messagesHeight()),
        scrollFromBottom + 1,
      );
      paint();
      return;
    }
    if (key.name === "down") {
      const cursor = inputCursorRowCol();
      const lines = inputLogicalLines();
      if (cursor.row < lines.length - 1) {
        const next = lines[cursor.row + 1];
        const newCol = Math.min(next.length, cursor.col);
        let off = 0;
        for (let i = 0; i < cursor.row + 1; i++) off += lines[i].length + 1;
        inputCursor = off + newCol;
        paint();
        return;
      }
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

  paint();
}

main().catch((err) => {
  process.stdin.setRawMode?.(false);
  out(MOUSE_OFF);
  out(KITTY_KBD_OFF);
  out(AUTOWRAP_ON);
  out(ALT_SCREEN_OFF);
  process.stderr.write(`chat failed: ${(err as Error).message}\n`);
  process.exit(1);
});
