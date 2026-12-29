// Minimalist high-contrast monochrome + subtle steel-blue & muted gold ANSI palette

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B\[[0-9;]*m/g;

export interface AnsiStyler {
  enabled: boolean;
  bold: (s: string) => string;
  dim: (s: string) => string;
  white: (s: string) => string;
  gray: (s: string) => string;
  blue: (s: string) => string;
  gold: (s: string) => string;
  red: (s: string) => string;
  inverse: (s: string) => string;
}

export function shouldUseColor(stream: { isTTY?: boolean } = process.stdout): boolean {
  if ('NO_COLOR' in process.env && process.env.NO_COLOR !== '') {
    return false;
  }
  if (process.env.FORCE_COLOR === '0') {
    return false;
  }
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') {
    return true;
  }
  return Boolean(stream.isTTY);
}

export function createStyler(enabled = shouldUseColor()): AnsiStyler {
  const wrap = (open: string, close = '\x1b[0m') =>
    enabled ? (s: string) => `${open}${s}${close}` : (s: string) => s;

  return {
    enabled,
    bold: wrap('\x1b[1m'),
    dim: wrap('\x1b[2m'),
    white: wrap('\x1b[97m'),
    gray: wrap('\x1b[90m'),
    blue: wrap('\x1b[38;5;75m'),
    gold: wrap('\x1b[38;5;179m'),
    red: wrap('\x1b[38;5;203m'),
    inverse: wrap('\x1b[7m'),
  };
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

export function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

export function padRight(text: string, width: number): string {
  const len = visibleLength(text);
  if (len >= width) return text;
  return text + ' '.repeat(width - len);
}

export function padLeft(text: string, width: number): string {
  const len = visibleLength(text);
  if (len >= width) return text;
  return ' '.repeat(width - len) + text;
}

export function truncatePlain(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (text.length <= maxWidth) return text;
  if (maxWidth === 1) return '…';
  return `${text.slice(0, maxWidth - 1)}…`;
}

export function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatPercent(ratio: number, digits = 1): string {
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function renderBar(ratio: number, width: number, styler: AnsiStyler): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  const empty = Math.max(0, width - filled);
  const fillColor = clamped >= 0.25 ? styler.gold : styler.blue;
  return fillColor('█'.repeat(filled)) + styler.gray('░'.repeat(empty));
}
