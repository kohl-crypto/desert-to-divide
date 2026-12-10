// Local store: one JSON document holding agent state, the pending batch and the 8-date counters.
// Interface (all synchronous in the reference; native ports may be async):
//   load()  -> state object or null      save(state)  -> void      wipe() -> void (401: delete EVERYTHING)
// The device token is NOT stored here (P5). Ports supply a TokenStore: get() -> {token,nextToken}|null, set({token,nextToken}),
// clear(). It MUST be the platform secret store (Android Keystore file, Windows DPAPI/Credential Manager, macOS Keychain; spec 2).
// MemoryTokenStore below is for tests and holds the token in process memory only.
import fs from 'node:fs';
import path from 'node:path';

export class MemoryTokenStore {
  constructor() { this.v = null; }
  get() { return this.v === null ? null : { ...this.v }; }
  set(v) { this.v = { token: v.token ?? null, nextToken: v.nextToken ?? null }; }
  clear() { this.v = null; }
}

export class MemoryStore {
  constructor() { this.doc = null; }
  load() { return this.doc === null ? null : JSON.parse(this.doc); }
  save(state) { this.doc = JSON.stringify(state); }
  wipe() { this.doc = null; }
}

export class JsonFileStore {
  constructor(file) { this.file = file; }
  load() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  save(state) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 }); // owner-only (P5) // seq must be on disk before a send (spec 5): write, then rename
    fs.renameSync(tmp, this.file);
  }
  wipe() {
    for (const f of [this.file, `${this.file}.tmp`]) fs.rmSync(f, { force: true });
  }
}
