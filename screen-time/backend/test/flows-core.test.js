import test from 'node:test';
import assert from 'node:assert/strict';
import { world, Clock, testCatalogs, NEVER } from '../testkit/world.js';
import { createApp } from '../src/app.js';
import { StubIdp } from '../src/idp.js';

const HOUR = 3600000; const MIN = 60000; const DAY = 86400000;
const code = (r) => r.body.error?.code;

// ---------------------------------------------------------------- (1) parent, family, child, consent gate
test('production refuses the stub identity provider, a missing provider and an empty never-upload list', () => {
  assert.throws(() => createApp({ env: 'production', idp: new StubIdp(), catalogs: testCatalogs() }), /stub/);
  assert.throws(() => createApp({ env: 'production', catalogs: testCatalogs() }), /real identity provider/);
  const real = { isStub: false, verify: () => null };
  assert.throws(() => createApp({ env: 'production', idp: real }), /never-upload/); // contract placeholder list is empty
  assert.throws(() => createApp({ env: 'staging' }), /env must be/);
  assert.ok(createApp({ env: 'production', idp: real, catalogs: testCatalogs() }));
});
test('the default environment is production (fail closed): no env, no stub', () => {
  assert.throws(() => createApp({ idp: new StubIdp(), catalogs: testCatalogs() }), /stub/);
});
test('stub_dev consent is refused in production with 403 consent_method_unavailable', async () => {
  const clock = new Clock();
  const real = { isStub: false, verify: (t) => (t === 'tok' ? { sub: 'prod-adult', auth_time: Math.floor(clock.now() / 1000) } : null) };
  const w = world({ env: 'production', clock, idp: real });
  assert.equal((await w.api('POST', '/families', { token: 'tok' })).status, 201);
  const r = await w.api('POST', '/families/me/consent', { token: 'tok', body: { scope: 'base', method: 'stub_dev', policy_version: '2026-12' } });
  assert.equal(r.status, 403); assert.equal(code(r), 'consent_method_unavailable');
});
test('stub identities must use example.invalid emails', () => {
  const idp = new StubIdp();
  assert.throws(() => idp.mint({ sub: 'x', email: 'real@gmail.com' }), /example.invalid/);
});
test('family, consent gate, child creation and validation', async () => {
  const w = world();
  const owner = w.mintParent('owner-1');
  assert.equal((await w.api('GET', '/parents/me', { token: owner })).status, 404);
  assert.equal(code(await w.api('GET', '/families/me/settings', { token: owner })), 'forbidden', 'not in a family yet');
  const f = await w.api('POST', '/families', { token: owner });
  assert.equal(f.status, 201);
  assert.equal(code(await w.api('POST', '/families', { token: owner })), 'already_in_family');
  const me = await w.api('GET', '/parents/me', { token: owner });
  assert.deepEqual([me.body.role, me.body.status, me.body.family_id], ['owner', 'active', f.body.id]);
  const kid = { display_name: 'Test Child', age_band: '13_15', time_zone: 'Europe/Tallinn' };
  let r = await w.api('POST', '/children', { token: owner, body: kid });
  assert.equal(r.status, 403); assert.equal(code(r), 'consent_required');
  // consent body rules
  const base = { scope: 'base', method: 'stub_dev', policy_version: '2026-12' };
  assert.equal((await w.api('POST', '/families/me/consent', { token: owner, body: { ...base, child_id: 'chd_aaaaaaaaaaaaaaaaaaaa' } })).status, 400);
  assert.equal((await w.api('POST', '/families/me/consent', { token: owner, body: { scope: 'per_app_detail', method: 'stub_dev', policy_version: 'x' } })).status, 400);
  assert.equal((await w.api('POST', '/families/me/consent', { token: owner, body: { ...base, method: 'email' } })).status, 400);
  r = await w.api('POST', '/families/me/consent', { token: owner, body: base });
  assert.equal(r.status, 201);
  assert.equal((await w.api('POST', '/families/me/consent', { token: owner, body: base })).status, 400, 'GAP-B1: no second active base consent');
  for (const bad of [{ ...kid, age_band: 'x' }, { ...kid, time_zone: 'Mars/Base' }, { ...kid, low_min: 100, high_min: 100 }, { ...kid, balance_min: 60 }, { display_name: 'x' }]) {
    assert.equal((await w.api('POST', '/children', { token: owner, body: bad })).status, 400, JSON.stringify(bad));
  }
  r = await w.api('POST', '/children', { token: owner, body: kid });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.balance_min, r.body.usage_detail, r.body.low_min, r.body.high_min, r.body.config_version], [0, 'category', 30, 180, 1]);
  const list = (await w.api('GET', '/children', { token: owner })).body.items;
  assert.deepEqual([list[0].zone, list[0].device_count], ['low', 0], 'zone is strict: 0 < 30');
  // family limit: 8 children
  for (let i = 0; i < 7; i++) assert.equal((await w.api('POST', '/children', { token: owner, body: kid })).status, 201);
  assert.equal(code(await w.api('POST', '/children', { token: owner, body: kid })), 'limit_reached');
});
test('settings: ranges, propose_auto needs a cap, omitted fields keep their value', async () => {
  const w = world(); const { owner } = await w.setup();
  const put = (body) => w.api('PUT', '/families/me/settings', { token: owner, body });
  assert.equal((await put({ earn_ratio: 0.3 })).status, 400);
  assert.equal((await put({ earn_ratio: 11 })).status, 400);
  assert.equal((await put({ usage_retention_days: 6 })).status, 400);
  assert.equal((await put({ request_retention_days: 366 })).status, 400);
  assert.equal((await put({ auto_approve_daily_cap_min: 1441 })).status, 400);
  assert.equal((await put({ usage_to_balance: 'propose_auto', auto_approve_daily_cap_min: null })).status, 400);
  assert.equal((await put({ earn_ratio: 2.5, usage_to_balance: 'propose' })).status, 200);
  const r = await put({ usage_retention_days: 45 });
  assert.deepEqual(r.body, { earn_ratio: 2.5, usage_to_balance: 'propose', auto_approve_daily_cap_min: null, usage_retention_days: 45, request_retention_days: 90 });
  const g = await w.api('GET', '/families/me/settings', { token: owner });
  assert.deepEqual(g.body, r.body);
});

// ---------------------------------------------------------------- (2) device pairing
test('pairing: generic failures, normalisation, one rolling code, throttle before the code check, pending device, confirm, config', async () => {
  const w = world(); const { owner, child } = await w.setup();
  const issue = async () => (await w.api('POST', `/children/${child.id}/pairing-codes`, { token: owner })).body;
  const pairBody = (c, extra) => ({ code: c, platform: 'windows', agent_version: '1.0.0', label: 'Test PC', ...extra });
  const c1 = await issue();
  assert.match(c1.code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/);
  const c2 = await issue(); // a new code invalidates the previous one
  let r = await w.api('POST', '/devices/pair', { body: pairBody(c1.code) });
  assert.equal(r.status, 400); assert.equal(code(r), 'pairing_failed');
  // every kind of bad code is the same 400 with the same body shape
  const bodies = [];
  for (const bad of [undefined, 12345, '', 'ZZZZ-ZZZZ', 'short', null, { x: 1 }, 'O0O0-I1I1']) {
    r = await w.api('POST', '/devices/pair', { body: pairBody(bad), ip: '10.9.9.9' });
    assert.equal(r.status, 400, String(bad)); assert.equal(code(r), 'pairing_failed');
    bodies.push(r.body.error.message);
  }
  assert.equal(new Set(bodies).size, 1);
  // valid code in lower case without dash; other fields are checked only after the code
  r = await w.api('POST', '/devices/pair', { body: pairBody(c2.code.toLowerCase().replace('-', ''), { platform: 'ios' }) });
  assert.equal(code(r), 'bad_request');
  r = await w.api('POST', '/devices/pair', { body: pairBody(c2.code.toLowerCase().replace('-', ''), { os_account_hint: 'testchild' }) });
  assert.equal(r.status, 201); assert.equal(r.body.status, 'pending_confirm');
  assert.match(r.body.device_token, /^dvt_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(r.body).sort(), ['device_id', 'device_token', 'status'], 'no config in the pair response');
  const dev = { id: r.body.device_id, token: r.body.device_token };
  assert.equal(code(await w.api('POST', '/devices/pair', { body: pairBody(c2.code) })), 'pairing_failed', 'single use');
  // pending: config, upload and rotate are 403
  for (const [m, p, o] of [['GET', '/devices/me/config', {}], ['POST', '/devices/me/rotate-token', {}], ['POST', '/devices/me/usage-batches', { body: {}, headers: { 'idempotency-key': w.uuid() } }]]) {
    const x = await w.api(m, p, { token: dev.token, ...o });
    assert.equal(x.status, 403, p); assert.equal(code(x), 'device_not_confirmed');
  }
  let list = (await w.api('GET', `/children/${child.id}/devices`, { token: owner })).body.items;
  assert.deepEqual([list[0].status, list[0].os_account_hint, list[0].usage_permission], ['pending_confirm', 'testchild', 'unknown']);
  r = await w.api('POST', `/devices/${dev.id}/confirm`, { token: owner });
  assert.deepEqual([r.status, r.body.status, r.body.os_account_hint], [200, 'active', null]);
  const cfg = await w.api('GET', '/devices/me/config', { token: dev.token });
  assert.equal(cfg.status, 200);
  assert.deepEqual(Object.keys(cfg.body).sort(), ['catalog_version', 'config_version', 'deleted_ranges', 'max_backfill_days', 'never_upload_version', 'next_time_zone', 'next_time_zone_from', 'time_zone', 'upload_interval_sec', 'usage_detail']);
  assert.equal(cfg.body.upload_interval_sec, 3600);
});
test('pairing throttle: 10 failures per hour per IP, the 429 comes before the code check even for a VALID code', async () => {
  const w = world(); const { owner, child } = await w.setup();
  const c = (await w.api('POST', `/children/${child.id}/pairing-codes`, { token: owner })).body.code;
  for (let i = 0; i < 10; i++) assert.equal((await w.api('POST', '/devices/pair', { body: { code: 'ZZZZ-ZZZZ', platform: 'windows', agent_version: '1', label: 'x' }, ip: '10.1.1.1' })).status, 400);
  const r = await w.api('POST', '/devices/pair', { body: { code: c, platform: 'windows', agent_version: '1', label: 'x' }, ip: '10.1.1.1' });
  assert.equal(r.status, 429); assert.equal(code(r), 'rate_limited'); assert.ok(Number(r.headers['retry-after']) > 0);
  // a different IP is not throttled and the code was never consumed
  assert.equal((await w.api('POST', '/devices/pair', { body: { code: c, platform: 'windows', agent_version: '1', label: 'x' }, ip: '10.2.2.2' })).status, 201);
  // an hour later the first IP may try again
  w.clock.advance(HOUR + MIN);
  assert.equal((await w.api('POST', '/devices/pair', { body: { code: 'ZZZZ-ZZZZ', platform: 'windows', agent_version: '1', label: 'x' }, ip: '10.1.1.1' })).status, 400);
});
test('pairing codes expire after 10 minutes; unconfirmed devices die after 24 hours and then get 401 unauthorized', async () => {
  const w = world(); const { owner, child } = await w.setup();
  const c = (await w.api('POST', `/children/${child.id}/pairing-codes`, { token: owner })).body.code;
  w.clock.advance(11 * MIN);
  assert.equal(code(await w.api('POST', '/devices/pair', { body: { code: c, platform: 'windows', agent_version: '1', label: 'x' } })), 'pairing_failed');
  const c2 = (await w.api('POST', `/children/${child.id}/pairing-codes`, { token: owner })).body.code;
  const p = await w.api('POST', '/devices/pair', { body: { code: c2, platform: 'macos', agent_version: '1', label: 'x' } });
  w.clock.advance(25 * HOUR);
  const r = await w.api('GET', '/devices/me/config', { token: p.body.device_token });
  assert.equal(r.status, 401); assert.equal(code(r), 'unauthorized');
  assert.equal((await w.api('GET', `/children/${child.id}/devices`, { token: owner })).body.items.length, 0);
});
test('device limit: 10 per child; 11th code is refused', async () => {
  const w = world(); const { owner, child } = await w.setup();
  for (let i = 0; i < 10; i++) await w.pair(owner, child.id, { ip: `10.3.${i}.1` });
  w.clock.advance(HOUR + MIN); // the 10-codes-per-hour bucket
  assert.equal(code(await w.api('POST', `/children/${child.id}/pairing-codes`, { token: owner })), 'limit_reached');
});

// ---------------------------------------------------------------- (3) upload
const day = (d, items) => ({ day: d, items });
test('upload: idempotency (replay with Idempotent-Replay and CURRENT config, conflict, required, mismatch)', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  const b = w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 47 }])], { seq: 10 });
  let r = await w.upload(dev, b);
  assert.equal(r.status, 200); assert.equal(r.headers['idempotent-replay'], undefined);
  assert.deepEqual([r.body.accepted_days, r.body.rejected_days], [['2026-12-09'], []]);
  await w.api('PATCH', `/children/${child.id}`, { token: owner, body: { low_min: 10 } });
  await w.core.store.lock('x', () => {}); w.T.children.put({ ...w.T.children.get(child.id), config_version: 7 }); // server config moved on
  r = await w.upload(dev, b);
  assert.equal(r.status, 200); assert.equal(r.headers['idempotent-replay'], 'true');
  assert.equal(r.body.config.config_version, 7, 'replay returns the current config');
  assert.deepEqual(r.body.accepted_days, ['2026-12-09']);
  const changed = structuredClone(b); changed.days[0].items[0].minutes = 50;
  assert.equal(code(await w.upload(dev, changed)), 'idempotency_conflict');
  assert.equal(code(await w.api('POST', '/devices/me/usage-batches', { token: dev.token, body: b })), 'idempotency_key_required');
  assert.equal(code(await w.upload(dev, { ...b, batch_id: w.uuid() }, { key: b.batch_id })), 'idempotency_key_mismatch');
  // replays are answered even when the batch would now be stale; keys are forgotten after 8 days
  w.clock.advance(9 * DAY);
  r = await w.upload(dev, b);
  assert.equal(r.headers['idempotent-replay'], undefined, 'forgotten key: processed as new');
});
test('upload: whole-batch 422s and 413', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  const ok = () => w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 1 }])]);
  const cases = {
    zeroDays: { ...ok(), days: [] },
    nineDays: { ...ok(), days: Array.from({ length: 9 }, (_, i) => day(`2026-12-0${i + 1}`, [])) },
    dupDay: { ...ok(), days: [day('2026-12-09', []), day('2026-12-09', [])] },
    manyItems: { ...ok(), days: [day('2026-12-09', Array.from({ length: 151 }, (_, i) => ({ key: `k${i}`, minutes: 0 })))] },
    badSeq: { ...ok(), seq: 0 },
    missing: (() => { const x = ok(); delete x.agent; return x; })(),
    wrongType: { ...ok(), config_version: '12' },
    extra: { ...ok(), surprise: 1 },
    floatMinutes: { ...ok(), days: [day('2026-12-09', [{ key: 'games', minutes: 1.5 }])] },
    badDay: { ...ok(), days: [day('2026-13-45', [])] },
  };
  for (const [name, body] of Object.entries(cases)) {
    const r = await w.upload(dev, body, { key: body.batch_id });
    assert.equal(r.status, 422, name); assert.equal(code(r), 'usage_invalid', name);
  }
  assert.equal((await w.api('POST', '/devices/me/usage-batches', { token: dev.token, raw: '{not json', headers: { 'idempotency-key': w.uuid() } })).status, 422);
  const huge = ok(); huge.days[0].items = [{ key: 'games', minutes: 1, label: 'x'.repeat(600 * 1024) }];
  const r = await w.upload(dev, huge, { key: huge.batch_id });
  assert.equal(r.status, 413); assert.equal(code(r), 'payload_too_large');
});
test('upload: per-day rejections, window, ranges, keys, config_stale, never-upload dropped silently', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  const b = w.batch(cfg, [
    day('2026-12-09', [{ key: 'games', minutes: 47 }, { key: NEVER, minutes: 30 }, { key: 'video', minutes: 22 }]),
    day('2026-12-08', [{ key: 'games', minutes: 900 }, { key: 'video', minutes: 800 }]),
    day('2026-12-07', [{ key: 'minecraft', minutes: 5 }]),
    day('2026-12-06', [{ key: 'games', minutes: 5, label: 'Games' }]),
    day('2026-12-05', [{ key: 'games', minutes: 1441 }]),
    day('2026-12-04', [{ key: 'games', minutes: 3 }]),
    day('2026-12-01', [{ key: 'games', minutes: 5 }]),
    day('2026-12-11', [{ key: 'games', minutes: 5 }]),
  ], { seq: 214 });
  const r = await w.upload(dev, b);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.accepted_days, ['2026-12-09', '2026-12-04']);
  assert.deepEqual(Object.fromEntries(r.body.rejected_days.map((x) => [x.day, x.reason])), {
    '2026-12-08': 'value_out_of_range', '2026-12-07': 'invalid_key', '2026-12-06': 'invalid_key', '2026-12-05': 'value_out_of_range', '2026-12-01': 'out_of_window', '2026-12-11': 'out_of_window' });
  assert.ok(!JSON.stringify(r.body).includes(NEVER), 'the dropped key is not mentioned');
  const stored = w.T.usage.find((u) => u.day === '2026-12-09').map((u) => u.key).sort();
  assert.deepEqual(stored, ['games', 'video']);
  // stale versions of every kind reject the whole batch but answer 200
  for (const patch of [{ config_version: cfg.config_version + 1 }, { config_version: cfg.config_version - 1 }, { catalog_version: '2026-11-01' }, { never_upload_version: '2027-01-01' }, { usage_detail: 'app' }]) {
    const s = { ...w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 50 }])], { seq: 215 }), ...patch };
    const x = await w.upload(dev, s);
    assert.equal(x.status, 200, JSON.stringify(patch));
    assert.deepEqual([x.body.accepted_days, x.body.rejected_days], [[], [{ day: '2026-12-09', reason: 'config_stale' }]]);
  }
  assert.equal(w.T.usage.get(`${dev.id}|2026-12-09|category|games`).minutes, 47, 'a stale batch changed nothing');
});
test('upload: per-row ordering, highest seq wins, zero-fill only for lower source_seq, totals not deltas', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  const send = (seq, items) => w.upload(dev, w.batch(cfg, [day('2026-12-09', items)], { seq }));
  const row = (k) => w.T.usage.get(`${dev.id}|2026-12-09|category|${k}`);
  await send(5, [{ key: 'games', minutes: 10 }, { key: 'video', minutes: 20 }]);
  await send(7, [{ key: 'games', minutes: 15 }]); // video missing: zeroed (5 < 7)
  assert.deepEqual([row('games').minutes, row('video').minutes], [15, 0]);
  await send(6, [{ key: 'games', minutes: 99 }, { key: 'video', minutes: 50 }]); // older seq: games must not be overwritten, video (source_seq 7) neither
  assert.deepEqual([row('games').minutes, row('video').minutes], [15, 0], 'older data never overwrites newer');
  await send(8, [{ key: 'games', minutes: 16 }, { key: 'video', minutes: 4 }]);
  assert.deepEqual([row('games').minutes, row('video').minutes], [16, 4]);
  assert.equal(w.T.devices.get(dev.id).last_seq, 8);
  await send(3, [{ key: 'games', minutes: 1 }]); // seq <= last_seq is still processed under the row rule
  assert.equal(row('games').minutes, 16); assert.equal(w.T.devices.get(dev.id).last_seq, 8);
  const sum = (await w.api('GET', `/children/${child.id}/usage`, { token: owner, query: { from: '2026-12-09', to: '2026-12-09' } })).body;
  assert.equal(sum.total_minutes, 20);
});
test('upload: DST spring-forward day has 1380 minutes', async () => {
  const w = world({ clock: new Clock('2026-03-29T12:00:00Z') }); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  const r = await w.upload(dev, w.batch(cfg, [day('2026-03-29', [{ key: 'games', minutes: 1400 }]), day('2026-03-28', [{ key: 'games', minutes: 1400 }])]));
  assert.deepEqual(r.body.rejected_days, [{ day: '2026-03-29', reason: 'value_out_of_range' }]);
  assert.deepEqual(r.body.accepted_days, ['2026-03-28']);
});
test('upload: app mode needs per-app consent + RA, accepts catalogued keys and _other, labels, reverts to category totals', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const patch = (body) => w.api('PATCH', `/children/${child.id}`, { token: owner, body });
  assert.equal(code(await patch({ usage_detail: 'app' })), 'consent_required');
  assert.equal((await w.api('POST', '/families/me/consent', { token: owner, body: { scope: 'per_app_detail', method: 'stub_dev', policy_version: '2026-12', child_id: child.id } })).status, 201);
  w.idp.setAuthTime(owner, Math.floor(w.clock.now() / 1000) - 301);
  assert.equal(code(await patch({ usage_detail: 'app' })), 'reauth_required');
  w.idp.setAuthTime(owner, Math.floor(w.clock.now() / 1000));
  const r = await patch({ usage_detail: 'app' });
  assert.deepEqual([r.status, r.body.usage_detail, r.body.config_version], [200, 'app', 2]);
  const cfg = await w.config(dev);
  assert.equal(cfg.usage_detail, 'app');
  const items = [{ key: 'com.example.testgame', label: 'Test Game', minutes: 47 }, { key: 'com.example.testvideo', label: 'Test Video', minutes: 22 }, { key: '_other', minutes: 9 }, { key: NEVER, minutes: 9, label: 'Helpline' }];
  let u = await w.upload(dev, w.batch(cfg, [day('2026-12-09', items)], { seq: 1 }));
  assert.deepEqual(u.body.accepted_days, ['2026-12-09']);
  u = await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: '_other', minutes: 9, label: 'x' }]), day('2026-12-08', [{ key: 'com.unlisted.app', minutes: 3 }]), day('2026-12-07', [{ key: 'a/b', minutes: 1 }])], { seq: 2 }));
  assert.deepEqual(u.body.rejected_days.map((x) => x.reason), ['invalid_key', 'invalid_key', 'invalid_key']);
  assert.equal(w.T.app_labels.count(() => true), 2);
  const read = (await w.api('GET', `/children/${child.id}/usage`, { token: owner, query: { from: '2026-12-09', to: '2026-12-09' } })).body;
  assert.deepEqual(read.days[0].items, [{ key: 'com.example.testgame', label: 'Test Game', minutes: 47 }, { key: 'com.example.testvideo', label: 'Test Video', minutes: 22 }, { key: '_other', minutes: 9 }]);
  // withdrawing per-app consent reverts: totals per category, app rows and labels gone, config bumped
  assert.equal((await w.api('DELETE', `/children/${child.id}/consent/per-app`, { token: owner })).status, 204);
  const c = (await w.api('GET', `/children/${child.id}`, { token: owner })).body;
  assert.deepEqual([c.usage_detail, c.config_version], ['category', 3]);
  assert.equal(w.T.app_labels.count(() => true), 0);
  const read2 = (await w.api('GET', `/children/${child.id}/usage`, { token: owner, query: { from: '2026-12-09', to: '2026-12-09' } })).body;
  assert.deepEqual(Object.fromEntries(read2.days[0].items.map((i) => [i.key, i.minutes])), { games: 47, video: 22, other: 9 });
});
test('usage reads: group=day / device / key, ranges, stale devices, every read audited', async () => {
  const w = world(); const { owner, child } = await w.setup(); const d1 = await w.pair(owner, child.id); const d2 = await w.pair(owner, child.id, { platform: 'macos', label: 'Mac', ip: '10.4.4.4' });
  const cfg = await w.config(d1);
  await w.upload(d1, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 30 }]), day('2026-12-08', [{ key: 'video', minutes: 10 }])]));
  await w.upload(d2, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 20 }])]));
  const get = (query) => w.api('GET', `/children/${child.id}/usage`, { token: owner, query });
  let r = await get({ group: 'day' });
  assert.deepEqual(r.body.days, [{ day: '2026-12-08', total_minutes: 10 }, { day: '2026-12-09', total_minutes: 50 }]); assert.equal(r.body.total_minutes, 60);
  r = await get({ group: 'device' });
  assert.deepEqual(r.body.by_device.map((d) => [d.label, d.total_minutes]), [['Test PC', 40], ['Mac', 20]]); assert.equal(r.body.days, undefined);
  r = await get({}); assert.deepEqual(r.body.days[1].items, [{ key: 'games', minutes: 50 }]);
  assert.deepEqual(r.body.devices.map((d) => d.stale), [false, false]);
  w.clock.advance(27 * HOUR);
  assert.deepEqual((await get({})).body.devices.map((d) => d.stale), [true, true]);
  for (const q of [{ from: '2026-12-09', to: '2026-12-01' }, { from: '2026-01-01', to: '2026-12-09' }, { from: 'x' }, { group: 'zzz' }]) assert.equal(code(await get(q)), 'bad_request', JSON.stringify(q));
  const audit = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { action: 'usage.read' } })).body.items;
  assert.equal(audit.length, 4);
});

// ---------------------------------------------------------------- (4) usage -> auto request
test('auto request (propose): one rolling pending request per child per day, minutes track tracked(D), version bumps, withdrawn at 0', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } }); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  const pend = async () => (await w.api('GET', '/families/me/requests', { token: owner })).body.items;
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 47 }, { key: 'video', minutes: 22 }])], { seq: 1 }));
  let [r] = await pend();
  assert.deepEqual([r.minutes, r.version, r.status, r.source, r.usage_day, r.late, r.type], [69, 1, 'pending', 'auto_usage', '2026-12-09', false, 'spend']);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 50 }, { key: 'video', minutes: 22 }])], { seq: 2 }));
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 50 }, { key: 'video', minutes: 22 }])], { seq: 3 })); // no change: no bump
  const all = await pend();
  assert.equal(all.length, 1); assert.deepEqual([all[0].minutes, all[0].version], [72, 2]);
  // the child sees no categories (ChildRequest has exactly these keys)
  const ct = await w.childToken(owner, child.id);
  const mine = (await w.api('GET', '/children/me/requests', { token: ct })).body.items;
  assert.deepEqual(Object.keys(mine[0]).sort(), ['created_at', 'decided_at', 'id', 'minutes', 'note', 'source', 'status', 'type', 'usage_day', 'version']);
  // delete the day's usage: tracked 0, the pending request is withdrawn and keeps minutes 0 (M4); the child list hides it
  assert.equal((await w.api('DELETE', `/children/${child.id}/usage`, { token: owner, query: { from: '2026-12-09', to: '2026-12-09' } })).status, 204);
  [r] = await pend();
  assert.deepEqual([r.status, r.minutes, r.decision_source, r.version], ['withdrawn', 0, 'system', 3]);
  assert.equal((await w.api('GET', '/children/me/requests', { token: ct })).body.items.length, 0);
});
test('auto request: decided minutes are subtracted, later usage creates a new pending request for the difference, mode off withdraws', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } }); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  const items = (g) => [day('2026-12-09', [{ key: 'games', minutes: g }])];
  await w.upload(dev, w.batch(cfg, items(40), { seq: 1 }));
  await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: 100 }, headers: { 'idempotency-key': w.uuid() } });
  let [r] = (await w.api('GET', '/families/me/requests', { token: owner })).body.items;
  assert.equal((await w.api('POST', `/requests/${r.id}/approve`, { token: owner, body: { expected_version: r.version } })).body.balance_min, 60);
  await w.upload(dev, w.batch(cfg, items(55), { seq: 2 }));
  const list = (await w.api('GET', '/families/me/requests', { token: owner })).body.items;
  assert.deepEqual(list.map((x) => [x.status, x.minutes]), [['pending', 15], ['approved', 40]]);
  await w.upload(dev, w.batch(cfg, items(30), { seq: 3 })); // usage dropped below what was decided: nothing is refunded
  assert.equal((await w.api('GET', '/families/me/requests', { token: owner, query: { status: 'pending' } })).body.items.length, 0, 'x = max(0, 30 - 40) = 0: the pending request is withdrawn');
  assert.equal((await w.api('GET', '/families/me/requests', { token: owner, query: { status: 'withdrawn' } })).body.items.length, 1);
  await w.upload(dev, w.batch(cfg, items(70), { seq: 4 }));
  assert.equal((await w.api('PUT', '/families/me/settings', { token: owner, body: { usage_to_balance: 'off' } })).status, 200);
  const after = (await w.api('GET', '/families/me/requests', { token: owner })).body.items;
  assert.ok(after.every((x) => x.status !== 'pending'));
  await w.upload(dev, w.batch(cfg, items(80), { seq: 5 }));
  assert.ok((await w.api('GET', '/families/me/requests', { token: owner })).body.items.every((x) => x.status !== 'pending'), 'off: no new auto requests');
});
test('auto request: only days from the switch onward get one (off -> propose starts at today_local)', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  await w.api('PUT', '/families/me/settings', { token: owner, body: { usage_to_balance: 'propose' } });
  await w.upload(dev, w.batch(cfg, [day('2026-12-08', [{ key: 'games', minutes: 20 }]), day('2026-12-09', [{ key: 'games', minutes: 10 }])]));
  const items = (await w.api('GET', '/families/me/requests', { token: owner })).body.items;
  assert.deepEqual(items.map((x) => x.usage_day), ['2026-12-09']);
});
test('propose_auto: auto-approves finalised days within cap and balance; late and over-cap stay pending; propose -> propose_auto marks pending late', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } }); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: 100 }, headers: { 'idempotency-key': w.uuid() } });
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 40 }])], { seq: 1 }));
  let r = await w.api('PUT', '/families/me/settings', { token: owner, body: { usage_to_balance: 'propose_auto', auto_approve_daily_cap_min: 30 } });
  assert.equal(r.status, 200);
  let [req] = (await w.api('GET', '/families/me/requests', { token: owner })).body.items;
  assert.deepEqual([req.late, req.version], [true, 2], 'predates the rule: needs a parent');
  // a fresh day (2026-12-10) is evaluated after finalisation: 40 min > cap 30 stays pending; 25 min is approved
  w.clock.set('2026-12-10T18:00:00Z');
  const cfg2 = await w.config(dev);
  await w.upload(dev, w.batch(cfg2, [day('2026-12-10', [{ key: 'games', minutes: 25 }])], { seq: 2 }));
  w.clock.set('2026-12-11T00:00:00Z'); // 2026-12-10 ends 22:00Z (Tallinn UTC+2); +2 h = 00:00Z
  await w.app.jobs.finalise();
  const items = (await w.api('GET', '/families/me/requests', { token: owner })).body.items;
  const d10 = items.find((x) => x.usage_day === '2026-12-10');
  assert.deepEqual([d10.status, d10.decision_source], ['approved', 'auto_rule']);
  assert.equal(items.find((x) => x.usage_day === '2026-12-09').status, 'pending');
  assert.equal((await w.api('GET', `/children/${child.id}`, { token: owner })).body.balance_min, 75);
  const audit = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { action: 'request.auto_approve' } })).body.items;
  assert.deepEqual(audit.map((a) => a.actor), [{ type: 'system' }]);
});
test('propose_auto: never approves beyond the balance', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose_auto', auto_approve_daily_cap_min: 100 } }); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 40 }])]));
  w.clock.set('2026-12-10T01:00:00Z');
  await w.app.jobs.finalise();
  const [r] = (await w.api('GET', '/families/me/requests', { token: owner })).body.items;
  assert.equal(r.status, 'pending'); // balance 0
  assert.equal((await w.api('GET', `/children/${child.id}`, { token: owner })).body.balance_min, 0);
});

// ---------------------------------------------------------------- (5) requests, approvals, adjustments
test('child requests: earn rounding (half up), too small, spend vs balance, idempotency, parent approve/deny/adjust', async () => {
  const w = world(); const { owner, child } = await w.setup(); const ct = await w.childToken(owner, child.id);
  await w.api('PUT', '/families/me/settings', { token: owner, body: { earn_ratio: 0.25 } });
  const mk = (body, key = w.uuid()) => w.api('POST', '/children/me/requests', { token: ct, body, headers: { 'idempotency-key': key } });
  assert.equal(code(await w.api('POST', '/children/me/requests', { token: ct, body: { type: 'earn', exercise_min: 10 } })), 'idempotency_key_required');
  assert.equal(code(await mk({ type: 'earn', exercise_min: 1 })), 'request_too_small');
  let r = await mk({ type: 'earn', exercise_min: 10, note: 'Soccer' }); // 2.5 -> 3
  assert.equal(r.status, 201); assert.equal(r.body.minutes, 3);
  assert.deepEqual(Object.keys(r.body).sort(), ['created_at', 'decided_at', 'id', 'minutes', 'note', 'source', 'status', 'type', 'usage_day', 'version']);
  const key = w.uuid();
  const a = await mk({ type: 'earn', exercise_min: 40 }, key); // 10
  const b = await mk({ type: 'earn', exercise_min: 40 }, key);
  assert.equal(b.headers['idempotent-replay'], 'true'); assert.deepEqual(b.body, a.body);
  assert.equal(code(await mk({ type: 'earn', exercise_min: 41 }, key)), 'idempotency_conflict');
  for (const bad of [{ type: 'earn', exercise_min: 0 }, { type: 'earn', exercise_min: 601 }, { type: 'earn' }, { type: 'spend', minutes: 0 }, { type: 'spend', minutes: 1441 }, { type: 'spend', minutes: 5, exercise_min: 3 }, { type: 'steal', minutes: 5 }, { type: 'earn', exercise_min: 5, note: 'x'.repeat(201) }]) {
    assert.equal((await mk(bad)).status, 400, JSON.stringify(bad));
  }
  let s = await mk({ type: 'spend', minutes: 5 });
  assert.equal(s.status, 409); assert.equal(code(s), 'insufficient_balance'); assert.equal(s.body.error.balance_min, 0);
  const q = (await w.api('GET', '/families/me/requests', { token: owner, query: { status: 'pending' } })).body.items;
  assert.equal(q.length, 2);
  const earn = q.find((x) => x.minutes === 10);
  assert.equal(earn.exercise_min, 40);
  // stale version, then approve, then it cannot be decided again
  assert.equal(code(await w.api('POST', `/requests/${earn.id}/approve`, { token: owner, body: { expected_version: 9 } })), 'request_changed');
  r = await w.api('POST', `/requests/${earn.id}/approve`, { token: owner, body: { expected_version: 1 } });
  assert.deepEqual([r.status, r.body.status, r.body.version, r.body.balance_min], [200, 'approved', 2, 10]);
  assert.equal(code(await w.api('POST', `/requests/${earn.id}/approve`, { token: owner, body: { expected_version: 2 } })), 'request_changed');
  assert.equal((await w.api('GET', '/children/me', { token: ct })).body.balance_min, 10);
  s = await mk({ type: 'spend', minutes: 8 });
  const sr = (await w.api('GET', '/families/me/requests', { token: owner, query: { status: 'pending' } })).body.items.find((x) => x.type === 'spend');
  r = await w.api('POST', `/requests/${sr.id}/deny`, { token: owner, body: { expected_version: 1 } });
  assert.deepEqual(r.body, { id: sr.id, status: 'denied', version: 2 });
  assert.equal((await w.api('GET', '/children/me', { token: ct })).body.balance_min, 10, 'deny does not move the balance');
  // 409 insufficient on approve: spend 8 pending, balance cut to 5 by adjustment
  const s2 = await mk({ type: 'spend', minutes: 8 });
  await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: -5 }, headers: { 'idempotency-key': w.uuid() } });
  const ap = await w.api('POST', `/requests/${s2.body.id}/approve`, { token: owner, body: { expected_version: 1 } });
  assert.equal(ap.status, 409); assert.equal(ap.body.error.code, 'insufficient_balance'); assert.equal(ap.body.error.balance_min, 5);
  // adjustments clamp at 0 and replay
  const k = w.uuid();
  const a1 = await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: -30, note: 'x' }, headers: { 'idempotency-key': k } });
  assert.deepEqual([a1.status, a1.body.applied_delta_min, a1.body.balance_min, a1.body.delta_min], [201, -5, 0, -30]);
  const a2 = await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: -30, note: 'x' }, headers: { 'idempotency-key': k } });
  assert.equal(a2.headers['idempotent-replay'], 'true'); assert.deepEqual(a2.body, a1.body);
  assert.equal(code(await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: -31 }, headers: { 'idempotency-key': k } })), 'idempotency_conflict');
  assert.equal((await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: 0 }, headers: { 'idempotency-key': w.uuid() } })).status, 400);
  assert.equal(code(await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: 5 } })), 'idempotency_key_required');
});
test('child request rate limit: 30 per hour per child', async () => {
  const w = world(); const { owner, child } = await w.setup(); const ct = await w.childToken(owner, child.id);
  let last;
  for (let i = 0; i < 31; i++) last = await w.api('POST', '/children/me/requests', { token: ct, body: { type: 'earn', exercise_min: 10 }, headers: { 'idempotency-key': w.uuid() } });
  assert.equal(last.status, 429);
});

// ---------------------------------------------------------------- (6) rotation, revoke, 401
test('token rotation: same token on retry, old works until the new one is used, then 401 unauthorized; pending token dies on revoke', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const rot = () => w.api('POST', '/devices/me/rotate-token', { token: dev.token });
  const a = await rot(); const b = await rot();
  assert.equal(a.status, 200); assert.deepEqual(a.body, b.body);
  assert.match(a.body.device_token, /^dvt_[A-Za-z0-9_-]{43}$/);
  assert.equal((await w.api('GET', '/devices/me/config', { token: dev.token })).status, 200, 'old token still works');
  assert.equal((await w.api('GET', '/devices/me/config', { token: a.body.device_token })).status, 200);
  const old = await w.api('GET', '/devices/me/config', { token: dev.token });
  assert.equal(old.status, 401); assert.equal(code(old), 'unauthorized');
  // rotate again, then revoke before the new token is used: both die
  const r2 = await w.api('POST', '/devices/me/rotate-token', { token: a.body.device_token });
  assert.equal((await w.api('DELETE', `/devices/${dev.id}`, { token: owner })).status, 204);
  for (const t of [a.body.device_token, r2.body.device_token]) { const x = await w.api('GET', '/devices/me/config', { token: t }); assert.equal(x.status, 401, 'revoked'); assert.equal(code(x), 'device_revoked'); }
  // rotation limit: 10 per day
  const dev2 = await w.pair(owner, child.id, { ip: '10.7.7.7' });
  let last; for (let i = 0; i < 11; i++) last = await w.api('POST', '/devices/me/rotate-token', { token: dev2.token });
  assert.equal(last.status, 429);
});
test('revoke with delete_usage: rows deleted, auto request recomputed, no usage_deletion record, no config bump, usage.delete audited; without it usage stays', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } });
  const d1 = await w.pair(owner, child.id); const d2 = await w.pair(owner, child.id, { platform: 'macos', ip: '10.5.5.5' });
  const cfg = await w.config(d1);
  await w.upload(d1, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 30 }])]));
  await w.upload(d2, w.batch(cfg, [day('2026-12-09', [{ key: 'video', minutes: 20 }])]));
  assert.equal((await w.api('GET', '/families/me/requests', { token: owner })).body.items[0].minutes, 50);
  assert.equal(code(await w.api('DELETE', `/devices/${d1.id}`, { token: owner, query: { delete_usage: 'maybe' } })), 'bad_request');
  assert.equal((await w.api('DELETE', `/devices/${d1.id}`, { token: owner, query: { delete_usage: 'true' } })).status, 204);
  const r = (await w.api('GET', '/families/me/requests', { token: owner })).body.items[0];
  assert.deepEqual([r.minutes, r.status, r.version], [20, 'pending', 3], 'shrank');
  assert.equal(w.T.usage_deletions.count(() => true), 0);
  assert.equal((await w.api('GET', `/children/${child.id}`, { token: owner })).body.config_version, 1);
  const a = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { action: 'usage.delete' } })).body.items;
  assert.deepEqual(a[0].target_ids, { child_id: child.id, device_id: d1.id });
  assert.equal((await w.api('DELETE', `/devices/${d2.id}`, { token: owner })).status, 204);
  assert.equal(w.T.usage.count((u) => u.device_id === d2.id), 1, 'delete_usage defaults to false');
});
test('delete usage (all): usage_deletion from earliest stored day to max(latest, today), config bump, deleted rejection, stale batches', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 47 }]), day('2026-12-03', [{ key: 'video', minutes: 5 }])]));
  assert.equal((await w.api('DELETE', `/children/${child.id}/usage`, { token: owner, query: { from: '2026-12-01' } })).status, 400);
  assert.equal((await w.api('DELETE', `/children/${child.id}/usage`, { token: owner, query: { from: '2026-12-05', to: '2026-12-01' } })).status, 400);
  w.clock.set('2026-12-10T12:00:00Z'); w.fresh(owner);
  assert.equal((await w.api('DELETE', `/children/${child.id}/usage`, { token: owner })).status, 204);
  const c2 = await w.config(dev);
  assert.equal(c2.config_version, cfg.config_version + 1);
  assert.deepEqual(c2.deleted_ranges, [{ from: '2026-12-03', to: '2026-12-10', deleted_at: '2026-12-10T12:00:00Z' }]);
  assert.equal(w.T.usage.count(() => true), 0);
  const stale = await w.upload(dev, w.batch(cfg, [day('2026-12-10', [{ key: 'video', minutes: 12 }])], { seq: 2 }));
  assert.deepEqual(stale.body.rejected_days, [{ day: '2026-12-10', reason: 'config_stale' }]);
  const r = await w.upload(dev, w.batch(c2, [day('2026-12-09', [{ key: 'games', minutes: 47 }]), day('2026-12-10', [{ key: 'video', minutes: 10 }])], { seq: 3 }));
  assert.deepEqual([r.body.accepted_days, r.body.rejected_days], [['2026-12-10'], [{ day: '2026-12-09', reason: 'deleted' }]]);
  // records expire when to_day < today_local - 8
  w.clock.set('2026-12-19T12:00:00Z');
  assert.deepEqual((await w.config(dev)).deleted_ranges, []);
});
test('401 codes for every principal', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id); const ct = await w.childToken(owner, child.id);
  assert.equal(code(await w.api('GET', '/children', {})), 'unauthorized');
  assert.equal(code(await w.api('GET', '/children', { token: 'garbage' })), 'unauthorized');
  assert.equal(code(await w.api('GET', '/devices/me/config', { token: 'dvt_nope' })), 'unauthorized');
  assert.equal(code(await w.api('GET', '/children/me', { token: 'cst_nope' })), 'unauthorized');
  const sessions = (await w.api('GET', `/children/${child.id}/sessions`, { token: owner })).body.items;
  assert.equal((await w.api('DELETE', `/child-sessions/${sessions[0].id}`, { token: owner })).status, 204);
  assert.equal(code(await w.api('GET', '/children/me', { token: ct })), 'session_ended');
  const ct2 = await w.childToken(owner, child.id);
  assert.equal((await w.api('GET', '/children/me', { token: ct2 })).status, 200);
  w.clock.advance(91 * DAY);
  assert.equal(code(await w.api('GET', '/children/me', { token: ct2 })), 'session_ended', '90 days without use');
});
