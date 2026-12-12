// Identity provider interface (D13). Real OIDC is out of scope and refused in production mode.
//
//   idp.verify(bearer) -> { sub, email?, name?, auth_time? (epoch seconds) } | null
//   idp.isStub          -> true for the dev-only stub; the app refuses a stub when env is production
//
// auth_time is what the spec's recent-sign-in (RA) rule needs: RA = now - auth_time <= 300 s.
import crypto from 'node:crypto';

export class StubIdp {
  isStub = true;
  constructor({ clock = Date.now } = {}) { this.clock = clock; this.tokens = new Map(); }
  /** Dev-only: mints an opaque token for a synthetic adult. Emails must be on example.invalid. */
  mint({ sub, email = `${sub}@example.invalid`, name, authTime } = {}) {
    const token = `stub_${crypto.randomBytes(24).toString('base64url')}`;
    this.setToken(token, { sub, email, name, auth_time: authTime ?? Math.floor(this.clock() / 1000) });
    return token;
  }
  setToken(token, claims) {
    if (!claims?.sub) throw new Error('sub is required');
    if (claims.email && !claims.email.endsWith('@example.invalid')) throw new Error('stub identities must use example.invalid emails');
    this.tokens.set(token, { ...claims });
  }
  /** Simulate an older sign-in (or a fresh one) for RA tests. */
  setAuthTime(token, authTimeSec) { this.tokens.get(token).auth_time = authTimeSec; }
  verify(bearer) { const c = this.tokens.get(bearer); return c ? { ...c } : null; }
}
