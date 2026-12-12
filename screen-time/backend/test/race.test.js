// (d) race tests
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, serve } from '../testkit/world.js';
import { MemoryStore, ConflictError } from '../src/store.js';

const day = (d, items) => ({ day: d, items });
const pendingAutos = (w) => w.T.requests.find((r) => r.source === 'auto_usage' && r.status === 'pending');

test('the store lock is mutually exclusive even when the holder awaits', async () => {
  const s = new MemoryStore(); let inside = 0; let max = 0; const order = [];
  await Promise.all(Array.from({ length: 6 }, (_, i) => s.lock('k', async () => {
    inside++; max = Math.max(max, inside); order.push(i);
    await new Promise((r) => setTimeout(r, 2)); inside--;
  })));
  assert.equal(max, 1); assert.deepEqual(order, [0, 1, 2, 3, 4, 5], 'arrival order');
  let other = false; await Promise.all([s.lock('a', async () => { await new Promise((r) => setTimeout(r, 5)); }), s.lock('b', () => { other = true; })]);
  assert.ok(other);
});

test('the unique partial index refuses a second pending auto request for (child, day)', () => {
  const s = new MemoryStore(); const t = s.table('requests');
  const base = { child_id: 'chd_x', source: 'auto_usage', usage_day: '2026-12-09', status: 'pending' };
  t.put({ id: 'req_1', ...base });
  assert.throws(() => t.put({ id: 'req_2', ...base }), ConflictError);
  t.put({ id: 'req_1', ...base, status: 'approved' }); // no longer pending
  t.put({ id: 'req_2', ...base }); // now allowed
  t.put({ id: 'req_3', ...base, status: 'withdrawn' });
});

test('concurrent uploads (two devices, several batches at once) leave exactly one pending auto request with the summed minutes', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } });
  const d1 = await w.pair(owner, child.id); const d2 = await w.pair(owner, child.id, { ip: '10.6.6.6' });
  const cfg = await w.config(d1);
  const sends = [];
  for (let i = 1; i <= 5; i++) {
    sends.push(w.upload(d1, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 10 * i }])], { seq: i })));
    sends.push(w.upload(d2, w.batch(cfg, [day('2026-12-09', [{ key: 'video', minutes: 5 * i }])], { seq: i })));
  }
  const rs = await Promise.all(sends);
  assert.ok(rs.every((r) => r.status === 200));
  const pend = pendingAutos(w);
  assert.equal(pend.length, 1);
  assert.equal(pend[0].minutes, 50 + 25);
  assert.equal(w.T.requests.count((r) => r.source === 'auto_usage'), 1, 'never a second row for the day');
});

test('concurrent uploads over real HTTP: one pending auto request, usage is the highest seq', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } });
  const dev = await w.pair(owner, child.id); const cfg = await w.config(dev);
  const srv = await serve(w);
  try {
    const post = (seq, minutes) => { const b = w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes }])], { seq }); return fetch(`${srv.baseUrl}/devices/me/usage-batches`, { method: 'POST', headers: { authorization: `Bearer ${dev.token}`, 'content-type': 'application/json', 'idempotency-key': b.batch_id }, body: JSON.stringify(b) }); };
    const rs = await Promise.all([post(3, 30), post(1, 10), post(2, 20), post(5, 50), post(4, 40), post(5, 50)]);
    assert.ok(rs.every((r) => r.status === 200));
    assert.equal(w.T.usage.find((u) => u.key === 'games')[0].minutes, 50);
    assert.equal(pendingAutos(w).length, 1);
  } finally { await srv.close(); }
});

test('the same upload sent 8 times at once is processed once and replayed 7 times', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id); const cfg = await w.config(dev);
  const b = w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 9 }])], { seq: 1 });
  const rs = await Promise.all(Array.from({ length: 8 }, () => w.upload(dev, b)));
  assert.equal(rs.filter((r) => r.headers['idempotent-replay'] === 'true').length, 7);
  assert.equal(w.T.upload_batches.count(() => true), 1);
});

test('concurrent approvals of the same request: one 200, the rest request_changed; balance moves once', async () => {
  const w = world(); const { owner, child } = await w.setup(); const ct = await w.childToken(owner, child.id);
  const r = (await w.api('POST', '/children/me/requests', { token: ct, body: { type: 'earn', exercise_min: 30 }, headers: { 'idempotency-key': w.uuid() } })).body;
  const rs = await Promise.all(Array.from({ length: 6 }, () => w.api('POST', `/requests/${r.id}/approve`, { token: owner, body: { expected_version: 1 } })));
  assert.equal(rs.filter((x) => x.status === 200).length, 1);
  assert.ok(rs.filter((x) => x.status !== 200).every((x) => x.body.error.code === 'request_changed'));
  assert.equal(w.T.children.get(child.id).balance_min, 30);
});

test('concurrent approves of spends and adjustments never make the balance negative and the books balance', async () => {
  const w = world(); const { owner, child } = await w.setup();
  const adj = (d) => w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: d }, headers: { 'idempotency-key': w.uuid() } });
  await adj(50);
  const ct = await w.childToken(owner, child.id);
  const spends = [];
  for (let i = 0; i < 8; i++) spends.push((await w.api('POST', '/children/me/requests', { token: ct, body: { type: 'spend', minutes: 20 }, headers: { 'idempotency-key': w.uuid() } })).body);
  const ops = [...spends.map((s) => w.api('POST', `/requests/${s.id}/approve`, { token: owner, body: { expected_version: 1 } })), adj(-10), adj(-10), adj(15), adj(-100)];
  const rs = await Promise.all(ops);
  const bal = w.T.children.get(child.id).balance_min;
  assert.ok(bal >= 0, `balance ${bal}`);
  const approved = w.T.requests.find((r) => r.status === 'approved').reduce((a, r) => a + r.minutes, 0);
  const applied = w.T.adjustments.all().reduce((a, x) => a + x.applied_delta_min, 0);
  assert.equal(bal, applied - approved, 'balance == sum of applied adjustments minus approved spends');
  assert.ok(rs.every((x) => [200, 201, 409].includes(x.status)));
});

test('a concurrent upload and deletion cannot leave a pending request for deleted usage', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } });
  const dev = await w.pair(owner, child.id); const cfg = await w.config(dev);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 40 }])], { seq: 1 }));
  const del = w.api('DELETE', `/children/${child.id}/usage`, { token: owner });
  const up = w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 45 }])], { seq: 2 }));
  await Promise.all([del, up]);
  const tracked = w.T.usage.find((u) => u.day === '2026-12-09').reduce((a, u) => a + u.minutes, 0);
  const pend = pendingAutos(w).reduce((a, r) => a + r.minutes, 0);
  assert.equal(pend, tracked, `pending ${pend} must equal tracked ${tracked}`);
});
