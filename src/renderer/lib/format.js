/**
 * Numbers and times the way the interface writes them.
 *
 * One place for formatting keeps "639 kB", "1.2 GB" and "4 min ago" identical
 * in a table, a chip and the job strip.
 */

const UNITS = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];

/** Bytes as the compact form the tables use: `1.2 GB`, `639 kB`. */
export function bytes(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '0B';
  let index = 0;
  let left = number;
  while (left >= 1000 && index < UNITS.length - 1) {
    left /= 1000;
    index += 1;
  }
  const rounded = left >= 100 || index === 0 ? Math.round(left) : Math.round(left * 10) / 10;
  return `${rounded}${index === 0 ? '' : ' '}${UNITS[index]}`;
}

/** How long ago, in the words the tab captions use. */
export function ago(timestamp) {
  if (!timestamp) return 'never';
  const seconds = Math.max(0, Math.round((Date.now() - Number(timestamp)) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/** A job that took 143 ms or 2.4 s. */
export function duration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60000) return `${Math.round(value / 100) / 10} s`;
  return `${Math.floor(value / 60000)} min ${Math.round((value % 60000) / 1000)} s`;
}

export function plural(count, one, many) {
  return Number(count) === 1 ? one : many || `${one}s`;
}
