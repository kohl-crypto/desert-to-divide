// (c) permission tests
import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from '../testkit/world.js';

const code = (r) => r.body.error?.code;
const HOUR = 3600000;

async function twoFamilies() {
  const w = world();
  const a = await w.setup({ children: 2 });
  const devA = await w.pair(a.owner, a.child.id);
  const ctA = await w.childToken(a.owner, a.kids[0].id);
  const ctA2 = await w.childToken(a.owner, a.kids[1].id);
  // second family
  const ownerB = w.mintParent('owner-b');
  await w.api('POST', '/families', { token: ownerB });
  await w.api('POST', '/families/me/consent', { token: ownerB, body: { scope: 'base', method: 'stub_dev', policy_version: '2026-12' } });
  const childB = (await w.api('POST', '/children', { token: ownerB, body: { display_name: 'Test Child B', age_band: '13_15', time_zone: 'Europe/Tallinn' } })).body;
  return { w, a, devA, ctA, ctA2, ownerB, childB };
}

test('a child token cannot approve, cannot use parent endpoints and cannot read other children', async () => {
  const { w, a, ctA, ctA2 } = await twoFamilies();
  const mk = (t, n) => w.api('POST', '/children/me/requests', { token: t, body: { type: 'earn', exercise_min: n }, headers: { 'idempotency-key': w.uuid() } });
  const r1 = (await mk(ctA, 10)).body; await mk(ctA2, 20);
  for (const [m, p, body] of [
    ['POST', `/requests/${r1.id}/approve`, { expected_version: 1 }], ['POST', `/requests/${r1.id}/deny`, { expected_version: 1 }],
    ['GET', '/children'], ['GET', `/children/${a.kids[1].id}`], ['GET', `/children/${a.kids[1].id}/usage`], ['GET', '/families/me/requests'], ['GET', '/families/me/settings'],
    ['POST', `/children/${a.kids[0].id}/adjustments`, { delta_min: 50 }], ['POST', '/children', {}], ['DELETE', `/children/${a.kids[0].id}`],
    ['POST', `/children/${a.kids[0].id}/sessions`], ['GET', '/families/me/audit-events'], ['POST', `/children/${a.kids[0].id}/exports`],
  ]) {
    const r = await w.api(m, p, { token: ctA, body, headers: { 'idempotency-key': w.uuid() } });
    assert.equal(r.status, 403, `${m} ${p}`); assert.equal(code(r), 'forbidden');
  }
  // own data only
  assert.equal((await w.api('GET', '/children/me', { token: ctA })).body.id, a.kids[0].id);
  assert.equal((await w.api('GET', '/children/me', { token: ctA2 })).body.id, a.kids[1].id);
  const list = (await w.api('GET', '/children/me/requests', { token: ctA })).body.items;
  assert.deepEqual(list.map((x) => x.id), [r1.id], 'child A does not see child B requests');
  assert.equal((await w.api('GET', '/children/me/usage-summary', { token: ctA })).status, 200);
  const bal = (await w.api('GET', '/children/me', { token: ctA })).body.balance_min;
  assert.equal(bal, 0, 'nothing was approved');
});

test('a device token can only upload, read its config and rotate; nothing else', async () => {
  const { w, a, devA } = await twoFamilies();
  for (const [m, p] of [['GET', '/children'], ['GET', '/children/me'], ['GET', `/children/${a.child.id}`], ['GET', `/children/${a.child.id}/usage`], ['GET', '/families/me/requests'],
    ['POST', `/children/${a.child.id}/pairing-codes`], ['GET', '/parents/me'], ['GET', '/families/me/audit-events'], ['DELETE', `/devices/${devA.id}`], ['POST', `/devices/${devA.id}/confirm`], ['GET', '/children/me/requests']]) {
    const r = await w.api(m, p, { token: devA.token });
    assert.equal(r.status, 403, `${m} ${p}`);
  }
  assert.equal((await w.api('GET', '/devices/me/config', { token: devA.token })).status, 200);
  assert.equal((await w.api('POST', '/devices/me/rotate-token', { token: devA.token })).status, 200);
  const cfg = await w.config(devA);
  assert.equal((await w.upload(devA, w.batch(cfg, [{ day: '2026-12-09', items: [] }]))).status, 200);
  // a parent or child token is not a device token
  assert.equal((await w.api('GET', '/devices/me/config', { token: a.owner })).status, 401);
});

test('a revoked device gets 401 device_revoked on every device endpoint; a device cannot reach another child', async () => {
  const { w, a, devA } = await twoFamilies();
  const cfg = await w.config(devA);
  assert.equal((await w.api('DELETE', `/devices/${devA.id}`, { token: a.owner })).status, 204);
  for (const [m, p, o] of [['GET', '/devices/me/config', {}], ['POST', '/devices/me/rotate-token', {}],
    ['POST', '/devices/me/usage-batches', { body: w.batch(cfg, [{ day: '2026-12-09', items: [] }]), headers: { 'idempotency-key': w.uuid() } }]]) {
    const r = await w.api(m, p, { token: devA.token, ...o });
    assert.equal(r.status, 401, p); assert.equal(code(r), 'device_revoked');
  }
  assert.equal(w.T.usage.count(() => true), 0);
});

test('cross-family ids return 404 on every resource', async () => {
  const { w, a, devA, ownerB, childB } = await twoFamilies();
  const ctA = await w.childToken(a.owner, a.child.id);
  const req = (await w.api('POST', '/children/me/requests', { token: ctA, body: { type: 'earn', exercise_min: 10 }, headers: { 'idempotency-key': w.uuid() } })).body;
  const sess = (await w.api('GET', `/children/${a.child.id}/sessions`, { token: a.owner })).body.items[0];
  const rem = (await w.api('POST', '/families/me/reminders', { token: a.owner, body: { label: 'Test', mode: 'every', every: 2, unit: 'hours', time_zone: 'UTC', on: true } })).body;
  const consent = (await w.api('GET', '/families/me/consent', { token: a.owner })).body.items[0];
  const parentA = (await w.api('GET', '/families/me/parents', { token: a.owner })).body.items[0];
  const exp = (await w.api('POST', `/children/${a.child.id}/exports`, { token: a.owner })).body;
  w.fresh(ownerB);
  const cases = [
    ['GET', `/children/${a.child.id}`], ['PATCH', `/children/${a.child.id}`, { display_name: 'X' }], ['DELETE', `/children/${a.child.id}`], ['GET', `/children/${a.child.id}/usage`],
    ['DELETE', `/children/${a.child.id}/usage`], ['GET', `/children/${a.child.id}/devices`], ['POST', `/children/${a.child.id}/pairing-codes`], ['POST', `/children/${a.child.id}/sessions`],
    ['GET', `/children/${a.child.id}/sessions`], ['POST', `/children/${a.child.id}/adjustments`, { delta_min: 5 }], ['POST', `/children/${a.child.id}/exports`], ['DELETE', `/children/${a.child.id}/consent/per-app`],
    ['POST', `/devices/${devA.id}/confirm`], ['DELETE', `/devices/${devA.id}`], ['DELETE', `/child-sessions/${sess.id}`],
    ['POST', `/requests/${req.id}/approve`, { expected_version: 1 }], ['POST', `/requests/${req.id}/deny`, { expected_version: 1 }],
    ['PATCH', `/reminders/${rem.id}`, { on: false }], ['DELETE', `/reminders/${rem.id}`], ['DELETE', `/families/me/consent/${consent.id}`],
    ['DELETE', `/families/me/parents/${parentA.id}`], ['POST', `/families/me/parents/${parentA.id}/confirm`], ['POST', '/families/me/owner', { parent_id: parentA.id }],
    ['GET', `/exports/${exp.export_id}`], ['GET', `/exports/${exp.export_id}/download`],
  ];
  for (const [m, p, body] of cases) {
    const r = await w.api(m, p, { token: ownerB, body, headers: { 'idempotency-key': w.uuid() } });
    assert.equal(r.status, 404, `${m} ${p} -> ${r.status} ${JSON.stringify(r.body)}`);
  }
  // B's own lists never show A's data
  assert.deepEqual((await w.api('GET', '/children', { token: ownerB })).body.items.map((c) => c.id), [childB.id]);
  assert.equal((await w.api('GET', '/families/me/requests', { token: ownerB })).body.items.length, 0);
  assert.equal((await w.api('GET', '/families/me/audit-events', { token: ownerB })).body.items.every((e) => !JSON.stringify(e).includes(a.child.id)), true);
  // A's data is untouched
  assert.equal((await w.api('GET', `/children/${a.child.id}`, { token: a.owner })).status, 200);
});

test('pending parents see only /parents/me and the parent list; non-owners cannot use owner actions; RA is enforced', async () => {
  const w = world(); const { owner, child } = await w.setup();
  const inv = (await w.api('POST', '/families/me/invites', { token: owner })).body;
  const p2 = w.mintParent('parent-two');
  assert.equal((await w.api('POST', '/invites/accept', { token: p2, body: { code: inv.code.toLowerCase() } })).status, 201);
  for (const [m, p] of [['GET', '/children'], ['GET', `/children/${child.id}`], ['GET', '/families/me/settings'], ['GET', '/families/me/requests'], ['GET', '/families/me/audit-events'], ['POST', `/children/${child.id}/pairing-codes`]]) {
    assert.equal(code(await w.api(m, p, { token: p2 })), 'forbidden', `${m} ${p}`);
  }
  assert.equal((await w.api('GET', '/parents/me', { token: p2 })).body.status, 'pending_confirm');
  assert.equal((await w.api('GET', '/families/me/parents', { token: p2 })).status, 200);
  const list = (await w.api('GET', '/families/me/parents', { token: owner })).body.items;
  const pend = list.find((x) => x.status === 'pending_confirm');
  assert.equal((await w.api('POST', `/families/me/parents/${pend.id}/confirm`, { token: p2 })).status, 403);
  assert.equal((await w.api('POST', `/families/me/parents/${pend.id}/confirm`, { token: owner })).body.status, 'active');
  assert.equal((await w.api('GET', '/children', { token: p2 })).status, 200);
  // active non-owner parent
  for (const [m, p, b] of [['POST', '/families/me/invites'], ['POST', '/families/me/consent', { scope: 'base', method: 'stub_dev', policy_version: 'x' }], ['DELETE', `/children/${child.id}`], ['POST', `/children/${child.id}/exports`],
    ['POST', '/families/me/owner', { parent_id: pend.id }], ['DELETE', '/families/me'], ['DELETE', `/families/me/parents/${list[0].id}`]]) {
    const r = await w.api(m, p, { token: p2, body: b });
    assert.equal(r.status, 403, `${m} ${p}`);
  }
  // but any active parent may withdraw per-app consent and read/approve
  assert.equal((await w.api('DELETE', `/children/${child.id}/consent/per-app`, { token: p2 })).status, 204);
  // RA: owner-only destructive actions need a sign-in within 300 s
  w.clock.advance(301 * 1000);
  for (const [m, p, b] of [['DELETE', `/children/${child.id}`], ['DELETE', '/families/me'], ['POST', `/children/${child.id}/exports`], ['POST', '/families/me/owner', { parent_id: pend.id }], ['DELETE', `/children/${child.id}/usage`]]) {
    assert.equal(code(await w.api(m, p, { token: owner, body: b })), 'reauth_required', `${m} ${p}`);
  }
  w.fresh(owner);
  assert.equal((await w.api('POST', '/families/me/owner', { token: owner, body: { parent_id: pend.id } })).body.role, 'owner');
  // the old owner is now a plain parent and the owner may not be removed by themself
  assert.equal(code(await w.api('DELETE', `/families/me/parents/${pend.id}`, { token: p2 })), 'last_owner');
  assert.equal((await w.api('DELETE', `/families/me/parents/${list[0].id}`, { token: owner })).status, 204);
});

test('invite flow order: throttle, then code, then already_in_family (code not consumed); limits', async () => {
  const w = world(); const { owner } = await w.setup();
  const inv = (await w.api('POST', '/families/me/invites', { token: owner })).body;
  assert.equal(code(await w.api('POST', '/invites/accept', { token: owner, body: { code: 'ZZZZ-ZZZZ' } })), 'invite_failed', 'invalid code never gets 409');
  assert.equal(code(await w.api('POST', '/invites/accept', { token: owner, body: { code: inv.code } })), 'already_in_family');
  const p2 = w.mintParent('parent-two');
  assert.equal((await w.api('POST', '/invites/accept', { token: p2, body: { code: inv.code } })).status, 201, 'the 409 did not consume the code');
  assert.equal(code(await w.api('POST', '/invites/accept', { token: w.mintParent('parent-three'), body: { code: inv.code } })), 'invite_failed', 'single use');
  // 10 failures per hour per account, checked before the code
  const p4 = w.mintParent('parent-four');
  const inv2 = (await w.api('POST', '/families/me/invites', { token: owner })).body;
  for (let i = 0; i < 10; i++) await w.api('POST', '/invites/accept', { token: p4, body: { code: 'ZZZZ-ZZZZ' }, ip: `10.8.8.${i}` });
  const r = await w.api('POST', '/invites/accept', { token: p4, body: { code: inv2.code }, ip: '10.8.9.9' });
  assert.equal(r.status, 429); assert.ok(r.headers['retry-after']);
  // family limit: 4 parents
  for (const n of ['p5', 'p6']) { const i = (await w.api('POST', '/families/me/invites', { token: owner })).body; assert.equal((await w.api('POST', '/invites/accept', { token: w.mintParent(n), body: { code: i.code } })).status, 201); }
  assert.equal(code(await w.api('POST', '/families/me/invites', { token: owner })), 'limit_reached');
});
