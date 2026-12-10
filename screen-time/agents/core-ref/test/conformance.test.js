// Conformance: replay the frozen fixtures (contract v0.2.1) two ways.
//  A. WIRE: fixture requests are sent to FakeUploader, which must answer as the fixture's response shows.
//  B. AGENT: the Agent is driven so that it MAKES the fixture's requests (method, path, headers, body), and must
//     handle the fixture's responses as the spec says. Requests that only a broken agent could make (negative steps, a
//     pending device uploading) are never expected from the agent; they are covered in A.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeUploader } from '../src/fake-uploader.js';
import { Agent } from '../src/agent.js';
import { MemoryStore } from '../src/store.js';
import { Clock, FixtureServer, OPS, CONTRACT, fixture, mapping, catalogs, activeAgent, cfgStep, CONFIG12, TOKEN1, TOKEN2, MIN, HOUR } from '../testkit/helpers.js';

const FILES = fs.readdirSync(path.join(CONTRACT, 'fixtures')).filter((f) => /^\d\d-.*\.json$/.test(f)).sort();
const clone = (x) => JSON.parse(JSON.stringify(x));
const iso0 = (s) => Date.parse(s);

test('fixtures: ten flows are present', () => assert.equal(FILES.length, 10));

test('operation table (method + path) matches openapi.yaml', () => {
  const lines = fs.readFileSync(path.join(CONTRACT, 'openapi.yaml'), 'utf8').split('\n');
  let curPath = null; let method = null;
  const found = {};
  for (const l of lines) {
    let m;
    if ((m = /^  (\/[^:]*):\s*$/.exec(l))) { curPath = m[1]; method = null; }
    else if ((m = /^    (get|post|put|patch|delete):\s*$/.exec(l))) method = m[1].toUpperCase();
    else if ((m = /^      operationId: (\w+)/.exec(l))) found[m[1]] = [method, curPath];
  }
  for (const [op, [mth, p]] of Object.entries(OPS)) assert.deepEqual(found[op], [mth, p], op);
});

// ---------------------------------------------------------------- A. wire conformance
const IGNORE = new Set(['device_id', 'device_token', 'rotated_at']);
const strip = (v) => (Array.isArray(v) ? v.map(strip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !IGNORE.has(k)).map(([k, x]) => [k, strip(x)])) : v);
const DEVICE_OPS = new Set(['pairDevice', 'getDeviceConfig', 'uploadUsageBatch', 'rotateDeviceToken']);

async function wireReplay(file) {
  const fx = fixture(file);
  const first = fx.steps.find((s) => s.request?.body?.sent_at);
  const clock = new Clock(file.startsWith('01') ? iso0('2026-12-09T09:00:30Z') : iso0(first?.request.body.sent_at ?? '2026-12-09T17:00:04Z'));
  const cat = catalogs({ apps: { 'com.example.testgame': 'games', 'com.example.testvideo': 'video' } });
  const fake = new FakeUploader(clock, { categories: { ...cat.categories, apps: { android: cat.categories.apps.android, windows: cat.categories.apps.android, macos: cat.categories.apps.android } } });
  const alias = new Map(); // fixture token -> actual token
  const ensure = (tok) => {
    if (!alias.has(tok)) { alias.set(tok, tok); if (!fake.tokens.has(tok)) fake.adoptDevice({ token: tok }); }
    return alias.get(tok);
  };
  const deviceOf = (tok) => fake.tokens.get(alias.get(tok)).id;
  let device = 0; let ran = 0;
  for (const step of fx.steps) {
    const { operationId: op, request: rq = {}, response: rs } = step;
    if (op === 'createPairingCode') { fake.issueCode(rs.body.code); continue; }
    if (op === 'confirmDevice') { fake.confirm([...fake.devices.keys()].at(-1)); continue; }
    if (!DEVICE_OPS.has(op)) continue;
    device += 1;
    const tok = rq.headers?.Authorization?.replace('Bearer ', '');
    // the server's state before the step, as the fixture's own response shows it
    const cfg = rs.status === 200 ? (rs.body.config ?? (op === 'getDeviceConfig' ? rs.body : null)) : null;
    if (cfg) fake._config = clone(cfg);
    if (rq.body?.sent_at) clock.set(rq.body.sent_at);
    if (tok && op !== 'pairDevice') ensure(tok);
    if (rs.status === 401 && rs.body.error.code === 'device_revoked') fake.revoke(deviceOf(tok));
    if (rs.status === 429) fake.failNext(rs); // rate limits are exercised in fake-uploader.test.js; here the response is injected
    let res;
    const real = tok ? alias.get(tok) ?? tok : undefined;
    if (op === 'pairDevice') res = await fake.pair(rq.body);
    else if (op === 'getDeviceConfig') res = await fake.getConfig(real);
    else if (op === 'rotateDeviceToken') res = await fake.rotateToken(real);
    else res = await fake.upload(real, rq.headers['Idempotency-Key'], rq.body);
    ran += 1;
    // compare
    const where = `${file} "${step.label}"`;
    assert.equal(res.status, rs.status, `${where}: status`);
    for (const [k, v] of Object.entries(rs.headers ?? {})) assert.equal(res.headers[k], v, `${where}: header ${k}`);
    if (!rs.headers?.['Idempotent-Replay']) assert.equal(res.headers['Idempotent-Replay'], undefined, `${where}: spurious replay header`);
    if (rs.body?.error) assert.equal(res.body.error.code, rs.body.error.code, `${where}: error code`);
    else assert.deepEqual(strip(res.body), strip(rs.body), `${where}: body`);
    if (res.body?.device_token && rs.body?.device_token) alias.set(rs.body.device_token, res.body.device_token);
    if (res.body?.device_id) alias.set('device', res.body.device_id);
  }
  return { device, ran };
}

for (const file of FILES) {
  test(`A. wire ${file}: FakeUploader answers the fixture's device requests as the fixture shows`, async (t) => {
    const fx = fixture(file);
    if (!fx.steps.some((s) => DEVICE_OPS.has(s.operationId))) { t.skip('parent-side flow only; the device agent makes no request in it'); return; }
    const { ran } = await wireReplay(file);
    assert.ok(ran > 0);
  });
}

// ---------------------------------------------------------------- B. agent conformance
const sentHash = (b) => Object.fromEntries(b.days.map((d) => [d.day, JSON.stringify(d.items)]));
const uuids = (...ids) => () => ids.shift();
const GT = catalogs({ apps: { 'com.g': 'games', 'com.v': 'video' } });
const NOW9 = '2026-12-09T17:00:04Z';
const NOW10 = '2026-12-10T17:00:04Z';

/** Put a fixture request into the agent's queue exactly as a restart would find it. */
function prime(agent, body) {
  agent.s.seq = body.seq;
  agent.s.configCheckedAt = agent.clock.now(); // config was just read (GAP-5), so only the send is expected
  agent.s.pending = { batch: clone(body), hashes: sentHash(body), attempts: 0, nextAttemptAt: 0 };
}
const withServer = (agent, steps) => { const s = new FixtureServer(steps); agent.uploader = s; return s; };

test('B. 01 pair: no collection or upload while pending (403 polls); the next 5-minute poll after confirmation activates; failures and throttling are reported', async () => {
  const fx = fixture('01-pair-device.json');
  const [, pairStep, pendingCfg, , , , , confirmedCfg, wrongCode, throttled, malformed] = fx.steps;
  const clock = new Clock(iso0('2026-12-09T09:00:30Z'));
  const server = new FixtureServer([pairStep, pendingCfg]);
  const agent = new Agent({ platform: 'windows', agentVersion: '1.0.0', clock, store: new MemoryStore(), uploader: server, mapping: mapping('windows'), env: 'dev', acknowledgeNotRealChild: true, consent: { method: 'stub_dev' }, bundledCatalogs: catalogs({ platform: 'windows' }) });
  await agent.pair({ code: 'k7qm3xrp', label: 'Test Family PC', osAccountHint: 'testchilda' });
  await agent.tick(); server.done();
  agent.foreground({ id: 'game.exe' }); agent.input(); clock.advance(MIN); agent.input();
  assert.deepEqual(agent.sampler.days, {}, 'nothing collected while pending');
  clock.advance(5 * MIN);
  server.queue.push({ step: confirmedCfg });
  await agent.tick(); server.done();
  assert.equal(agent.status, 'active');
  assert.deepEqual(agent.s.config, confirmedCfg.response.body);
  // failure paths use fresh agents
  const mk = (step) => new Agent({ platform: 'windows', agentVersion: '1.0.0', clock, store: new MemoryStore(), uploader: new FixtureServer([step]), mapping: mapping('windows'), env: 'dev', acknowledgeNotRealChild: true, consent: { method: 'stub_dev' } });
  assert.deepEqual(await mk(wrongCode).pair({ code: 'ZZZZ-ZZZZ', label: 'Test Family PC' }), { ok: false, error: 'pairing_failed' });
  assert.deepEqual(await mk(throttled).pair({ code: 'ZZZZ-ZZZY', label: 'Test Family PC' }), { ok: false, error: 'rate_limited', retryAfterSec: 3600 });
  assert.deepEqual(await mk(malformed).pair({ code: 12345, label: 'Test Family PC' }), { ok: false, error: 'pairing_failed' });
});

test('B. 02 upload: per-day rejection reasons drive the documented agent actions; a stale config is adopted, not retried at once', async () => {
  const [ok, stale, empty] = fixture('02-upload-with-rejected-days.json').steps;
  const clock = new Clock(iso0(NOW9));
  const agent = activeAgent({ clock, uploader: {}, cats: GT, seq: 213, days: { '2026-12-09': { 'com.g': 47 }, '2026-12-08': { 'com.g': 900 }, '2026-12-07': { 'com.g': 5 }, '2026-12-01': { 'com.g': 5 } } });
  prime(agent, ok.request.body);
  const s1 = withServer(agent, [ok]);
  await agent.tick(); s1.done();
  assert.deepEqual(Object.keys(agent.sampler.days), ['2026-12-09'], 'rejected days are dropped locally');
  assert.deepEqual(Object.keys(agent.s.acked), ['2026-12-09']);
  assert.equal(agent.s.pending, null);
  assert.equal(agent.s.log.filter((l) => /rejected/.test(l.msg)).length, 2, 'value_out_of_range and invalid_key are logged locally');
  // stale
  const a2 = activeAgent({ clock, uploader: {}, cats: GT, seq: 214, days: { '2026-12-09': { 'com.g': 47 } }, config: { ...CONFIG12, config_version: 11 } });
  prime(a2, stale.request.body);
  const s2 = withServer(a2, [stale]);
  await a2.tick(); s2.done();
  assert.equal(a2.s.config.config_version, 12, 'server config adopted');
  assert.deepEqual(Object.keys(a2.sampler.days), ['2026-12-09'], 'the day is kept for rebuild');
  assert.equal(a2.s.acked['2026-12-09'], undefined);
  // 422
  const a3 = activeAgent({ clock, uploader: {}, cats: GT, seq: 215 });
  prime(a3, empty.request.body);
  const s3 = withServer(a3, [empty]);
  await a3.tick(); s3.done();
  assert.equal(a3.s.pending, null, 'logged and dropped');
  assert.ok(a3.s.log.some((l) => /422/.test(l.msg)));
});

test('B. 03 offline replay: the agent builds the fixture batch, resends the IDENTICAL batch after a lost response, adopts the replay\'s newer config, then builds seq+1 with a new batch_id', async () => {
  const [first, replay, conflict, , , next, limited] = fixture('03-offline-replay.json').steps;
  const clock = new Clock(iso0(NOW9));
  const agent = activeAgent({ clock, uploader: {}, cats: GT, seq: 299, days: { '2026-12-09': { 'com.g': 47, 'com.v': 22 } }, uuid: uuids('1299095a-4167-4d56-95c1-011c4ffe38bb', '1d80e231-cdb3-41ca-b11b-d3f5c045fde3'), random: () => 0 });
  let server = withServer(agent, [cfgStep(TOKEN1, CONFIG12), { step: first, lose: true }]);
  await agent.tick(); server.done(); // request equals the fixture request; the response is lost
  assert.ok(agent.s.pending, 'queued for retry');
  server = withServer(agent, [replay]);
  clock.advance(1000); await agent.tick(); server.done(); // identical body, key == batch_id
  assert.equal(agent.s.pending, null);
  assert.equal(agent.s.config.config_version, 13, 'config from the replay response is adopted');
  // an hour (and a day) later, more usage: running totals, new id, seq + 1
  agent.sampler.days['2026-12-09'] = { 'com.g': 50 * MIN, 'com.v': 22 * MIN };
  agent.sampler.days['2026-12-10'] = { 'com.g': 3 * MIN };
  clock.set('2026-12-10T10:00:04Z');
  const expected = clone(next);
  const sentAt = '2026-12-10T10:00:04Z';
  expected.request.body.sent_at = sentAt; // the fixture's sent_at (12-09 17:00Z) predates its own 12-10 day; see GAPS.md GAP-6
  server = withServer(agent, [cfgStep(TOKEN1, replay.response.body.config), expected]);
  await agent.tick(); server.done();
  assert.equal(agent.s.pending, null);
  assert.deepEqual(Object.keys(agent.s.acked), ['2026-12-09', '2026-12-10']);
  // 429 and conflict handling on the fixture's own requests
  const a2 = activeAgent({ clock, uploader: {}, cats: GT });
  prime(a2, limited.request.body);
  server = withServer(a2, [limited]);
  await a2.tick(); server.done();
  assert.equal(a2.s.pending.nextAttemptAt, clock.now() + 120000, 'Retry-After honoured');
  clock.advance(60000); await a2.tick(); // no request: the queue is empty and FixtureServer would throw
  const a3 = activeAgent({ clock, uploader: {}, cats: GT });
  prime(a3, conflict.request.body);
  server = withServer(a3, [conflict]);
  await a3.tick(); server.done();
  assert.equal(a3.s.pending, null, '409 idempotency_conflict: use a new key');
});

test('B. 05 token rotation: rotate with the old token, verify the new one with a config read, then use it', async () => {
  const fx = fixture('05-token-rotation.json');
  const [rotate, , , firstUseNew] = fx.steps;
  const clock = new Clock(iso0('2026-12-09T09:05:00Z'));
  const agent = activeAgent({ clock, uploader: {}, token: TOKEN1, config: CONFIG12 });
  agent.s.tokenIssuedAt = clock.now() - 91 * 86400000;
  const server = withServer(agent, [rotate, firstUseNew]);
  await agent.tick(); server.done();
  assert.equal(agent.s.token, TOKEN2);
  assert.equal(agent.s.nextToken, null);
  assert.equal(agent.s.tokenIssuedAt, clock.now());
  assert.equal(agent.status, 'active');
});

test('B. 05/06 a 401 (device_revoked or unauthorized) wipes everything', async () => {
  for (const [file, idx] of [['06-consent-withdrawal.json', 6], ['05-token-rotation.json', 4]]) {
    const step = fixture(file).steps[idx];
    assert.equal(step.response.status, 401);
    const clock = new Clock(iso0(NOW9));
    const agent = activeAgent({ clock, uploader: {}, cats: GT, token: step.request.headers.Authorization.replace('Bearer ', ''), days: { '2026-12-09': { 'com.g': 5 } } });
    agent.s.status = 'pending_confirm'; // the fixture step is a config poll
    agent.s.configPollAt = 0;
    const server = withServer(agent, [step]);
    await agent.tick(); server.done();
    assert.equal(agent.status, 'unpaired', file);
    assert.deepEqual(agent.sampler.days, {});
    assert.equal(agent.s.token, null);
    assert.equal(agent.store.load(), null, 'store wiped');
  }
});

test('B. 09 deleted ranges: a `deleted` day is wiped locally; a stale upload adopts the range and drops the deleted day\'s counters', async () => {
  const [, , uploaded, stale] = fixture('09-delete-all-usage-and-deleted-days.json').steps;
  const clock = new Clock(iso0(NOW10));
  // the deleted rejection
  const a = activeAgent({ clock, uploader: {}, cats: GT, days: { '2026-12-09': { 'com.g': 47 }, '2026-12-10': { 'com.v': 10 } }, config: { ...CONFIG12, config_version: 15 }, extra: { appliedDeletions: ['2026-12-03|2026-12-10|2026-12-10T12:00:00Z'] } });
  prime(a, uploaded.request.body);
  let server = withServer(a, [uploaded]);
  await a.tick(); server.done();
  assert.deepEqual(Object.keys(a.sampler.days), ['2026-12-10'], 'the deleted past day is wiped, today (holding deleted_at) is kept');
  assert.deepEqual(Object.keys(a.s.acked), ['2026-12-10']);
  // stale: the agent builds the fixture request itself from its counters
  const b = activeAgent({ clock, uploader: {}, cats: GT, seq: 400, days: { '2026-12-10': { 'com.v': 12 } }, config: { ...CONFIG12, config_version: 14 }, uuid: uuids('d23f0824-128b-4f33-8c5c-7fd0a6a3a450') });
  server = withServer(b, [cfgStep(TOKEN1, { ...CONFIG12, config_version: 14 }, 'config read just before the parent deleted usage'), stale]);
  await b.tick(); server.done();
  assert.equal(b.s.config.config_version, 15);
  assert.deepEqual(b.s.config.deleted_ranges, stale.response.body.config.deleted_ranges);
  assert.deepEqual(b.sampler.days, {}, 'GAP-4: usage on the day holding deleted_at restarts from zero');
  assert.equal(b.s.pending, null);
});

test('B. 10 app mode: the agent builds the fixture upload (named catalogued apps with labels, one _other, never-upload dropped); `_other` with a label is a dropped day', async () => {
  const [, upload, bad] = fixture('10-app-mode-upload.json').steps;
  const cfg = fixture('10-app-mode-upload.json').steps[0].response.body;
  const cats = catalogs({ apps: { 'com.example.testgame': 'games', 'com.example.testvideo': 'video' }, never: ['org.example.helpline'], labels: { 'com.example.testgame': 'Test Game', 'com.example.testvideo': 'Test Video' } });
  const clock = new Clock(iso0(NOW10));
  const agent = activeAgent({
    clock, uploader: {}, cats, config: cfg, seq: 499, uuid: uuids('9531985d-5d9d-49f8-9818-e811892f902b'),
    days: { '2026-12-10': { 'com.example.testgame': 47, 'com.example.testvideo': 22, 'com.unlisted.a': 5, 'com.unlisted.b': 4, 'org.example.helpline': 30 } },
    apps: { 'com.example.testgame': {}, 'com.example.testvideo': {}, 'com.unlisted.a': {}, 'com.unlisted.b': {} },
  });
  let server = withServer(agent, [cfgStep(TOKEN1, cfg), upload]);
  await agent.tick(); server.done();
  assert.deepEqual(Object.keys(agent.s.acked), ['2026-12-10']);
  const a2 = activeAgent({ clock, uploader: {}, cats, config: cfg, days: { '2026-12-10': { 'com.x': 9 } } });
  prime(a2, bad.request.body);
  server = withServer(a2, [bad]);
  await a2.tick(); server.done();
  assert.deepEqual(a2.sampler.days, {});
  assert.ok(a2.s.log.some((l) => /invalid_key/.test(l.msg)));
});
