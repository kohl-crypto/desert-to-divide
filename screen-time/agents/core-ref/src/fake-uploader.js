// FakeUploader: an in-memory model of the server behaviours the frozen contract (v0.2.1) and its fixtures show.
// Scope: device-side endpoints only (pair, config, upload, rotate-token, catalogs) plus test hooks that stand in for
// the parent app (issueCode, confirm, revoke, deleteUsage, setConfig). Not a backend: no families, no auth for parents.
import { createHash } from 'node:crypto';
import { localDate, dayLengthMinutes } from './time.js';
import { CATEGORY_KEYS } from './classifier.js';

const H = 3600000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const err = (status, code, message, headers) => ({
  status, headers: headers || {}, body: { error: { code, message, request_id: `req-fake-${Math.random().toString(36).slice(2, 8)}` } },
});

export class FakeUploader {
  /**
   * @param {{now():number}} clock
   * @param {object} [o]
   * @param {object} [o.config]       DeviceConfig overrides
   * @param {object} [o.categories]   CategoriesCatalog body served at /catalog/categories
   * @param {object} [o.neverUpload]  NeverUploadCatalog body
   * @param {object} [o.limits]       overrides for rate limits { pairFailuresPerHour, uploadPerHour, configPerHour, rotatePerDay }
   */
  constructor(clock, o = {}) {
    this.clock = clock;
    this._config = {
      config_version: 12, usage_detail: 'category', time_zone: 'Europe/Tallinn', next_time_zone: null, next_time_zone_from: null,
      upload_interval_sec: 3600, max_backfill_days: 7, catalog_version: '2026-12-01', never_upload_version: '2026-12-01', deleted_ranges: [],
      ...o.config,
    };
    this.categories = o.categories ?? { version: this._config.catalog_version, categories: CATEGORY_KEYS, apps: { android: {}, windows: {}, macos: {} } };
    this.neverUploadCatalog = o.neverUpload ?? { version: this._config.never_upload_version, apps: { android: ['org.example.helpline'], windows: ['helpline.exe'], macos: ['org.example.helpline'] } };
    this.limits = { pairFailuresPerHour: 10, uploadPerHour: 30, configPerHour: 20, rotatePerDay: 10, ...o.limits };
    this.devices = new Map(); // id -> device
    this.tokens = new Map(); // token -> { id, kind: 'active'|'pending' }
    this.codes = new Map(); // normalised code -> { expiresAt, used }
    this.idem = new Map(); // `${deviceId}|${key}` -> { hash, status, body }
    this.usage = new Map(); // deviceId -> day -> key -> { minutes, seq, label }
    this.pairFailures = [];
    this.hits = new Map();
    this.forced = []; // responses to return for the next calls (429, 5xx)
    this.log = []; // every request received: { operationId, method, path, headers, body }
    this.n = 0;
  }

  // ----- test hooks standing in for the parent app -----
  issueCode(code = 'K7QM-3XRP') {
    this.codes.set(code.toUpperCase().replace(/[-\s]/g, ''), { expiresAt: this.clock.now() + 10 * 60000, used: false });
    return code;
  }
  confirm(deviceId) { const d = this.devices.get(deviceId); d.status = 'active'; d.confirmedAt = this.clock.now(); }
  revoke(deviceId, { deleteUsage = false } = {}) {
    this.devices.get(deviceId).status = 'revoked';
    if (deleteUsage) this.usage.delete(deviceId);
  }
  deleteDevice(deviceId) { // e.g. unconfirmed for 24 h: its tokens become unknown (401 unauthorized)
    for (const [t, v] of [...this.tokens]) if (v.id === deviceId) this.tokens.delete(t);
    this.devices.delete(deviceId);
  }
  /** Register a device whose token the caller chooses (replaying fixtures that start mid-flow). */
  adoptDevice({ token, status = 'active', platform = 'android', id }) {
    const did = id ?? `dev_fake${String(++this.n).padStart(16, '0')}`;
    this.devices.set(did, { id: did, platform, status, token, pendingToken: null, pairedAt: this.clock.now(), lastSeq: 0, usagePermission: 'unknown', rotations: [] });
    this.tokens.set(token, { id: did, kind: 'active' });
    return did;
  }
  setConfig(patch) { this._config = { ...this._config, ...patch, config_version: this._config.config_version + 1 }; }
  /** Child-wide usage deletion (spec 3.5). No range: earliest stored day to max(latest stored day, today_local). */
  deleteUsage(range) {
    const now = this.clock.now();
    const today = localDate(now, this._config.time_zone);
    let { from, to } = range || {};
    if (!from) {
      const days = [...this.usage.values()].flatMap((m) => [...m.keys()]).sort();
      from = days[0] ?? today;
      to = days.length && days[days.length - 1] > today ? days[days.length - 1] : today;
    }
    for (const m of this.usage.values()) for (const d of [...m.keys()]) if (d >= from && d <= to) m.delete(d);
    this._config = { ...this._config, config_version: this._config.config_version + 1, deleted_ranges: [...this._config.deleted_ranges, { from, to, deleted_at: new Date(now).toISOString() }] };
  }
  /** Force the next response(s): a function(operationId) result or a response object, consumed in order. */
  failNext(...responses) { this.forced.push(...responses); }
  /** Like failNext but only for one operationId (e.g. 'uploadUsageBatch'), so config reads before a build are unaffected. */
  failNextFor(op, ...responses) { this.forced.push(...responses.map((__res) => ({ __op: op, __res }))); }
  /** Stored totals for assertions: day -> key -> minutes. */
  usageTotals(deviceId) {
    const out = {};
    for (const [day, m] of this.usage.get(deviceId) ?? []) for (const [k, v] of m) (out[day] ||= {})[k] = v.minutes;
    return out;
  }

  // ----- helpers -----
  config() {
    const today = localDate(this.clock.now(), this._config.time_zone);
    const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - 8 * 86400000).toISOString().slice(0, 10);
    return { ...clone(this._config), deleted_ranges: this._config.deleted_ranges.filter((r) => r.to >= cutoff) };
  }
  _rec(operationId, method, path, headers, body) { this.log.push({ operationId, method, path, headers: clone(headers ?? {}), body: clone(body) }); }
  _force(op) {
    const i = this.forced.findIndex((f) => !f.__op || f.__op === op);
    if (i < 0) return null;
    const f = this.forced.splice(i, 1)[0];
    return f.__res ?? f;
  }
  _hit(bucket, limit, windowMs) {
    const now = this.clock.now();
    const arr = (this.hits.get(bucket) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) { this.hits.set(bucket, arr); return Math.max(1, Math.ceil((arr[0] + windowMs - now) / 1000)); }
    arr.push(now); this.hits.set(bucket, arr); return 0;
  }
  _limited(retryAfter, msg) { return err(429, 'rate_limited', msg, { 'Retry-After': String(retryAfter) }); }
  _auth(token) {
    const t = this.tokens.get(token);
    if (!t) return { res: err(401, 'unauthorized', 'Token not recognised.') };
    const dev = this.devices.get(t.id);
    if (dev.status === 'pending_confirm' && this.clock.now() - dev.pairedAt > 24 * H) {
      this.deleteDevice(dev.id);
      return { res: err(401, 'unauthorized', 'Token not recognised.') };
    }
    if (dev.status === 'revoked') return { res: err(401, 'device_revoked', 'This device was revoked.') };
    if (t.kind === 'pending') { // first call with the new token invalidates the old one
      this.tokens.delete(dev.token); dev.token = token; dev.pendingToken = null; dev.pendingRotatedAt = null; t.kind = 'active';
    }
    return { dev };
  }
  _token() { return `dvt_FAKE-${String(++this.n).padStart(4, '0')}-NOT-REAL-aaaaaaaaaaaaaaaaaaaaa`; }

  // ----- endpoints -----
  async pair(body) {
    this._rec('pairDevice', 'POST', '/devices/pair', {}, body);
    const f = this._force('pairDevice'); if (f) return f;
    const now = this.clock.now();
    this.pairFailures = this.pairFailures.filter((t) => now - t < H);
    if (this.pairFailures.length >= this.limits.pairFailuresPerHour) return this._limited(3600, 'Too many attempts.'); // before the code is looked at
    const code = typeof body?.code === 'string' ? body.code.toUpperCase().replace(/[-\s]/g, '') : null;
    const c = code && this.codes.get(code);
    if (!c || c.used || c.expiresAt < now) { this.pairFailures.push(now); return err(400, 'pairing_failed', 'Pairing failed.'); }
    c.used = true;
    const id = `dev_fake${String(++this.n).padStart(16, '0')}`;
    const token = this._token();
    this.devices.set(id, { id, platform: body.platform, status: 'pending_confirm', token, pendingToken: null, pairedAt: now, lastSeq: 0, usagePermission: 'unknown', rotations: [] });
    this.tokens.set(token, { id, kind: 'active' });
    return { status: 201, headers: {}, body: { device_id: id, device_token: token, status: 'pending_confirm' } };
  }

  async getConfig(token) {
    this._rec('getDeviceConfig', 'GET', '/devices/me/config', { Authorization: `Bearer ${token}` });
    const f = this._force('getDeviceConfig'); if (f) return f;
    const a = this._auth(token); if (a.res) return a.res;
    const ra = this._hit(`cfg|${a.dev.id}`, this.limits.configPerHour, H); if (ra) return this._limited(ra, 'Config poll limit reached.');
    if (a.dev.status === 'pending_confirm') return err(403, 'device_not_confirmed', 'Device is waiting for a parent to confirm it.');
    return { status: 200, headers: {}, body: this.config() };
  }

  async rotateToken(token) {
    this._rec('rotateDeviceToken', 'POST', '/devices/me/rotate-token', { Authorization: `Bearer ${token}` });
    const f = this._force('rotateDeviceToken'); if (f) return f;
    const a = this._auth(token); if (a.res) return a.res;
    const dev = a.dev;
    if (dev.status === 'pending_confirm') return err(403, 'device_not_confirmed', 'Device is waiting for a parent to confirm it.');
    const ra = this._hit(`rot|${dev.id}`, this.limits.rotatePerDay, 24 * H); if (ra) return this._limited(ra, 'Rotation limit reached.');
    if (!dev.pendingToken) { // idempotent: a retry before the new token is used returns the same token
      dev.pendingToken = this._token();
      dev.pendingRotatedAt = new Date(this.clock.now()).toISOString();
      this.tokens.set(dev.pendingToken, { id: dev.id, kind: 'pending' });
    }
    return { status: 200, headers: {}, body: { device_token: dev.pendingToken, rotated_at: dev.pendingRotatedAt } };
  }

  async getCategories() { this._rec('getCategoriesCatalog', 'GET', '/catalog/categories'); return this._force('getCategoriesCatalog') ?? { status: 200, headers: {}, body: clone(this.categories) }; }
  async getNeverUpload() { this._rec('getNeverUploadCatalog', 'GET', '/catalog/never-upload'); return this._force('getNeverUploadCatalog') ?? { status: 200, headers: {}, body: clone(this.neverUploadCatalog) }; }

  async upload(token, key, body) {
    const headers = { Authorization: `Bearer ${token}` };
    if (key !== undefined && key !== null) headers['Idempotency-Key'] = key;
    this._rec('uploadUsageBatch', 'POST', '/devices/me/usage-batches', headers, body);
    const f = this._force('uploadUsageBatch'); if (f) return f;
    // 1. auth and device status
    const a = this._auth(token); if (a.res) return a.res;
    const dev = a.dev;
    const ra = this._hit(`up|${dev.id}`, this.limits.uploadPerHour, H); if (ra) return this._limited(ra, 'Upload limit reached.');
    if (dev.status === 'pending_confirm') return err(403, 'device_not_confirmed', 'Device is waiting for a parent to confirm it.');
    if (!key) return err(400, 'idempotency_key_required', 'Idempotency-Key header is required.');
    if (typeof body?.batch_id === 'string' && key !== body.batch_id) return err(400, 'idempotency_key_mismatch', 'Idempotency-Key must equal batch_id.');
    if (!UUID.test(key)) return err(400, 'bad_request', 'Idempotency-Key must be a UUID.');
    // 2. idempotency lookup (before any staleness check)
    const raw = JSON.stringify(body);
    const hash = sha(raw);
    const prev = this.idem.get(`${dev.id}|${key}`);
    if (prev) {
      if (prev.hash !== hash) return err(409, 'idempotency_conflict', 'Idempotency key reused with a different body.');
      return { status: prev.status, headers: { 'Idempotent-Replay': 'true' }, body: { ...clone(prev.body), config: this.config() } };
    }
    // 3. whole-body validation
    if (Buffer.byteLength(raw) > 512 * 1024) return err(413, 'payload_too_large', 'Body over 512 KB.');
    const bad = validateBody(body);
    if (bad) return err(422, 'usage_invalid', bad);
    // 4. config check: any difference (older or newer) rejects every day
    const cfg = this.config();
    const rejected = [];
    const accepted = [];
    if (body.config_version !== cfg.config_version || body.catalog_version !== cfg.catalog_version || body.never_upload_version !== cfg.never_upload_version) {
      for (const d of body.days) rejected.push({ day: d.day, reason: 'config_stale' });
    } else {
      // 5. per-day checks
      const tz = cfg.time_zone;
      const today = localDate(this.clock.now(), tz);
      const lo = new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
      const hi = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
      const neverList = (this.neverUploadCatalog.apps[dev.platform] ?? []).map((x) => x.toLowerCase());
      for (const d of body.days) {
        const reason = this._dayRejection(d, { lo, hi, cfg, body, dev, neverList, tz });
        if (reason) rejected.push({ day: d.day, reason }); else accepted.push(d.day);
      }
      for (const d of body.days) if (accepted.includes(d.day)) this._apply(dev.id, d, body.seq, neverList);
    }
    dev.lastSeq = Math.max(dev.lastSeq, body.seq);
    dev.usagePermission = body.agent.usage_permission;
    const result = { batch_id: body.batch_id, accepted_days: accepted, rejected_days: rejected };
    this.idem.set(`${dev.id}|${key}`, { hash, status: 200, body: result });
    return { status: 200, headers: {}, body: { ...result, config: cfg } };
  }

  _dayRejection(d, { lo, hi, cfg, body, dev, neverList, tz }) {
    if (d.day < lo || d.day > hi) return 'out_of_window';
    for (const r of cfg.deleted_ranges) {
      if (d.day >= r.from && d.day <= r.to && d.day < localDate(Date.parse(r.deleted_at), tz)) return 'deleted';
    }
    const items = d.items.filter((i) => !(body.usage_detail === 'app' && neverList.includes(String(i.key).toLowerCase()))); // dropped silently
    const catalogApps = this.categories.apps[dev.platform] ?? {};
    for (const i of items) {
      if (/[/\\\u0000-\u001f\u007f]/.test(i.key) || i.key.length < 1 || i.key.length > 150) return 'invalid_key';
      if (cfg.usage_detail === 'category') {
        if (!CATEGORY_KEYS.includes(i.key) || i.label !== undefined) return 'invalid_key';
      } else {
        if (i.key !== '_other' && !Object.hasOwn(catalogApps, i.key)) return 'invalid_key';
        if (i.key === '_other' && i.label !== undefined) return 'invalid_key';
        if (i.label !== undefined && i.label.length > 60) return 'invalid_key';
      }
    }
    const limit = dayLengthMinutes(d.day, tz);
    if (items.some((i) => i.minutes > limit) || items.reduce((s, i) => s + i.minutes, 0) > limit) return 'value_out_of_range';
    return null;
  }

  /** Ordering rule (spec 3.1): highest seq wins per row; a day replaces the list; missing stored keys are zeroed if source_seq < seq. */
  _apply(deviceId, d, seq, neverList) {
    const days = this.usage.get(deviceId) ?? this.usage.set(deviceId, new Map()).get(deviceId);
    const rows = days.get(d.day) ?? days.set(d.day, new Map()).get(d.day);
    const seen = new Set();
    for (const i of d.items) {
      if (neverList.includes(i.key.toLowerCase())) continue;
      seen.add(i.key);
      const row = rows.get(i.key);
      if (!row || row.seq <= seq) rows.set(i.key, { minutes: i.minutes, seq, label: i.label });
    }
    for (const [k, row] of rows) if (!seen.has(k) && row.seq < seq) rows.set(k, { minutes: 0, seq, label: row.label });
  }
}

function validateBody(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'Body must be an object.';
  const allowed = ['batch_id', 'seq', 'sent_at', 'config_version', 'usage_detail', 'catalog_version', 'never_upload_version', 'agent', 'days'];
  if (Object.keys(b).some((k) => !allowed.includes(k)) || allowed.some((k) => !(k in b))) return 'Missing or unknown fields.';
  if (typeof b.batch_id !== 'string' || !UUID.test(b.batch_id)) return 'batch_id must be a UUID.';
  if (!Number.isInteger(b.seq) || b.seq < 1) return 'seq must be an integer >= 1.';
  if (typeof b.sent_at !== 'string' || Number.isNaN(Date.parse(b.sent_at))) return 'sent_at must be an instant.';
  if (!Number.isInteger(b.config_version) || b.config_version < 0) return 'config_version invalid.';
  if (!['category', 'app'].includes(b.usage_detail)) return 'usage_detail invalid.';
  if (typeof b.catalog_version !== 'string' || typeof b.never_upload_version !== 'string') return 'versions must be strings.';
  if (!b.agent || typeof b.agent.version !== 'string' || !['granted', 'revoked', 'unknown'].includes(b.agent.usage_permission)) return 'agent invalid.';
  if (!Array.isArray(b.days) || b.days.length < 1 || b.days.length > 8) return 'days must hold 1 to 8 entries.';
  const seen = new Set();
  for (const d of b.days) {
    if (!d || typeof d.day !== 'string' || !DAY.test(d.day) || !Array.isArray(d.items)) return 'day invalid.';
    if (seen.has(d.day)) return 'Duplicate day.';
    seen.add(d.day);
    if (d.items.length > 150) return 'More than 150 items.';
    for (const i of d.items) {
      if (!i || typeof i.key !== 'string' || !Number.isInteger(i.minutes) || i.minutes < 0 || i.minutes > 3000) return 'item invalid.';
      if (i.label !== undefined && typeof i.label !== 'string') return 'label invalid.';
    }
  }
  return null;
}
