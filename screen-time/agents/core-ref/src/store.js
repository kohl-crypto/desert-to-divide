// Local store: one JSON document holding agent state, the pending batch and the 8-date counters.
// Interface (all synchronous in the reference; native ports may be async):
//   load()  -> state object or null      save(state)  -> void      wipe() -> void (401: delete EVERYTHING)
// NOTE: the reference keeps the device token in this document for testability. Native ports MUST keep it in
// the platform secret store instead (Android Keystore file, Windows DPAPI/Credential Manager, macOS Keychain; spec 2).
import fs from 'node:fs';
import path from 'node:path';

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
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state)); // seq must be on disk before a send (spec 5): write, then rename
    fs.renameSync(tmp, this.file);
  }
  wipe() {
    for (const f of [this.file, `${this.file}.tmp`]) fs.rmSync(f, { force: true });
  }
}
