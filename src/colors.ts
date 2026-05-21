// Shared ANSI styling, per-alias deterministic colors, Nerd Font icon glyphs,
// and time formatting. Imported by both tail.ts (read-only feed) and chat.ts
// (interactive shell) so the two tools render the same alias with the same
// color and the same icon set.

let colorEnabled = process.stdout.isTTY === true;
let iconsEnabled = true;

export function setColorEnabled(b: boolean): void {
  colorEnabled = b;
}

export function setIconsEnabled(b: boolean): void {
  iconsEnabled = b;
}

const ESC = "\x1b[";
const RESET = `${ESC}0m`;

function wrap(code: string, s: string): string {
  return colorEnabled ? `${code}${s}${RESET}` : s;
}

export const ANSI = {
  dim: (s: string) => wrap(`${ESC}2m`, s),
  bold: (s: string) => wrap(`${ESC}1m`, s),
  italic: (s: string) => wrap(`${ESC}3m`, s),
  red: (s: string) => wrap(`${ESC}31m`, s),
  green: (s: string) => wrap(`${ESC}32m`, s),
  yellow: (s: string) => wrap(`${ESC}33m`, s),
  blue: (s: string) => wrap(`${ESC}34m`, s),
  magenta: (s: string) => wrap(`${ESC}35m`, s),
  cyan: (s: string) => wrap(`${ESC}36m`, s),
  grey: (s: string) => wrap(`${ESC}38;5;244m`, s),
  // Colorize with an arbitrary ANSI-256 code.
  c256: (code: number, s: string) => wrap(`${ESC}38;5;${code}m`, s),
};

// Curated palette of ANSI-256 mid-tone codes. Tuned for readability on BOTH
// light and dark terminal backgrounds — earlier high-saturation choices like
// 208 (neon orange) and 220 (lemon gold) burned the eye on light themes.
// These hues sit in the desaturated zone of the 256-color cube where text
// stays distinct without glaring.
const PALETTE: number[] = [
  24, // muted blue
  31, // cyan-blue
  36, // teal
  60, // dusty purple
  66, // dim teal
  95, // rust
  98, // dim mauve
  130, // bronze
  131, // soft red
  138, // mauve-rose
  143, // amber
  108, // sage
  168, // dim pink
  173, // peach
];

// FNV-1a 32-bit hash. Deterministic, well-distributed for short strings.
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

export function colorCodeForAlias(alias: string): number {
  return PALETTE[fnv1a(alias) % PALETTE.length];
}

// Render an alias in its stable color. Bold for emphasis at the line head.
// Prefix with @ to make it visually distinct from channel names.
export function paintAlias(alias: string): string {
  const code = colorCodeForAlias(alias);
  const tag = `@${alias}`;
  return colorEnabled ? `${ESC}1m${ESC}38;5;${code}m${tag}${RESET}` : tag;
}

// Render a channel name in its stable color. Prefix with # (IRC convention).
// Channels use a slightly different visual treatment than aliases (no bold) to
// keep the two visually distinguishable even for similar names.
export function paintChannel(channel: string): string {
  const code = colorCodeForAlias(channel);
  const tag = `#${channel}`;
  return colorEnabled ? `${ESC}38;5;${code}m${tag}${RESET}` : tag;
}

// Visible character width (ignoring ANSI escapes).
export function visibleLen(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

// Repeat a single character n times.
export function rep(ch: string, n: number): string {
  return n <= 0 ? "" : ch.repeat(n);
}

// Nerd Font Private-Use-Area glyphs. Picked from the Material Design Icons
// (nf-md-*) and FontAwesome (nf-fa-*) ranges for thematic clarity.
//
// If the user's terminal does not have a Nerd Font configured, these will
// render as tofu boxes. Pass --no-icons to fall back to empty strings.
const ICON_GLYPHS = {
  broadcast: "\u{f4ab}", // nf-md-message_text
  whisperIn: "\u{f4a8}", // nf-md-message_arrow_right
  whisperOut: "\u{f4ac}", // nf-md-message_arrow_left
  observe: "\u{f441}", // nf-md-eye_outline (you're seeing this because you're watching)
  join: "\u{f090}", // nf-fa-sign_in
  leave: "\u{f08b}", // nf-fa-sign_out
  info: "\u{f129}", // nf-fa-info
  error: "\u{f00d}", // nf-fa-times
  user: "\u{f007}", // nf-fa-user
  prompt: "\u{f105}", // nf-fa-angle_right
};

export type IconName = keyof typeof ICON_GLYPHS;

export function icon(name: IconName): string {
  return iconsEnabled ? ICON_GLYPHS[name] : "";
}

// 12-hour AM/PM format, no seconds. Drops the seconds component for
// compactness — chat conversations are paced in minutes, not seconds.
export function fmtTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const ampm = d.getHours() >= 12 ? "PM" : "AM";
  let h = d.getHours() % 12;
  if (h === 0) h = 12;
  return `${h}:${pad(d.getMinutes())} ${ampm}`;
}
