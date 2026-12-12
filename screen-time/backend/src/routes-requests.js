// Child requests, approvals, adjustments.
import { err, notFound, newId, iso, UUID_RE } from './util.js';
import { check } from './validate.js';
import { HOUR } from './ratelimit.js';

const bad = (m) => err(400, 'bad_request', m);
const rl = (w) => err(429, 'rate_limited', 'Too many requests.', {}, { 'retry-after': String(w) });
const EARN = { type: 'object', required: ['type', 'exercise_min'], additionalProperties: false, properties: { type: { const: 'earn' }, exercise_min: { type: 'integer', minimum: 1, maximum: 600 }, note: { type: 'string', maxLength: 200 } } };
const SPEND = { type: 'object', required: ['type', 'minutes'], additionalProperties: false, properties: { type: { const: 'spend' }, minutes: { type: 'integer', minimum: 1, maximum: 1440 }, note: { type: 'string', maxLength: 200 } } };
const DECISION = { type: 'object', required: ['expected_version'], additionalProperties: false, properties: { expected_version: { type: 'integer', minimum: 1 } } };
const ADJ = { type: 'object', required: ['delta_min'], additionalProperties: false, properties: { delta_min: { type: 'integer', minimum: -100000, maximum: 100000, not: { const: 0 } }, note: { type: 'string', maxLength: 200 } } };
const STATUSES = ['pending', 'approved', 'denied', 'withdrawn'];

export function registerRequests(core, add) {
  const { T } = core;
  const actor = (p) => ({ type: 'parent', id: p.parent.id });
  const idemKey = (ctx) => {
    const k = ctx.header('idempotency-key');
    if (!k) throw err(400, 'idempotency_key_required', 'Idempotency-Key header is required.');
    if (!UUID_RE.test(k)) throw bad('Idempotency-Key must be a UUID.');
    return k;
  };

  add('POST', '/children/me/requests', 'createMyRequest', 'child', {}, async (ctx) => {
    const { session, child: c0 } = ctx.principal;
    const w = core.limiter.hit(`creq:${c0.id}`, 30, HOUR); if (w) throw rl(w);
    const key = idemKey(ctx);
    const body = ctx.json();
    const hash = core.bodyHash(body);
    return core.store.lock(`child:${c0.id}`, () => {
      const scope = `cs:${session.id}`;
      const prior = core.idemLookup(scope, key, hash);
      if (prior) return { status: prior.status, body: prior.body, headers: { 'idempotent-replay': 'true' } };
      const child = core.loadChild(c0.id);
      if (!child) throw notFound();
      const e = check(body.type === 'spend' ? SPEND : EARN, body); if (e) throw bad(e);
      let minutes; let exercise = null;
      if (body.type === 'earn') {
        const ratio = T.families.get(child.family_id).earn_ratio;
        exercise = body.exercise_min;
        minutes = Math.round(exercise * ratio); // half up, as the mockup's Math.round (item 39)
        if (minutes < 1) throw err(400, 'request_too_small', 'That is too little to earn any minutes.');
      } else {
        minutes = body.minutes;
        if (minutes > child.balance_min) throw err(409, 'insufficient_balance', 'Not enough balance.', { balance_min: child.balance_min });
      }
      const r = T.requests.put({ id: newId('req'), child_id: child.id, family_id: child.family_id, type: body.type, minutes, exercise_min: exercise, note: body.note ?? null, status: 'pending',
        source: 'child', usage_day: null, late: false, auto_checked_at: null, version: 1, decision_source: null, decided_by_parent_id: null, created_at: iso(core.now()), decided_at: null });
      const out = core.serChildRequest(r);
      core.idemStore(scope, key, hash, 201, out);
      core.notify(child.family_id, 'request');
      return { status: 201, body: out };
    });
  });
  add('GET', '/children/me/requests', 'listMyRequests', 'child', {}, (ctx) => {
    const c = ctx.principal.child;
    // 0-minute (withdrawn auto) requests are for parents only (M4); the ChildRequest schema has minutes >= 1
    return { status: 200, body: core.paginate(T.requests.find((r) => r.child_id === c.id && r.minutes > 0), ctx.query, core.serChildRequest) };
  });
  add('GET', '/families/me/requests', 'listFamilyRequests', 'parent', {}, (ctx) => {
    const { status } = ctx.query;
    if (status !== undefined && !STATUSES.includes(status)) throw bad('Unknown status.');
    const rows = T.requests.find((r) => r.family_id === ctx.principal.family.id && (status === undefined || r.status === status));
    return { status: 200, body: core.paginate(rows, ctx.query, core.serRequest) };
  });

  function decide(approve) {
    return async (ctx) => {
      const p = ctx.principal;
      const r0 = T.requests.get(ctx.params.id);
      if (!r0 || r0.family_id !== p.family.id) throw notFound();
      const body = ctx.json();
      const e = check(DECISION, body); if (e) throw bad(e);
      return core.store.lock(`child:${r0.child_id}`, () => {
        const r = T.requests.get(r0.id);
        if (!r) throw notFound();
        if (r.version !== body.expected_version || r.status !== 'pending') throw err(409, 'request_changed', 'The request changed since you loaded it.', { current: core.serRequest(r) });
        let bal;
        if (approve) {
          const c = core.loadChild(r.child_id);
          if (r.type === 'spend' && c.balance_min < r.minutes) throw err(409, 'insufficient_balance', 'Approving would make the balance negative.', { balance_min: c.balance_min });
          bal = core.applyBalance(c.id, r.type === 'spend' ? -r.minutes : r.minutes, 'parent').balance_min;
        }
        const n = T.requests.put({ ...r, status: approve ? 'approved' : 'denied', version: r.version + 1, decision_source: 'parent', decided_by_parent_id: p.parent.id, decided_at: iso(core.now()) });
        core.audit(p.family.id, actor(p), approve ? 'request.approve' : 'request.deny', { request_id: r.id, child_id: r.child_id });
        return { status: 200, body: approve ? { id: n.id, status: 'approved', version: n.version, balance_min: bal } : { id: n.id, status: 'denied', version: n.version } };
      });
    };
  }
  add('POST', '/requests/{id}/approve', 'approveRequest', 'parent', {}, decide(true));
  add('POST', '/requests/{id}/deny', 'denyRequest', 'parent', {}, decide(false));

  add('POST', '/children/{id}/adjustments', 'createAdjustment', 'parent', {}, async (ctx) => {
    const p = ctx.principal;
    const child0 = core.requireChild(p, ctx.params.id);
    const key = idemKey(ctx);
    const body = ctx.json();
    const hash = core.bodyHash({ child_id: child0.id, ...body });
    return core.store.lock(`child:${child0.id}`, () => {
      const scope = `par:${p.parent.id}`;
      const prior = core.idemLookup(scope, key, hash);
      if (prior) return { status: prior.status, body: prior.body, headers: { 'idempotent-replay': 'true' } };
      const e = check(ADJ, body); if (e) throw bad(e);
      const c = core.loadChild(child0.id);
      if (!c) throw notFound();
      const applied = Math.max(body.delta_min, -c.balance_min); // clamped at 0
      const after = core.applyBalance(c.id, applied, 'parent');
      const a = T.adjustments.put({ id: newId('adj'), child_id: c.id, parent_id: p.parent.id, delta_min: body.delta_min, applied_delta_min: applied, balance_min: after.balance_min, note: body.note ?? null, created_at: iso(core.now()) });
      const out = { id: a.id, child_id: a.child_id, parent_id: a.parent_id, delta_min: a.delta_min, applied_delta_min: a.applied_delta_min, balance_min: a.balance_min, note: a.note, created_at: a.created_at };
      core.idemStore(scope, key, hash, 201, out);
      core.audit(p.family.id, actor(p), 'adjustment.create', { child_id: c.id });
      return { status: 201, body: out };
    });
  });
}
