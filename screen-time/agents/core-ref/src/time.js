// Local-day arithmetic with the IANA tz database (Intl). Pure functions of (instant, zone).
// Spec 3 "Zone computation", 3.6 "Bucketing rule" and "Day length".

const fmts = new Map();
function fmt(tz) {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    fmts.set(tz, f);
  }
  return f;
}

/** Local date 'YYYY-MM-DD' of instant `ms` (epoch ms) in zone `tz`. */
export function localDate(ms, tz) {
  let y, m, d;
  for (const p of fmt(tz).formatToParts(ms)) {
    if (p.type === 'year') y = p.value;
    else if (p.type === 'month') m = p.value;
    else if (p.type === 'day') d = p.value;
  }
  return `${y.padStart(4, '0')}-${m}-${d}`;
}

/** First instant t in [lo, hi] with pred(t) true (pred false at lo, true at hi, monotonic). */
function firstTrue(lo, hi, pred) {
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (pred(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

const H = 3600000;

/** First instant after `ms` whose local date differs from the date of `ms` (same zone). */
export function nextLocalMidnight(ms, tz) {
  const d0 = localDate(ms, tz);
  return firstTrue(ms, ms + 27 * H, (t) => localDate(t, tz) !== d0);
}

/** First instant of local day `day` ('YYYY-MM-DD') in `tz`. */
export function firstInstantOfDay(day, tz) {
  const guess = Date.parse(`${day}T00:00:00Z`);
  return firstTrue(guess - 36 * H, guess + 36 * H, (t) => localDate(t, tz) >= day);
}

/** day_length(D) in minutes for a single-zone day (spec 3.6: 1440 / 1380 / 1500). */
export function dayLengthMinutes(day, tz) {
  const start = firstInstantOfDay(day, tz);
  return (nextLocalMidnight(start, tz) - start) / 60000;
}

/** Add `n` days to a 'YYYY-MM-DD' string (calendar arithmetic, zone free). */
export function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

/**
 * Zone resolver implementing the bucketing rule (spec 3.6): every instant belongs to its local date in the
 * zone in effect at that instant. `cfg` is a DeviceConfig (time_zone, next_time_zone, next_time_zone_from).
 * The switch instant is the first instant of next_time_zone_from in the OLD zone.
 */
export function makeZones(cfg) {
  const old = cfg.time_zone;
  const next = cfg.next_time_zone || null;
  const switchAt = next && cfg.next_time_zone_from ? firstInstantOfDay(cfg.next_time_zone_from, old) : null;
  const zoneAt = (ms) => (switchAt !== null && ms >= switchAt ? next : old);
  return {
    timeZone: old,
    switchAt,
    zoneAt,
    localDate: (ms) => localDate(ms, zoneAt(ms)),
    /** Next instant after ms where the local date may change (midnight or the zone switch). */
    nextBoundary(ms) {
      const mid = nextLocalMidnight(ms, zoneAt(ms));
      return switchAt !== null && ms < switchAt && mid > switchAt ? switchAt : mid;
    },
  };
}
