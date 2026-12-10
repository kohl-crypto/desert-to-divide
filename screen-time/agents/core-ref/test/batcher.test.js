import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBatch, dayItems, canBuildNow, windowDays } from '../src/batcher.js';
import { Sampler } from '../src/sampler.js';
import { makeZones } from '../src/time.js';
import { catalogs, mapping, CONFIG12, MIN, HOUR } from '../testkit/helpers.js';

const base = (platform = 'android', o = {}) => ({ platform, mapping: mapping(platform), catalog: catalogs({ platform, ...o }).categories, neverUpload: catalogs({ platform, ...o }).neverUpload });
function sampler(days, apps = {}) {
  const s = new Sampler({ zones: makeZones({ time_zone: 'Europe/Tallinn' }) });
  s.days = Object.fromEntries(Object.entries(days).map(([d, a]) => [d, Object.fromEntries(Object.entries(a).map(([k, m]) => [k, m * MIN]))]));
  s.apps = apps;
  return s;
}
const build = (s, o = {}) => buildBatch({ sampler: s, today: '2026-12-09', acked: {}, config: CONFIG12, ctx: base(o.platform, o.cat), usagePermission: 'granted', agentVersion: '1.0.0', batchId: 'b1', seq: 1, sentAt: '2026-12-09T17:00:04Z', ...o });

test('batches carry running TOTALS (whole minutes, rounded down), not deltas', () => {
  const s = sampler({ '2026-12-09': {} });
  s.days['2026-12-09'] = { 'com.g': 47 * MIN + 59999 };
  let r = build(s, { cat: { apps: { 'com.g': 'games' } } });
  assert.deepEqual(r.batch.days, [{ day: '2026-12-09', items: [{ key: 'games', minutes: 47 }] }]);
  // 10 more minutes of use: the next batch says 57, not 10
  s.days['2026-12-09']['com.g'] += 10 * MIN;
  const acked = r.hashes;
  r = build(s, { cat: { apps: { 'com.g': 'games' } }, acked, seq: 2 });
  assert.deepEqual(r.batch.days[0].items, [{ key: 'games', minutes: 57 }]);
  assert.equal(r.batch.seq, 2);
});

test('unchanged acknowledged days are not resent; sub-minute days produce no batch', () => {
  const s = sampler({ '2026-12-08': { 'com.g': 5 * MIN }, '2026-12-09': { 'com.g': 0.5 } });
  const first = build(s);
  assert.deepEqual(first.batch.days.map((d) => d.day), ['2026-12-08'], '30 s is below one minute: nothing to say yet');
  assert.equal(build(s, { acked: first.hashes }), null);
});

test('a day whose items disappear (never-upload update) is resent empty to zero the server rows', () => {
  const s = sampler({ '2026-12-09': { 'com.g': 5 * MIN } });
  const first = build(s);
  s.dropApps((id) => id === 'com.g');
  const second = build(s, { acked: first.hashes });
  assert.deepEqual(second.batch.days, [{ day: '2026-12-09', items: [] }]);
});

test('days are whole, oldest first, at most 8, never split across batches by the size limit', () => {
  const s = sampler(Object.fromEntries(windowDays('2026-12-09').map((d) => [d, { 'com.a': 10, 'com.b': 20 }])));
  const full = build(s);
  assert.deepEqual(full.batch.days.map((d) => d.day), windowDays('2026-12-09'));
  assert.equal(full.batch.days.length, 8);
  const size = (b) => Buffer.byteLength(JSON.stringify(b));
  const oneDay = size({ ...full.batch, days: full.batch.days.slice(0, 1) });
  const limited = build(s, { maxBytes: oneDay + 150 });
  assert.ok(limited.batch.days.length >= 1 && limited.batch.days.length < 8, 'newest days wait for the next hour');
  assert.deepEqual(limited.batch.days.map((d) => d.day), windowDays('2026-12-09').slice(0, limited.batch.days.length), 'oldest first');
  for (const d of limited.batch.days) assert.deepEqual(d, full.batch.days.find((x) => x.day === d.day), 'each day is complete');
  assert.ok(size(limited.batch) <= oneDay + 150);
  assert.deepEqual(Object.keys(limited.hashes), limited.batch.days.map((d) => d.day), 'only sent days are marked for acknowledgement');
});

test('only the 8-date window is sent (today and 7 previous days)', () => {
  const s = sampler({ '2026-12-01': { 'com.a': 10 }, '2026-12-02': { 'com.a': 10 }, '2026-12-09': { 'com.a': 10 } });
  assert.deepEqual(build(s).batch.days.map((d) => d.day), ['2026-12-02', '2026-12-09']);
});

test('app mode: more than 150 items keeps the 149 largest named apps and folds the rest into _other', () => {
  const apps = {};
  const day = {};
  const meta = {};
  for (let i = 0; i < 200; i++) { const id = `com.app${String(i).padStart(3, '0')}`; apps[id] = 'other'; day[id] = (i + 1) * MIN; meta[id] = { label: `App ${i}` }; }
  day['com.unlisted'] = 7 * MIN;
  const c = base('android', { apps });
  const items = dayItems(day, meta, { ...c, mode: 'app' });
  assert.equal(items.length, 150);
  assert.equal(items.at(-1).key, '_other');
  assert.equal(items.at(-1).label, undefined);
  assert.equal(items[0].key, 'com.app199');
  const named = items.slice(0, 149).reduce((s, i) => s + i.minutes, 0);
  const total = Object.values(day).reduce((s, m) => s + m, 0) / MIN;
  assert.equal(named + items.at(-1).minutes, total, 'no minute is lost');
});

test('category mode never labels items and never emits _other', () => {
  const s = sampler({ '2026-12-09': { 'com.x': 10 } }, { 'com.x': { label: 'X', osCategory: 'GAME' } });
  const items = build(s).batch.days[0].items;
  assert.deepEqual(items, [{ key: 'games', minutes: 10 }]);
});

test('hourly floor: at most one new batch per max(interval, 3600 s) and per clock hour', () => {
  const t = Date.parse('2026-12-09T17:05:00Z');
  assert.equal(canBuildNow(t, null, 3600), true);
  assert.equal(canBuildNow(t + 30 * MIN, t, 3600), false);
  assert.equal(canBuildNow(t + HOUR, t, 3600), true);
  assert.equal(canBuildNow(t + HOUR, t, 60), true, 'an interval below 3600 is treated as 3600');
  assert.equal(canBuildNow(t + HOUR - 1, t, 60), false);
  assert.equal(canBuildNow(t + HOUR, t, 7200), false, 'a longer server interval wins');
  assert.equal(canBuildNow(t + 2 * HOUR, t, 7200), true);
  const t2 = Date.parse('2026-12-09T17:59:00Z');
  assert.equal(canBuildNow(t2 + 3 * MIN, t2, 3600), false, 'different clock hour but under an hour apart');
});

test('batch field set equals the contract UsageBatch (no extra fields)', () => {
  const s = sampler({ '2026-12-09': { 'com.x': 10 } });
  const b = build(s).batch;
  assert.deepEqual(Object.keys(b), ['batch_id', 'seq', 'sent_at', 'config_version', 'usage_detail', 'catalog_version', 'never_upload_version', 'agent', 'days']);
});
