// Agent state machine. Spec 8 "Agent state machine": pair -> wait for confirmation (collect nothing) -> fetch config ->
// collect -> map/drop -> queue batches -> upload hourly with retries -> rotate token -> on 401 wipe local data.
// Pure logic: the clock, store, network and randomness are injected; the host calls tick() (e.g. every minute) and
// forwards OS events (foreground/input/lock/unlock/sleep/wake). No timers are created here.
import { Sampler } from './sampler.js';
import { makeZones } from './time.js';
import { isNeverUpload } from './classifier.js';
import { NetworkError } from './uploader.js';
import { buildBatch, canBuildNow, windowDays } from './batcher.js';

const MIN = 60000;
export const CONFIG_POLL_MS = 5 * MIN; // spec 2: poll config every 5 minutes while pending
export const ROTATE_AFTER_MS = 90 * 86400000; // spec 2: agents rotate their token every 90 days
export const BACKOFF_BASE_S = 30;
export const BACKOFF_MAX_S = 3600;

const hdr = (res, name) => {
  const k = Object.keys(res.headers || {}).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? undefined : res.headers[k];
};
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export class Agent {
  /**
   * @param {object} d
   * @param {'android'|'windows'|'macos'} d.platform
   * @param {string} d.agentVersion
   * @param {{now():number}} d.clock
   * @param {object} d.store                MemoryStore | JsonFileStore
   * @param {object} d.uploader             see uploader.js
   * @param {object} d.mapping              parsed mapping/<platform>.json
   * @param {object} [d.bundledCatalogs]    { categories, neverUpload } shipped with the agent (used until a fetch succeeds)
   * @param {()=>number} [d.random]         Math.random-like, for backoff jitter
   * @param {()=>string} [d.uuid]           UUID v4 generator
   * @param {'dev'|'production'} [d.env]
   * @param {{method:string}} [d.consent]   dev-only stub consent: { method: 'stub_dev' } (spec 3.4). Refused in production.
   */
  constructor(d) {
    Object.assign(this, { platform: d.platform, agentVersion: d.agentVersion, clock: d.clock, store: d.store, uploader: d.uploader, mapping: d.mapping });
    this.random = d.random ?? Math.random;
    this.uuid = d.uuid ?? (() => globalThis.crypto.randomUUID());
    this.env = d.env ?? 'dev';
    this.consent = d.consent ?? null;
    this.bundled = d.bundledCatalogs ?? { categories: { version: '', categories: [], apps: { android: {}, windows: {}, macos: {} } }, neverUpload: { version: '', apps: { android: [], windows: [], macos: [] } } };
    this.usagePermission = 'granted';
    this.wipes = 0;
    this._fresh();
    const saved = this.store.load();
    if (saved) {
      const { counters, ...rest } = saved;
      this.s = { ...this.s, ...rest };
      this.sampler.load(counters);
      if (this.s.config) this.sampler.setZones(makeZones(this.s.config));
      if (this.s.status === 'active') this.sampler.start(this.clock.now());
    }
  }

  _fresh() {
    this.s = {
      status: 'unpaired', deviceId: null, token: null, nextToken: null, tokenIssuedAt: null, config: null, seq: 0,
      pending: null, acked: {}, lastBuildAt: null, configPollAt: 0, rotateRetryAt: 0, catalogRetryAt: 0,
      catalogs: { categories: this.bundled.categories, neverUpload: this.bundled.neverUpload }, log: [],
    };
    this.sampler = new Sampler({
      zones: makeZones({ time_zone: 'UTC' }),
      isNeverUpload: (id) => isNeverUpload(this.platform, id, this.s.catalogs.neverUpload),
    });
  }

  get status() { return this.s.status; }
  setUsagePermission(p) { this.usagePermission = p; }

  // ----- OS events (host forwards them; the sampler gates collection itself) -----
  foreground(app) { this.sampler.foreground(this.clock.now(), app); }
  input() { this.sampler.input(this.clock.now()); }
  lock() { this.sampler.lock(this.clock.now()); }
  unlock() { this.sampler.unlock(this.clock.now()); }
  sleep() { this.sampler.sleep(this.clock.now()); }
  wake() { this.sampler.wake(this.clock.now()); }

  _persist() { this.store.save({ ...this.s, counters: this.sampler.toJSON() }); }
  _log(msg) { this.s.log.push({ at: iso(this.clock.now()), msg }); this.s.log = this.s.log.slice(-50); }
  _requireConsent() {
    if (this.env === 'production') throw new Error('stub_dev consent is refused in production');
    if (this.consent?.method !== 'stub_dev') throw new Error('no consent recorded (dev builds use stub_dev)');
  }
  _today() { return this.sampler.zones.localDate(this.clock.now()); }

  /** N4: a 401 (device_revoked or unauthorized) wipes the token and all local usage; the agent shows "Not paired". */
  _wipe() {
    this.store.wipe();
    this.sampler.wipeAll();
    this._fresh();
    this.wipes += 1;
  }

  // ----- step 1: pair -----
  async pair({ code, label, osAccountHint }) {
    this._requireConsent();
    if (this.s.status !== 'unpaired') throw new Error('already paired');
    const body = { code, platform: this.platform, agent_version: this.agentVersion, label };
    if (osAccountHint) body.os_account_hint = osAccountHint;
    const res = await this.uploader.pair(body);
    if (res.status === 201) {
      Object.assign(this.s, { status: 'pending_confirm', deviceId: res.body.device_id, token: res.body.device_token, tokenIssuedAt: this.clock.now(), configPollAt: this.clock.now() });
      this._persist();
      return { ok: true };
    }
    if (res.status === 429) return { ok: false, error: 'rate_limited', retryAfterSec: Number(hdr(res, 'Retry-After')) };
    return { ok: false, error: res.body?.error?.code ?? 'unknown' };
  }

  // ----- authenticated call wrapper: try a waiting rotated token once on 401, otherwise wipe -----
  async _authed(op) {
    let res = await op(this.s.token);
    if (res.status === 401 && this.s.nextToken) {
      const r2 = await op(this.s.nextToken);
      if (r2.status !== 401) { this._promoteToken(); res = r2; }
      else res = r2;
    }
    if (res.status === 401) this._wipe();
    return res;
  }
  _promoteToken() { this.s.token = this.s.nextToken; this.s.nextToken = null; this.s.tokenIssuedAt = this.clock.now(); }

  // ----- the host calls this periodically -----
  async tick() {
    const now = this.clock.now();
    if (this.s.status === 'unpaired') return;
    try {
      if (this.s.status === 'pending_confirm') await this._pollConfig(now);
      else await this._activeTick(now);
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e;
      if (this.s.status !== 'unpaired') this._networkFailure(now); // offline: back off, keep everything queued
    }
    if (this.s.status !== 'unpaired') this._persist();
  }

  async _pollConfig(now) {
    if (now < this.s.configPollAt) return;
    const res = await this._authed((t) => this.uploader.getConfig(t));
    if (this.s.status === 'unpaired') return; // wiped
    if (res.status === 200) {
      this._requireConsent();
      this.s.status = 'active'; // confirmed: only now does collection begin
      this._adoptConfig(res.body);
      this.sampler.start(now);
    } else if (res.status === 429) this.s.configPollAt = now + Number(hdr(res, 'Retry-After') || 300) * 1000;
    else this.s.configPollAt = now + CONFIG_POLL_MS; // 403 device_not_confirmed (keep polling), 5xx
  }

  _networkFailure(now) {
    const p = this.s.pending;
    if (p) this._backoff(p, now);
    else if (this.s.status === 'pending_confirm') this.s.configPollAt = now + CONFIG_POLL_MS;
  }
  _backoff(p, now) {
    p.attempts += 1;
    const cap = Math.min(BACKOFF_MAX_S, BACKOFF_BASE_S * 2 ** (p.attempts - 1));
    p.nextAttemptAt = now + Math.max(1, Math.floor(this.random() * cap * 1000)); // full jitter
  }

  // ----- config adoption (step 3 and every response that carries config) -----
  _adoptConfig(cfg) {
    this.s.config = cfg;
    this.sampler.setZones(makeZones(cfg));
    // deleted_ranges: past days wiped and never resent; the day containing deleted_at restarts counting from now.
    for (const r of cfg.deleted_ranges) {
      const cutDay = this.sampler.zones.localDate(Date.parse(r.deleted_at));
      for (const day of Object.keys(this.sampler.days)) {
        if (day >= r.from && day <= r.to && day < cutDay) { this.sampler.wipeDay(day); delete this.s.acked[day]; }
      }
      const key = `${r.from}|${r.to}|${r.deleted_at}`;
      if (!(this.s.appliedDeletions ||= []).includes(key)) {
        this.s.appliedDeletions.push(key);
        if (r.from <= cutDay && cutDay <= r.to) { // GAP-4: usage between deleted_at and now cannot be separated; it is dropped too
          this.sampler.tick(this.clock.now());
          this.sampler.wipeDay(cutDay);
          delete this.s.acked[cutDay];
        }
        this.s.appliedDeletions = this.s.appliedDeletions.slice(-20);
      }
    }
    if (this.s.pending && (this.s.pending.batch.catalog_version !== cfg.catalog_version || this.s.pending.batch.never_upload_version !== cfg.never_upload_version)) {
      this._log('discarded queued batch built on old catalog/never-upload lists');
      this.s.pending = null;
    }
  }

  _catalogsMatch() {
    const c = this.s.config;
    return c && this.s.catalogs.categories.version === c.catalog_version && this.s.catalogs.neverUpload.version === c.never_upload_version;
  }

  async _syncCatalogs(now) {
    if (now < this.s.catalogRetryAt) return;
    const c = this.s.config;
    if (this.s.catalogs.categories.version !== c.catalog_version) {
      const r = await this.uploader.getCategories();
      if (r.status === 200 && r.body.version === c.catalog_version) this.s.catalogs.categories = r.body;
    }
    if (this.s.catalogs.neverUpload.version !== c.never_upload_version) {
      const r = await this.uploader.getNeverUpload();
      if (r.status === 200 && r.body.version === c.never_upload_version) {
        this.s.catalogs.neverUpload = r.body;
        this.sampler.dropApps((id) => isNeverUpload(this.platform, id, r.body)); // time in newly listed apps is erased locally
      }
    }
    if (!this._catalogsMatch()) { this.s.catalogRetryAt = now + CONFIG_POLL_MS; this._log('catalog fetch incomplete; not building batches'); }
  }

  // ----- steps 4-7: collect, map/drop, queue, upload -----
  async _activeTick(now) {
    this.sampler.tick(now);
    const today = this._today();
    this.sampler.keepDays(windowDays(today)); // 8 dates only; older days dropped without being sent
    for (const d of Object.keys(this.s.acked)) if (!windowDays(today).includes(d)) delete this.s.acked[d];

    if (this.s.nextToken) await this._finishRotation(now);
    else if (now - this.s.tokenIssuedAt >= ROTATE_AFTER_MS && now >= this.s.rotateRetryAt) await this._rotate(now);
    if (this.s.status === 'unpaired') return;

    if (!this._catalogsMatch()) { await this._syncCatalogs(now); }

    if (!this.s.pending && this._catalogsMatch() && canBuildNow(now, this.s.lastBuildAt, this.s.config.upload_interval_sec)) {
      const built = buildBatch({
        sampler: this.sampler, today, acked: this.s.acked, config: this.s.config,
        ctx: { platform: this.platform, catalog: this.s.catalogs.categories, neverUpload: this.s.catalogs.neverUpload, mapping: this.mapping },
        usagePermission: this.usagePermission, agentVersion: this.agentVersion, batchId: this.uuid(), seq: this.s.seq + 1, sentAt: iso(now),
      });
      this.s.lastBuildAt = now; // the floor counts builds, including ones with nothing to send
      if (built) {
        this.s.seq = built.batch.seq; // seq is saved to disk before each send (spec 5)
        this.s.pending = { batch: built.batch, hashes: built.hashes, attempts: 0, nextAttemptAt: now };
        this._persist();
      }
    }
    if (this.s.pending && now >= this.s.pending.nextAttemptAt) await this._send(now);
  }

  async _send(now) {
    const p = this.s.pending;
    const res = await this._authed((t) => this.uploader.upload(t, p.batch.batch_id, p.batch)); // key == batch_id
    if (this.s.status === 'unpaired') return; // 401: wiped
    const code = res.body?.error?.code;
    if (res.status === 200) { this._handleResult(p, res.body); return; }
    if (res.status === 429) { p.nextAttemptAt = now + Number(hdr(res, 'Retry-After') || 60) * 1000; return; }
    if (res.status >= 500) { this._backoff(p, now); return; }
    if (res.status === 403 && code === 'device_not_confirmed') { p.nextAttemptAt = now + CONFIG_POLL_MS; return; }
    // Any other 4xx: drop the batch (a new batch_id and seq+1 follow; the days stay dirty and are rebuilt next hour).
    this._log(`batch dropped after ${res.status} ${code}`);
    this.s.pending = null;
  }

  _handleResult(p, body) {
    this.s.pending = null;
    for (const day of body.accepted_days) this.s.acked[day] = p.hashes[day];
    for (const { day, reason } of body.rejected_days) {
      switch (reason) {
        case 'out_of_window': case 'deleted':
          this.sampler.wipeDay(day); delete this.s.acked[day]; break;
        case 'value_out_of_range': case 'invalid_key': // an agent bug: log locally, drop the day
          this._log(`day ${day} rejected ${reason}`); this.sampler.wipeDay(day); delete this.s.acked[day]; break;
        case 'config_stale': break; // config adopted below; the day is rebuilt from local counters in the next hourly batch
        default: this._log(`day ${day} rejected ${reason}`);
      }
    }
    this._adoptConfig(body.config);
  }

  // ----- token rotation (spec 2) -----
  async _rotate(now) {
    const res = await this._authed((t) => this.uploader.rotateToken(t));
    if (this.s.status === 'unpaired') return;
    if (res.status === 200) { this.s.nextToken = res.body.device_token; this._persist(); await this._finishRotation(now); }
    else this.s.rotateRetryAt = now + 3600000;
  }
  /** First use of the new token invalidates the old one; verify it with a config read, then switch. */
  async _finishRotation(now) {
    let res;
    try { res = await this.uploader.getConfig(this.s.nextToken); } catch { return; }
    if (res.status === 200) { this._promoteToken(); this._adoptConfig(res.body); }
    else if (res.status === 401) { // new token unknown: fall back to the old one; a later rotate asks again
      this.s.nextToken = null; this.s.rotateRetryAt = now + 3600000;
    }
  }
}
