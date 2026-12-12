// Local-day arithmetic with the tz database (Intl). Spec 3, 3.6.
const fmts = new Map();
function fmt(tz) {
  let f = fmts.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); fmts.set(tz, f); }
  return f;
}
export function isValidZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
export function isValidDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export function localDate(ms, tz) {
  let y, m, d;
  for (const p of fmt(tz).formatToParts(ms)) {
    if (p.type === 'year') y = p.value; else if (p.type === 'month') m = p.value; else if (p.type === 'day') d = p.value;
  }
  return `${y.padStart(4, '0')}-${m}-${d}`;
}
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const H = 3600000;
function firstTrue(lo, hi, pred) {
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (pred(mid)) hi = mid; else lo = mid; }
  return hi;
}
export function firstInstantOfDay(day, tz) {
  const g = Date.parse(`${day}T00:00:00Z`);
  return firstTrue(g - 36 * H, g + 36 * H, (t) => localDate(t, tz) >= day);
}
/** Bucketing rule (spec 3.6): every instant belongs to its local date in the zone in effect at that instant. */
export function makeZones(c) {
  const old = c.time_zone;
  const next = c.next_time_zone || null;
  const switchAt = next && c.next_time_zone_from ? firstInstantOfDay(c.next_time_zone_from, old) : null;
  const zoneAt = (ms) => (switchAt !== null && ms >= switchAt ? next : old);
  return { timeZone: old, switchAt, zoneAt, localDate: (ms) => localDate(ms, zoneAt(ms)) };
}
/** [start, end) instants the bucketing rule assigns to `day`; start == end when the day does not exist. */
export function dayBounds(day, zones) {
  const g = Date.parse(`${day}T00:00:00Z`);
  const start = firstTrue(g - 60 * H, g + 80 * H, (t) => zones.localDate(t) >= day);
  if (zones.localDate(start) > day) return { start, end: start };
  const end = firstTrue(start, start + 80 * H, (t) => zones.localDate(t) > day);
  return { start, end };
}
export const dayLengthMinutes = (day, zones) => { const b = dayBounds(day, zones); return (b.end - b.start) / 60000; };
/** Spec 3.6: finalised 2 h of elapsed time after the last instant the rule assigns to the day. */
export const finalisationInstant = (day, zones) => dayBounds(day, zones).end + 2 * H;
