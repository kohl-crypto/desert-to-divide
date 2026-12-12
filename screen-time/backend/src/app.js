// Application: routing, authentication, error envelope. Transport-free: handle({method,url,headers,body,ip}).
import crypto from 'node:crypto';
import { createCore } from './core.js';
import { loadCatalogs } from './catalog.js';
import { StubIdp } from './idp.js';
import { ApiError, err, forbidden, isObj, sha256hex, safeEqualHex, iso } from './util.js';
import { MIN } from './ratelimit.js';
import { registerFamily } from './routes-family.js';
import { registerChildren } from './routes-children.js';
import { registerDevices } from './routes-devices.js';
import { registerUsage } from './routes-usage.js';
import { registerRequests } from './routes-requests.js';
import { registerMisc } from './routes-misc.js';
import { makeJobs } from './jobs.js';

export const MAX_BODY = 512 * 1024;
const ENVS = ['production', 'dev', 'test'];

/**
 * @param {object} opts
 * @param {'production'|'dev'|'test'} [opts.env]  default 'production' (fail closed). Anything but production is "ENV != production".
 * @param {object} [opts.idp]      identity provider (see idp.js). Production refuses the stub.
 * @param {()=>number} [opts.clock]
 * @param {object} [opts.store]    Store (default MemoryStore)
 * @param {object} [opts.catalogs] makeCatalogs() result (default: contract/*.json)
 */
export function createApp(opts = {}) {
  const env = opts.env ?? 'production';
  if (!ENVS.includes(env)) throw new Error(`env must be one of ${ENVS.join(', ')}`);
  const catalogs = opts.catalogs ?? loadCatalogs();
  let idp = opts.idp;
  if (env === 'production') {
    if (!idp) throw new Error('production needs a real identity provider; real OIDC is not implemented, so production cannot start (D13)');
    if (idp.isStub) throw new Error('the dev stub identity provider is refused in production');
    if (catalogs.neverUploadEmpty) throw new Error('production needs a non-empty never-upload list (spec 8, D14)');
  } else {
    idp ??= new StubIdp({ clock: opts.clock });
  }
  const core = createCore({ ...opts, env, idp, catalogs });
  const routes = [];
  const add = (method, pattern, op, auth, o, handler) => {
    const segs = pattern.split('/').filter(Boolean);
    routes.push({ method, segs, op, auth, o: o ?? {}, handler, params: segs.filter((s) => s.startsWith('{')).length });
  };
  routes.add = add;
  for (const reg of [registerFamily, registerChildren, registerDevices, registerUsage, registerRequests, registerMisc]) reg(core, add);
  routes.sort((a, b) => a.params - b.params);

  // ---------- authentication ----------
  const bearer = (headers) => {
    const h = headers.authorization;
    const m = typeof h === 'string' ? /^Bearer (.+)$/.exec(h) : null;
    return m ? m[1] : null;
  };

  /** Resolve a device token. Handles the pending token of a rotation: its first use invalidates the old token. */
  function resolveDevice(token) {
    if (!token.startsWith('dvt_')) return null;
    const h = sha256hex(token);
    let d = core.T.devices.byIndex('token', h);
    if (!d) {
      d = core.T.devices.byIndex('pending', h);
      if (!d) return null;
      if (core.now() - (d.pending_created_ms ?? 0) > 30 * 86400000) return null;
      if (d.status === 'revoked') return d;
      d = core.T.devices.put({ ...d, token_hash: h, pending_token_hash: null, pending_token_enc: null, pending_created_ms: null, pending_rotated_at: null });
    }
    return d;
  }
  function deviceAuth(token) {
    let d = token ? resolveDevice(token) : null;
    if (!d) throw err(401, 'unauthorized', 'Token not recognised.');
    if (d.status === 'revoked') throw err(401, 'device_revoked', 'This device was revoked.');
    if (d.status === 'pending_confirm' && core.now() - d.paired_ms > 24 * 3600000) {
      core.T.devices.del(d.id); // spec 2: unconfirmed for 24 h is deleted; its token then gets 401 unauthorized
      throw err(401, 'unauthorized', 'Token not recognised.');
    }
    const child = core.loadChild(d.child_id);
    if (!child) throw err(401, 'unauthorized', 'Token not recognised.');
    return { type: 'device', device: d, child, family: { id: child.family_id } };
  }
  function childAuth(token) {
    const s = token?.startsWith('cst_') ? core.T.child_sessions.byIndex('token', sha256hex(token)) : null;
    if (!s) throw err(401, 'unauthorized', 'Token not recognised.');
    const ended = () => err(401, 'session_ended', 'This session has ended.');
    if (s.revoked_at) throw ended();
    const last = s.last_used_ms ?? s.created_ms;
    if (core.now() - last > 90 * 86400000) { core.T.child_sessions.put({ ...s, revoked_at: iso(core.now()) }); throw ended(); }
    const child = core.loadChild(s.child_id);
    if (!child) throw ended();
    core.T.child_sessions.put({ ...s, last_used_at: iso(core.now()), last_used_ms: core.now() });
    return { type: 'child', session: s, child, family: { id: child.family_id } };
  }
  function adultAuth(token) {
    const claims = token && !token.startsWith('dvt_') && !token.startsWith('cst_') ? idp.verify(token) : null;
    if (!claims) throw err(401, 'unauthorized', 'Token not recognised.');
    const parent = core.T.parents.byIndex('sub', claims.sub) ?? null;
    const family = parent ? core.T.families.get(parent.family_id) : null;
    return { type: 'parent', claims, parent, family };
  }

  function authenticate(route, req) {
    const token = bearer(req.headers);
    if (route.auth === 'none') return null;
    // a valid credential of the wrong kind is 403; a dead or unknown one is 401
    const kind = token?.startsWith('dvt_') ? 'device' : token?.startsWith('cst_') ? 'child' : 'parent';
    if (route.auth === 'device' || kind === 'device') { const p = deviceAuth(token); if (route.auth !== 'device') throw forbidden(); return p; }
    if (route.auth === 'child' || kind === 'child') { const p = childAuth(token); if (route.auth !== 'child') throw forbidden(); return p; }
    const p = adultAuth(token);
    if (route.auth === 'adult') return p;
    if (!p.parent) throw forbidden('Not a member of a family.');
    if (p.parent.status === 'pending_confirm' && !route.o.pending) throw forbidden('Waiting for the owner to confirm you.');
    if (route.o.owner && p.parent.role !== 'owner') throw forbidden('Only the owner can do this.');
    if (route.o.ra) requireRecentAuth(p);
    return p;
  }
  function requireRecentAuth(p) {
    const t = p.claims.auth_time;
    if (typeof t !== 'number' || core.now() / 1000 - t > 300) throw err(401, 'reauth_required', 'Please sign in again.');
  }

  // ---------- dispatch ----------
  function match(method, path) {
    const parts = path.split('/').filter(Boolean);
    let pathHit = false;
    for (const r of routes) {
      if (r.segs.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        if (r.segs[i].startsWith('{')) params[r.segs[i].slice(1, -1)] = decodeURIComponent(parts[i]);
        else if (r.segs[i] !== parts[i]) { ok = false; break; }
      }
      if (!ok) continue;
      pathHit = true;
      if (r.method === method) return { route: r, params };
    }
    return { pathHit };
  }

  async function handle(req) {
    const rid = `r-${crypto.randomBytes(8).toString('hex')}`;
    const headers = { 'x-request-id': rid };
    const fail = (e) => {
      const known = e instanceof ApiError;
      if (!known) console.error('internal error', e?.stack ?? e); // never logs headers or bodies
      const status = known ? e.status : 500;
      const body = { error: { code: known ? e.code : 'internal', message: known ? e.message : 'Internal error.', request_id: rid, ...(known ? e.extra : {}) } };
      return { status, headers: { ...headers, ...(known ? e.headers : {}) }, body };
    };
    try {
      const u = new URL(req.url, 'http://x');
      if (!u.pathname.startsWith('/v1/')) throw err(404, 'not_found', 'Not found.');
      const m = match(req.method, u.pathname.slice(3));
      if (!m.route) throw err(m.pathHit ? 405 : 404, m.pathHit ? 'bad_request' : 'not_found', m.pathHit ? 'Method not allowed.' : 'Not found.');
      const raw = req.body ?? '';
      if (Buffer.byteLength(raw) > MAX_BODY) throw err(413, 'payload_too_large', 'Body is over 512 KB.');
      const principal = authenticate(m.route, req);
      if (principal?.type === 'parent' && principal.parent && req.method === 'GET') {
        const w = core.limiter.hit(`pget:${principal.parent.id}`, 120, MIN);
        if (w) throw err(429, 'rate_limited', 'Too many requests.', {}, { 'retry-after': String(w) });
      }
      const query = Object.fromEntries(u.searchParams.entries());
      const ctx = {
        core, req, params: m.params, query, principal, raw, ip: req.ip ?? 'unknown', requestId: rid,
        header: (n) => req.headers[n.toLowerCase()],
        json() {
          if (!raw) return {};
          let v;
          try { v = JSON.parse(raw); } catch { throw err(400, 'bad_request', 'Body is not valid JSON.'); }
          if (!isObj(v)) throw err(400, 'bad_request', 'Body must be a JSON object.');
          return v;
        },
        requireRecentAuth: () => requireRecentAuth(principal),
      };
      const out = await m.route.handler(ctx);
      return { status: out.status, headers: { ...headers, ...(out.headers ?? {}) }, body: out.body };
    } catch (e) { return fail(e); }
  }

  /** Catalog update (spec 1: the server also drops any key on the never-upload list): purge matching stored rows, recompute. */
  async function reloadCatalogs(next) {
    core.catalogs = next;
    const hit = core.T.usage.find((u) => next.isNeverUpload(u.platform, u.key));
    const byChild = new Map();
    for (const u of hit) { core.T.usage.del(u.id); (byChild.get(u.child_id) ?? byChild.set(u.child_id, new Set()).get(u.child_id)).add(u.day); }
    for (const l of core.T.app_labels.find((x) => next.isNeverUpload(x.platform, x.app_key))) core.T.app_labels.del(l.id);
    for (const [childId, days] of byChild) await core.store.lock(`child:${childId}`, () => core.recompute(childId, days));
    return hit.length;
  }

  const jobs = makeJobs(core);
  const operations = routes.map((r) => ({ operationId: r.op, method: r.method, path: `/${r.segs.join('/')}` }));
  return { env, core, handle, idp, store: core.store, jobs, runJobs: jobs.runAll, reloadCatalogs, operations };
}

export { safeEqualHex };
