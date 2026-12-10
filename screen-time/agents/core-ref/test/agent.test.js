import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent, BACKOFF_MAX_S, retryAfterMs } from '../src/agent.js';
import { FakeUploader } from '../src/fake-uploader.js';
import { MemoryStore, JsonFileStore, MemoryTokenStore } from '../src/store.js';
import { assertBaseUrlAllowed, HttpUploader } from '../src/uploader.js';
import { NetworkError } from '../src/uploader.js';
import { Clock, mapping, catalogs, activeAgent, CONFIG12, MIN, HOUR, T0 } from '../testkit/helpers.js';

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const GAME = { id: 'com.example.testgame', label: 'Test Game', osCategory: 'GAME' };
const cats = catalogs({ apps: { 'com.example.testgame': 'games' }, never: ['org.example.helpline'], labels: { 'com.example.testgame': 'Test Game' } });

function world({ store = new MemoryStore(), detail = 'category', random = () => 0.5, cat = cats } = {}) {
  const clock = new Clock();
  const fake = new FakeUploader(clock, { config: { usage_detail: detail }, categories: cat.categories, neverUpload: cat.neverUpload });
  const tokenStore = new MemoryTokenStore();
  const agent = new Agent({ platform: 'android', agentVersion: '1.0.0', clock, store, tokenStore, uploader: fake, mapping: mapping('android'), uuid, random, env: 'dev', acknowledgeNotRealChild: true, consent: { method: 'stub_dev' }, bundledCatalogs: cat });
  return { clock, fake, agent, store, tokenStore };
}
/** pair + confirm + first poll: the agent is active */
async function activate(w) {
  w.fake.issueCode('K7QM-3XRP');
  await w.agent.pair({ code: 'K7QM3XRP', label: 'Test Phone' });
  const dev = [...w.fake.devices.keys()][0];
  w.fake.confirm(dev);
  await w.agent.tick();
  return dev;
}
const uploads = (w) => w.fake.log.filter((l) => l.operationId === 'uploadUsageBatch');
const stub503 = { status: 503, headers: {}, body: { error: { code: 'unavailable', message: 'x', request_id: 'r' } } };
/** user is active in `app` for `minutes` (input every minute) */
function use(w, app, minutes) {
  w.agent.foreground(app);
  for (let i = 0; i < minutes; i++) { w.agent.input(); w.clock.advance(MIN); }
  w.agent.input();
}

test('consent gate and dev guard: production refuses stub_dev; dev needs the not-a-real-child acknowledgement; default env is production', async () => {
  const clock = new Clock();
  const fake = new FakeUploader(clock);
  const mk = (o) => new Agent({ platform: 'android', agentVersion: '1.0.0', clock, store: new MemoryStore(), uploader: fake, mapping: mapping('android'), ...o });
  await assert.rejects(mk({ env: 'production', consent: { method: 'stub_dev' } }).pair({ code: 'x', label: 'x' }), /production/);
  await assert.rejects(mk({ consent: { method: 'stub_dev' }, acknowledgeNotRealChild: true }).pair({ code: 'x', label: 'x' }), /production/, 'env defaults to production');
  await assert.rejects(mk({ env: 'dev', consent: { method: 'stub_dev' } }).pair({ code: 'x', label: 'x' }), /acknowledgeNotRealChild/);
  await assert.rejects(mk({ env: 'dev', acknowledgeNotRealChild: true }).pair({ code: 'x', label: 'x' }), /consent/);
  assert.deepEqual(await mk({ env: 'production', consent: { method: 'parent_verified' } }).pair({ code: 'x', label: 'x' }), { ok: false, error: 'pairing_failed' }, 'a non-stub consent method passes the gate');
});

test('P4 base URL guard: dev needs acknowledgement and localhost or *.example.invalid; production needs https', () => {
  const ok = (o) => assertBaseUrlAllowed(o);
  assert.throws(() => ok({ baseUrl: 'http://localhost:8080/v1', env: 'dev' }), /acknowledge/);
  assert.throws(() => ok({ baseUrl: 'https://api.example.com/v1', env: 'dev', acknowledgeNotRealChild: true }), /localhost/);
  assert.throws(() => ok({ baseUrl: 'http://api.example.invalid/v1', env: 'dev', acknowledgeNotRealChild: true }), /plain http/);
  ok({ baseUrl: 'http://localhost:8080/v1', env: 'dev', acknowledgeNotRealChild: true });
  ok({ baseUrl: 'https://api.example.invalid/v1', env: 'dev', acknowledgeNotRealChild: true });
  assert.throws(() => ok({ baseUrl: 'http://api.example.com/v1', env: 'production' }), /https/);
  ok({ baseUrl: 'https://api.example.com/v1', env: 'production' });
  assert.throws(() => new HttpUploader({ baseUrl: 'https://api.example.com/v1', env: 'dev', acknowledgeNotRealChild: true }), /localhost/);
  assert.ok(new HttpUploader({ baseUrl: 'https://api.example.com/v1' }), 'env defaults to production, which accepts https');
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
  // P2: every first send is preceded by a config read
  for (const u of ups) { const i = w.fake.log.indexOf(u); assert.equal(w.fake.log[i - 1].operationId, 'getDeviceConfig'); }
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
    // nothing about a listed app is ever held locally: not in the counters, not in the stored file
    const stored = JSON.stringify(w.store.load().counters) + JSON.stringify(w.store.load().pending ?? null);
    for (const hay of [JSON.stringify(w.agent.sampler.toJSON()), stored]) assert.ok(!/helpline/i.test(hay), `never-upload app held locally: ${hay}`);
    assert.deepEqual(Object.keys(w.agent.sampler.days).length > 0, true);
    assert.ok(!text.includes('helpline') && !text.includes('Helpline') && !text.includes('Diary') && !text.includes('com.unlisted'), 'identities never leave the device');
    if (detail === 'category') { assert.deepEqual(Object.keys(items).sort(), ['games', 'other']); assert.ok(!('label' in items.games)); }
    else { assert.deepEqual(Object.keys(items).sort(), ['_other', 'com.example.testgame']); assert.equal(items['com.example.testgame'].label, 'Test Game', 'label from the catalog only'); assert.ok(!('label' in items._other)); }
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
      w.fake.failNextFor('uploadUsageBatch', stub503);
      const tok = w.agent.s.token;
      await w.agent.tick();
      assert.ok(w.agent.s.pending, 'a batch is queued');
      assert.ok(fs.existsSync(file));
      assert.ok(!fs.readFileSync(file, 'utf8').includes(tok), 'P5: the token is never in the JSON file');
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'P5: owner-only file');
      assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).counters.days);
      if (mode === 'revoke') w.fake.revoke(id); else w.fake.deleteDevice(id);
      w.clock.advance(HOUR); await w.agent.tick();
      assert.equal(w.agent.status, 'unpaired');
      assert.equal(fs.existsSync(file), false, 'local file deleted');
      assert.deepEqual(w.agent.sampler.days, {});
      assert.equal(w.agent.s.token, null);
      assert.equal(w.tokenStore.get(), null, 'secret store cleared');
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
  w.fake.failNextFor('uploadUsageBatch', { status: 429, headers: { 'Retry-After': '120' }, body: { error: { code: 'rate_limited', message: 'x', request_id: 'r' } } });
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
  w.fake.failNextFor('uploadUsageBatch', { status: 422, headers: {}, body: { error: { code: 'usage_invalid', message: 'x', request_id: 'r' } } });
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
  const agent2 = new Agent({ platform: 'android', agentVersion: '1.0.0', clock: w.clock, store, tokenStore: w.tokenStore, uploader: w.fake, mapping: mapping('android'), uuid, random: () => 0 });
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

test('config changes on the server are picked up BEFORE the build (P2); a race still ends in config_stale and a rebuild next hour', async () => {
  const w = world();
  const dev = await activate(w);
  use(w, GAME, 10);
  w.fake.setConfig({}); // config_version 13
  w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(uploads(w)[0].body.config_version, 13, 'built on the fresh config');
  assert.ok(Object.values(w.fake.usageTotals(dev))[0].games >= 10);
  // race: the config read returns an old copy, the server moved on
  const old = w.fake.config();
  w.fake.setConfig({}); // 14
  const realGet = w.fake.getConfig.bind(w.fake);
  w.fake.getConfig = async () => ({ status: 200, headers: {}, body: old });
  use(w, GAME, 10); w.clock.advance(HOUR); await w.agent.tick();
  w.fake.getConfig = realGet;
  assert.equal(w.agent.s.config.config_version, 14, 'config adopted from the stale response');
  assert.equal(w.agent.s.acked[Object.keys(w.agent.s.acked)[0]] !== undefined, true);
  const before = uploads(w).length;
  use(w, GAME, 3); w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(uploads(w).length, before + 1);
  assert.equal(uploads(w).at(-1).body.config_version, 14);
});

test('P2 consent withdrawn (app -> category): the next batch is category-only and a queued app-mode batch is discarded', async () => {
  const w = world({ detail: 'app' });
  await activate(w);
  use(w, GAME, 10);
  w.fake.failNextFor('uploadUsageBatch', stub503);
  w.clock.advance(HOUR); await w.agent.tick();
  const queued = w.agent.s.pending.batch;
  assert.equal(queued.usage_detail, 'app');
  assert.ok(JSON.stringify(queued).includes('com.example.testgame'));
  w.fake.setConfig({ usage_detail: 'category' }); // parent withdrew per-app consent
  w.clock.advance(HOUR); await w.agent.tick();
  const last = uploads(w).at(-1).body;
  assert.notEqual(last.batch_id, queued.batch_id);
  assert.equal(last.usage_detail, 'category');
  assert.ok(!JSON.stringify(last).includes('com.example'), 'no app names after consent withdrawal');
});

test('P2 every build and every send is preceded by a config read, at most one per 200 s', async () => {
  const w = world();
  await activate(w);
  for (let i = 0; i < 3; i++) { use(w, GAME, 5); w.clock.advance(HOUR); await w.agent.tick(); }
  const log = w.fake.log;
  for (const u of uploads(w)) assert.equal(log[log.indexOf(u) - 1].operationId, 'getDeviceConfig');
  const reads = log.filter((l) => l.operationId === 'getDeviceConfig').length;
  assert.ok(reads <= 4 + 3, `config reads stay low (${reads})`);
});

test('a never-upload list update erases local time in newly listed apps, discards the queued batch, and the next batch never contains them (D1)', async () => {
  const w = world();
  const dev = await activate(w);
  use(w, GAME, 10); use(w, { id: 'com.later.listed', osCategory: 'VIDEO' }, 10);
  w.fake.failNextFor('uploadUsageBatch', stub503);
  w.clock.advance(HOUR); await w.agent.tick();
  const queued = w.agent.s.pending.batch;
  assert.ok(JSON.stringify(queued).includes('video'));
  w.fake.neverUploadCatalog = { version: '2026-12-02', apps: { android: ['org.example.helpline', 'com.later.listed'], windows: [], macos: [] } };
  w.fake.setConfig({ never_upload_version: '2026-12-02' });
  w.clock.advance(HOUR); await w.agent.tick();
  assert.notEqual(w.agent.s.pending?.batch.batch_id, queued.batch_id, 'old batch dropped');
  assert.ok(w.agent.s.log.some((l) => /never-upload list/.test(l.msg)));
  const last = uploads(w).at(-1).body;
  assert.equal(last.never_upload_version, '2026-12-02');
  assert.ok(!JSON.stringify(last).includes('video'));
  assert.ok(!JSON.stringify(w.agent.sampler.toJSON()).includes('com.later.listed'));
  assert.ok(!JSON.stringify(w.store.load().counters).includes('com.later.listed'));
  assert.equal(Object.values(w.fake.usageTotals(dev))[0].video ?? 0, 0);
});

test('D1 a config adoption alone (rotation, catalog bump) keeps the queued batch: same batch_id and seq are resent', async () => {
  const w = world();
  await activate(w);
  use(w, GAME, 10);
  w.fake.failNextFor('uploadUsageBatch', stub503);
  w.clock.advance(HOUR); await w.agent.tick();
  const queued = JSON.stringify(w.agent.s.pending.batch);
  const seqBefore = w.agent.s.seq;
  const sentBefore = uploads(w).length;
  w.fake.setConfig({ catalog_version: 'v2' });
  w.fake.categories = { ...w.fake.categories, version: 'v2' };
  w.agent.s.tokenIssuedAt = w.clock.now() - 91 * 86400000; // rotation due: _finishRotation adopts the config
  w.clock.advance(5 * MIN); await w.agent.tick();
  assert.equal(w.agent.s.token === w.tokenStore.get().token, true);
  const sent = uploads(w);
  assert.equal(sent.length, sentBefore + 1, 'the queued batch was sent again');
  assert.equal(JSON.stringify(sent.at(-1).body), queued, 'the identical batch was resent, not replaced');
  assert.equal(w.agent.s.seq, seqBefore, 'no new seq without a 2xx/4xx');
});

test('batches are not built or sent, and collection stops, while the local catalog version differs from the config (fail closed)', async () => {
  const w = world();
  await activate(w);
  use(w, GAME, 10);
  w.fake.setConfig({ catalog_version: '2026-12-03' }); // but the catalog endpoint still serves 2026-12-01
  for (let i = 0; i < 3; i++) { w.clock.advance(HOUR); await w.agent.tick(); }
  assert.equal(uploads(w).length, 0);
  assert.equal(w.agent.sampler.collecting, false);
  w.fake.categories = { ...w.fake.categories, version: '2026-12-03' };
  w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(uploads(w).length, 1);
  assert.equal(w.agent.sampler.collecting, true);
});

test('P3 collection starts only after a never-upload list for this platform has been fetched; nothing is held locally before', async () => {
  const empty = catalogs({ apps: { 'com.example.testgame': 'games' }, never: [] });
  const w = world({ cat: empty });
  await activate(w);
  assert.equal(w.agent.status, 'active');
  assert.equal(w.agent.sampler.collecting, false, 'empty list: not collecting');
  use(w, GAME, 5); use(w, { id: 'org.example.helpline', label: 'Helpline' }, 30);
  await w.agent.tick();
  assert.deepEqual(w.agent.sampler.days, {});
  assert.ok(!/helpline/i.test(JSON.stringify(w.store.load().counters)));
  assert.equal(uploads(w).length, 0);
  // unfetched: the list endpoint is down
  w.fake.neverUpload = null;
  w.fake.neverUploadCatalog = { version: '2026-12-02', apps: { android: ['org.example.helpline'], windows: [], macos: [] } };
  w.fake.setConfig({ never_upload_version: '2026-12-02' });
  w.fake.failNextFor('getNeverUploadCatalog', stub503);
  w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(w.agent.sampler.collecting, false, 'fetch failed: still not collecting');
  // fetched: collection begins, and the listed app is still never counted
  w.clock.advance(6 * MIN); await w.agent.tick();
  assert.equal(w.agent.sampler.collecting, true);
  use(w, { id: 'org.example.helpline', label: 'Helpline' }, 5); use(w, GAME, 5);
  assert.ok(!/helpline/i.test(JSON.stringify(w.agent.sampler.toJSON())));
  assert.ok(Object.keys(w.agent.sampler.days).length > 0);
});

test('P1 data older than 8 dates is deleted unsent; app metadata and acknowledgements are pruned with it', async () => {
  const stub = {
    getConfig: async () => ({ status: 200, headers: {}, body: CONFIG12 }),
    upload: async (t, k, b) => ({ status: 200, headers: {}, body: { batch_id: b.batch_id, accepted_days: b.days.map((d) => d.day), rejected_days: [], config: CONFIG12 } }),
  };
  const clock = new Clock();
  const a = activeAgent({ clock, uploader: stub, cats, days: { '2026-11-20': { 'com.old.secret': 5 }, '2026-12-09': { 'com.example.testgame': 5 } }, apps: { 'com.old.secret': { osCategory: 'GAME' }, 'com.example.testgame': { osCategory: 'GAME' } }, extra: { acked: { '2026-11-20': 'h' } }, uuid });
  await a.tick();
  assert.deepEqual(Object.keys(a.sampler.days), ['2026-12-09']);
  assert.deepEqual(Object.keys(a.sampler.apps), ['com.example.testgame']);
  assert.equal(a.s.acked['2026-11-20'], undefined);
  assert.ok(!JSON.stringify(a.store.load()).includes('com.old.secret'));
});

test('P5/P6 the secret store holds the token; losing it wipes the agent; host-supplied labels are never kept or sent', async () => {
  const w = world();
  await activate(w);
  use(w, { id: 'com.example.testgame', label: 'Evil Window Title - Private Chat', osCategory: 'GAME' }, 10);
  w.clock.advance(HOUR); await w.agent.tick();
  const body = uploads(w)[0].body;
  assert.ok(!JSON.stringify(body).includes('Evil'));
  assert.ok(!JSON.stringify(w.store.load()).includes('Evil'));
  assert.ok(!w.store.doc.includes(w.tokenStore.get().token), 'token not in the store document');
  const lost = new Agent({ platform: 'android', agentVersion: '1.0.0', clock: w.clock, store: w.store, tokenStore: new MemoryTokenStore(), uploader: w.fake, mapping: mapping('android') });
  assert.equal(lost.status, 'unpaired');
  assert.equal(w.store.load(), null, 'local data wiped when the secret store has no token');
});

test('D2 a clock that goes backwards re-anchors the build floor and token age instead of stalling', async () => {
  const w = world();
  await activate(w);
  use(w, GAME, 5); w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(uploads(w).length, 1);
  w.clock.advance(-3 * HOUR); // wall clock corrected by 3 hours
  w.agent.s.tokenIssuedAt = w.clock.now() + 10 * 86400000;
  use(w, GAME, 5); await w.agent.tick();
  assert.ok(w.agent.s.lastBuildAt <= w.clock.now());
  assert.ok(w.agent.s.tokenIssuedAt <= w.clock.now());
  w.clock.advance(HOUR + MIN); use(w, GAME, 2); await w.agent.tick();
  assert.equal(uploads(w).length, 2, 'next build one hour after the corrected clock, not three');
});

test('D3 malformed Retry-After falls back to the default instead of NaN', async () => {
  for (const bad of ['soon', '', '-5', '0', 'NaN', undefined, 'Wed, 21 Oct 2026 07:28:00 GMT']) assert.equal(retryAfterMs({ headers: bad === undefined ? {} : { 'Retry-After': bad } }, 777), 777, String(bad));
  assert.equal(retryAfterMs({ headers: { 'retry-after': '120' } }, 777), 120000);
  const w = world();
  await activate(w);
  use(w, GAME, 5);
  w.fake.failNextFor('uploadUsageBatch', { status: 429, headers: { 'Retry-After': 'soon' }, body: { error: { code: 'rate_limited', message: 'x', request_id: 'r' } } });
  w.clock.advance(HOUR); await w.agent.tick();
  assert.equal(w.agent.s.pending.nextAttemptAt, w.clock.now() + 60000);
  assert.ok(Number.isFinite(w.agent.s.pending.nextAttemptAt));
  // pairing 429
  const clock = new Clock();
  const fake = new FakeUploader(clock);
  fake.failNextFor('pairDevice', { status: 429, headers: { 'Retry-After': 'x' }, body: { error: { code: 'rate_limited', message: 'x', request_id: 'r' } } });
  const ag = new Agent({ platform: 'android', agentVersion: '1', clock, store: new MemoryStore(), uploader: fake, mapping: mapping('android'), env: 'dev', acknowledgeNotRealChild: true, consent: { method: 'stub_dev' } });
  assert.deepEqual(await ag.pair({ code: 'x', label: 'x' }), { ok: false, error: 'rate_limited', retryAfterSec: null });
});

test('D3 config polls honour Retry-After while pending', async () => {
  const w = world();
  w.fake.issueCode(); await w.agent.pair({ code: 'K7QM3XRP', label: 'p' });
  w.fake.failNextFor('getDeviceConfig', { status: 429, headers: { 'Retry-After': '900' }, body: { error: { code: 'rate_limited', message: 'x', request_id: 'r' } } });
  await w.agent.tick();
  assert.equal(w.agent.s.configPollAt, w.clock.now() + 900000);
});

test('D4 programming errors are not swallowed: only NetworkError is handled', async () => {
  const w = world();
  await activate(w);
  use(w, GAME, 5); w.clock.advance(HOUR);
  w.fake.upload = async () => { throw new TypeError('bug'); };
  await assert.rejects(w.agent.tick(), TypeError);
  const w2 = world();
  await activate(w2);
  w2.agent.s.tokenIssuedAt = w2.clock.now() - 91 * 86400000;
  const real = w2.fake.getConfig.bind(w2.fake);
  let calls = 0;
  w2.fake.getConfig = async (t) => { if (++calls >= 1) throw new TypeError('bug'); return real(t); };
  await assert.rejects(w2.agent.tick(), TypeError);
});

test('D5 lock and sleep state survive a restart (no counting after restarting while locked)', async () => {
  const w = world();
  await activate(w);
  w.agent.foreground(GAME); w.agent.lock();
  await w.agent.tick();
  const again = new Agent({ platform: 'android', agentVersion: '1.0.0', clock: w.clock, store: w.store, tokenStore: w.tokenStore, uploader: w.fake, mapping: mapping('android') });
  assert.equal(again.sampler.locked, true);
  again.foreground(GAME);
  for (let i = 0; i < 5; i++) { w.clock.advance(MIN); again.input(); }
  assert.deepEqual(again.sampler.days, {});
});

test('a rotated token that fails verification falls back to the old one and retries rotation in an hour', async () => {
  const w = world();
  await activate(w);
  w.agent.s.tokenIssuedAt = w.clock.now() - 91 * 86400000;
  const real = w.fake.getConfig.bind(w.fake);
  let n = 0;
  w.fake.getConfig = async (t) => (t.startsWith('dvt_FAKE') && t !== w.agent.s.token ? { status: 401, headers: {}, body: { error: { code: 'unauthorized' } } } : real(t));
  const old = w.agent.s.token;
  await w.agent.tick();
  void n;
  assert.equal(w.agent.s.token, old);
  assert.equal(w.agent.s.nextToken, null);
  assert.equal(w.agent.s.rotateRetryAt, w.clock.now() + HOUR);
  assert.equal(w.fake.log.filter((l) => l.operationId === 'rotateDeviceToken').length, 1);
  w.clock.advance(30 * MIN); await w.agent.tick();
  assert.equal(w.fake.log.filter((l) => l.operationId === 'rotateDeviceToken').length, 1, 'no retry before the hour');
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
  const again = new Agent({ platform: 'android', agentVersion: '1.0.0', clock: w.clock, store, tokenStore: w.tokenStore, uploader: w.fake, mapping: mapping('android'), uuid });
  assert.equal(again.status, 'active');
  assert.deepEqual(again.sampler.days, w.agent.sampler.days);
  void T0;
});
