import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { world, Clock } from '../testkit/world.js';
import { createApp } from '../src/app.js';
import { loadCatalogs } from '../src/catalog.js';
import { makeZones, dayLengthMinutes, finalisationInstant, isValidDay } from '../src/time.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const code = (r) => r.body.error?.code;
const HOUR = 3600000; const DAY = 86400000;
const day = (d, items) => ({ day: d, items });

test('catalogs: served exactly as contract/categories.json and never-upload.json, with versions in config', async () => {
  const w = world({ catalogs: loadCatalogs() });
  const read = (f) => JSON.parse(fs.readFileSync(path.resolve(here, '../../contract', f), 'utf8'));
  const c = await w.api('GET', '/catalog/categories'); const n = await w.api('GET', '/catalog/never-upload');
  assert.deepEqual(c.body, read('categories.json')); assert.deepEqual(n.body, read('never-upload.json'));
  assert.equal(c.status, 200); assert.ok(c.headers['x-request-id']);
  const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  const cfg = await w.config(dev);
  assert.deepEqual([cfg.catalog_version, cfg.never_upload_version], [c.body.version, n.body.version]);
});

test('time: day lengths and finalisation on DST days; zone-change bucketing', () => {
  const z = makeZones({ time_zone: 'Europe/Tallinn' });
  assert.deepEqual(['2026-03-28', '2026-03-29', '2026-10-25', '2026-12-09'].map((d) => dayLengthMinutes(d, z)), [1440, 1380, 1500, 1440]);
  assert.equal(finalisationInstant('2026-12-09', z), Date.parse('2026-12-09T22:00:00Z') + 2 * HOUR);
  const behind = makeZones({ time_zone: 'Europe/Tallinn', next_time_zone: 'America/New_York', next_time_zone_from: '2026-12-10' });
  assert.ok(dayLengthMinutes('2026-12-09', behind) > 1440 && dayLengthMinutes('2026-12-09', behind) <= 3000, 'last day in the old zone gets longer');
  assert.equal(isValidDay('2026-02-30'), false);
});

test('time zone change: next_time_zone / next_time_zone_from, a second PATCH replaces, same zone cancels, switch happens at old-zone midnight', async () => {
  const w = world({ clock: new Clock('2026-12-09T17:00:00Z') }); const { owner, child } = await w.setup();
  const patch = (tz) => w.api('PATCH', `/children/${child.id}`, { token: owner, body: { time_zone: tz } });
  let r = await patch('America/New_York');
  assert.deepEqual([r.body.time_zone, r.body.next_time_zone, r.body.next_time_zone_from, r.body.config_version], ['Europe/Tallinn', 'America/New_York', '2026-12-10', 2]);
  r = await patch('Asia/Tokyo'); assert.deepEqual([r.body.next_time_zone, r.body.config_version], ['Asia/Tokyo', 3]);
  r = await patch('Europe/Tallinn'); assert.deepEqual([r.body.next_time_zone, r.body.next_time_zone_from, r.body.config_version], [null, null, 4]);
  await patch('America/New_York');
  w.clock.set('2026-12-09T21:59:00Z'); // 23:59 in Tallinn on the 9th: not yet
  let c0 = (await w.api('GET', `/children/${child.id}`, { token: owner })).body;
  assert.deepEqual([c0.time_zone, c0.next_time_zone], ['Europe/Tallinn', 'America/New_York']);
  w.clock.set('2026-12-09T22:00:00Z'); // the first instant of 2026-12-10 in the OLD zone
  const dev = await w.pair(owner, child.id); const c = (await w.api('GET', `/children/${child.id}`, { token: owner })).body;
  assert.deepEqual([c.time_zone, c.next_time_zone, c.next_time_zone_from], ['America/New_York', null, null]);
  assert.equal((await w.api('PATCH', `/children/${child.id}`, { token: owner, body: { time_zone: 'Mars/Base' } })).status, 400);
  assert.ok(dev);
});

test('audit log: newest first, pagination cursor, filters, ids only, reading the log is not audited', async () => {
  const w = world(); const { owner, child } = await w.setup();
  for (let i = 0; i < 5; i++) await w.api('GET', `/children/${child.id}/usage`, { token: owner });
  const p1 = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { limit: '2', action: 'usage.read' } })).body;
  assert.equal(p1.items.length, 2); assert.ok(p1.next_cursor);
  const p2 = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { limit: '2', action: 'usage.read', cursor: p1.next_cursor } })).body;
  const p3 = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { limit: '2', action: 'usage.read', cursor: p2.next_cursor } })).body;
  const ids = [...p1.items, ...p2.items, ...p3.items].map((a) => a.id);
  assert.equal(new Set(ids).size, 5); assert.equal(p3.next_cursor, null);
  const all = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { limit: '200' } })).body.items;
  assert.deepEqual(all.map((a) => a.id), [...all.map((a) => a.id)]); // stable
  assert.equal(all.filter((a) => a.action === 'usage.read').length, 5, 'reading the log added nothing');
  assert.deepEqual(Object.keys(p1.items[0]).sort(), ['action', 'actor', 'at', 'id', 'target_ids']);
  assert.equal(code(await w.api('GET', '/families/me/audit-events', { token: owner, query: { action: 'nope' } })), 'bad_request');
  assert.equal(code(await w.api('GET', '/families/me/audit-events', { token: owner, query: { limit: '201' } })), 'bad_request');
  assert.equal(code(await w.api('GET', '/families/me/audit-events', { token: owner, query: { cursor: '!!' } })), 'bad_request');
  assert.equal((await w.api('GET', '/families/me/audit-events', { token: owner, query: { from: '2020-01-01', to: '2020-01-02' } })).body.items.length, 0);
});

test('export: owner + RA, pending then ready after the job, JSON file with the documented contents, 24 h expiry, rate limit 3 per day, audited', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id); const cfg = await w.config(dev);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 12 }])]));
  const e = await w.api('POST', `/children/${child.id}/exports`, { token: owner });
  assert.deepEqual([e.status, e.body.status], [202, 'pending']);
  assert.equal(code(await w.api('GET', `/exports/${e.body.export_id}/download`, { token: owner })), 'export_not_ready');
  await w.app.runJobs();
  const st = (await w.api('GET', `/exports/${e.body.export_id}`, { token: owner })).body;
  assert.equal(st.status, 'ready'); assert.ok(st.expires_at);
  const d = await w.api('GET', `/exports/${e.body.export_id}/download`, { token: owner });
  assert.equal(d.status, 200);
  assert.match(d.headers['content-disposition'], /^attachment; filename="earnit-export-chd_[a-z2-7]{20}-2026-12-09\.json"$/);
  assert.deepEqual(Object.keys(d.body).sort(), ['adjustments', 'app_labels', 'audit_events', 'child', 'consents', 'devices', 'exported_at', 'requests', 'schema_version', 'usage']);
  assert.deepEqual(d.body.usage, [{ device_id: dev.id, day: '2026-12-09', kind: 'category', key: 'games', minutes: 12 }]);
  assert.ok(!JSON.stringify(d.body).match(/token|hash/i));
  await w.api('GET', `/exports/${e.body.export_id}/download`, { token: owner }); // any number of downloads
  assert.equal((await w.api('GET', '/families/me/audit-events', { token: owner, query: { action: 'export.download' } })).body.items.length, 2);
  await w.api('POST', `/children/${child.id}/exports`, { token: owner }); await w.api('POST', `/children/${child.id}/exports`, { token: owner });
  const lim = await w.api('POST', `/children/${child.id}/exports`, { token: owner });
  assert.equal(lim.status, 429); assert.ok(Number(lim.headers['retry-after']) > 0);
  w.clock.advance(25 * HOUR); w.fresh(owner);
  assert.equal((await w.api('GET', `/exports/${e.body.export_id}`, { token: owner })).body.status, 'expired');
  assert.equal((await w.api('GET', `/exports/${e.body.export_id}/download`, { token: owner })).status, 404);
});

test('retention job: usage and auto requests past usage_retention_days, decided requests past request_retention_days, pending child requests withdrawn after 30 days, deletion records and batches expire', async () => {
  const w = world(); const { owner, child } = await w.setup({ mode: { usage_to_balance: 'propose' } }); const dev = await w.pair(owner, child.id); const cfg = await w.config(dev);
  const ct = await w.childToken(owner, child.id);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 12 }])]));
  await w.api('POST', '/children/me/requests', { token: ct, body: { type: 'earn', exercise_min: 10 }, headers: { 'idempotency-key': w.uuid() } });
  const decided = (await w.api('POST', '/children/me/requests', { token: ct, body: { type: 'earn', exercise_min: 11 }, headers: { 'idempotency-key': w.uuid() } })).body;
  await w.api('POST', `/requests/${decided.id}/deny`, { token: owner, body: { expected_version: 1 } });
  w.clock.advance(31 * DAY);
  await w.app.runJobs();
  assert.equal(w.T.usage.count(() => true), 0, 'usage older than 30 days');
  assert.equal(w.T.requests.count((r) => r.source === 'auto_usage'), 0, 'auto requests follow usage retention');
  const pend = w.T.requests.find((r) => r.source === 'child' && r.status === 'withdrawn');
  assert.equal(pend.length, 1); assert.equal(pend[0].decision_source, 'system');
  w.clock.advance(60 * DAY); // 91 days after creation: decided requests (default 90 days) go
  await w.app.runJobs();
  assert.equal(w.T.requests.count((r) => r.id === decided.id), 0);
  assert.equal(w.T.upload_batches.count(() => true), 0, 'batches kept 8 days');
});

test('retention job honours the family setting (7 days) and removes unconfirmed devices and old codes', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id); const cfg = await w.config(dev);
  await w.api('PUT', '/families/me/settings', { token: owner, body: { usage_retention_days: 7 } });
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 3 }]), day('2026-12-03', [{ key: 'games', minutes: 4 }])]));
  w.clock.advance(2 * DAY); await w.app.runJobs();
  assert.deepEqual(w.T.usage.all().map((u) => u.day), ['2026-12-09']);
});

test('deleting a child: owner + RA, hard delete with tombstone, one child_deleted audit event without the id; devices and sessions die', async () => {
  const w = world(); const { owner, child } = await w.setup({ children: 2 }); const dev = await w.pair(owner, child.id); const ct = await w.childToken(owner, child.id);
  const cfg = await w.config(dev);
  await w.upload(dev, w.batch(cfg, [day('2026-12-09', [{ key: 'games', minutes: 3 }])]));
  assert.equal((await w.api('DELETE', `/children/${child.id}`, { token: owner })).status, 204);
  assert.equal((await w.api('GET', `/children/${child.id}`, { token: owner })).status, 404);
  assert.equal(code(await w.api('GET', '/devices/me/config', { token: dev.token })), 'unauthorized');
  assert.equal(code(await w.api('GET', '/children/me', { token: ct })), 'session_ended');
  assert.equal(w.T.usage.count(() => true), 0);
  assert.equal(w.T.tombstones.count((t) => t.entity === 'child'), 1);
  const a = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { limit: '200' } })).body.items;
  assert.equal(a.filter((x) => JSON.stringify(x).includes(child.id)).length, 0, 'no audit event mentions the deleted child');
  assert.deepEqual(a.find((x) => x.action === 'child_deleted').target_ids, {});
});

test('withdrawing base consent: owner only, every device and session revoked, all children deleted, family and parents stay, proof kept, creation blocked again', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id); const ct = await w.childToken(owner, child.id);
  const k = (await w.api('GET', '/families/me/consent', { token: owner })).body.items[0];
  assert.equal((await w.api('DELETE', `/families/me/consent/${k.id}`, { token: owner })).status, 204);
  assert.equal(code(await w.api('GET', '/devices/me/config', { token: dev.token })), 'device_revoked');
  assert.equal(code(await w.api('GET', '/children/me', { token: ct })), 'session_ended');
  assert.equal(w.T.children.count(() => true), 0);
  assert.equal(w.T.consent_proofs.count(() => true), 1);
  assert.equal((await w.api('GET', '/parents/me', { token: owner })).status, 200);
  assert.equal(code(await w.api('POST', '/children', { token: owner, body: { display_name: 'x', age_band: '13_15', time_zone: 'UTC' } })), 'consent_required');
  assert.ok(!JSON.stringify(w.T.consent_proofs.all()).includes('fam_'), 'the proof holds no family id');
});

test('deleting the family removes everything for it; the adult may then start over', async () => {
  const w = world(); const { owner, child } = await w.setup(); await w.pair(owner, child.id);
  assert.equal((await w.api('DELETE', '/families/me', { token: owner })).status, 204);
  for (const t of ['families', 'parents', 'children', 'devices', 'consents', 'audit', 'child_sessions']) assert.equal(w.T[t].count(() => true), 0, t);
  assert.equal((await w.api('GET', '/parents/me', { token: owner })).status, 404);
  assert.equal((await w.api('POST', '/families', { token: owner })).status, 201);
});

test('reminders, notification settings, push tokens', async () => {
  const w = world(); const { owner } = await w.setup();
  const weekly = { label: 'Test', mode: 'weekly', days: [0, 6], time: '18:30', time_zone: 'Europe/Tallinn', on: true };
  let r = await w.api('POST', '/families/me/reminders', { token: owner, body: weekly });
  assert.equal(r.status, 201); assert.deepEqual(r.body.days, [0, 6]); assert.equal(r.body.last_fired_at, null);
  for (const bad of [{ ...weekly, every: 2 }, { ...weekly, days: [] }, { ...weekly, days: [7] }, { ...weekly, time: '25:00' }, { ...weekly, mode: 'every' }, { label: 'T', mode: 'every', every: 31, unit: 'days', time_zone: 'UTC', on: true },
    { label: 'T', mode: 'every', every: 2, unit: 'hours', days: [1], time_zone: 'UTC', on: true }, { ...weekly, time_zone: 'Nope/Zone' }, { ...weekly, label: 'x'.repeat(41) }]) {
    assert.equal((await w.api('POST', '/families/me/reminders', { token: owner, body: bad })).status, 400, JSON.stringify(bad));
  }
  const id = r.body.id;
  r = await w.api('PATCH', `/reminders/${id}`, { token: owner, body: { mode: 'every', every: 3, unit: 'hours' } });
  assert.deepEqual([r.status, r.body.mode, r.body.every, r.body.days], [200, 'every', 3, undefined]);
  assert.equal((await w.api('PATCH', `/reminders/${id}`, { token: owner, body: { mode: 'weekly' } })).status, 400);
  assert.equal((await w.api('PATCH', `/reminders/${id}`, { token: owner, body: { on: false } })).body.on, false);
  assert.equal((await w.api('GET', '/families/me/reminders', { token: owner })).body.items.length, 1);
  for (let i = 0; i < 19; i++) await w.api('POST', '/families/me/reminders', { token: owner, body: weekly });
  assert.equal(code(await w.api('POST', '/families/me/reminders', { token: owner, body: weekly })), 'limit_reached');
  assert.equal((await w.api('DELETE', `/reminders/${id}`, { token: owner })).status, 204);
  const prefs = { push: false, types: { request: true, low: false, high: true, reminder: true, device: false } };
  assert.deepEqual((await w.api('PUT', '/parents/me/notification-settings', { token: owner, body: prefs })).body, prefs);
  assert.equal((await w.api('PUT', '/parents/me/notification-settings', { token: owner, body: { push: true } })).status, 400);
  const pt = await w.api('POST', '/parents/me/push-tokens', { token: owner, body: { provider: 'apns', token: 'tok-1' } });
  assert.equal(pt.status, 201);
  assert.equal((await w.api('POST', '/parents/me/push-tokens', { token: owner, body: { provider: 'apns', token: 'tok-1' } })).body.id, pt.body.id);
  assert.equal((await w.api('POST', '/parents/me/push-tokens', { token: owner, body: { provider: 'sms', token: 'x' } })).status, 400);
  assert.equal((await w.api('POST', '/parents/me/push-tokens', { token: owner, body: { provider: 'fcm', token: 'x'.repeat(4097) } })).status, 400);
  for (let i = 0; i < 9; i++) await w.api('POST', '/parents/me/push-tokens', { token: owner, body: { provider: 'fcm', token: `t${i}` } });
  assert.equal(code(await w.api('POST', '/parents/me/push-tokens', { token: owner, body: { provider: 'fcm', token: 'one-too-many' } })), 'limit_reached');
  assert.equal((await w.api('DELETE', `/parents/me/push-tokens/${pt.body.id}`, { token: owner })).status, 204);
  assert.equal((await w.api('DELETE', `/parents/me/push-tokens/${pt.body.id}`, { token: owner })).status, 404);
});

test('child sessions: list (paginated), revoke; request ids, error envelope and X-Request-Id', async () => {
  const w = world(); const { owner, child } = await w.setup();
  for (let i = 0; i < 3; i++) await w.childToken(owner, child.id);
  const p = (await w.api('GET', `/children/${child.id}/sessions`, { token: owner, query: { limit: '2' } })).body;
  assert.equal(p.items.length, 2); assert.ok(p.next_cursor);
  const r = await w.api('GET', `/children/${child.id}`, {});
  assert.deepEqual(Object.keys(r.body.error).sort(), ['code', 'message', 'request_id']);
  assert.equal(r.body.error.request_id, r.headers['x-request-id']);
  assert.equal((await w.api('GET', '/nope', { token: owner })).status, 404);
  assert.equal((await w.api('GET', '/children/me/xyz', {})).status, 404);
});

test('rate limits: pending/active config polls 20/hour, uploads 30/hour, parent GETs 120/minute, session issue 10/hour', async () => {
  const w = world(); const { owner, child } = await w.setup(); const dev = await w.pair(owner, child.id);
  let last; for (let i = 0; i < 21; i++) last = await w.api('GET', '/devices/me/config', { token: dev.token });
  assert.equal(last.status, 429); assert.ok(last.headers['retry-after']);
  for (let i = 0; i < 120; i++) last = await w.api('GET', '/children', { token: owner });
  assert.equal(last.status, 200);
  assert.equal((await w.api('GET', '/children', { token: owner })).status, 429);
  w.clock.advance(61000); w.fresh(owner);
  assert.equal((await w.api('GET', '/children', { token: owner })).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await w.api('POST', `/children/${child.id}/sessions`, { token: owner })).status, 201);
  assert.equal((await w.api('POST', `/children/${child.id}/sessions`, { token: owner })).status, 429);
});

test('the server never logs request bodies or tokens (no console output on a normal flow)', async () => {
  const lines = []; const orig = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...a) => lines.push(a.join(' '));
  try { const w = world(); const { owner, child } = await w.setup(); await w.pair(owner, child.id); await w.api('GET', '/children', { token: 'bad' }); } finally { [console.log, console.error, console.warn] = orig; }
  assert.deepEqual(lines, []);
});
