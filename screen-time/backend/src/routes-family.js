// Family, consent, parents, settings, invites, notification settings, push tokens, reminders.
import { err, forbidden, notFound, newId, newCode, iso, seal, isObj, hmacHex } from './util.js';
import { check } from './validate.js';
import { isValidZone } from './time.js';
import { HOUR } from './ratelimit.js';
import { LIMITS } from './core.js';
import { lookupCode } from './codes.js';

const bad = (m) => err(400, 'bad_request', m);
const rateLimited = (w) => err(429, 'rate_limited', 'Too many requests.', {}, { 'retry-after': String(w) });
export const defaultNotify = () => ({ push: true, types: { request: true, low: true, high: true, reminder: true, device: true } });

const SETTINGS = {
  type: 'object', additionalProperties: false,
  properties: {
    earn_ratio: { type: 'number', minimum: 0.25, maximum: 10, multipleOf: 0.25 },
    usage_to_balance: { type: 'string', enum: ['off', 'propose', 'propose_auto'] },
    auto_approve_daily_cap_min: { type: ['integer', 'null'], minimum: 1, maximum: 1440 },
    usage_retention_days: { type: 'integer', minimum: 7, maximum: 90 },
    request_retention_days: { type: 'integer', minimum: 30, maximum: 365 },
  },
};
const NOTIFY = {
  type: 'object', required: ['push', 'types'], additionalProperties: false,
  properties: {
    push: { type: 'boolean' },
    types: { type: 'object', required: ['request', 'low', 'high', 'reminder', 'device'], additionalProperties: false,
      properties: Object.fromEntries(['request', 'low', 'high', 'reminder', 'device'].map((k) => [k, { type: 'boolean' }])) },
  },
};
const CONSENT = {
  type: 'object', required: ['scope', 'method', 'policy_version'], additionalProperties: false,
  properties: { scope: { type: 'string', enum: ['base', 'per_app_detail'] }, method: { type: 'string', enum: ['stub_dev'] },
    policy_version: { type: 'string', minLength: 1, maxLength: 64 }, child_id: { type: 'string', pattern: '^chd_[a-z2-7]{20}$' } },
};
const TIME = '^([01][0-9]|2[0-3]):[0-5][0-9]$';

function reminderError(r) {
  const base = check({ type: 'object', required: ['label', 'mode', 'time_zone', 'on'], additionalProperties: false, properties: {
    label: { type: 'string', minLength: 1, maxLength: 40 }, mode: { type: 'string', enum: ['weekly', 'every'] }, time_zone: { type: 'string' }, on: { type: 'boolean' },
    days: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, minItems: 1, uniqueItems: true }, time: { type: 'string', pattern: TIME },
    every: { type: 'integer', minimum: 1, maximum: 168 }, unit: { type: 'string', enum: ['hours', 'days'] } } }, r);
  if (base) return base;
  if (!isValidZone(r.time_zone)) return 'time_zone must be an IANA zone';
  if (r.mode === 'weekly') {
    if (!r.days || !r.time) return 'weekly needs days and time';
    if ('every' in r || 'unit' in r) return 'weekly must not have every or unit';
  } else {
    if (!r.every || !r.unit) return 'every needs every and unit';
    if ('days' in r || 'time' in r) return 'every must not have days or time';
    if (r.unit === 'days' && r.every > 30) return 'every is at most 30 days';
  }
  return null;
}
const serReminder = (r) => ({
  id: r.id, label: r.label, mode: r.mode, ...(r.mode === 'weekly' ? { days: r.days, time: r.time } : { every: r.every, unit: r.unit }),
  time_zone: r.time_zone, on: r.on, last_fired_at: r.last_fired_at ?? null,
});

export function registerFamily(core, add) {
  const { T } = core;
  const actorParent = (p) => ({ type: 'parent', id: p.parent.id });

  add('POST', '/families', 'createFamily', 'adult', {}, (ctx) => {
    const p = ctx.principal;
    if (p.parent) throw err(409, 'already_in_family', 'You already belong to a family.');
    const now = core.now();
    const fam = T.families.put({ id: newId('fam'), created_at: iso(now), earn_ratio: 1, usage_retention_days: 30, request_retention_days: 90, usage_to_balance: 'off', auto_approve_daily_cap_min: null, auto_since_ms: null });
    const name = String(p.claims.name ?? p.claims.email?.split('@')[0] ?? 'Parent').slice(0, 80) || 'Parent';
    T.parents.put({ id: newId('par'), family_id: fam.id, auth_subject: p.claims.sub, display_name: name, role: 'owner', status: 'active', notify_prefs: defaultNotify(), created_at: iso(now) });
    return { status: 201, body: { id: fam.id, created_at: fam.created_at } };
  });

  add('GET', '/parents/me', 'getMyParent', 'adult', {}, (ctx) => {
    const p = ctx.principal.parent;
    if (!p) throw notFound();
    return { status: 200, body: { parent_id: p.id, family_id: p.family_id, role: p.role, status: p.status } };
  });

  // ---- consent ----
  add('GET', '/families/me/consent', 'listConsent', 'parent', {}, (ctx) => ({
    status: 200, body: { items: T.consents.find((k) => k.family_id === ctx.principal.family.id).sort((a, b) => a._ord - b._ord).map(core.serConsent) },
  }));
  add('POST', '/families/me/consent', 'grantConsent', 'parent', { owner: true }, (ctx) => {
    const p = ctx.principal; const body = ctx.json();
    const e = check(CONSENT, body); if (e) throw bad(e);
    if (body.scope === 'per_app_detail' && !body.child_id) throw bad('child_id is required for per_app_detail.');
    if (body.scope === 'base' && body.child_id) throw bad('child_id is not allowed for base consent.');
    if (body.method === 'stub_dev' && core.env === 'production') throw err(403, 'consent_method_unavailable', 'This consent method is not available here.');
    const active = (k) => k.family_id === p.family.id && k.scope === body.scope && !k.withdrawn_at && (body.scope === 'base' || k.child_id === body.child_id);
    if (body.scope === 'per_app_detail') {
      core.requireChild(p, body.child_id);
      if (!T.consents.count((k) => k.family_id === p.family.id && k.scope === 'base' && !k.withdrawn_at)) throw err(403, 'consent_required', 'Base consent is required.');
    }
    if (T.consents.count(active)) throw bad('This consent is already active.'); // GAP-B1
    const k = T.consents.put({ id: newId('con'), family_id: p.family.id, child_id: body.child_id ?? null, scope: body.scope, method: body.method, policy_version: body.policy_version,
      parent_id: p.parent.id, granted_at: iso(core.now()), withdrawn_at: null });
    core.audit(p.family.id, actorParent(p), 'consent.grant', { consent_id: k.id, child_id: k.child_id });
    return { status: 201, body: core.serConsent(k) };
  });
  add('DELETE', '/families/me/consent/{id}', 'withdrawBaseConsent', 'parent', { owner: true }, async (ctx) => {
    const p = ctx.principal;
    const k = T.consents.get(ctx.params.id);
    if (!k || k.family_id !== p.family.id) throw notFound();
    if (k.scope !== 'base') throw bad('Not a base consent id.');
    if (!k.withdrawn_at) {
      const now = core.now();
      T.consents.put({ ...k, withdrawn_at: iso(now) });
      T.consent_proofs.put({ id: newId('con').replace('con_', 'cpf_'), family_id_hash: hmacHex(core.secrets.hmac, p.family.id), scope: 'base', method: k.method, policy_version: k.policy_version, granted_at: k.granted_at, withdrawn_at: iso(now), at_ms: now });
      // D16: revoke every device and child session, delete all children's data immediately
      for (const c of T.children.find((x) => x.family_id === p.family.id)) await core.store.lock(`child:${c.id}`, () => core.purgeChild(c.id, { keepRevokedStubs: true }));
      T.codes.delWhere((x) => x.family_id === p.family.id && x.kind === 'pairing');
      core.audit(p.family.id, actorParent(p), 'consent.withdraw', { consent_id: k.id });
      core.notify(p.family.id, 'device');
    }
    return { status: 204 };
  });
  add('DELETE', '/children/{id}/consent/per-app', 'withdrawPerAppConsent', 'parent', {}, async (ctx) => {
    const p = ctx.principal;
    const c0 = core.requireChild(p, ctx.params.id);
    await core.store.lock(`child:${c0.id}`, () => {
      const child = core.loadChild(c0.id);
      if (!child) return;
      const active = T.consents.find((k) => k.child_id === child.id && k.scope === 'per_app_detail' && !k.withdrawn_at);
      for (const k of active) {
        T.consents.put({ ...k, withdrawn_at: iso(core.now()) });
        core.audit(p.family.id, actorParent(p), 'consent.withdraw', { consent_id: k.id, child_id: child.id });
      }
      if (child.usage_detail === 'app') core.revertToCategory(child, actorParent(p));
    });
    return { status: 204 };
  });

  // ---- settings ----
  const serSettings = (f) => ({ earn_ratio: f.earn_ratio, usage_to_balance: f.usage_to_balance, auto_approve_daily_cap_min: f.auto_approve_daily_cap_min ?? null, usage_retention_days: f.usage_retention_days, request_retention_days: f.request_retention_days });
  add('GET', '/families/me/settings', 'getFamilySettings', 'parent', {}, (ctx) => ({ status: 200, body: serSettings(ctx.principal.family) }));
  add('PUT', '/families/me/settings', 'putFamilySettings', 'parent', {}, async (ctx) => {
    const p = ctx.principal; const body = ctx.json();
    const e = check(SETTINGS, body); if (e) throw bad(e);
    const f = { ...T.families.get(p.family.id), ...body }; // GAP-B2: omitted fields keep their value
    if (f.usage_to_balance === 'propose_auto' && f.auto_approve_daily_cap_min == null) throw bad('propose_auto needs a cap.');
    const from = p.family.usage_to_balance; const to = f.usage_to_balance;
    if (to === 'off') f.auto_since_ms = null;
    else if (from === 'off') f.auto_since_ms = core.now();
    T.families.put(f);
    if (from !== to) {
      for (const c of T.children.find((x) => x.family_id === f.id)) {
        await core.store.lock(`child:${c.id}`, () => {
          for (const r of T.requests.find((x) => x.child_id === c.id && x.source === 'auto_usage' && x.status === 'pending')) {
            if (to === 'off') T.requests.put({ ...r, status: 'withdrawn', decision_source: 'system', decided_at: iso(core.now()), version: r.version + 1 });
            else if (from === 'propose' && to === 'propose_auto') T.requests.put({ ...r, late: true, version: r.version + 1 });
          }
        });
      }
    }
    core.audit(f.id, actorParent(p), 'settings.update', {});
    return { status: 200, body: serSettings(f) };
  });

  // ---- invites and parents ----
  add('POST', '/families/me/invites', 'createInvite', 'parent', { owner: true }, (ctx) => {
    const p = ctx.principal;
    const w = core.limiter.hit(`invite:${p.parent.id}`, 10, HOUR); if (w) throw rateLimited(w);
    if (T.parents.count((x) => x.family_id === p.family.id) >= LIMITS.parents) throw err(409, 'limit_reached', 'Family limit reached.');
    const code = newCode();
    const now = core.now();
    T.codes.put({ id: newId('par').replace('par_', 'inv_'), kind: 'invite', family_id: p.family.id, created_by: p.parent.id, code_hash: core.codeHash('invite', code.replace('-', '')), expires_ms: now + 24 * HOUR, used_at: null });
    core.audit(p.family.id, actorParent(p), 'invite.issue', {});
    return { status: 201, body: { code, expires_at: iso(now + 24 * HOUR) } };
  });
  add('POST', '/invites/accept', 'acceptInvite', 'adult', {}, (ctx) => {
    const p = ctx.principal;
    const buckets = [`invfail-acct:${p.claims.sub}`, `invfail-ip:${ctx.ip}`];
    const w = Math.max(...buckets.map((b) => core.limiter.wait(b, 10, HOUR))); // 1. throttling first, before any code is looked at
    if (w) throw rateLimited(w);
    const body = ctx.json();
    const row = lookupCode(core, 'invite', body.code); // 2. code validation, uniform work
    if (!row) { for (const b of buckets) core.limiter.record(b); throw err(400, 'invite_failed', 'Invite failed.'); }
    if (p.parent) throw err(409, 'already_in_family', 'You already belong to a family.'); // 3. code is not consumed
    if (Object.keys(body).some((k) => k !== 'code')) throw bad('Unknown field.');
    if (T.parents.count((x) => x.family_id === row.family_id) >= LIMITS.parents) throw err(409, 'limit_reached', 'Family limit reached.');
    T.codes.put({ ...row, used_at: iso(core.now()) });
    const name = String(p.claims.name ?? p.claims.email?.split('@')[0] ?? 'Parent').slice(0, 80) || 'Parent';
    const np = T.parents.put({ id: newId('par'), family_id: row.family_id, auth_subject: p.claims.sub, display_name: name, role: 'parent', status: 'pending_confirm', notify_prefs: defaultNotify(), created_at: iso(core.now()) });
    core.audit(row.family_id, { type: 'parent', id: np.id }, 'parent.join', { parent_id: np.id });
    return { status: 201, body: { parent_id: np.id, family_id: np.family_id, status: 'pending_confirm' } };
  });
  add('GET', '/families/me/parents', 'listParents', 'parent', { pending: true }, (ctx) => ({
    status: 200, body: { items: T.parents.find((x) => x.family_id === ctx.principal.family.id).sort((a, b) => a._ord - b._ord).map(core.serParent) },
  }));
  add('POST', '/families/me/parents/{id}/confirm', 'confirmParent', 'parent', { owner: true }, (ctx) => {
    const p = ctx.principal;
    const t = T.parents.get(ctx.params.id);
    if (!t || t.family_id !== p.family.id) throw notFound();
    const out = t.status === 'active' ? t : T.parents.put({ ...t, status: 'active' });
    if (t.status !== 'active') core.audit(p.family.id, actorParent(p), 'parent.confirm', { parent_id: t.id });
    return { status: 200, body: core.serParent(out) };
  });
  add('DELETE', '/families/me/parents/{id}', 'removeParent', 'parent', {}, (ctx) => {
    const p = ctx.principal;
    const t = T.parents.get(ctx.params.id);
    if (!t || t.family_id !== p.family.id) throw notFound();
    const self = t.id === p.parent.id;
    if (!self && p.parent.role !== 'owner') throw forbidden('Only the owner can remove another parent.');
    if (t.role === 'owner') throw err(409, 'last_owner', 'Transfer ownership first.');
    T.push_tokens.delWhere((x) => x.parent_id === t.id);
    for (const a of T.audit.find((x) => x.actor.id === t.id)) T.audit.put({ ...a, actor: { type: 'former_parent' } });
    T.parents.del(t.id);
    core.tombstone('parent', t.id);
    core.audit(p.family.id, self ? { type: 'former_parent' } : actorParent(p), 'parent.remove', { parent_id: t.id });
    return { status: 204 };
  });
  add('POST', '/families/me/owner', 'transferOwnership', 'parent', { owner: true, ra: true }, (ctx) => {
    const p = ctx.principal; const body = ctx.json();
    const e = check({ type: 'object', required: ['parent_id'], additionalProperties: false, properties: { parent_id: { type: 'string', pattern: '^par_[a-z2-7]{20}$' } } }, body); if (e) throw bad(e);
    const t = T.parents.get(body.parent_id);
    if (!t || t.family_id !== p.family.id) throw notFound();
    if (t.id === p.parent.id) throw bad('You are already the owner.');
    if (t.status !== 'active') throw bad('The new owner must be an active parent.');
    T.parents.put({ ...p.parent, role: 'parent' });
    const nt = T.parents.put({ ...t, role: 'owner' });
    core.audit(p.family.id, actorParent(p), 'owner.transfer', { parent_id: t.id });
    return { status: 200, body: core.serParent(nt) };
  });
  add('DELETE', '/families/me', 'deleteFamily', 'parent', { owner: true, ra: true }, async (ctx) => {
    const p = ctx.principal; const fid = p.family.id;
    for (const c of T.children.find((x) => x.family_id === fid)) await core.store.lock(`child:${c.id}`, () => core.purgeChild(c.id, { keepSessionStubs: false }));
    for (const k of T.consents.find((x) => x.family_id === fid && x.scope === 'base')) {
      T.consent_proofs.put({ id: newId('con').replace('con_', 'cpf_'), family_id_hash: hmacHex(core.secrets.hmac, fid), scope: 'base', method: k.method, policy_version: k.policy_version, granted_at: k.granted_at, withdrawn_at: k.withdrawn_at ?? iso(core.now()), at_ms: core.now() });
    }
    T.consents.delWhere((x) => x.family_id === fid);
    for (const par of T.parents.find((x) => x.family_id === fid)) { T.push_tokens.delWhere((x) => x.parent_id === par.id); T.parents.del(par.id); core.tombstone('parent', par.id); }
    T.reminders.delWhere((x) => x.family_id === fid);
    T.codes.delWhere((x) => x.family_id === fid);
    T.audit.delWhere((x) => x.family_id === fid);
    T.app_labels.delWhere((x) => x.family_id === fid);
    T.families.del(fid);
    core.tombstone('family', fid);
    return { status: 204 };
  });

  // ---- notifications and push tokens ----
  add('PUT', '/parents/me/notification-settings', 'putNotificationSettings', 'parent', {}, (ctx) => {
    const body = ctx.json(); const e = check(NOTIFY, body); if (e) throw bad(e);
    T.parents.put({ ...ctx.principal.parent, notify_prefs: body });
    return { status: 200, body };
  });
  add('POST', '/parents/me/push-tokens', 'registerPushToken', 'parent', {}, (ctx) => {
    const p = ctx.principal; const body = ctx.json();
    const e = check({ type: 'object', required: ['provider', 'token'], additionalProperties: false, properties: { provider: { type: 'string', enum: ['fcm', 'apns'] }, token: { type: 'string', minLength: 1, maxLength: 4096 } } }, body); if (e) throw bad(e);
    const th = hmacHex(core.secrets.hmac, `${body.provider}:${body.token}`);
    const old = T.push_tokens.byIndex('hash', `${p.parent.id}|${th}`);
    if (old) { T.push_tokens.put({ ...old, last_used_at: iso(core.now()) }); return { status: 200, body: { id: old.id, provider: old.provider, created_at: old.created_at } }; }
    if (T.push_tokens.count((x) => x.parent_id === p.parent.id) >= LIMITS.pushTokens) throw err(409, 'limit_reached', 'Family limit reached.');
    const t = T.push_tokens.put({ id: newId('pt'), parent_id: p.parent.id, provider: body.provider, token_hash: th, token_enc: seal(core.secrets.seal, body.token), created_at: iso(core.now()), last_used_at: null, created_ms: core.now() });
    return { status: 201, body: { id: t.id, provider: t.provider, created_at: t.created_at } };
  });
  add('DELETE', '/parents/me/push-tokens/{id}', 'deletePushToken', 'parent', {}, (ctx) => {
    const t = T.push_tokens.get(ctx.params.id);
    if (!t || t.parent_id !== ctx.principal.parent.id) throw notFound();
    T.push_tokens.del(t.id);
    return { status: 204 };
  });

  // ---- reminders ----
  add('GET', '/families/me/reminders', 'listReminders', 'parent', {}, (ctx) => ({
    status: 200, body: { items: T.reminders.find((x) => x.family_id === ctx.principal.family.id).sort((a, b) => a._ord - b._ord).map(serReminder) },
  }));
  add('POST', '/families/me/reminders', 'createReminder', 'parent', {}, (ctx) => {
    const p = ctx.principal; const body = ctx.json();
    const e = reminderError(body); if (e) throw bad(e);
    if (T.reminders.count((x) => x.family_id === p.family.id) >= LIMITS.reminders) throw err(409, 'limit_reached', 'Family limit reached.');
    const r = T.reminders.put({ id: newId('rem'), family_id: p.family.id, ...body, last_fired_at: null });
    core.audit(p.family.id, actorParent(p), 'reminder.change', { reminder_id: r.id });
    return { status: 201, body: serReminder(r) };
  });
  add('PATCH', '/reminders/{id}', 'patchReminder', 'parent', {}, (ctx) => {
    const p = ctx.principal; const body = ctx.json();
    const r = T.reminders.get(ctx.params.id);
    if (!r || r.family_id !== p.family.id) throw notFound();
    if (!Object.keys(body).length) throw bad('Nothing to change.');
    const pub = serReminder(r); delete pub.id; delete pub.last_fired_at;
    const merged = { ...pub, ...body };
    if (body.mode && body.mode !== r.mode) for (const k of r.mode === 'weekly' ? ['days', 'time'] : ['every', 'unit']) if (!(k in body)) delete merged[k];
    const e = reminderError(merged); if (e) throw bad(e);
    const n = T.reminders.put({ id: r.id, family_id: r.family_id, _ord: r._ord, ...merged, last_fired_at: r.last_fired_at });
    core.audit(p.family.id, actorParent(p), 'reminder.change', { reminder_id: r.id });
    return { status: 200, body: serReminder(n) };
  });
  add('DELETE', '/reminders/{id}', 'deleteReminder', 'parent', {}, (ctx) => {
    const r = T.reminders.get(ctx.params.id);
    if (!r || r.family_id !== ctx.principal.family.id) throw notFound();
    T.reminders.del(r.id);
    core.audit(ctx.principal.family.id, actorParent(ctx.principal), 'reminder.change', { reminder_id: r.id });
    return { status: 204 };
  });
}
