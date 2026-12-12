// Store interface + in-memory implementation.
//
// Interface (what a future node:sqlite store must provide):
//   store.table(name)  -> Table
//   store.lock(key, async fn)  -> runs fn while holding an exclusive per-key lock (spec N2 "child row" lock)
// Table: get(id), put(row), del(id), find(pred), count(pred), all(), byIndex(name, key), delWhere(pred)
//   - rows are plain JSON objects with a string `id`; reads and writes clone (no shared references)
//   - a table may declare indexes: { name: (row) => string|null }, unique ones throw ConflictError on a duplicate
// There is no transaction object: handlers validate first and then mutate while holding the child lock.
import { ApiError } from './util.js';

export class ConflictError extends ApiError {
  constructor(index) { super(409, 'conflict', `unique index ${index} violated`); this.index = index; }
}

class Table {
  constructor(name, indexes, seq) {
    this.name = name; this.rows = new Map(); this.defs = indexes; this.idx = {}; this.seq = seq;
    for (const k of Object.keys(indexes)) this.idx[k] = new Map();
  }
  _key(def, row) { return def.fn(row); }
  _unindex(row) { for (const [k, def] of Object.entries(this.defs)) { const key = def.fn(row); if (key != null && this.idx[k].get(key) === row.id) this.idx[k].delete(key); } }
  get(id) { const r = this.rows.get(id); return r ? structuredClone(r) : undefined; }
  put(row) {
    const old = this.rows.get(row.id);
    // check unique indexes before touching anything
    for (const [k, def] of Object.entries(this.defs)) {
      const key = def.fn(row);
      if (key == null) continue;
      const holder = this.idx[k].get(key);
      if (holder !== undefined && holder !== row.id && def.unique) throw new ConflictError(`${this.name}.${k}`);
    }
    if (old) this._unindex(old);
    const copy = structuredClone(row);
    if (copy._ord === undefined) copy._ord = old?._ord ?? ++this.seq.n;
    this.rows.set(copy.id, copy);
    for (const [k, def] of Object.entries(this.defs)) { const key = def.fn(copy); if (key != null) this.idx[k].set(key, copy.id); }
    return structuredClone(copy);
  }
  del(id) { const r = this.rows.get(id); if (!r) return false; this._unindex(r); this.rows.delete(id); return true; }
  find(pred = () => true) { const out = []; for (const r of this.rows.values()) if (pred(r)) out.push(structuredClone(r)); return out; }
  count(pred = () => true) { let n = 0; for (const r of this.rows.values()) if (pred(r)) n++; return n; }
  all() { return this.find(); }
  byIndex(name, key) { const id = this.idx[name]?.get(key); return id === undefined ? undefined : this.get(id); }
  delWhere(pred) { let n = 0; for (const r of [...this.rows.values()]) if (pred(r)) { this.del(r.id); n++; } return n; }
}

const unique = (fn) => ({ fn, unique: true });
const plain = (fn) => ({ fn, unique: false });

const SCHEMA = {
  families: {},
  parents: { sub: unique((r) => r.auth_subject) },
  push_tokens: { hash: unique((r) => `${r.parent_id}|${r.token_hash}`) },
  reminders: {},
  consents: {},
  consent_proofs: {},
  children: {},
  child_sessions: { token: unique((r) => r.token_hash) },
  devices: { token: unique((r) => r.token_hash), pending: unique((r) => r.pending_token_hash ?? null) },
  codes: { hash: unique((r) => (r.used_at ? null : r.code_hash)) }, // pairing codes and invites
  usage: {},
  usage_deletions: {},
  app_labels: {},
  upload_batches: { key: unique((r) => `${r.device_id}|${r.batch_id}`) },
  requests: { // spec 1: unique partial index on (child_id, usage_day) where source=auto_usage and status=pending
    auto_pending: unique((r) => (r.source === 'auto_usage' && r.status === 'pending' ? `${r.child_id}|${r.usage_day}` : null)),
  },
  adjustments: {},
  audit: {},
  exports: {},
  tombstones: {},
  idem: { key: unique((r) => `${r.scope}|${r.key}`) },
  outbox: {},
};

export class MemoryStore {
  constructor() {
    this.seq = { n: 0 };
    this.tables = {};
    for (const [name, idx] of Object.entries(SCHEMA)) this.tables[name] = new Table(name, idx, this.seq);
    this.locks = new Map();
  }
  table(name) { const t = this.tables[name]; if (!t) throw new Error(`no table ${name}`); return t; }
  /** Exclusive per-key lock; waiters run in arrival order. */
  async lock(key, fn) {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    const tail = prev.then(() => mine);
    this.locks.set(key, tail);
    await prev;
    try { return await fn(); } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
}
