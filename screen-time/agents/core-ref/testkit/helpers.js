import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Agent } from '../src/agent.js';
import { MemoryStore, MemoryTokenStore } from '../src/store.js';
import { NetworkError } from '../src/uploader.js';
import { makeZones } from '../src/time.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACT = path.resolve(here, '../../../contract');
export const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
export const fixture = (name) => readJson(path.join(CONTRACT, 'fixtures', name));
export const mapping = (platform) => readJson(path.resolve(here, '../mapping', `${platform}.json`));

export const T0 = Date.parse('2026-12-09T17:00:04Z');
export const MIN = 60000;
export const HOUR = 3600000;
export const TOKEN1 = 'dvt_EXAMPLE-FAKE-ONE-NOT-REAL-aaaaaaaaaaaaaaaaa';
export const TOKEN2 = 'dvt_EXAMPLE-FAKE-TWO-NOT-REAL-aaaaaaaaaaaaaaaaa';

export class Clock {
  constructor(t = T0) { this.t = t; }
  now() { return this.t; }
  set(t) { this.t = typeof t === 'string' ? Date.parse(t) : t; }
  advance(ms) { this.t += ms; }
}

export const zonesTallinn = () => makeZones({ time_zone: 'Europe/Tallinn' });

export const CAT = ['games', 'video', 'social', 'communication', 'browser', 'education', 'creativity', 'productivity', 'other'];
export function catalogs({ apps = {}, never = ['org.example.helpline'], platform = 'android', labels = null, catVersion = '2026-12-01', neverVersion = '2026-12-01' } = {}) {
  return {
    categories: { version: catVersion, categories: CAT, apps: { android: {}, windows: {}, macos: {}, [platform]: apps }, ...(labels ? { labels: { [platform]: labels } } : {}) },
    neverUpload: { version: neverVersion, apps: { android: [], windows: [], macos: [], [platform]: never } },
  };
}

export const CONFIG12 = {
  config_version: 12, usage_detail: 'category', time_zone: 'Europe/Tallinn', next_time_zone: null, next_time_zone_from: null,
  upload_interval_sec: 3600, max_backfill_days: 7, catalog_version: '2026-12-01', never_upload_version: '2026-12-01', deleted_ranges: [],
};

/** ms of foreground time for `minutes` on app, as local counters. */
export const counters = (days) => ({
  days: Object.fromEntries(Object.entries(days).map(([d, apps]) => [d, Object.fromEntries(Object.entries(apps).map(([a, m]) => [a, m * MIN]))])),
  apps: {},
});

/** Build an Agent that is already paired and active (state seeded through the store). */
export function activeAgent({ clock, uploader, platform = 'android', token = TOKEN1, config = CONFIG12, seq = 0, days = {}, apps = {}, cats = catalogs({ platform }), uuid, random = () => 0.5, store = new MemoryStore(), tokenStore = new MemoryTokenStore(), extra = {} } = {}) {
  const c = counters(days);
  c.apps = apps;
  store.save({
    status: 'active', deviceId: 'dev_x', tokenIssuedAt: clock.now(), config, seq, pending: null, acked: {},
    lastBuildAt: null, configPollAt: 0, configCheckedAt: null, rotateRetryAt: 0, catalogRetryAt: 0, catalogs: cats, log: [], counters: c, ...extra,
  });
  tokenStore.set({ token, nextToken: extra.nextToken ?? null });
  return new Agent({ platform, agentVersion: '1.0.0', clock, store, tokenStore, uploader, mapping: mapping(platform), uuid, random, env: 'dev', acknowledgeNotRealChild: true, consent: { method: 'stub_dev' } });
}

export const OPS = { pairDevice: ['POST', '/devices/pair'], getDeviceConfig: ['GET', '/devices/me/config'], uploadUsageBatch: ['POST', '/devices/me/usage-batches'], rotateDeviceToken: ['POST', '/devices/me/rotate-token'], getCategoriesCatalog: ['GET', '/catalog/categories'], getNeverUploadCatalog: ['GET', '/catalog/never-upload'] };

/**
 * An uploader that answers from fixture steps and asserts that each request the agent makes equals the fixture's request
 * (operationId -> method+path, headers, body). `steps` is the ordered list of fixture steps the agent is expected to call.
 * A step may be wrapped as { step, lose: true } to simulate a lost response (the request is checked, then a NetworkError is thrown).
 */
export class FixtureServer {
  constructor(steps) { this.queue = steps.map((s) => (s.step ? s : { step: s })); this.seen = []; }
  _take(operationId, headers, body) {
    const next = this.queue.shift();
    assert.ok(next, `unexpected extra request: ${operationId}`);
    const { step, lose } = next;
    assert.equal(operationId, step.operationId, `expected ${step.operationId} (${step.label}) but agent called ${operationId}`);
    const [method, p] = OPS[operationId];
    this.seen.push({ operationId, method, path: p });
    assert.deepEqual(headers ?? {}, step.request?.headers ?? {}, `headers differ at "${step.label}"`);
    assert.deepEqual(body, step.request?.body, `body differs at "${step.label}"`);
    if (lose) throw new NetworkError('response lost');
    return { status: step.response.status, headers: step.response.headers ?? {}, body: step.response.body };
  }
  async pair(body) { return this._take('pairDevice', {}, body); }
  async getConfig(t) { return this._take('getDeviceConfig', { Authorization: `Bearer ${t}` }); }
  async upload(t, key, body) { return this._take('uploadUsageBatch', { Authorization: `Bearer ${t}`, 'Idempotency-Key': key }, body); }
  async rotateToken(t) { return this._take('rotateDeviceToken', { Authorization: `Bearer ${t}` }); }
  async getCategories() { return this._take('getCategoriesCatalog', {}); }
  async getNeverUpload() { return this._take('getNeverUploadCatalog', {}); }
  done() { assert.equal(this.queue.length, 0, `agent did not make ${this.queue.length} expected request(s): ${this.queue.map((q) => q.step.label).join('; ')}`); }
}

/** A fixture-shaped getDeviceConfig step (the agent reads config before every build and send; GAP-5). */
export const cfgStep = (token, cfg, label = 'config before build') => ({ label, operationId: 'getDeviceConfig', request: { headers: { Authorization: `Bearer ${token}` } }, response: { status: 200, body: cfg } });
