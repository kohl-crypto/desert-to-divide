// Shared services: tables, clock, audit, notifications, serializers, balance + auto-request domain logic.
import crypto from 'node:crypto';
import { MemoryStore } from './store.js';
import { Limiter } from './ratelimit.js';
import { newId, iso, err, notFound, canonical, sha256hex } from './util.js';
import { makeZones, firstInstantOfDay, finalisationInstant, addDays } from './time.js';

export const PUSH_PAYLOAD = Object.freeze({ text: 'Something needs your attention in Earn It', data: { v: 1 } });
export const OVERLAP_NOTE = 'Minutes on different devices at the same time are counted on each.';
export const LIMITS = { children: 8, parents: 4, devices: 10, reminders: 20, pushTokens: 10 };

export function createCore(opts) {
  const clock = opts.clock ?? Date.now;
  const store = opts.store ?? new MemoryStore();
  const T = new Proxy({}, { get: (_, name) => store.table(name) });
  const secrets = opts.secrets ?? { hmac: crypto.randomBytes(32), seal: crypto.randomBytes(32) };
  const core = {
    env: opts.env, clock, store, T, secrets, idp: opts.idp, catalogs: opts.catalogs,
    limiter: new Limiter(clock), now: () => clock(),
  };

  core.codeHash = (kind, normalised) => crypto.createHmac('sha256', secrets.hmac).update(`${kind}:${normalised}`).digest('hex');

  // ---- audit and notifications ----
  core.audit = (family_id, actor, action, target = {}) => {
    const target_ids = Object.fromEntries(Object.entries(target).filter(([, v]) => v));
    T.audit.put({ id: newId('aud'), family_id, at: iso(core.now()), at_ms: core.now(), actor, action, target_ids });
  };
  core.notify = (family_id, type) => {
    for (const p of T.parents.find((x) => x.family_id === family_id && x.status === 'active')) {
      if (!p.notify_prefs?.push || !p.notify_prefs.types?.[type]) continue;
      for (const t of T.push_tokens.find((x) => x.parent_id === p.id)) {
        T.outbox.put({ id: newId('aud').replace('aud_', 'out_'), parent_id: p.id, push_token_id: t.id, at: iso(core.now()), payload: PUSH_PAYLOAD });
      }
    }
  };
  core.tombstone = (entity, id) => T.tombstones.put({ id: newId('aud').replace('aud_', 'tomb_'), entity, entity_id_hash: sha256hex(id), deleted_at: iso(core.now()), deleted_ms: core.now() });

  // ---- idempotency (spec 3): 24 h for child requests and adjustments ----
  core.idemLookup = (scope, key, bodyHash) => {
    const row = T.idem.byIndex('key', `${scope}|${key}`);
    if (!row || core.now() - row.created_ms > 24 * 3600000) return null;
    if (row.body_hash !== bodyHash) throw err(409, 'idempotency_conflict', 'Idempotency key reused with a different body.');
    return row;
  };
  core.idemStore = (scope, key, bodyHash, status, body) => {
    const old = T.idem.byIndex('key', `${scope}|${key}`);
    if (old) T.idem.del(old.id);
    T.idem.put({ id: newId('aud').replace('aud_', 'idem_'), scope, key, body_hash: bodyHash, status, body, created_ms: core.now() });
  };
  core.bodyHash = (body) => sha256hex(canonical(body));

  // ---- children ----
  /** Loads a child and applies a pending time-zone switch (spec 3.6: next_time_zone is copied into time_zone). */
  core.loadChild = (id) => {
    const c = T.children.get(id);
    if (!c) return undefined;
    if (c.next_time_zone && c.next_time_zone_from && core.now() >= firstInstantOfDay(c.next_time_zone_from, c.time_zone)) {
      c.time_zone = c.next_time_zone; c.next_time_zone = null; c.next_time_zone_from = null;
      return T.children.put(c);
    }
    return c;
  };
  core.zones = (child) => makeZones(child);
  core.today = (child) => makeZones(child).localDate(core.now());
  core.zoneOf = (c) => (c.balance_min < c.low_min ? 'low' : c.balance_min > c.high_min ? 'high' : 'ok');

  core.deletedRanges = (child) => {
    const today = core.today(child);
    const keep = T.usage_deletions.find((d) => d.child_id === child.id && !(d.to_day < addDays(today, -8))).sort((a, b) => a._ord - b._ord);
    return keep.map((d) => ({ from: d.from_day, to: d.to_day, deleted_at: iso(d.deleted_ms) }));
  };
  core.configFor = (child) => ({
    config_version: child.config_version, usage_detail: child.usage_detail, time_zone: child.time_zone,
    next_time_zone: child.next_time_zone ?? null, next_time_zone_from: child.next_time_zone_from ?? null,
    upload_interval_sec: 3600, max_backfill_days: 7,
    catalog_version: core.catalogs.categories.version, never_upload_version: core.catalogs.neverUpload.version,
    deleted_ranges: core.deletedRanges(child),
  });

  // ---- balance: the only place balance_min changes. Needs a parent or the parent-set cap (spec 0). ----
  core.applyBalance = (childId, delta, via) => {
    if (via !== 'parent' && via !== 'auto_rule') throw new Error('balance changes need a parent or the parent-set cap');
    const c = T.children.get(childId);
    const next = c.balance_min + delta;
    if (next < 0) throw new Error('balance would go below zero');
    const before = core.zoneOf(c);
    c.balance_min = next;
    const saved = T.children.put(c);
    const after = core.zoneOf(saved);
    if (after !== before && after !== 'ok') core.notify(saved.family_id, after);
    return saved;
  };

  // ---- usage helpers ----
  core.usageRows = (childId, from, to) => T.usage.find((u) => u.child_id === childId && (!from || u.day >= from) && (!to || u.day <= to));
  core.gcLabels = (familyId) => {
    const used = new Set();
    for (const c of T.children.find((x) => x.family_id === familyId)) for (const u of T.usage.find((r) => r.child_id === c.id && r.kind === 'app')) used.add(`${u.platform}|${u.key}`);
    T.app_labels.delWhere((l) => l.family_id === familyId && !used.has(`${l.platform}|${l.app_key}`));
  };

  /**
   * Spec 6: recompute the auto request for each day. Caller holds the child lock.
   * tracked(D) = all stored minutes (never-upload apps are never stored); decided(D) = approved or denied auto minutes.
   */
  core.recompute = (childId, days) => {
    const child = core.loadChild(childId);
    if (!child) return;
    const fam = T.families.get(child.family_id);
    if (!fam || fam.usage_to_balance === 'off') return;
    const zones = makeZones(child);
    const since = fam.auto_since_ms ? zones.localDate(fam.auto_since_ms) : null;
    const now = core.now();
    for (const day of days) {
      if (since && day < since) continue;
      const tracked = T.usage.find((u) => u.child_id === childId && u.day === day).reduce((a, u) => a + u.minutes, 0);
      const reqs = T.requests.find((r) => r.child_id === childId && r.source === 'auto_usage' && r.usage_day === day);
      const decided = reqs.filter((r) => r.status === 'approved' || r.status === 'denied').reduce((a, r) => a + r.minutes, 0);
      const x = Math.max(0, tracked - decided);
      const pending = reqs.find((r) => r.status === 'pending');
      const late = now >= finalisationInstant(day, zones);
      if (pending) {
        if (x === 0) T.requests.put({ ...pending, status: 'withdrawn', minutes: 0, decision_source: 'system', decided_at: iso(now), version: pending.version + 1 });
        else if (x !== pending.minutes) T.requests.put({ ...pending, minutes: x, version: pending.version + 1, late: pending.late || late });
      } else if (x > 0) {
        T.requests.put({
          id: newId('req'), child_id: childId, family_id: child.family_id, type: 'spend', minutes: x, exercise_min: null, note: null,
          status: 'pending', source: 'auto_usage', usage_day: day, late, auto_checked_at: null, version: 1, decision_source: null,
          decided_by_parent_id: null, created_at: iso(now), decided_at: null,
        });
      }
    }
  };

  // ---- hard deletes (spec 3.5) ----
  /** Removes a child and everything about them. Session rows stay as revoked stubs (ids and a hash) so a child token answers 401 session_ended; with keepRevokedStubs devices do too (401 device_revoked, else unauthorized). */
  core.purgeChild = (childId, { keepRevokedStubs = false, keepSessionStubs = true } = {}) => {
    const c = T.children.get(childId);
    if (!c) return;
    const now = iso(core.now());
    T.usage.delWhere((u) => u.child_id === childId);
    T.usage_deletions.delWhere((d) => d.child_id === childId);
    T.requests.delWhere((r) => r.child_id === childId);
    T.adjustments.delWhere((a) => a.child_id === childId);
    T.exports.delWhere((e) => e.child_id === childId);
    T.codes.delWhere((k) => k.child_id === childId);
    T.consents.delWhere((k) => k.child_id === childId);
    T.audit.delWhere((a) => a.target_ids.child_id === childId);
    T.upload_batches.delWhere((b) => b.child_id === childId);
    for (const d of T.devices.find((x) => x.child_id === childId)) {
      if (keepRevokedStubs) T.devices.put({ ...d, status: 'revoked', pending_token_enc: null, label: '', os_account_hint: null, revoked_at: now });
      else T.devices.del(d.id);
      core.tombstone('device', d.id);
    }
    for (const s of T.child_sessions.find((x) => x.child_id === childId)) {
      if (keepSessionStubs) T.child_sessions.put({ ...s, revoked_at: s.revoked_at ?? now }); // ids and a hash only: the child app is told session_ended
      else T.child_sessions.del(s.id);
    }
    T.children.del(childId);
    core.tombstone('child', childId);
    core.gcLabels(c.family_id);
  };

  // ---- serializers (responses are built field by field, never by spreading rows) ----
  core.serChild = (c) => ({
    id: c.id, display_name: c.display_name, avatar_emoji: c.avatar_emoji ?? null, age_band: c.age_band, age_band_set_at: c.age_band_set_at,
    time_zone: c.time_zone, next_time_zone: c.next_time_zone ?? null, next_time_zone_from: c.next_time_zone_from ?? null,
    usage_detail: c.usage_detail, config_version: c.config_version, balance_min: c.balance_min, low_min: c.low_min, high_min: c.high_min, created_at: c.created_at,
  });
  core.serDevice = (d) => ({
    id: d.id, child_id: d.child_id, platform: d.platform, label: d.label, os_account_hint: d.os_account_hint ?? null, agent_version: d.agent_version,
    status: d.status, paired_at: d.paired_at, confirmed_at: d.confirmed_at ?? null, last_upload_at: d.last_upload_at ?? null, usage_permission: d.usage_permission,
  });
  core.serRequest = (r) => ({
    id: r.id, child_id: r.child_id, type: r.type, minutes: r.minutes, exercise_min: r.exercise_min ?? null, note: r.note ?? null, status: r.status,
    source: r.source, usage_day: r.usage_day ?? null, late: !!r.late, version: r.version, decision_source: r.decision_source ?? null,
    decided_by_parent_id: r.decided_by_parent_id ?? null, created_at: r.created_at, decided_at: r.decided_at ?? null,
  });
  core.serChildRequest = (r) => ({
    id: r.id, type: r.type, minutes: r.minutes, status: r.status, source: r.source, usage_day: r.usage_day ?? null, note: r.note ?? null,
    version: r.version, created_at: r.created_at, decided_at: r.decided_at ?? null,
  });
  core.serParent = (p) => ({ id: p.id, display_name: p.display_name, role: p.role, status: p.status, created_at: p.created_at }); // other parents' notification prefs are not exposed
  core.serConsent = (k) => ({
    id: k.id, ...(k.child_id ? { child_id: k.child_id } : {}), scope: k.scope, method: k.method, policy_version: k.policy_version,
    parent_id: k.parent_id, granted_at: k.granted_at, withdrawn_at: k.withdrawn_at ?? null,
  });
  core.serAudit = (a) => ({ id: a.id, at: a.at, actor: a.actor, action: a.action, target_ids: a.target_ids });

  /** Newest-first cursor pagination (spec 3). Cursor is opaque: the _ord of the last item. */
  core.paginate = (rows, query, map) => {
    let limit = 50;
    if (query.limit !== undefined) {
      limit = Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw err(400, 'bad_request', 'limit must be 1 to 200.');
    }
    let after = Infinity;
    if (query.cursor !== undefined) {
      const n = Number(Buffer.from(String(query.cursor), 'base64url').toString('utf8'));
      if (!Number.isInteger(n) || n < 1) throw err(400, 'bad_request', 'Bad cursor.');
      after = n;
    }
    const sorted = rows.sort((a, b) => b._ord - a._ord).filter((r) => r._ord < after);
    const items = sorted.slice(0, limit);
    const next = sorted.length > limit ? Buffer.from(String(items[items.length - 1]._ord)).toString('base64url') : null;
    return { items: items.map(map), next_cursor: next };
  };

  core.requireBaseConsent = (familyId) => {
    if (!T.consents.count((k) => k.family_id === familyId && k.scope === 'base' && !k.withdrawn_at)) throw err(403, 'consent_required', 'Base consent is required.');
  };
  core.requireChild = (principal, id) => {
    const c = core.loadChild(id);
    if (!c || c.family_id !== principal.family.id) throw notFound();
    return c;
  };
  return core;
}
