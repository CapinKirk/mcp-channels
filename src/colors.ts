// Shared ANSI styling, per-alias deterministic colors, Nerd Font icon glyphs,
// and time formatting. Imported by both tail.ts (read-only feed) and chat.ts
// (interactive shell) so the two tools render the same alias with the same
// color and the same icon set.

let colorEnabled = process.stdout.isTTY === true;
let iconsEnabled = true;
// Whether the terminal renders emoji-presentation BMP symbols (✅ ⏩ ✏️ ☀ …)
// as 2 columns. Spec says yes, but terminals disagree (iTerm2 without the
// "Unicode 9+ widths" setting renders them as 1). Calibrated at runtime by
// the chat client's width probe; defaults to spec-compliant 2.
let symbolsWide = true;

export function setColorEnabled(b: boolean): void {
  colorEnabled = b;
}

export function setIconsEnabled(b: boolean): void {
  iconsEnabled = b;
}

export function setSymbolsWide(b: boolean): void {
  symbolsWide = b;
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

// Display width of a single code point in terminal columns: 0 (combining /
// zero-width), 2 (wide: emoji, CJK), or 1 (everything else). Approximation —
// covers the common cases (emoji, CJK) without a wcwidth dependency. ZWJ
// emoji sequences (e.g. multi-person family glyphs) are over-counted, but
// those are rare in chat traffic.
// Unambiguously double-width across terminals: CJK blocks + astral-plane
// emoji (U+1F000+). These render as 2 columns essentially everywhere.
function isAlwaysWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals .. punctuation
    (cp >= 0x3041 && cp <= 0x33ff) || // Hiragana .. CJK compat
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK unified
    (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compat ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK compat forms
    (cp >= 0xff00 && cp <= 0xff60) || // fullwidth forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f000 && cp <= 0x1f02f) || // mahjong
    (cp >= 0x1f0a0 && cp <= 0x1f0ff) || // playing cards
    (cp >= 0x1f100 && cp <= 0x1f1ff) || // enclosed + regional indicators
    (cp >= 0x1f200 && cp <= 0x1f2ff) ||
    (cp >= 0x1f300 && cp <= 0x1faff) // main emoji + symbols & pictographs
  );
}

// Emoji-presentation BMP symbols whose column count is terminal-dependent
// (1 or 2). Gated on the runtime-calibrated `symbolsWide` flag.
function isAmbiguousSymbol(cp: number): boolean {
  return (
    cp === 0x231a || cp === 0x231b || // ⌚ ⌛
    (cp >= 0x23e9 && cp <= 0x23f3) || // ⏩ .. ⏳ media/clock emoji
    (cp >= 0x23f8 && cp <= 0x23fa) ||
    (cp >= 0x25fd && cp <= 0x25fe) || // ◽ ◾
    (cp >= 0x2600 && cp <= 0x26ff) || // misc symbols (☀ ⚠ ⛔ …)
    (cp >= 0x2700 && cp <= 0x27bf) || // dingbats (✂ ✅ ✈ ✏ …)
    cp === 0x2b1b || cp === 0x2b1c || cp === 0x2b50 || cp === 0x2b55
  );
}

function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  // Zero-width: combining marks, variation selectors, ZWJ, zero-width spaces.
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0x2060 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) || // variation selectors (incl. VS16)
    (cp >= 0xfe20 && cp <= 0xfe2f)
  ) {
    return 0;
  }
  if (isAlwaysWide(cp)) return 2;
  if (isAmbiguousSymbol(cp)) return symbolsWide ? 2 : 1;
  return 1;
}

// Visible terminal-column width of a string, ignoring ANSI escapes and
// accounting for wide (emoji/CJK) and zero-width characters. A base character
// immediately followed by VS16 (U+FE0F) is promoted to width 2 (emoji
// presentation), which catches text-default symbols rendered as emoji.
export function visibleLen(s: string): number {
  const stripped = s.replace(/\x1b\[[0-9;]*m/g, "");
  const chars = [...stripped];
  let w = 0;
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i].codePointAt(0) ?? 0;
    const next = i + 1 < chars.length ? chars[i + 1].codePointAt(0) ?? 0 : 0;
    if (cp === 0xfe0f) continue; // VS16 counted via its base char below
    if (next === 0xfe0f) {
      // base + VS16 → emoji presentation. Honor it only if this terminal
      // renders emoji-presentation symbols wide; otherwise it stays 1.
      w += Math.max(codePointWidth(cp), symbolsWide ? 2 : 1);
      continue;
    }
    w += codePointWidth(cp);
  }
  return w;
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
// Replace inline markdown markers (**bold**, *italic*, _italic_) with ANSI
// escapes. Bold runs first so `**` is consumed before italic sees it.
// Italic uses lookbehind/lookahead so it doesn't match inside words
// (URLs with `*`, snake_case identifiers).
export const ANSI_BOLD_ON = "\x1b[1m";
export const ANSI_BOLD_OFF = "\x1b[22m";
export const ANSI_ITALIC_ON = "\x1b[3m";
export const ANSI_ITALIC_OFF = "\x1b[23m";

export function applyMarkdown(text: string): string {
  return text
    .replace(/\*\*([^*\n]+?)\*\*/g, `${ANSI_BOLD_ON}$1${ANSI_BOLD_OFF}`)
    .replace(/(?<![*\w])\*([^*\n]+?)\*(?!\w)/g, `${ANSI_ITALIC_ON}$1${ANSI_ITALIC_OFF}`)
    .replace(/(?<![_\w])_([^_\n]+?)_(?!\w)/g, `${ANSI_ITALIC_ON}$1${ANSI_ITALIC_OFF}`);
}

export function fmtTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const ampm = d.getHours() >= 12 ? "PM" : "AM";
  let h = d.getHours() % 12;
  if (h === 0) h = 12;
  return `${h}:${pad(d.getMinutes())} ${ampm}`;
}
