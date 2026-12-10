// Uploader client interface. Every method resolves to { status, headers, body } and NEVER throws on an HTTP
// status; it throws (rejects) a NetworkError only on a network failure (treated like 5xx: retry with backoff).
//
//   pair({code, platform, agent_version, label, os_account_hint?})   POST /devices/pair            (no auth)
//   getConfig(token)                                                 GET  /devices/me/config
//   upload(token, idempotencyKey, batch)                             POST /devices/me/usage-batches
//   rotateToken(token)                                               POST /devices/me/rotate-token
//   getCategories() / getNeverUpload()                               GET  /catalog/categories | /catalog/never-upload (no auth)
//
// HttpUploader is a thin fetch wrapper. It is NOT exercised by the tests (no network here): UNVERIFIED.

/** Thrown by an uploader when no HTTP response was received (offline, DNS, TLS, timeout). */
export class NetworkError extends Error {}

export class HttpUploader {
  constructor({ baseUrl, fetchImpl = globalThis.fetch }) { this.baseUrl = baseUrl; this.fetch = fetchImpl; }
  async _call(method, path, { token, headers = {}, body } = {}) {
    const h = { Accept: 'application/json', ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    let res;
    try { res = await this.fetch(this.baseUrl + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (e) { throw new NetworkError(String(e?.message ?? e)); }
    const text = await res.text();
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: text ? JSON.parse(text) : undefined };
  }
  pair(body) { return this._call('POST', '/devices/pair', { body }); }
  getConfig(token) { return this._call('GET', '/devices/me/config', { token }); }
  upload(token, key, body) { return this._call('POST', '/devices/me/usage-batches', { token, headers: { 'Idempotency-Key': key }, body }); }
  rotateToken(token) { return this._call('POST', '/devices/me/rotate-token', { token }); }
  getCategories() { return this._call('GET', '/catalog/categories'); }
  getNeverUpload() { return this._call('GET', '/catalog/never-upload'); }
}
