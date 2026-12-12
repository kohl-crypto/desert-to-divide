import crypto from 'node:crypto';

export class ApiError extends Error {
  constructor(status, code, message, extra = {}, headers = {}) {
    super(message);
    Object.assign(this, { status, code, extra, headers });
  }
}
export const err = (status, code, message, extra, headers) => new ApiError(status, code, message, extra, headers);
export const badRequest = (message) => err(400, 'bad_request', message);
export const notFound = () => err(404, 'not_found', 'Not found.');
export const forbidden = (message = 'Not allowed.') => err(403, 'forbidden', message);

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** Spec 1: type prefix + 20 characters from [a-z2-7]. */
export function newId(prefix) {
  const b = crypto.randomBytes(20);
  let s = '';
  for (const x of b) s += B32[x & 31];
  return `${prefix}_${s}`;
}
/** Spec 1: prefix + 32 random bytes, base64url (43 characters). */
export const newToken = (prefix) => prefix + crypto.randomBytes(32).toString('base64url');
export const sha256hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const hmacHex = (key, s) => crypto.createHmac('sha256', key).update(String(s)).digest('hex');
/** Constant-time compare of two hex strings of the same length (false for different lengths without leaking more). */
export function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), 'hex');
  const y = Buffer.from(String(b), 'hex');
  if (x.length !== y.length || x.length === 0) return false;
  return crypto.timingSafeEqual(x, y);
}
/** Seconds precision, as in the contract examples. */
export const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** Spec 2: 8 characters from the pairing alphabet, shown as XXXX-XXXX. */
export function newCode() {
  let s = '';
  const b = crypto.randomBytes(8);
  for (const x of b) s += ALPHABET[x % ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
/** Spec 2 item 5: uppercase, remove dashes and spaces. Anything that is not a string normalises to ''. */
export const normaliseCode = (c) => (typeof c === 'string' ? c.toUpperCase().replace(/[-\s]/g, '') : '');
export const codeWellFormed = (n) => /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/.test(n);

export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** AES-256-GCM seal/open with a server-held key (push tokens, pending device tokens, export files). */
export function seal(key, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
export function open(key, blob) {
  const b = Buffer.from(blob, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}
