// Test helpers: synthetic data only (example.invalid emails, org.example.* app ids).
import { createApp } from '../src/app.js';
import { makeCatalogs } from '../src/catalog.js';
import { StubIdp } from '../src/idp.js';
import { listen } from '../src/server.js';

export const T0 = Date.parse('2026-12-09T17:00:04Z');
export class Clock {
  constructor(t = T0) { this.t = typeof t === 'string' ? Date.parse(t) : t; }
  now() { return this.t; }
  set(t) { this.t = typeof t === 'string' ? Date.parse(t) : t; }
  advance(ms) { this.t += ms; }
}
export const CAT = ['games', 'video', 'social', 'communication', 'browser', 'education', 'creativity', 'productivity', 'other'];
export const NEVER = 'org.example.helpline';
export function testCatalogs(version = '2026-12-01') {
  const apps = { 'com.example.testgame': 'games', 'com.example.testvideo': 'video' };
  return makeCatalogs(
    { version, categories: CAT, apps: { android: { ...apps }, windows: { ...apps }, macos: { ...apps } } },
    { version, apps: { android: [NEVER], windows: [NEVER], macos: [NEVER] } },
  );
}

export function world({ env = 'test', clock = new Clock(), catalogs = testCatalogs(), idp } = {}) {
  const useIdp = idp ?? new StubIdp({ clock: () => clock.now() });
  const app = createApp({ env, clock: () => clock.now(), idp: useIdp, catalogs });
  const w = { app, clock, idp: useIdp, core: app.core, T: app.core.T, catalogs };
  /** In-process call (no sockets). Returns { status, headers, body }. */
  w.api = async (method, path, { token, body, query, headers = {}, raw, ip = '10.0.0.1' } = {}) => {
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    const out = await app.handle({ method, url: `/v1${path}${qs}`, headers: h, ip, body: raw ?? (body === undefined ? '' : JSON.stringify(body)) });
    return out;
  };
  w.mintParent = (sub, o = {}) => useIdp.mint({ sub, name: o.name ?? sub, authTime: Math.floor(clock.now() / 1000) });
  /** Owner with a family, base consent and one child. */
  w.setup = async ({ children = 1, tz = 'Europe/Tallinn', mode } = {}) => {
    const owner = w.mintParent('owner-a');
    let r = await w.api('POST', '/families', { token: owner }); if (r.status !== 201) throw new Error(`createFamily ${r.status}`);
    r = await w.api('POST', '/families/me/consent', { token: owner, body: { scope: 'base', method: 'stub_dev', policy_version: '2026-12' } });
    if (r.status !== 201) throw new Error(`consent ${r.status}`);
    const kids = [];
    for (let i = 0; i < children; i++) {
      r = await w.api('POST', '/children', { token: owner, body: { display_name: `Test Child ${i}`, age_band: '13_15', time_zone: tz } });
      if (r.status !== 201) throw new Error(`createChild ${r.status}`);
      kids.push(r.body);
    }
    if (mode) { r = await w.api('PUT', '/families/me/settings', { token: owner, body: mode }); if (r.status !== 200) throw new Error(`settings ${r.status} ${JSON.stringify(r.body)}`); }
    return { owner, child: kids[0], kids };
  };
  w.pair = async (owner, childId, { platform = 'windows', label = 'Test PC', ip } = {}) => {
    let r = await w.api('POST', `/children/${childId}/pairing-codes`, { token: owner });
    if (r.status !== 201) throw new Error(`pairing code ${r.status}`);
    const p = await w.api('POST', '/devices/pair', { body: { code: r.body.code, platform, agent_version: '1.0.0', label }, ip });
    if (p.status !== 201) throw new Error(`pair ${p.status}`);
    const c = await w.api('POST', `/devices/${p.body.device_id}/confirm`, { token: owner });
    if (c.status !== 200) throw new Error(`confirm ${c.status}`);
    return { id: p.body.device_id, token: p.body.device_token };
  };
  w.fresh = (token) => useIdp.setAuthTime(token, Math.floor(clock.now() / 1000)); // simulate a just-completed sign-in (RA)
  w.childToken = async (owner, childId) => (await w.api('POST', `/children/${childId}/sessions`, { token: owner })).body.child_token;
  let n = 0;
  w.uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  w.batch = (cfg, days, o = {}) => {
    const id = o.batch_id ?? w.uuid();
    return { batch_id: id, seq: o.seq ?? 1, sent_at: new Date(clock.now()).toISOString(), config_version: cfg.config_version, usage_detail: cfg.usage_detail,
      catalog_version: cfg.catalog_version, never_upload_version: cfg.never_upload_version, agent: { version: '1.0.0', usage_permission: o.perm ?? 'granted' }, days };
  };
  w.upload = (dev, batch, o = {}) => w.api('POST', '/devices/me/usage-batches', { token: dev.token, body: batch, headers: { 'idempotency-key': o.key ?? batch.batch_id } });
  w.config = async (dev) => (await w.api('GET', '/devices/me/config', { token: dev.token })).body;
  return w;
}

/** Real HTTP: start the server on a random localhost port. */
export async function serve(w) {
  const s = await listen(w.app, { port: 0 });
  return s;
}
