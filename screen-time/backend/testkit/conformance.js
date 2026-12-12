// Replays contract/fixtures against the in-process server. Fixture ids, tokens and codes are mapped to the real ones
// as they appear ("aliases"); timestamps, messages and request ids are checked for shape only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { sha256hex, normaliseCode } from '../src/util.js';
import { defaultNotify } from '../src/routes-family.js';
import { Clock, world } from './world.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACT = path.resolve(here, '../../contract');
export const readFixture = (f) => JSON.parse(fs.readFileSync(path.join(CONTRACT, 'fixtures', f), 'utf8'));
export const fixtureFiles = () => fs.readdirSync(path.join(CONTRACT, 'fixtures')).filter((f) => /^\d\d-.*\.json$/.test(f)).sort();

/** operationId -> { method, path } read from openapi.yaml with a line scan (no YAML dependency). */
export function openapiOperations() {
  const ops = {}; let p = null; let m = null;
  for (const line of fs.readFileSync(path.join(CONTRACT, 'openapi.yaml'), 'utf8').split('\n')) {
    let x;
    if ((x = /^ {2}(\/\S*):\s*$/.exec(line))) { p = x[1]; m = null; } else if ((x = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line))) m = x[1].toUpperCase();
    else if ((x = /^ {6}operationId: (\w+)/.exec(line)) && p && m) ops[x[1]] = { method: m, path: p };
  }
  return ops;
}

export const IDS = { FAM: 'fam_t7nxbzszutbwskgk7dgc', CHILD: 'chd_t66pj2tsgxik4dep5gvy', PARENT: 'par_qj4bz6325mlbij7rg7hu', DEV: 'dev_6ayyu3r2uzcwyomh6rwg', BASE_CON: 'con_mttagn5icvhv72qvj4m3' };
export const TOK = { PARENT: 'EXAMPLE-PARENT-SESSION-NOT-REAL', ONE: 'dvt_EXAMPLE-FAKE-ONE-NOT-REAL-aaaaaaaaaaaaaaaaa', TWO: 'dvt_EXAMPLE-FAKE-TWO-NOT-REAL-aaaaaaaaaaaaaaaaa', CHILD: 'cst_EXAMPLE-FAKE-CHILD-NOT-REAL-aaaaaaaaaaaaaaa' };

/** Seeds the state a fixture assumes (rows get the fixture's own ids and tokens). */
export function seed(w, o = {}) {
  const { T } = w; const now = w.clock.now(); const at = new Date(now).toISOString().slice(0, 19) + 'Z';
  T.families.put({ id: IDS.FAM, created_at: '2026-12-01T00:00:00Z', earn_ratio: 1, usage_retention_days: 30, request_retention_days: 90, usage_to_balance: 'off', auto_approve_daily_cap_min: null, auto_since_ms: null, ...o.family });
  T.parents.put({ id: IDS.PARENT, family_id: IDS.FAM, auth_subject: 'fixture-owner', display_name: 'Test Parent A', role: 'owner', status: 'active', notify_prefs: defaultNotify(), created_at: '2026-12-01T00:00:00Z' });
  w.idp.setToken(TOK.PARENT, { sub: 'fixture-owner', email: 'owner@example.invalid', name: 'Test Parent A', auth_time: Math.floor(now / 1000) });
  if (o.baseConsent !== false) T.consents.put({ id: IDS.BASE_CON, family_id: IDS.FAM, child_id: null, scope: 'base', method: 'stub_dev', policy_version: '2026-12', parent_id: IDS.PARENT, granted_at: '2026-12-01T00:00:00Z', withdrawn_at: null });
  T.children.put({ id: IDS.CHILD, family_id: IDS.FAM, display_name: 'Test Child A', avatar_emoji: null, age_band: '13_15', age_band_set_at: '2026-12-01T00:00:00Z', time_zone: 'Europe/Tallinn', next_time_zone: null, next_time_zone_from: null,
    usage_detail: 'category', config_version: 12, balance_min: 0, low_min: 30, high_min: 180, created_at: '2026-12-01T00:00:00Z', ...o.child });
  if (o.device) {
    T.devices.put({ id: IDS.DEV, child_id: IDS.CHILD, family_id: IDS.FAM, platform: 'windows', label: 'Test Family PC', os_account_hint: null, agent_version: '1.0.0', token_hash: sha256hex(o.device.token ?? TOK.ONE),
      pending_token_hash: null, pending_token_enc: null, status: 'active', paired_at: '2026-12-09T09:00:30Z', paired_ms: Date.parse('2026-12-09T09:00:30Z'), confirmed_at: '2026-12-09T09:02:00Z', last_upload_at: null, last_upload_ms: null, last_seq: 0, usage_permission: 'unknown', ...o.device.row });
  }
  if (o.session) T.child_sessions.put({ id: 'cs_aaaaaaaaaaaaaaaaaaaa'.replace(/a/g, 'b'), child_id: IDS.CHILD, token_hash: sha256hex(TOK.CHILD), created_by: IDS.PARENT, created_at: at, created_ms: now, last_used_at: null, last_used_ms: null, revoked_at: null });
}

const ID_RE = /^(fam|par|chd|cs|dev|con|rem|pt|req|adj|exp|aud)_[a-z2-7]{20}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/;

export async function runFixture(file, cfg = {}) {
  const fx = readFixture(file);
  const ops = openapiOperations();
  const clock = new Clock(cfg.clock ?? '2026-12-09T17:00:04Z');
  const w = world({ clock });
  seed(w, cfg.seed ?? {});
  const alias = new Map(); const codes = new Map();
  const log = [];
  const sub = (v) => {
    if (typeof v === 'string') return alias.get(v) ?? v;
    if (Array.isArray(v)) return v.map(sub);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'code' && typeof x === 'string' && codes.has(normaliseCode(x)) ? codes.get(normaliseCode(x)) : sub(x)]));
    return v;
  };
  function same(exp, act, where, ignore) {
    if (ignore.has(where)) return;
    if (exp === null || typeof exp !== 'object') {
      if (typeof exp === 'string') {
        if (ID_RE.test(exp) || /^(dvt|cst)_/.test(exp) || exp === 'EXAMPLE-OPAQUE-CURSOR') {
          assert.equal(typeof act, 'string', `${where}: expected a string`);
          if (ID_RE.test(exp)) assert.match(act, ID_RE, where); else if (exp.startsWith('dvt_')) assert.match(act, /^dvt_[A-Za-z0-9_-]{43}$/, where); else if (exp.startsWith('cst_')) assert.match(act, /^cst_[A-Za-z0-9_-]{43}$/, where);
          if (alias.has(exp)) assert.equal(act, alias.get(exp), `${where}: id changed`); else alias.set(exp, act);
          return;
        }
        if (CODE_RE.test(exp)) { assert.match(act, CODE_RE, where); alias.set(exp, act); codes.set(normaliseCode(exp), act); return; }
        if (ISO_RE.test(exp)) { assert.match(act, ISO_RE, `${where}: timestamp`); return; }
        if (/^req-example/.test(exp) || where.endsWith('.error.message')) { assert.equal(typeof act, 'string', where); return; }
      }
      assert.deepEqual(act, exp, where);
      return;
    }
    if (Array.isArray(exp)) {
      assert.ok(Array.isArray(act), `${where}: expected an array`);
      assert.equal(act.length, exp.length, `${where}: length`);
      exp.forEach((e, i) => same(e, act[i], `${where}[${i}]`, ignore));
      return;
    }
    assert.ok(act && typeof act === 'object' && !Array.isArray(act), `${where}: expected an object, got ${JSON.stringify(act)}`);
    assert.deepEqual(Object.keys(act).filter((k) => !ignore.has(`${where}.${k}`)).sort(), Object.keys(exp).filter((k) => !ignore.has(`${where}.${k}`)).sort(), `${where}: keys`);
    for (const k of Object.keys(exp)) same(exp[k], act[k], `${where}.${k}`, ignore);
  }
  function containsItems(exp, act, ignore) {
    for (const e of exp.items) {
      const id = alias.get(e.id) ?? e.id;
      const a = act.items.find((x) => x.id === id);
      assert.ok(a, `item ${e.id} missing`);
      same(e, a, `body.items[${e.id}]`, ignore);
    }
  }

  for (let i = 0; i < fx.steps.length; i++) {
    const st = fx.steps[i];
    const ctx = { w, alias, step: st, i, clock };
    if (cfg.before?.[i]) await cfg.before[i](ctx);
    const so = cfg.steps?.[i] ?? {};
    const op = ops[st.operationId];
    assert.ok(op, `unknown operation ${st.operationId}`);
    const r = st.request;
    let p = op.path.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(alias.get(r.path_params[k]) ?? r.path_params[k]));
    const headers = {};
    for (const [k, v] of Object.entries(r.headers ?? {})) headers[k.toLowerCase()] = v;
    let token;
    if (so.token) token = so.token;
    else if (headers.authorization) { const t = headers.authorization.replace(/^Bearer /, ''); token = alias.get(t) ?? t; }
    delete headers.authorization;
    const query = r.query ? Object.fromEntries(Object.entries(r.query).map(([k, v]) => [k, String(sub(v))])) : undefined;
    const out = await w.api(op.method, p, { token, headers, query, body: r.body === undefined ? undefined : sub(r.body), ip: so.ip });
    const exp = st.response;
    const label = `${file} step ${i + 1} (${st.label})`;
    assert.equal(out.status, exp.status, `${label}: status; body ${JSON.stringify(out.body)}`);
    for (const [h, v] of Object.entries(exp.headers ?? {})) {
      if (h.toLowerCase() === 'retry-after') assert.ok(Number(out.headers['retry-after']) > 0, `${label}: Retry-After`);
      else assert.equal(out.headers[h.toLowerCase()], v, `${label}: header ${h}`);
    }
    if (!exp.headers?.['Idempotent-Replay']) assert.equal(out.headers['idempotent-replay'], undefined, `${label}: first responses carry no replay header`);
    const ignore = new Set(so.ignore ?? []);
    if (exp.body === undefined) assert.equal(out.body, undefined, `${label}: no body`);
    else if (so.contains) containsItems(exp.body, out.body, ignore);
    else { try { same(exp.body, out.body, 'body', ignore); } catch (e) { e.message = `${label}: ${e.message}`; throw e; } }
    log.push({ label, status: out.status });
    if (cfg.after?.[i]) await cfg.after[i](ctx, out);
  }
  return { steps: fx.steps.length, log };
}
