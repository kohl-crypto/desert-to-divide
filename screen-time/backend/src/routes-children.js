// Children and child sessions.
import { err, notFound, newId, newToken, sha256hex, iso } from './util.js';
import { check } from './validate.js';
import { isValidZone, addDays } from './time.js';
import { HOUR } from './ratelimit.js';
import { LIMITS } from './core.js';

const bad = (m) => err(400, 'bad_request', m);
const AGE = ['under_13', '13_15', '16_17'];
const CREATE = {
  type: 'object', required: ['display_name', 'age_band', 'time_zone'], additionalProperties: false,
  properties: { display_name: { type: 'string', minLength: 1, maxLength: 40 }, avatar_emoji: { type: 'string', maxLength: 16 }, age_band: { type: 'string', enum: AGE },
    time_zone: { type: 'string' }, low_min: { type: 'integer', minimum: 0, maximum: 10080 }, high_min: { type: 'integer', minimum: 0, maximum: 10080 } },
};
const PATCH = {
  type: 'object', additionalProperties: false,
  properties: { display_name: { type: 'string', minLength: 1, maxLength: 40 }, avatar_emoji: { type: ['string', 'null'], maxLength: 16 }, age_band: { type: 'string', enum: AGE },
    time_zone: { type: 'string' }, low_min: { type: 'integer', minimum: 0, maximum: 10080 }, high_min: { type: 'integer', minimum: 0, maximum: 10080 }, usage_detail: { type: 'string', enum: ['category', 'app'] } },
};

export function registerChildren(core, add) {
  const { T } = core;
  const actor = (p) => ({ type: 'parent', id: p.parent.id });
  const lockChild = (id, fn) => core.store.lock(`child:${id}`, fn);

  /** Spec 3.4 "Back to category detail": app rows become category totals, labels are cleaned, config_version bumps. Caller holds the child lock. */
  core.revertToCategory = (child, who) => {
    const rows = T.usage.find((u) => u.child_id === child.id && u.kind === 'app');
    const sums = new Map();
    for (const u of rows) {
      const key = u.key === '_other' ? 'other' : core.catalogs.categoryOf(u.platform, u.key);
      const id = `${u.device_id}|${u.day}|category|${key}`;
      const s = sums.get(id) ?? { id, device_id: u.device_id, child_id: u.child_id, platform: u.platform, day: u.day, kind: 'category', key, minutes: 0, source_seq: 0 };
      s.minutes += u.minutes; s.source_seq = Math.max(s.source_seq, u.source_seq);
      sums.set(id, s);
    }
    T.usage.delWhere((u) => u.child_id === child.id && u.kind === 'app');
    for (const s of sums.values()) { const ex = T.usage.get(s.id); T.usage.put(ex ? { ...ex, minutes: ex.minutes + s.minutes } : s); }
    core.gcLabels(child.family_id);
    const c = T.children.put({ ...child, usage_detail: 'category', config_version: child.config_version + 1 });
    core.audit(child.family_id, who, 'child.detail_change', { child_id: child.id });
    return c;
  };

  add('GET', '/children', 'listChildren', 'parent', {}, (ctx) => {
    const fid = ctx.principal.family.id;
    const items = T.children.find((c) => c.family_id === fid).sort((a, b) => a._ord - b._ord).map((c) => ({
      ...core.serChild(c), zone: core.zoneOf(c), device_count: T.devices.count((d) => d.child_id === c.id && d.status !== 'revoked'),
    }));
    return { status: 200, body: { items } };
  });
  add('POST', '/children', 'createChild', 'parent', {}, (ctx) => {
    const p = ctx.principal;
    core.requireBaseConsent(p.family.id);
    const body = ctx.json();
    const e = check(CREATE, body); if (e) throw bad(e);
    if (!isValidZone(body.time_zone)) throw bad('time_zone must be an IANA zone.');
    const low = body.low_min ?? 30; const high = body.high_min ?? 180;
    if (!(low < high)) throw bad('low_min must be below high_min.');
    if (T.children.count((c) => c.family_id === p.family.id) >= LIMITS.children) throw err(409, 'limit_reached', 'Family limit reached.');
    const now = iso(core.now());
    const c = T.children.put({ id: newId('chd'), family_id: p.family.id, display_name: body.display_name, avatar_emoji: body.avatar_emoji ?? null, age_band: body.age_band, age_band_set_at: now,
      time_zone: body.time_zone, next_time_zone: null, next_time_zone_from: null, usage_detail: 'category', config_version: 1, balance_min: 0, low_min: low, high_min: high, created_at: now });
    core.audit(p.family.id, actor(p), 'child.create', { child_id: c.id });
    return { status: 201, body: core.serChild(c) };
  });
  add('GET', '/children/{id}', 'getChild', 'parent', {}, (ctx) => ({ status: 200, body: core.serChild(core.requireChild(ctx.principal, ctx.params.id)) }));
  add('PATCH', '/children/{id}', 'patchChild', 'parent', {}, async (ctx) => {
    const p = ctx.principal;
    core.requireChild(p, ctx.params.id);
    const body = ctx.json();
    const e = check(PATCH, body); if (e) throw bad(e);
    if (!Object.keys(body).length) throw bad('Nothing to change.');
    if (body.time_zone !== undefined && !isValidZone(body.time_zone)) throw bad('time_zone must be an IANA zone.');
    if (body.usage_detail === 'app') ctx.requireRecentAuth(); // RA only when setting usage_detail=app
    return lockChild(ctx.params.id, () => {
      let c = core.loadChild(ctx.params.id);
      if (!c) throw notFound();
      const low = body.low_min ?? c.low_min; const high = body.high_min ?? c.high_min;
      if (!(low < high)) throw bad('low_min must be below high_min.');
      if (body.usage_detail === 'app' && c.usage_detail !== 'app') {
        if (!T.consents.count((k) => k.child_id === c.id && k.scope === 'per_app_detail' && !k.withdrawn_at)) throw err(403, 'consent_required', 'Per-app consent is required.');
      }
      const n = { ...c, low_min: low, high_min: high };
      for (const k of ['display_name', 'avatar_emoji']) if (k in body) n[k] = body[k];
      if (body.age_band) { n.age_band = body.age_band; n.age_band_set_at = iso(core.now()); }
      if (body.time_zone !== undefined) {
        if (body.time_zone === c.time_zone) {
          if (c.next_time_zone) { n.next_time_zone = null; n.next_time_zone_from = null; n.config_version = c.config_version + 1; }
        } else {
          const from = addDays(core.today(c), 1); // counted in the old zone
          if (c.next_time_zone !== body.time_zone || c.next_time_zone_from !== from) { n.next_time_zone = body.time_zone; n.next_time_zone_from = from; n.config_version = c.config_version + 1; }
        }
      }
      const audited = [];
      if (body.usage_detail === 'app' && c.usage_detail !== 'app') { n.usage_detail = 'app'; n.config_version += 1; audited.push('child.detail_change'); }
      c = T.children.put(n);
      if (body.usage_detail === 'category' && c.usage_detail === 'app') c = core.revertToCategory(c, actor(p));
      core.audit(p.family.id, actor(p), 'child.update', { child_id: c.id });
      for (const a of audited) core.audit(p.family.id, actor(p), a, { child_id: c.id });
      return { status: 200, body: core.serChild(c) };
    });
  });
  add('DELETE', '/children/{id}', 'deleteChild', 'parent', { owner: true, ra: true }, async (ctx) => {
    const p = ctx.principal;
    core.requireChild(p, ctx.params.id);
    await lockChild(ctx.params.id, () => {
      core.purgeChild(ctx.params.id);
      core.audit(p.family.id, actor(p), 'child_deleted', {}); // no child id (spec 3.5)
    });
    return { status: 204 };
  });

  // ---- child sessions ----
  add('POST', '/children/{id}/sessions', 'createChildSession', 'parent', {}, (ctx) => {
    const p = ctx.principal;
    const c = core.requireChild(p, ctx.params.id);
    core.requireBaseConsent(p.family.id);
    const w = core.limiter.hit(`session:${p.parent.id}`, 10, HOUR);
    if (w) throw err(429, 'rate_limited', 'Too many requests.', {}, { 'retry-after': String(w) });
    const token = newToken('cst_');
    const s = T.child_sessions.put({ id: newId('cs'), child_id: c.id, token_hash: sha256hex(token), created_by: p.parent.id, created_at: iso(core.now()), created_ms: core.now(), last_used_at: null, last_used_ms: null, revoked_at: null });
    core.audit(p.family.id, actor(p), 'session.create', { child_id: c.id });
    return { status: 201, body: { session_id: s.id, child_token: token } };
  });
  add('GET', '/children/{id}/sessions', 'listChildSessions', 'parent', {}, (ctx) => {
    const c = core.requireChild(ctx.principal, ctx.params.id);
    const rows = T.child_sessions.find((s) => s.child_id === c.id);
    return { status: 200, body: core.paginate(rows, ctx.query, (s) => ({ id: s.id, child_id: s.child_id, created_by: s.created_by, created_at: s.created_at, revoked_at: s.revoked_at ?? null, last_used_at: s.last_used_at ?? null })) };
  });
  add('DELETE', '/child-sessions/{id}', 'deleteChildSession', 'parent', {}, (ctx) => {
    const p = ctx.principal;
    const s = T.child_sessions.get(ctx.params.id);
    const c = s && T.children.get(s.child_id);
    if (!s || !c || c.family_id !== p.family.id) throw notFound();
    if (!s.revoked_at) { T.child_sessions.put({ ...s, revoked_at: iso(core.now()) }); core.audit(p.family.id, actor(p), 'session.revoke', { child_id: c.id }); }
    return { status: 204 };
  });
}
