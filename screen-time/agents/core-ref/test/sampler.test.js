import test from 'node:test';
import assert from 'node:assert/strict';
import { Sampler, IDLE_MS } from '../src/sampler.js';
import { makeZones, dayLengthMinutes, localDate } from '../src/time.js';

const iso = (s) => Date.parse(s);
const app = (id) => ({ id });
const mk = (opts = {}, tz = 'Europe/Tallinn') => new Sampler({ zones: makeZones({ time_zone: tz }), ...opts });
const secs = (s, day, id) => Math.round((s.days[day]?.[id] ?? 0) / 1000);

test('counts foreground time only while input is within the 120 s idle window', () => {
  const s = mk();
  const t = iso('2026-12-09T10:00:00Z');
  s.start(t);
  s.foreground(t, app('a'));
  s.input(t + 60000); // 60 s of use
  s.tick(t + 60000 + 600000); // then 10 minutes with no input
  assert.equal(secs(s, '2026-12-09', 'a'), 60 + 120, 'counts until last input + 120 s, then nothing');
  s.input(t + 700000); // user returns
  s.tick(t + 730000);
  assert.equal(secs(s, '2026-12-09', 'a'), 60 + 120 + 30);
  assert.equal(IDLE_MS, 120000);
});

test('no time is counted while locked or asleep, and resumes after unlock/wake', () => {
  const s = mk();
  const t = iso('2026-12-09T10:00:00Z');
  s.start(t); s.foreground(t, app('a'));
  s.input(t + 30000);
  s.lock(t + 60000); // 60 s counted
  s.tick(t + 3600000); // an hour locked
  assert.equal(secs(s, '2026-12-09', 'a'), 60);
  s.unlock(t + 3600000); // unlock counts as input
  s.sleep(t + 3600000 + 20000); // 20 s
  s.tick(t + 7200000);
  s.wake(t + 7200000);
  s.tick(t + 7200000 + 10000);
  assert.equal(secs(s, '2026-12-09', 'a'), 60 + 20 + 10);
});

test('switching apps splits time between them', () => {
  const s = mk();
  const t = iso('2026-12-09T10:00:00Z');
  s.start(t); s.foreground(t, app('a'));
  s.input(t + 90000);
  s.foreground(t + 100000, app('b'));
  s.input(t + 150000);
  s.tick(t + 160000);
  assert.equal(secs(s, '2026-12-09', 'a'), 100);
  assert.equal(secs(s, '2026-12-09', 'b'), 60);
});

test('midnight rollover splits an interval across two local days (device zone)', () => {
  const s = mk({ idleMs: 3600000 });
  // Europe/Tallinn is UTC+2 in December: local midnight is 22:00Z.
  const t = iso('2026-12-09T21:59:00Z');
  s.start(t); s.foreground(t, app('a'));
  s.tick(iso('2026-12-09T22:02:00Z'));
  assert.equal(secs(s, '2026-12-09', 'a'), 60);
  assert.equal(secs(s, '2026-12-10', 'a'), 120);
});

test('DST fall-back day is 25 hours long and is counted as 1500 minutes', () => {
  const tz = 'Europe/Tallinn';
  assert.equal(dayLengthMinutes('2026-10-25', tz), 1500);
  assert.equal(dayLengthMinutes('2026-03-29', tz), 1380, 'spring-forward is 23 h');
  assert.equal(dayLengthMinutes('2026-12-09', tz), 1440);
  const s = mk({ idleMs: 1e12 }, tz);
  const t = iso('2026-10-24T12:00:00Z');
  s.start(t); s.foreground(t, app('a'));
  s.tick(iso('2026-10-26T12:00:00Z'));
  assert.equal(s.days['2026-10-25'].a / 3600000, 25);
});

test('a zone change buckets each instant by the zone in effect at that instant (spec 3.6)', () => {
  // Switch from Tallinn to New York at the first instant of 2026-12-11 in Tallinn (2026-12-10T22:00Z).
  const zones = makeZones({ time_zone: 'Europe/Tallinn', next_time_zone: 'America/New_York', next_time_zone_from: '2026-12-11' });
  assert.equal(zones.switchAt, iso('2026-12-10T22:00:00Z'));
  assert.equal(zones.localDate(iso('2026-12-10T21:59:59Z')), '2026-12-10');
  assert.equal(zones.localDate(iso('2026-12-10T22:00:00Z')), '2026-12-10', 'new zone: still 17:00 on the 10th in New York');
  const s = new Sampler({ zones, idleMs: 1e12 });
  const t = iso('2026-12-10T21:00:00Z');
  s.start(t); s.foreground(t, app('a'));
  s.tick(iso('2026-12-10T23:00:00Z'));
  assert.equal(s.days['2026-12-10'].a / 3600000, 2, 'one hour before and one after the switch land on the same label');
});

test('nothing is collected before start() (device pending confirmation)', () => {
  const s = mk();
  const t = iso('2026-12-09T10:00:00Z');
  s.foreground(t, app('a'));
  s.input(t); s.tick(t + 60000);
  assert.deepEqual(s.days, {});
  s.start(t + 60000);
  s.input(t + 90000);
  s.tick(t + 100000);
  assert.equal(secs(s, '2026-12-09', 'a'), 40, 'counting begins at start()');
});

test('never-upload apps are never counted, even as foreground', () => {
  const s = mk({ isNeverUpload: (id) => id === 'helpline' });
  const t = iso('2026-12-09T10:00:00Z');
  s.start(t); s.foreground(t, app('helpline'));
  s.input(t + 60000); s.tick(t + 90000);
  assert.deepEqual(s.days, {});
  assert.deepEqual(s.apps, {});
});

test('a backwards clock jump credits nothing', () => {
  const s = mk();
  const t = iso('2026-12-09T10:00:00Z');
  s.start(t); s.foreground(t, app('a'));
  s.tick(t - 3600000);
  s.input(t - 3600000 + 1000);
  assert.deepEqual(s.days, {});
});

test('localDate uses the IANA zone', () => {
  assert.equal(localDate(iso('2026-12-09T22:30:00Z'), 'Europe/Tallinn'), '2026-12-10');
  assert.equal(localDate(iso('2026-12-09T22:30:00Z'), 'America/New_York'), '2026-12-09');
});
