// Sampler: foreground/idle/lock/sleep events -> per-app foreground milliseconds per local day.
// Spec 8 "Per-platform collection" and "Agent state machine" step 4, spec 5 (local data covers 8 dates).
//
// Time is credited to the current foreground app only while ALL hold: collecting (device confirmed),
// not locked, not asleep, and within `idleMs` of the last user input. Native ports feed the same events:
//   Windows: SetWinEventHook(EVENT_SYSTEM_FOREGROUND) -> foreground; GetLastInputInfo/hooks -> input;
//            WTS session lock/unlock + power events -> lock/unlock/sleep/wake.
//   macOS:   NSWorkspace.didActivateApplicationNotification -> foreground; CGEventSource idle -> input;
//            screen lock + sleep/wake notifications.
//   Android: UsageStatsManager.queryEvents is pulled, not pushed; translate its MOVE_TO_FOREGROUND /
//            MOVE_TO_BACKGROUND / SCREEN_NON_INTERACTIVE / KEYGUARD_SHOWN events into the same calls.

export const IDLE_MS = 120000;

export class Sampler {
  /**
   * @param {object} o
   * @param {object} o.zones           result of makeZones(config); replace with setZones() on config change
   * @param {(appId:string)=>boolean} [o.isNeverUpload]  never-upload apps are never counted (spec 1)
   * @param {number} [o.idleMs]
   */
  constructor({ zones, isNeverUpload = () => false, idleMs = IDLE_MS }) {
    this.zones = zones;
    this.isNeverUpload = isNeverUpload;
    this.idleMs = idleMs;
    this.days = {}; // day -> appId -> ms
    this.apps = {}; // appId -> { osCategory }; pruned to apps present in `days` (P1). Host labels are never stored (P6).
    this.collecting = false;
    this.locked = false;
    this.asleep = false;
    this.curMeta = null;
    this.app = null; // appId currently in the foreground (null if none or never-upload)
    this.lastInput = null;
    this.cursor = null; // instant up to which time has been settled
  }

  setZones(zones) { this.zones = zones; }
  setNeverUpload(fn) { this.isNeverUpload = fn; }

  /** Settle time up to `ts` (credits the interval since the last event if the device was active). */
  advance(ts) {
    if (this.cursor === null) { this.cursor = ts; return; }
    if (ts < this.cursor) { this.cursor = ts; this.lastInput = null; return; } // clock went backwards: no credit; idle until next input
    const end = this.lastInput === null ? this.cursor : Math.min(ts, this.lastInput + this.idleMs);
    if (this.collecting && !this.locked && !this.asleep && this.app !== null && end > this.cursor) {
      this._credit(this.cursor, end);
    }
    this.cursor = ts;
  }

  _credit(a, b) {
    let t = a;
    while (t < b) {
      const stop = Math.min(b, this.zones.nextBoundary(t));
      const day = this.zones.localDate(t);
      const d = (this.days[day] ||= {});
      d[this.app] = (d[this.app] || 0) + (stop - t);
      this.apps[this.app] = { osCategory: this.curMeta?.osCategory ?? this.apps[this.app]?.osCategory ?? null };
      t = stop;
    }
  }

  /** Begin collecting (device confirmed). Nothing before this instant is ever credited. */
  start(ts) {
    this.advance(ts); this.collecting = true; this.lastInput = ts;
    if (this.app !== null && this.isNeverUpload(this.app)) this.app = null; // the list may have grown while stopped
  }
  stop(ts) { this.advance(ts); this.collecting = false; }

  /** A new foreground app. app = { id, label?, osCategory? } or null (e.g. desktop with no tracked window). */
  foreground(ts, app) {
    this.advance(ts);
    if (!app || this.isNeverUpload(app.id)) { this.app = null; this.curMeta = null; return; }
    this.app = app.id;
    this.curMeta = { osCategory: app.osCategory ?? null }; // registered only when time is credited

  }
  input(ts) { this.advance(ts); this.lastInput = ts; }
  lock(ts) { this.advance(ts); this.locked = true; }
  unlock(ts) { this.advance(ts); this.locked = false; this.lastInput = ts; }
  sleep(ts) { this.advance(ts); this.asleep = true; }
  wake(ts) { this.advance(ts); this.asleep = false; this.lastInput = ts; }
  tick(ts) { this.advance(ts); }

  /** Forget a day (rejected out_of_window/deleted, or a deleted range). */
  wipeDay(day) { delete this.days[day]; this._pruneApps(); }
  /** P1: keep app metadata only for apps that still have time in a retained day. */
  _pruneApps() {
    const live = new Set();
    for (const d of Object.values(this.days)) for (const id of Object.keys(d)) live.add(id);
    for (const id of Object.keys(this.apps)) if (!live.has(id)) delete this.apps[id];
  }
  /** Drop every counter for apps the predicate flags (never-upload list update). */
  dropApps(pred) {
    for (const d of Object.values(this.days)) for (const id of Object.keys(d)) if (pred(id)) delete d[id];
    this._pruneApps();
    if (this.app !== null && pred(this.app)) this.app = null;
  }
  /** Keep only the given dates (today plus the 7 previous days). */
  keepDays(keep) {
    for (const day of Object.keys(this.days)) if (!keep.includes(day)) delete this.days[day];
    this._pruneApps();
  }
  wipeAll() { this.days = {}; this.apps = {}; this.locked = false; this.asleep = false; this.app = null; this.lastInput = null; this.cursor = null; this.collecting = false; }

  /** D5: lock/sleep state is persisted so a restart while locked does not start counting. */
  toJSON() { return { days: this.days, apps: this.apps, locked: this.locked, asleep: this.asleep }; }
  load(j) {
    this.days = j?.days ? structuredClone(j.days) : {}; this.apps = j?.apps ? structuredClone(j.apps) : {};
    this.locked = j?.locked === true; this.asleep = j?.asleep === true;
  }
}
