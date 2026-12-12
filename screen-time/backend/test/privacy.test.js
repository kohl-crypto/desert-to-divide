// (e) privacy tests: never-upload apps never appear in any stored row or any response
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, NEVER, testCatalogs } from '../testkit/world.js';
import { makeCatalogs } from '../src/catalog.js';
import { PUSH_PAYLOAD } from '../src/core.js';

const day = (d, items) => ({ day: d, items });
const dump = (w) => JSON.stringify(Object.fromEntries(Object.keys(w.app.store.tables).map((n) => [n, w.app.store.table(n).all()])));

test('never-upload keys (any case, any mode) are dropped: not stored, not echoed, not in exports, audit, replays or usage reads', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } });
  const dev = await w.pair(owner, child.id); const cfg = await w.config(dev);
  const seen = [];
  const keep = (r) => { seen.push(JSON.stringify({ s: r.status, b: r.body })); return r; };
  const b1 = w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 10 }, { key: NEVER, minutes: 40 }, { key: NEVER.toUpperCase(), minutes: 5 }])], { seq: 1 });
  keep(await w.upload(dev, b1)); keep(await w.upload(dev, b1)); // and its replay
  keep(await w.upload(dev, w.batch(cfg, [day('2026-12-08', [{ key: NEVER, minutes: 99999, label: 'Helpline' }]), day('2026-12-07', [{ key: NEVER, minutes: 3 }])], { seq: 2 })));
  assert.equal(JSON.stringify(seen).toLowerCase().includes(NEVER), false, 'responses never mention it');
  // a whole day that only held never-upload time is accepted with no rows
  assert.equal(w.T.usage.count((u) => u.day === '2026-12-08' || u.day === '2026-12-07'), 0);
  keep(await w.api('GET', `/children/${child.id}/usage`, { token: owner, query: { from: '2026-12-01', to: '2026-12-10' } }));
  keep(await w.api('GET', `/children/${child.id}/usage`, { token: owner, query: { group: 'device' } }));
  keep(await w.api('GET', '/families/me/requests', { token: owner }));
  const exp = (await w.api('POST', `/children/${child.id}/exports`, { token: owner })).body;
  await w.app.runJobs();
  keep(await w.api('GET', `/exports/${exp.export_id}/download`, { token: owner }));
  keep(await w.api('GET', '/families/me/audit-events', { token: owner, query: { limit: '200' } }));
  for (const t of await Promise.all([w.childToken(owner, child.id)])) { keep(await w.api('GET', '/children/me/usage-summary', { token: t })); keep(await w.api('GET', '/children/me/requests', { token: t })); }
  assert.equal(JSON.stringify(seen).toLowerCase().includes(NEVER), false);
  assert.equal(dump(w).toLowerCase().includes(NEVER), false, 'not in ANY stored row of ANY table');
  assert.equal(w.T.usage.find((u) => u.day === '2026-12-09').reduce((a, u) => a + u.minutes, 0), 10, 'its time is not counted anywhere');
  assert.equal(w.T.requests.find((r) => r.source === 'auto_usage')[0].minutes, 10, 'never subtracted from a balance');
});

test('never-upload dropped in app mode too, even with a label, and labels of dropped apps are never stored', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  await w.api('POST', '/families/me/consent', { token: owner, body: { scope: 'per_app_detail', method: 'stub_dev', policy_version: '2026-12', child_id: child.id } });
  assert.equal((await w.api('PATCH', `/children/${child.id}`, { token: owner, body: { usage_detail: 'app' } })).status, 200);
  const cfg = await w.config(dev);
  const r = await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'com.example.testgame', label: 'Test Game', minutes: 5 }, { key: NEVER, label: 'Crisis Helpline', minutes: 30 }])]));
  assert.deepEqual(r.body.accepted_days, ['2026-12-09']);
  assert.equal(dump(w).includes('Crisis Helpline'), false);
  assert.equal(dump(w).toLowerCase().includes(NEVER), false);
});

test('a never-upload list update purges rows already stored and recomputes the auto request', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } }); const dev = await w.pair(owner, child.id);
  await w.api('POST', '/families/me/consent', { token: owner, body: { scope: 'per_app_detail', method: 'stub_dev', policy_version: '2026-12', child_id: child.id } });
  await w.api('PATCH', `/children/${child.id}`, { token: owner, body: { usage_detail: 'app' } });
  const cfg = await w.config(dev);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'com.example.testgame', label: 'Test Game', minutes: 30 }, { key: 'com.example.testvideo', label: 'Test Video', minutes: 12 }])]));
  assert.equal(w.T.requests.find((r) => r.source === 'auto_usage')[0].minutes, 42);
  const cats = testCatalogs();
  const next = makeCatalogs({ ...cats.categories, version: '2026-12-02' }, { version: '2026-12-02', apps: { android: [], windows: ['com.example.testvideo'], macos: [] } });
  assert.equal(await w.app.reloadCatalogs(next), 1);
  assert.equal(w.T.usage.count((u) => u.key === 'com.example.testvideo'), 0);
  assert.equal(w.T.app_labels.count((l) => l.app_key === 'com.example.testvideo'), 0);
  assert.equal(w.T.requests.find((r) => r.source === 'auto_usage')[0].minutes, 30);
  assert.equal((await w.api('GET', '/catalog/never-upload')).body.version, '2026-12-02');
  assert.equal((await w.config(dev)).never_upload_version, '2026-12-02', 'agents see the new version and must refetch');
});

test('the child sees totals only: no category or app keys anywhere in child responses', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } }); const dev = await w.pair(owner, child.id); const cfg = await w.config(dev);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 30 }, { key: 'video', minutes: 12 }])]));
  const ct = await w.childToken(owner, child.id);
  const out = JSON.stringify([await w.api('GET', '/children/me', { token: ct }), await w.api('GET', '/children/me/usage-summary', { token: ct }), await w.api('GET', '/children/me/requests', { token: ct })].map((r) => r.body));
  for (const word of ['games', 'video', 'category', 'device', 'exercise_min', 'late', 'decision_source']) assert.equal(out.includes(word), false, word);
  assert.match(out, /"total_minutes":42/);
});

test('tokens and push tokens are never stored in the clear; audit and outbox hold ids and constants only', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id); const ct = await w.childToken(owner, child.id);
  const rot = (await w.api('POST', '/devices/me/rotate-token', { token: dev.token })).body.device_token;
  const push = 'push-token-value-1234567890';
  assert.equal((await w.api('POST', '/parents/me/push-tokens', { token: owner, body: { provider: 'fcm', token: push } })).status, 201);
  const again = await w.api('POST', '/parents/me/push-tokens', { token: owner, body: { provider: 'fcm', token: push } });
  assert.equal(again.status, 200, 're-registering returns 200 with the same id');
  const all = dump(w);
  for (const secret of [dev.token, ct, rot, push]) assert.equal(all.includes(secret), false, 'raw secret stored');
  // outbox: constant payload
  await w.api('POST', `/children/${child.id}/pairing-codes`, { token: owner });
  const cfg = await w.config(dev);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [])], { perm: 'revoked' })); // permission change notifies the parents
  const box = w.T.outbox.all();
  assert.ok(box.length > 0);
  for (const m of box) assert.deepEqual(m.payload, PUSH_PAYLOAD);
  assert.equal(JSON.stringify(PUSH_PAYLOAD).match(/chd_|dev_|req_|"low"|"high"/), null);
  for (const a of w.T.audit.all()) assert.equal(/minutes|"key"/.test(JSON.stringify(a)), false, 'audit holds ids only');
});
