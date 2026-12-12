// Pairing codes and invite codes (spec 2): HMAC-hashed, single indexed lookup, constant-time compare,
// identical work whether or not a matching code exists (F2b).
import { normaliseCode, codeWellFormed, safeEqualHex } from './util.js';

/** Returns the matching, unused, unexpired code row, or null. Never reveals which condition failed. */
export function lookupCode(core, kind, input) {
  const norm = normaliseCode(input);
  const h = core.codeHash(kind, norm);
  const row = core.T.codes.byIndex('hash', h);
  const stored = row ? row.code_hash : core.codeHash('none', 'none');
  const same = safeEqualHex(stored, h);
  const ok = same && !!row && row.kind === kind && !row.used_at && core.now() < row.expires_ms && codeWellFormed(norm);
  return ok ? row : null;
}
