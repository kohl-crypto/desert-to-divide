import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent, BACKOFF_MAX_S } from '../src/agent.js';
import { FakeUploader } from '../src/fake-uploader.js';
import { MemoryStore, JsonFileStore } from '../src/store.js';
import { NetworkError } from '../src/uploader.js';
import { Clock, mapping, catalogs, activeAgent, CONFIG12, MIN, HOUR, T0 } from '../testkit/helpers.js';

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const GAME = { id: 'com.example.testgame', label: 'Test Game', osCategory: 'GAME' };
const cats = catalogs({ apps: { 'com.example.testgame': 'games' }, never: ['org.example.helpline'] });

function world({ store = new MemoryStore(), detail = 'category', random = () => 0.5 } = {}) {
  const clock = new Clock();
  const fake = new FakeUploader(clock, { config: { usage_detail: detail }, categories: cats.categories, neverUpload: cats.neverUpload });
  const agent = new Agent({ platform: 'android', agentVersion: '1.0.0', clock, store, uploader: fake, mapping: mapping('android'), uuid, random, env: 'dev', consent: { method: 'stub_dev' }, bundledCatalogs: cats });
  return { clock, fake, agent, store };
}
/** user is active in `app` for `minutes` (input every minute) */
function use(w, app, minutes) {
  w.agent.foreground(app);
  for (let i = 0; i < minutes; i++) { w.agent.input(); w.clock.advance(MIN); }
  w.agent.input();
}

test('stub_dev consent is required and refused in production', async () => {
  const clock = new Clock();
  const fake = new FakeUploader(clock);
  const mk = (o) => new Agent({ platform: 'android', agentVersion: '1.0.0', clock, store: new MemoryStore(), uploader: fake, mapping: mapping('android'), ...o });
  await assert.rejects(mk({ env: 'production', consent: { method: 'stub_dev' } }).pair({ code: 'x', label: 'x' }), /production/);
  await assert.rejects(mk({ env: 'dev' }).pair({ code: 'x', label: 'x' }), /consent/);
});

test('full flow: pair -> pending (collect nothing) -> confirm -> config -> collect -> hourly upload of totals', async () => {
  const w = world();
  w.fake.issueCode('K7QM-3XRP');
  assert.deepEqual(await w.agent.pair({ code: 'k7qm3xrp', label: 'Test Phone' }), { ok: true });
  assert.equal(w.agent.status, 'pending_confirm');
  // pending: the child uses the phone, the agent polls and gets 403; nothing is collected, nothing is uploaded
  use(w, GAME, 30);
  await w.agent.tick();
  assert.equal(w.agent.status, 'pending_confirm');
  assert.deepEqual(w.agent.sampler.days, {});
  assert.deepEqual(w.fake.log.map((l) => l.operationId), ['pairDevice', 'getDeviceConfig']);
  // config is polled every 5 minutes, not more often
  w.clock.advance(MIN); await w.agent.tick();
  assert.equal(w.fake.log.filter((l) => l.operationId === 'getDeviceConfig').length, 1);
  w.clock.advance(5 * MIN); await w.agent.tick();
  assert.equal(w.fake.log.filter((l) => l.operationId === 'getDeviceConfig').length, 2);
  // confirm: the next poll activates the agent
  w.fake.confirm([...w.fake.devices.keys()][0]);
  w.clock.advance(5 * MIN); await w.agent.tick();
  assert.equal(w.agent.status, 'active');
  use(w, GAME, 20);
  await w.agent.tick();
  const dev = [...w.fake.devices.keys()][0];
  assert.equal(w.agent.s.pending, null);
  const totals1 = w.fake.usageTotals(dev);
  const day = Object.keys(totals1)[0];
  assert.ok(totals1[day].games >= 20 && totals1[day].games <= 21, JSON.stringify(totals1));
  // an hour later: 15 more minutes; the server holds the new TOTAL, not a sum of two uploads
  w.clock.advance(HOUR); use(w, GAME, 15);
  await w.agent.tick();
  const totals2 = w.fake.usageTotals(dev)[day].games;
  assert.ok(totals2 >= 35 && totals2 <= 37, `totals ${totals2}`);
  const ups = w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch');
  assert.equal(ups.length, 2);
  assert.equal(ups[1].body.seq, ups[0].body.seq + 1);
  assert.equal(ups[1].headers['Idempotency-Key'], ups[1].body.batch_id);
  assert.notEqual(ups[0].body.batch_id, ups[1].body.batch_id);
  // never more than one new batch per hour
  w.clock.advance(10 * MIN); use(w, GAME, 5); await w.agent.tick();
  assert.equal(w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch').length, 2);
});

test('never-upload apps and unlisted apps: dropped / other in category mode, _other in app mode', async () => {
  for (const detail of ['category', 'app']) {
    const w = world({ detail });
    w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
    w.fake.confirm([...w.fake.devices.keys()][0]);
    await w.agent.tick();
    use(w, GAME, 10);
    use(w, { id: 'org.example.helpline', label: 'Helpline' }, 40); // never uploaded, never counted
    use(w, { id: 'com.unlisted', label: 'Diary', osCategory: 'UNDEFINED' }, 5);
    w.clock.advance(HOUR); await w.agent.tick();
    const up = w.fake.log.find((l) => l.operationId === 'uploadUsageBatch').body;
    const items = Object.fromEntries(up.days.flatMap((d) => d.items.map((i) => [i.key, i])));
    const text = JSON.stringify(up);
    assert.ok(!text.includes('helpline') && !text.includes('Helpline') && !text.includes('Diary') && !text.includes('com.unlisted'), 'identities never leave the device');
    if (detail === 'category') { assert.deepEqual(Object.keys(items).sort(), ['games', 'other']); assert.ok(!('label' in items.games)); }
    else { assert.deepEqual(Object.keys(items).sort(), ['_other', 'com.example.testgame']); assert.equal(items['com.example.testgame'].label, 'Test Game'); assert.ok(!('label' in items._other)); }
    const total = Object.values(items).reduce((s, i) => s + i.minutes, 0);
    assert.ok(total >= 14 && total <= 17, `helpline time (40 min) is absent from the totals (${total})`); // 10 + 5 min of use, plus up to 2 min idle tail
  }
});

test('401 wipes the token and ALL local data (JSON file store), device_revoked and unauthorized alike', async () => {
  for (const mode of ['revoke', 'delete']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ref-'));
    const file = path.join(dir, 'agent.json');
    try {
      const w = world({ store: new JsonFileStore(file) });
      w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
      const id = [...w.fake.devices.keys()][0];
      w.fake.confirm(id); await w.agent.tick();
      use(w, GAME, 10);
      w.clock.advance(HOUR); w.agent.s.lastBuildAt = null;
      // queue a batch that cannot be sent, then the server forgets the device
      w.fake.failNext({ status: 503, headers: {}, body: { error: { code: 'unavailable', message: 'x', request_id: 'r' } } });
      await w.agent.tick();
      assert.ok(w.agent.s.pending, 'a batch is queued');
      assert.ok(fs.existsSync(file));
      assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).counters.days);
      if (mode === 'revoke') w.fake.revoke(id); else w.fake.deleteDevice(id);
      w.clock.advance(HOUR); await w.agent.tick();
      assert.equal(w.agent.status, 'unpaired');
      assert.equal(fs.existsSync(file), false, 'local file deleted');
      assert.deepEqual(w.agent.sampler.days, {});
      assert.equal(w.agent.s.token, null);
      assert.equal(w.agent.s.pending, null);
      assert.equal(w.agent.wipes, 1);
      // a restarted agent finds nothing
      const again = new Agent({ platform: 'android', agentVersion: '1.0.0', clock: w.clock, store: new JsonFileStore(file), uploader: w.fake, mapping: mapping('android') });
      assert.equal(again.status, 'unpaired');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('401 while pending (auto-deleted after 24 h) also wipes', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  w.clock.advance(25 * HOUR);
  await w.agent.tick();
  assert.equal(w.agent.status, 'unpaired');
});

test('network failure and 5xx: the IDENTICAL batch is retried, full-jitter backoff from 30 s up to 1 h; no new batch meanwhile', async () => {
  const w = world({ random: () => 0.999 });
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  w.fake.confirm([...w.fake.devices.keys()][0]); await w.agent.tick();
  use(w, GAME, 10);
  w.clock.advance(HOUR);
  const real = w.fake.upload.bind(w.fake);
  let fail = 3;
  const attempts = [];
  w.fake.upload = async (t, k, b) => { attempts.push(JSON.stringify(b)); if (fail-- > 0) throw new NetworkError('offline'); return real(t, k, b); };
  await w.agent.tick();
  const p = w.agent.s.pending;
  assert.ok(p && p.attempts === 1);
  const body0 = JSON.stringify(p.batch);
  assert.ok(p.nextAttemptAt - w.clock.now() <= 30000);
  // another tick before nextAttemptAt does nothing; after it, retry (attempt 2: cap 60 s)
  await w.agent.tick();
  assert.equal(w.agent.s.pending.attempts, 1);
  w.clock.advance(31000); await w.agent.tick();
  assert.equal(w.agent.s.pending.attempts, 2);
  assert.ok(w.agent.s.pending.nextAttemptAt - w.clock.now() <= 60000);
  w.clock.advance(61000); await w.agent.tick();
  assert.equal(w.agent.s.pending.attempts, 3);
  assert.ok(w.agent.s.pending.nextAttemptAt - w.clock.now() <= 120000);
  w.clock.advance(121000); await w.agent.tick(); // succeeds
  assert.equal(w.agent.s.pending, null);
  assert.equal(attempts.length, 4);
  for (const s of attempts) assert.equal(s, body0, 'identical batch, same batch_id');
  // cap
  const a = new Agent({ platform: 'android', agentVersion: '1', clock: w.clock, store: new MemoryStore(), uploader: w.fake, mapping: mapping('android'), random: () => 1 });
  const pp = { attempts: 20, nextAttemptAt: 0 }; a._backoff(pp, 0);
  assert.ok(pp.nextAttemptAt <= BACKOFF_MAX_S * 1000);
});

test('429 Retry-After is honoured (no resend before it elapses, the same batch afterwards)', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  w.fake.confirm([...w.fake.devices.keys()][0]); await w.agent.tick();
  use(w, GAME, 10); w.clock.advance(HOUR);
  w.fake.failNext({ status: 429, headers: { 'Retry-After': '120' }, body: { error: { code: 'rate_limited', message: 'x', request_id: 'r' } } });
  await w.agent.tick();
  const id = w.agent.s.pending.batch.batch_id;
  assert.equal(w.agent.s.pending.nextAttemptAt, w.clock.now() + 120000);
  w.clock.advance(119000); await w.agent.tick();
  assert.equal(w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch').length, 1);
  w.clock.advance(1000); await w.agent.tick();
  assert.equal(w.agent.s.pending, null);
  assert.equal(w.fake.log.at(-1).body.batch_id, id);
});

test('4xx drops the batch; the next batch has a new batch_id and seq+1 and the data is not lost', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  const dev = [...w.fake.devices.keys()][0];
  w.fake.confirm(dev); await w.agent.tick();
  use(w, GAME, 10); w.clock.advance(HOUR);
  w.fake.failNext({ status: 422, headers: {}, body: { error: { code: 'usage_invalid', message: 'x', request_id: 'r' } } });
  await w.agent.tick();
  assert.equal(w.agent.s.pending, null);
  w.clock.advance(HOUR); await w.agent.tick();
  const ups = w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch');
  assert.equal(ups[1].body.seq, ups[0].body.seq + 1);
  assert.notEqual(ups[1].body.batch_id, ups[0].body.batch_id);
  assert.ok(Object.values(w.fake.usageTotals(dev))[0].games >= 10);
});

test('seq is on disk before the send', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  w.fake.confirm([...w.fake.devices.keys()][0]); await w.agent.tick();
  use(w, GAME, 10); w.clock.advance(HOUR);
  let onDisk;
  const real = w.fake.upload.bind(w.fake);
  w.fake.upload = async (...a) => { onDisk = w.store.load(); return real(...a); };
  await w.agent.tick();
  assert.equal(onDisk.seq, a0(onDisk));
  assert.equal(onDisk.pending.batch.seq, onDisk.seq);
  function a0(d) { return d.pending.batch.seq; }
});

test('a restart re-sends the queued batch unchanged (lost response -> idempotent replay)', async () => {
  const store = new MemoryStore();
  const w = world({ store });
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  const dev = [...w.fake.devices.keys()][0];
  w.fake.confirm(dev); await w.agent.tick();
  use(w, GAME, 10); w.clock.advance(HOUR);
  const real = w.fake.upload.bind(w.fake);
  w.fake.upload = async (...a) => { await real(...a); throw new NetworkError('response lost'); };
  await w.agent.tick();
  w.fake.upload = real;
  const agent2 = new Agent({ platform: 'android', agentVersion: '1.0.0', clock: w.clock, store, uploader: w.fake, mapping: mapping('android'), uuid, random: () => 0 });
  w.clock.advance(HOUR); // the next tick is also past the backoff
  await agent2.tick();
  const ups = w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch');
  assert.equal(ups.length, 2);
  assert.deepEqual(ups[1].body, ups[0].body);
  assert.equal(agent2.s.pending, null);
});

test('token rotation every 90 days: new token verified with a config read, then used; old token is dead', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  w.fake.confirm([...w.fake.devices.keys()][0]); await w.agent.tick();
  const old = w.agent.s.token;
  w.clock.advance(89 * 86400000); await w.agent.tick();
  assert.equal(w.agent.s.token, old, 'not yet');
  w.clock.advance(2 * 86400000); await w.agent.tick();
  assert.notEqual(w.agent.s.token, old);
  assert.equal(w.agent.s.nextToken, null);
  assert.equal(w.agent.s.tokenIssuedAt, w.clock.now());
  assert.equal((await w.fake.getConfig(old)).body.error.code, 'unauthorized');
  assert.equal(w.fake.log.filter((l) => l.operationId === 'rotateDeviceToken').length, 1);
});

test('a waiting rotated token is tried once on 401; if it works it becomes the token', async () => {
  const clock = new Clock();
  const calls = [];
  const up = { upload: async (t) => { calls.push(t); return t === 'NEW' ? { status: 200, headers: {}, body: { batch_id: 'x', accepted_days: [], rejected_days: [], config: CONFIG12 } } : { status: 401, headers: {}, body: { error: { code: 'unauthorized' } } }; } };
  const a = activeAgent({ clock, uploader: up, token: 'OLD', days: { '2026-12-09': { 'com.x': 5 } }, extra: { nextToken: 'NEW' }, uuid });
  a.s.nextToken = 'NEW';
  const res = await a._authed((t) => up.upload(t));
  assert.equal(res.status, 200);
  assert.deepEqual(calls, ['OLD', 'NEW']);
  assert.equal(a.s.token, 'NEW');
  assert.equal(a.s.nextToken, null);
});

test('config_stale: config adopted from the response and the day is rebuilt from local counters in the next hourly batch', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  const dev = [...w.fake.devices.keys()][0];
  w.fake.confirm(dev); await w.agent.tick();
  use(w, GAME, 10);
  w.fake.setConfig({}); // server moved on: config_version 13
  w.clock.advance(HOUR); await w.agent.tick();
  assert.deepEqual(w.fake.usageTotals(dev), {}, 'rejected whole');
  assert.equal(w.agent.s.config.config_version, 13);
  w.clock.advance(HOUR); await w.agent.tick();
  assert.ok(Object.values(w.fake.usageTotals(dev))[0].games >= 10);
});

test('switching to app mode (config change) rebuilds the day from local per-app counters', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  const dev = [...w.fake.devices.keys()][0];
  w.fake.confirm(dev); await w.agent.tick();
  use(w, GAME, 10);
  w.clock.advance(HOUR); await w.agent.tick();
  const day = Object.keys(w.fake.usageTotals(dev))[0];
  assert.ok(w.fake.usageTotals(dev)[day].games >= 10);
  w.fake.setConfig({ usage_detail: 'app' });
  use(w, GAME, 2); // GAP-5: the agent only learns of a config change through an upload response, so new usage triggers it
  w.clock.advance(HOUR); await w.agent.tick(); // stale: adopt
  w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(w.fake.usageTotals(dev)[day]['com.example.testgame'] >= 10, true);
  assert.equal(w.fake.usageTotals(dev)[day].games, 0, 'old category row zeroed by the day replacement');
});

test('a never-upload list update erases local time in newly listed apps and discards the queued batch', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  const dev = [...w.fake.devices.keys()][0];
  w.fake.confirm(dev); await w.agent.tick();
  use(w, GAME, 10); use(w, { id: 'com.later.listed', osCategory: 'VIDEO' }, 10);
  w.fake.failNext({ status: 503, headers: {}, body: { error: { code: 'unavailable', message: 'x', request_id: 'r' } } });
  w.clock.advance(HOUR); await w.agent.tick();
  assert.ok(JSON.stringify(w.agent.s.pending.batch).includes('video'));
  w.fake.neverUploadCatalog = { version: '2026-12-02', apps: { android: ['org.example.helpline', 'com.later.listed'], windows: [], macos: [] } };
  w.fake.setConfig({ never_upload_version: '2026-12-02' });
  w.clock.advance(HOUR); await w.agent.tick(); // retry of the old batch: config_stale, adopt, lists refetched, batch gone
  w.clock.advance(HOUR); await w.agent.tick();
  const last = w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch').at(-1).body;
  assert.equal(last.never_upload_version, '2026-12-02');
  assert.ok(!JSON.stringify(last).includes('video'));
  assert.deepEqual(Object.values(w.fake.usageTotals(dev))[0].video ?? 0, 0);
  assert.ok(!JSON.stringify(w.agent.sampler.toJSON()).includes('com.later.listed'));
});

test('batches are not built while the local catalog version differs from the config (fail closed)', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  w.fake.confirm([...w.fake.devices.keys()][0]); await w.agent.tick();
  use(w, GAME, 10);
  w.fake.setConfig({ catalog_version: '2026-12-03' }); // but the catalog endpoint still serves 2026-12-01
  w.clock.advance(HOUR); await w.agent.tick(); // stale upload (built before the config moved)
  w.clock.advance(HOUR); await w.agent.tick();
  w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch').length, 1);
  w.fake.categories = { ...w.fake.categories, version: '2026-12-03' };
  w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch').length, 2);
});

test('a deleted range wipes past days locally and the day holding deleted_at restarts (GAP-4)', async () => {
  const clock = new Clock(Date.parse('2026-12-10T17:00:04Z'));
  const a = activeAgent({ clock, uploader: {}, days: { '2026-12-08': { 'com.x': 30 }, '2026-12-09': { 'com.x': 30 }, '2026-12-10': { 'com.x': 30 } }, uuid });
  a.s.acked['2026-12-09'] = 'h';
  a._adoptConfig({ ...CONFIG12, config_version: 15, deleted_ranges: [{ from: '2026-12-03', to: '2026-12-10', deleted_at: '2026-12-10T12:00:00Z' }] });
  assert.deepEqual(Object.keys(a.sampler.days), []);
  assert.equal(a.s.acked['2026-12-09'], undefined);
});

test('persisted state survives a restart and keeps collecting', async () => {
  const store = new MemoryStore();
  const w = world({ store });
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  w.fake.confirm([...w.fake.devices.keys()][0]); await w.agent.tick();
  use(w, GAME, 10); await w.agent.tick();
  const again = new Agent({ platform: 'android', agentVersion: '1.0.0', clock: w.clock, store, uploader: w.fake, mapping: mapping('android'), uuid });
  assert.equal(again.status, 'active');
  assert.deepEqual(again.sampler.days, w.agent.sampler.days);
  void T0;
});
