// Device pairing, confirmation, revocation, config, token rotation, usage upload.
import { err, notFound, newId, newCode, newToken, sha256hex, iso, canonical, isObj, seal, open, UUID_RE } from './util.js';
import { check } from './validate.js';
import { makeZones, addDays, dayLengthMinutes, dayBounds, localDate, isValidDay } from './time.js';
import { HOUR, MIN, DAY } from './ratelimit.js';
import { LIMITS } from './core.js';
import { lookupCode } from './codes.js';
import { CATEGORY_KEYS, PLATFORMS } from './catalog.js';
import { ConflictError } from './store.js';

const rl = (w) => err(429, 'rate_limited', 'Too many requests.', {}, { 'retry-after': String(w) });
const PAIR = {
  type: 'object', required: ['platform', 'agent_version', 'label'], additionalProperties: false,
  properties: { code: {}, platform: { type: 'string', enum: PLATFORMS }, agent_version: { type: 'string', minLength: 1, maxLength: 32 },
    label: { type: 'string', minLength: 1, maxLength: 40 }, os_account_hint: { type: 'string', maxLength: 40 } },
};
const BATCH = {
  type: 'object', additionalProperties: false,
  required: ['batch_id', 'seq', 'sent_at', 'config_version', 'usage_detail', 'catalog_version', 'never_upload_version', 'agent', 'days'],
  properties: {
    batch_id: { type: 'string', pattern: UUID_RE.source.replaceAll('a-f', 'a-fA-F') }, seq: { type: 'integer', minimum: 1 }, sent_at: { type: 'string', maxLength: 40 },
    config_version: { type: 'integer', minimum: 0 }, usage_detail: { type: 'string', enum: ['category', 'app'] },
    catalog_version: { type: 'string', maxLength: 64 }, never_upload_version: { type: 'string', maxLength: 64 },
    agent: { type: 'object', required: ['version', 'usage_permission'], additionalProperties: false,
      properties: { version: { type: 'string', maxLength: 32 }, usage_permission: { type: 'string', enum: ['granted', 'revoked', 'unknown'] } } },
    days: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', required: ['day', 'items'], additionalProperties: false,
      properties: { day: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, items: { type: 'array', maxItems: 150, items: { type: 'object', required: ['key', 'minutes'], additionalProperties: false,
        properties: { key: { type: 'string' }, label: { type: 'string' }, minutes: { type: 'integer' } } } } } } },
  },
};

export function registerDevices(core, add) {
  const { T } = core;
  const actor = (p) => ({ type: 'parent', id: p.parent.id });
  const lockChild = (id, fn) => core.store.lock(`child:${id}`, fn);
  const liveDevices = (childId) => T.devices.count((d) => d.child_id === childId && d.status !== 'revoked');
  const deviceFor = (p, id) => {
    const d = T.devices.get(id);
    const c = d && T.children.get(d.child_id);
    if (!d || !c || c.family_id !== p.family.id) throw notFound();
    return d;
  };

  // ---------- parent side ----------
  add('POST', '/children/{id}/pairing-codes', 'createPairingCode', 'parent', {}, (ctx) => {
    const p = ctx.principal;
    const c = core.requireChild(p, ctx.params.id);
    core.requireBaseConsent(p.family.id);
    const w = core.limiter.hit(`pairing-issue:${p.parent.id}`, 10, HOUR); if (w) throw rl(w);
    if (liveDevices(c.id) >= LIMITS.devices) throw err(409, 'limit_reached', 'Family limit reached.');
    T.codes.delWhere((k) => k.kind === 'pairing' && k.child_id === c.id); // a new code invalidates the previous one
    const now = core.now();
    for (let i = 0; i < 5; i++) {
      const code = newCode();
      try {
        T.codes.put({ id: newId('par').replace('par_', 'pcd_'), kind: 'pairing', child_id: c.id, family_id: p.family.id, created_by: p.parent.id, code_hash: core.codeHash('pairing', code.replace('-', '')), expires_ms: now + 10 * MIN, used_at: null });
        core.audit(p.family.id, actor(p), 'pairing_code.issue', { child_id: c.id });
        return { status: 201, body: { code, expires_at: iso(now + 10 * MIN), child_id: c.id } };
      } catch (e) { if (!(e instanceof ConflictError)) throw e; }
    }
    throw new Error('could not issue a code');
  });
  add('POST', '/devices/{id}/confirm', 'confirmDevice', 'parent', {}, async (ctx) => {
    const p = ctx.principal;
    const d0 = deviceFor(p, ctx.params.id);
    return lockChild(d0.child_id, () => {
      const d = T.devices.get(d0.id);
      if (!d || d.status === 'revoked') throw notFound();
      if (d.status === 'pending_confirm') {
        if (liveDevices(d.child_id) - 1 >= LIMITS.devices) throw err(409, 'limit_reached', 'Family limit reached.'); // spec D21: 10 active
        if (core.now() - d.paired_ms > 24 * 3600000) throw notFound();
        const n = T.devices.put({ ...d, status: 'active', confirmed_at: iso(core.now()), os_account_hint: null });
        core.audit(p.family.id, actor(p), 'device.confirm', { child_id: d.child_id, device_id: d.id });
        return { status: 200, body: core.serDevice(n) };
      }
      return { status: 200, body: core.serDevice(d) };
    });
  });
  add('GET', '/children/{id}/devices', 'listChildDevices', 'parent', {}, (ctx) => {
    const c = core.requireChild(ctx.principal, ctx.params.id);
    return { status: 200, body: { items: T.devices.find((d) => d.child_id === c.id).sort((a, b) => a._ord - b._ord).map(core.serDevice) } };
  });
  add('DELETE', '/devices/{id}', 'revokeDevice', 'parent', {}, async (ctx) => {
    const p = ctx.principal;
    const d0 = deviceFor(p, ctx.params.id);
    const du = ctx.query.delete_usage;
    if (du !== undefined && du !== 'true' && du !== 'false') throw err(400, 'bad_request', 'delete_usage must be true or false.');
    await lockChild(d0.child_id, () => {
      const d = T.devices.get(d0.id);
      if (!d) return;
      if (d.status !== 'revoked') T.devices.put({ ...d, status: 'revoked', pending_token_enc: null, revoked_at: iso(core.now()) });
      core.audit(p.family.id, actor(p), 'device.revoke', { child_id: d.child_id, device_id: d.id });
      core.notify(p.family.id, 'device');
      if (du === 'true') {
        // spec 3.5: deletes the device's rows, recomputes; no usage_deletion record, no config_version bump
        const rows = T.usage.find((u) => u.device_id === d.id);
        const days = new Set(rows.map((u) => u.day));
        T.usage.delWhere((u) => u.device_id === d.id);
        core.gcLabels(p.family.id);
        core.recompute(d.child_id, days);
        core.audit(p.family.id, actor(p), 'usage.delete', { child_id: d.child_id, device_id: d.id });
      }
    });
    return { status: 204 };
  });

  // ---------- device side ----------
  add('POST', '/devices/pair', 'pairDevice', 'none', {}, async (ctx) => {
    const ipB = `pairfail-ip:${ctx.ip}`;
    let w = core.limiter.wait(ipB, 10, HOUR);
    if (!w && core.limiter.wait('pairfail-all', 501, HOUR)) w = core.limiter.hit('pair-attempts-all', 100, MIN);
    if (w) throw rl(w); // throttling comes before the code is looked at
    let body;
    try { body = JSON.parse(ctx.raw || '{}'); } catch { body = {}; }
    if (!isObj(body)) body = {};
    const fail = () => { core.limiter.record(ipB); core.limiter.record('pairfail-all'); return err(400, 'pairing_failed', 'Pairing failed.'); };
    const row = lookupCode(core, 'pairing', body.code);
    if (!row) throw fail();
    const e = check(PAIR, body);
    if (e) throw err(400, 'bad_request', e); // GAP-B3: only a caller holding a valid code can see this; the code is not consumed
    return lockChild(row.child_id, () => {
      const fresh = T.codes.get(row.id);
      const child = core.loadChild(row.child_id);
      if (!fresh || fresh.used_at || !child || liveDevices(child.id) >= LIMITS.devices) throw fail();
      T.codes.put({ ...fresh, used_at: iso(core.now()) });
      const token = newToken('dvt_');
      const d = T.devices.put({
        id: newId('dev'), child_id: child.id, family_id: child.family_id, platform: body.platform, label: body.label, os_account_hint: body.os_account_hint ?? null,
        agent_version: body.agent_version, token_hash: sha256hex(token), pending_token_hash: null, pending_token_enc: null, status: 'pending_confirm',
        paired_at: iso(core.now()), paired_ms: core.now(), confirmed_at: null, last_upload_at: null, last_upload_ms: null, last_seq: 0, usage_permission: 'unknown',
      });
      core.audit(child.family_id, { type: 'device', id: d.id }, 'device.pair', { child_id: child.id, device_id: d.id });
      core.notify(child.family_id, 'device'); // a device waiting for confirmation
      return { status: 201, body: { device_id: d.id, device_token: token, status: 'pending_confirm' } };
    });
  });

  add('GET', '/devices/me/config', 'getDeviceConfig', 'device', {}, (ctx) => {
    const { device, child } = ctx.principal;
    const w = core.limiter.hit(`cfg:${device.id}`, 20, HOUR); if (w) throw rl(w);
    if (device.status === 'pending_confirm') throw err(403, 'device_not_confirmed', 'Device is waiting for a parent to confirm it.');
    return { status: 200, body: core.configFor(child) };
  });

  add('POST', '/devices/me/rotate-token', 'rotateDeviceToken', 'device', {}, (ctx) => {
    const { device } = ctx.principal;
    const w = core.limiter.hit(`rot:${device.id}`, 10, DAY); if (w) throw rl(w);
    if (device.status === 'pending_confirm') throw err(403, 'device_not_confirmed', 'Device is waiting for a parent to confirm it.');
    const now = core.now();
    if (device.pending_token_hash && device.pending_token_enc && now - device.pending_created_ms <= 30 * DAY) {
      return { status: 200, body: { device_token: open(core.secrets.seal, device.pending_token_enc), rotated_at: device.pending_rotated_at } }; // same token on retry
    }
    const token = newToken('dvt_');
    const rotated_at = iso(now);
    T.devices.put({ ...device, pending_token_hash: sha256hex(token), pending_token_enc: seal(core.secrets.seal, token), pending_created_ms: now, pending_rotated_at: rotated_at });
    return { status: 200, body: { device_token: token, rotated_at } };
  });

  // ---------- upload (spec 3.1) ----------
  const usageInvalid = (m = 'Body could not be processed.') => err(422, 'usage_invalid', m);
  add('POST', '/devices/me/usage-batches', 'uploadUsageBatch', 'device', {}, async (ctx) => {
    const { device, child } = ctx.principal;
    const w = core.limiter.hit(`up:${device.id}`, 30, HOUR); if (w) throw rl(w);
    if (device.status === 'pending_confirm') throw err(403, 'device_not_confirmed', 'Device is waiting for a parent to confirm it.');
    const key = ctx.header('idempotency-key');
    if (!key) throw err(400, 'idempotency_key_required', 'Idempotency-Key header is required.');
    let body;
    try { body = JSON.parse(ctx.raw); } catch { throw usageInvalid(); }
    if (!isObj(body)) throw usageInvalid();
    if (typeof body.batch_id === 'string' && body.batch_id !== key) throw err(400, 'idempotency_key_mismatch', 'Idempotency-Key must equal batch_id.');
    return lockChild(child.id, () => processUpload(device.id, key, body));
  });

  function processUpload(deviceId, key, body) {
    const device = T.devices.get(deviceId);
    if (!device || device.status === 'revoked') throw err(401, 'device_revoked', 'This device was revoked.');
    const child = core.loadChild(device.child_id);
    if (!child) throw err(401, 'unauthorized', 'Token not recognised.');
    const now = core.now();
    const bodyHash = sha256hex(canonical(body));
    // 2. idempotency lookup, before any validation or staleness check
    const prior = T.upload_batches.byIndex('key', `${device.id}|${key}`);
    if (prior && now - prior.received_ms <= 8 * DAY) {
      if (prior.body_sha256 !== bodyHash) throw err(409, 'idempotency_conflict', 'Idempotency key reused with a different body.');
      return { status: prior.status_code, headers: { 'idempotent-replay': 'true' },
        body: { batch_id: key, accepted_days: prior.accepted_days, rejected_days: prior.rejected_days, config: core.configFor(child) } };
    }
    // 3. whole-batch validation
    const shape = check(BATCH, body);
    if (shape) throw usageInvalid();
    const seen = new Set();
    for (const d of body.days) {
      if (!isValidDay(d.day) || seen.has(d.day)) throw usageInvalid();
      seen.add(d.day);
    }
    // 4. config check (whole batch)
    const stale = body.config_version !== child.config_version || body.catalog_version !== core.catalogs.categories.version
      || body.never_upload_version !== core.catalogs.neverUpload.version || body.usage_detail !== child.usage_detail;
    const zones = makeZones(child);
    const today = zones.localDate(now);
    const lo = addDays(today, -7); const hi = addDays(today, 1);
    const kind = child.usage_detail;
    const deletions = T.usage_deletions.find((r) => r.child_id === child.id);
    const accepted = []; const rejected = [];
    for (const d of body.days) {
      const reject = (reason) => rejected.push({ day: d.day, reason });
      if (stale) { reject('config_stale'); continue; }
      if (d.day < lo || d.day > hi) { reject('out_of_window'); continue; }
      const zoneD = zones.zoneAt(dayBounds(d.day, zones).start);
      if (deletions.some((r) => r.from_day <= d.day && d.day <= r.to_day && d.day < localDate(r.deleted_ms, zoneD))) { reject('deleted'); continue; }
      // never-upload keys are dropped silently, before validation (spec 1)
      const items = d.items.filter((it) => !core.catalogs.isNeverUpload(device.platform, it.key));
      if (!validKeys(items, kind, device.platform)) { reject('invalid_key'); continue; }
      const len = dayLengthMinutes(d.day, zones);
      if (items.some((it) => it.minutes < 0 || it.minutes > len) || items.reduce((a, it) => a + it.minutes, 0) > len) { reject('value_out_of_range'); continue; }
      applyDay(device, child, d.day, items, kind, body.seq);
      accepted.push(d.day);
    }
    // health (item 48) and bookkeeping
    const prev = device.usage_permission; const next = body.agent.usage_permission;
    T.devices.put({ ...device, last_seq: Math.max(device.last_seq, body.seq), last_upload_at: iso(now), last_upload_ms: now, usage_permission: next, agent_version: body.agent.version || device.agent_version });
    if ((next === 'revoked' && prev !== 'revoked') || (prev === 'revoked' && next === 'granted')) core.notify(child.family_id, 'device');
    core.recompute(child.id, accepted);
    T.upload_batches.put({ id: newId('aud').replace('aud_', 'ub_'), device_id: device.id, child_id: child.id, batch_id: key, seq: body.seq, body_sha256: bodyHash, received_ms: now, status_code: 200, accepted_days: accepted, rejected_days: rejected });
    return { status: 200, body: { batch_id: key, accepted_days: accepted, rejected_days: rejected, config: core.configFor(core.loadChild(child.id)) } };
  }

  function validKeys(items, kind, platform) {
    const keys = new Set();
    for (const it of items) {
      if (keys.has(it.key)) return false;
      keys.add(it.key);
      if (kind === 'category') {
        if (!CATEGORY_KEYS.includes(it.key) || it.label !== undefined) return false;
      } else {
        if (it.key.length < 1 || it.key.length > 150 || /[/\\\u0000-\u001f\u007f]/.test(it.key)) return false;
        if (it.key === '_other') { if (it.label !== undefined) return false; } else if (!core.catalogs.isCatalogued(platform, it.key)) return false;
        if (it.label !== undefined && it.label.length > 60) return false;
      }
    }
    return true;
  }

  /** Per-row ordering: highest seq wins; stored keys missing from the batch are zeroed only if their source_seq is lower. */
  function applyDay(device, child, day, items, kind, seq) {
    const incoming = new Map(items.map((it) => [it.key, it]));
    for (const row of T.usage.find((u) => u.device_id === device.id && u.day === day && u.kind === kind)) {
      if (!incoming.has(row.key) && row.source_seq < seq) T.usage.put({ ...row, minutes: 0, source_seq: seq });
    }
    for (const [k, it] of incoming) {
      const id = `${device.id}|${day}|${kind}|${k}`;
      const ex = T.usage.get(id);
      if (ex && ex.source_seq > seq) continue;
      T.usage.put({ id, device_id: device.id, child_id: child.id, platform: device.platform, day, kind, key: k, minutes: it.minutes, source_seq: seq });
      if (kind === 'app' && it.label && k !== '_other') {
        T.app_labels.put({ id: `${child.family_id}|${device.platform}|${k}`, family_id: child.family_id, platform: device.platform, app_key: k, label: it.label });
      }
    }
  }
}
