import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeUploader } from '../src/fake-uploader.js';
import { Clock, HOUR } from '../testkit/helpers.js';

const UUID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
async function setup(o = {}) {
  const clock = new Clock();
  const fake = new FakeUploader(clock, { config: { config_version: 12 }, ...o });
  fake.issueCode('K7QM-3XRP');
  const p = await fake.pair({ code: 'k7qm 3xrp', platform: 'android', agent_version: '1.0.0', label: 'Test Phone' });
  fake.confirm(p.body.device_id);
  return { clock, fake, id: p.body.device_id, token: p.body.device_token };
}
const batch = (n, seq, days, over = {}) => ({
  batch_id: UUID(n), seq, sent_at: '2026-12-09T17:00:04Z', config_version: 12, usage_detail: 'category', catalog_version: '2026-12-01', never_upload_version: '2026-12-01',
  agent: { version: '1.0.0', usage_permission: 'granted' }, days, ...over,
});
const day = (d, ...items) => ({ day: d, items: items.map(([key, minutes]) => ({ key, minutes })) });

test('pairing: code is normalised, single use; throttling is checked before the code', async () => {
  const clock = new Clock();
  const fake = new FakeUploader(clock, { limits: { pairFailuresPerHour: 2 } });
  fake.issueCode('K7QM-3XRP');
  const bad = { code: 'ZZZZ-ZZZZ', platform: 'windows', agent_version: '1.0.0', label: 'PC' };
  assert.equal((await fake.pair(bad)).status, 400);
  assert.equal((await fake.pair({ ...bad, code: 12345 })).body.error.code, 'pairing_failed');
  const throttled = await fake.pair({ ...bad, code: 'K7QM-3XRP' }); // the right code, but throttled first
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers['Retry-After'], '3600');
  clock.advance(HOUR + 1);
  fake.issueCode('K7QM-3XRP'); // the first one has expired (10 minutes)
  assert.equal((await fake.pair({ ...bad, code: 'k7qm3xrp' })).status, 201);
  assert.equal((await fake.pair({ ...bad, code: 'k7qm3xrp' })).status, 400, 'used code');
});

test('pending devices: 403 on config, upload and rotate; 24 h later the token is unknown (401 unauthorized)', async () => {
  const clock = new Clock();
  const fake = new FakeUploader(clock);
  fake.issueCode();
  const p = await fake.pair({ code: 'K7QM3XRP', platform: 'android', agent_version: '1', label: 'x' });
  const t = p.body.device_token;
  for (const r of [await fake.getConfig(t), await fake.upload(t, UUID(1), batch(1, 1, [day('2026-12-09', ['games', 1])])), await fake.rotateToken(t)]) {
    assert.equal(r.status, 403); assert.equal(r.body.error.code, 'device_not_confirmed');
  }
  clock.advance(25 * HOUR);
  assert.equal((await fake.getConfig(t)).body.error.code, 'unauthorized');
});

test('idempotent replay: same key and body returns the stored result with the CURRENT config; different body is 409', async () => {
  const { fake, token, id } = await setup();
  const b = batch(1, 5, [day('2026-12-09', ['games', 47])]);
  const first = await fake.upload(token, b.batch_id, b);
  assert.equal(first.status, 200); assert.equal(first.headers['Idempotent-Replay'], undefined);
  fake.setConfig({ time_zone: 'Europe/Tallinn' }); // config_version 13
  const replay = await fake.upload(token, b.batch_id, b);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['Idempotent-Replay'], 'true');
  assert.deepEqual(replay.body.accepted_days, first.body.accepted_days);
  assert.equal(replay.body.config.config_version, 13);
  const changed = await fake.upload(token, b.batch_id, batch(1, 5, [day('2026-12-09', ['games', 50])]));
  assert.equal(changed.status, 409); assert.equal(changed.body.error.code, 'idempotency_conflict');
  assert.deepEqual(fake.usageTotals(id), { '2026-12-09': { games: 47 } }, 'the replay applied nothing twice');
});

test('idempotency key rules and whole-body validation (422/413)', async () => {
  const { fake, token } = await setup();
  const b = batch(1, 1, [day('2026-12-09', ['games', 1])]);
  assert.equal((await fake.upload(token, undefined, b)).body.error.code, 'idempotency_key_required');
  assert.equal((await fake.upload(token, UUID(2), b)).body.error.code, 'idempotency_key_mismatch');
  assert.equal((await fake.upload(token, UUID(1), batch(1, 1, []))).status, 422);
  assert.equal((await fake.upload(token, UUID(1), batch(1, 1, [day('2026-12-09', ['games', 1]), day('2026-12-09', ['video', 1])]))).status, 422, 'duplicate day');
  assert.equal((await fake.upload(token, UUID(1), batch(1, 0, [day('2026-12-09', ['games', 1])]))).status, 422, 'seq >= 1');
  const nine = Array.from({ length: 9 }, (_, i) => day(`2026-12-0${i + 1}`, ['games', 1]));
  assert.equal((await fake.upload(token, UUID(1), batch(1, 1, nine))).status, 422, 'more than 8 days');
  const huge = { ...b, days: [{ day: '2026-12-09', items: [{ key: 'x'.repeat(600000), minutes: 1 }] }] };
  assert.equal((await fake.upload(token, UUID(1), huge)).status, 413);
});

test('per-day rejections: out_of_window, value_out_of_range, invalid_key, deleted; other days are still applied', async () => {
  const { clock, fake, token, id } = await setup();
  const b = batch(1, 1, [
    day('2026-12-09', ['games', 47]),
    day('2026-12-08', ['games', 900], ['video', 800]),
    day('2026-12-07', ['minecraft', 5]),
    day('2026-12-01', ['games', 5]),
    day('2026-12-06', ['games', 1441]),
    day('2026-12-05', ['games', 4]),
  ]);
  b.days[5].items[0].label = 'no labels in category mode';
  b.days.length = 6;
  const r = await fake.upload(token, b.batch_id, b);
  assert.deepEqual(r.body.accepted_days, ['2026-12-09']);
  assert.deepEqual(Object.fromEntries(r.body.rejected_days.map((x) => [x.day, x.reason])), {
    '2026-12-08': 'value_out_of_range', '2026-12-07': 'invalid_key', '2026-12-01': 'out_of_window', '2026-12-06': 'value_out_of_range', '2026-12-05': 'invalid_key',
  });
  // deletion: past day inside the range is `deleted`, the day containing deleted_at is accepted
  clock.set('2026-12-10T10:00:00Z');
  fake.deleteUsage(); // no range: earliest stored day to max(latest, today_local)
  const cfg = fake.config();
  assert.deepEqual(cfg.deleted_ranges.map(({ from, to }) => ({ from, to })), [{ from: '2026-12-09', to: '2026-12-10' }]);
  assert.deepEqual(fake.usageTotals(id), {});
  const b2 = { ...batch(2, 2, [day('2026-12-09', ['games', 47]), day('2026-12-10', ['video', 10])]), config_version: cfg.config_version };
  const r2 = await fake.upload(token, b2.batch_id, b2);
  assert.deepEqual(r2.body.accepted_days, ['2026-12-10']);
  assert.deepEqual(r2.body.rejected_days, [{ day: '2026-12-09', reason: 'deleted' }]);
});

test('config_stale rejects every day when any version differs (older or newer)', async () => {
  const { fake, token } = await setup();
  for (const over of [{ config_version: 11 }, { config_version: 13 }, { catalog_version: 'x' }, { never_upload_version: 'x' }]) {
    const b = batch(1, 1, [day('2026-12-09', ['games', 1])], over);
    const r = await fake.upload(token, b.batch_id, b);
    assert.deepEqual(r.body.rejected_days, [{ day: '2026-12-09', reason: 'config_stale' }]);
    assert.deepEqual(r.body.accepted_days, []);
    assert.equal(r.body.config.config_version, 12);
    fake.idem.clear();
  }
});

test('ordering: highest seq wins per row; totals are never summed; zero-fill only for lower source_seq', async () => {
  const { fake, token, id } = await setup();
  const send = async (n, seq, items) => { const b = batch(n, seq, [{ day: '2026-12-09', items }]); return fake.upload(token, b.batch_id, b); };
  await send(1, 10, [{ key: 'games', minutes: 40 }, { key: 'video', minutes: 5 }]);
  await send(2, 11, [{ key: 'games', minutes: 50 }]); // video missing: zeroed (its source_seq 10 < 11)
  assert.deepEqual(fake.usageTotals(id)['2026-12-09'], { games: 50, video: 0 });
  await send(3, 9, [{ key: 'games', minutes: 99 }, { key: 'video', minutes: 99 }]); // old seq cannot overwrite newer rows
  assert.deepEqual(fake.usageTotals(id)['2026-12-09'], { games: 50, video: 0 });
});

test('upload and config rate limits return 429 with Retry-After', async () => {
  const { fake, token } = await setup({ limits: { uploadPerHour: 2, configPerHour: 1 } });
  assert.equal((await fake.getConfig(token)).status, 200);
  const r = await fake.getConfig(token);
  assert.equal(r.status, 429); assert.match(r.headers['Retry-After'], /^\d+$/);
  const mk = (n) => batch(n, n, [day('2026-12-09', ['games', n])]);
  assert.equal((await fake.upload(token, UUID(1), mk(1))).status, 200);
  assert.equal((await fake.upload(token, UUID(2), mk(2))).status, 200);
  assert.equal((await fake.upload(token, UUID(3), mk(3))).status, 429);
});

test('token rotation: retry returns the same token; old token works until the new one is used; then 401 unauthorized', async () => {
  const { fake, token } = await setup();
  const a = await fake.rotateToken(token);
  const b = await fake.rotateToken(token);
  assert.equal(a.status, 200);
  assert.deepEqual(b.body, a.body, 'same body on retry');
  assert.equal((await fake.getConfig(token)).status, 200, 'grace: old token still works');
  assert.equal((await fake.getConfig(a.body.device_token)).status, 200, 'first use of the new token');
  const old = await fake.getConfig(token);
  assert.equal(old.status, 401); assert.equal(old.body.error.code, 'unauthorized');
});

test('revoke: both tokens answer 401 device_revoked; rotation limit is 10 per day', async () => {
  const { fake, token, id } = await setup();
  const a = await fake.rotateToken(token);
  fake.revoke(id);
  for (const t of [token, a.body.device_token]) assert.equal((await fake.getConfig(t)).body.error.code, 'device_revoked');
  const s2 = await setup({ limits: { rotatePerDay: 2 } });
  let t = s2.token;
  for (let i = 0; i < 2; i++) { const r = await s2.fake.rotateToken(t); await s2.fake.getConfig(r.body.device_token); t = r.body.device_token; }
  assert.equal((await s2.fake.rotateToken(t)).status, 429);
});

test('failNext injects 429/5xx once, in order', async () => {
  const { fake, token } = await setup();
  fake.failNext({ status: 503, headers: {}, body: { error: { code: 'unavailable', message: 'x', request_id: 'r' } } });
  assert.equal((await fake.getConfig(token)).status, 503);
  assert.equal((await fake.getConfig(token)).status, 200);
});
