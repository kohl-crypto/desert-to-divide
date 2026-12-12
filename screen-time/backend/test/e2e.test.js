// End-to-end: a real HTTP server on a random localhost port, driven by the core-ref device agent (HttpUploader),
// then the same scenario against core-ref's FakeUploader to check parity of what the agent sees.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Agent, FakeUploader, HttpUploader, MemoryStore, MemoryTokenStore } from '../../agents/core-ref/src/index.js';
import { world, serve, Clock, testCatalogs, NEVER } from '../testkit/world.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60000; const HOUR = 3600000;
const windowsMapping = JSON.parse(fs.readFileSync(path.resolve(here, '../../agents/core-ref/mapping/windows.json'), 'utf8'));
const GAME = { id: 'com.example.testgame', label: 'Test Game' };

function use(agent, clock, app, minutes) {
  agent.foreground(app);
  for (let i = 0; i < minutes; i++) { agent.input(); clock.advance(MIN); }
  agent.input();
}
const mkAgent = (clock, uploader) => new Agent({
  platform: 'windows', agentVersion: '1.0.0', clock, store: new MemoryStore(), tokenStore: new MemoryTokenStore(), uploader, mapping: windowsMapping,
  env: 'dev', acknowledgeNotRealChild: true, consent: { method: 'stub_dev' }, random: () => 0.5,
});

/** The shared scenario. `env` supplies the server side: issueCode, confirm, revoke, totals. */
async function scenario(clock, agent, env) {
  const out = { statuses: [] };
  const code = await env.issueCode();
  out.pair = await agent.pair({ code, label: 'Test PC' });
  out.statuses.push(agent.status);
  use(agent, clock, GAME, 30); // child plays while pending: nothing may be collected
  await agent.tick();
  out.pendingCollected = Object.keys(agent.sampler.days).length;
  await env.confirm();
  clock.advance(5 * MIN); await agent.tick();
  out.statuses.push(agent.status);
  use(agent, clock, GAME, 20);
  use(agent, clock, { id: NEVER, label: 'Helpline' }, 10); // never uploaded, never counted
  use(agent, clock, { id: 'com.unlisted.app', label: 'Unlisted' }, 5); // time kept as `other`, identity dropped
  clock.advance(HOUR); await agent.tick();
  out.totals1 = await env.totals();
  use(agent, clock, GAME, 15);
  clock.advance(HOUR); await agent.tick();
  out.totals2 = await env.totals();
  await env.revoke();
  use(agent, clock, GAME, 5);
  clock.advance(HOUR); await agent.tick();
  out.statuses.push(agent.status);
  out.wipes = agent.wipes;
  out.countersAfter = Object.keys(agent.sampler.days).length;
  return out;
}

test('e2e over HTTP: pair, confirm, collect, upload, parent sees usage and the auto request, approves, balance changes, revoke, agent gets 401 and wipes', async () => {
  const clock = new Clock();
  const w = world({ clock });
  const srv = await serve(w);
  try {
    const owner = w.mintParent('owner-e2e');
    assert.equal((await w.api('POST', '/families', { token: owner })).status, 201);
    await w.api('POST', '/families/me/consent', { token: owner, body: { scope: 'base', method: 'stub_dev', policy_version: '2026-12' } });
    const child = (await w.api('POST', '/children', { token: owner, body: { display_name: 'Test Child', age_band: '13_15', time_zone: 'Europe/Tallinn' } })).body;
    assert.equal((await w.api('PUT', '/families/me/settings', { token: owner, body: { usage_to_balance: 'propose' } })).status, 200);
    let deviceId;
    const agent = mkAgent(clock, new HttpUploader({ baseUrl: srv.baseUrl, env: 'dev', acknowledgeNotRealChild: true }));
    const env = {
      issueCode: async () => (await w.api('POST', `/children/${child.id}/pairing-codes`, { token: owner })).body.code,
      confirm: async () => {
        const list = (await w.api('GET', `/children/${child.id}/devices`, { token: owner })).body.items;
        assert.equal(list[0].status, 'pending_confirm'); deviceId = list[0].id;
        assert.equal((await w.api('POST', `/devices/${deviceId}/confirm`, { token: owner })).status, 200);
      },
      totals: async () => {
        const r = (await w.api('GET', `/children/${child.id}/usage`, { token: owner, query: { group: 'key' } })).body;
        return Object.fromEntries((r.days[0]?.items ?? []).map((i) => [i.key, i.minutes]));
      },
      revoke: async () => {
        // before revoking: the parent sees the auto request, tops up the balance and approves it
        const pend = (await w.api('GET', '/families/me/requests', { token: owner, query: { status: 'pending' } })).body.items;
        assert.equal(pend.length, 1, 'exactly one rolling auto request');
        assert.equal(pend[0].source, 'auto_usage');
        const total = Object.values(await env.totals()).reduce((a, b) => a + b, 0);
        assert.equal(pend[0].minutes, total, 'the request equals tracked usage');
        const adj = await w.api('POST', `/children/${child.id}/adjustments`, { token: owner, body: { delta_min: 200 }, headers: { 'idempotency-key': w.uuid() } });
        assert.equal(adj.body.balance_min, 200);
        const ap = await w.api('POST', `/requests/${pend[0].id}/approve`, { token: owner, body: { expected_version: pend[0].version } });
        assert.equal(ap.status, 200);
        assert.equal(ap.body.balance_min, 200 - total, 'balance dropped by the tracked minutes');
        assert.equal((await w.api('DELETE', `/devices/${deviceId}`, { token: owner, query: { delete_usage: 'true' } })).status, 204);
      },
    };
    const out = await scenario(clock, agent, env);
    assert.deepEqual(out.statuses, ['pending_confirm', 'active', 'unpaired']);
    assert.equal(out.pendingCollected, 0, 'nothing collected before confirmation');
    // 20 min game + 5 min unlisted (other); the 10 helpline minutes are in neither (idle tail adds at most 2 minutes)
    assert.ok(out.totals1.games >= 20 && out.totals1.games <= 22, JSON.stringify(out.totals1));
    assert.ok(out.totals1.other >= 5 && out.totals1.other <= 7, JSON.stringify(out.totals1));
    assert.deepEqual(Object.keys(out.totals1).sort(), ['games', 'other']);
    assert.ok(out.totals2.games >= out.totals1.games + 15 && out.totals2.games <= out.totals1.games + 17, 'totals, not deltas');
    assert.equal(out.wipes, 1);
    assert.equal(out.countersAfter, 0, 'agent wiped local usage on 401');
    // the revoked device's usage was deleted and the audit log tells the story
    assert.deepEqual(w.core.usageRows(child.id), []);
    const actions = (await w.api('GET', '/families/me/audit-events', { token: owner, query: { limit: '200' } })).body.items.map((a) => a.action);
    for (const a of ['pairing_code.issue', 'device.pair', 'device.confirm', 'request.approve', 'adjustment.create', 'device.revoke', 'usage.delete', 'usage.read']) assert.ok(actions.includes(a), `audit has ${a}`);
    assert.ok(!JSON.stringify(w.T.usage.all()).includes('helpline'));
  } finally { await srv.close(); }
});

test('parity: the agent sees the same thing from FakeUploader and from the real server', async () => {
  // real server, in-process fetch bridge is not needed: reuse the HTTP path
  const clock = new Clock();
  const w = world({ clock });
  const srv = await serve(w);
  let real;
  try {
    const owner = w.mintParent('owner-parity');
    await w.api('POST', '/families', { token: owner });
    await w.api('POST', '/families/me/consent', { token: owner, body: { scope: 'base', method: 'stub_dev', policy_version: '2026-12' } });
    const child = (await w.api('POST', '/children', { token: owner, body: { display_name: 'Test Child', age_band: '13_15', time_zone: 'Europe/Tallinn' } })).body;
    let deviceId;
    const agent = mkAgent(clock, new HttpUploader({ baseUrl: srv.baseUrl, env: 'dev', acknowledgeNotRealChild: true }));
    real = await scenario(clock, agent, {
      issueCode: async () => (await w.api('POST', `/children/${child.id}/pairing-codes`, { token: owner })).body.code,
      confirm: async () => { deviceId = (await w.api('GET', `/children/${child.id}/devices`, { token: owner })).body.items[0].id; await w.api('POST', `/devices/${deviceId}/confirm`, { token: owner }); },
      totals: async () => { const r = (await w.api('GET', `/children/${child.id}/usage`, { token: owner })).body; return Object.fromEntries((r.days[0]?.items ?? []).map((i) => [i.key, i.minutes])); },
      revoke: async () => { await w.api('DELETE', `/devices/${deviceId}`, { token: owner, query: { delete_usage: 'true' } }); },
    });
  } finally { await srv.close(); }

  const clock2 = new Clock();
  const cats = testCatalogs();
  const fake = new FakeUploader(clock2, { config: { config_version: 1 }, categories: cats.categories, neverUpload: cats.neverUpload });
  const agent2 = mkAgent(clock2, fake);
  let dev;
  const fakeOut = await scenario(clock2, agent2, {
    issueCode: async () => fake.issueCode('K7QM-3XRP'),
    confirm: async () => { dev = [...fake.devices.keys()][0]; fake.confirm(dev); },
    totals: async () => { const t = fake.usageTotals(dev); return t[Object.keys(t)[0]] ?? {}; },
    revoke: async () => fake.revoke(dev, { deleteUsage: true }),
  });
  assert.deepEqual(real, fakeOut);
});
