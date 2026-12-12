// Background jobs (spec 3.5, 3.6, 7): exports, day finalisation / auto-approval, nightly retention.
// Nothing here runs by itself; bin/serve.js schedules runAll(). Tests call the functions directly.
import { iso, newId } from './util.js';
import { addDays } from './time.js';
import { makeZones, finalisationInstant } from './time.js';
import { DAY } from './ratelimit.js';

export function makeJobs(core) {
  const { T } = core;

  /** Spec 3.6: every 15 minutes, auto-approve pending auto requests of finalised days (propose_auto only). */
  async function finalise() {
    for (const fam of T.families.find((f) => f.usage_to_balance === 'propose_auto')) {
      const cap = fam.auto_approve_daily_cap_min;
      if (cap == null) continue;
      for (const r0 of T.requests.find((r) => r.family_id === fam.id && r.source === 'auto_usage' && r.status === 'pending' && !r.late && r.auto_checked_at == null)) {
        await core.store.lock(`child:${r0.child_id}`, () => {
          const r = T.requests.get(r0.id);
          const child = core.loadChild(r0.child_id);
          if (!r || !child || r.status !== 'pending' || r.late || r.auto_checked_at != null) return;
          if (core.now() < finalisationInstant(r.usage_day, makeZones(child))) return;
          const already = T.requests.find((x) => x.child_id === child.id && x.source === 'auto_usage' && x.usage_day === r.usage_day && x.status === 'approved' && x.decision_source === 'auto_rule')
            .reduce((a, x) => a + x.minutes, 0);
          const ok = already + r.minutes <= cap && r.minutes <= child.balance_min;
          if (ok) {
            core.applyBalance(child.id, -r.minutes, 'auto_rule');
            T.requests.put({ ...r, status: 'approved', version: r.version + 1, decision_source: 'auto_rule', decided_at: iso(core.now()), auto_checked_at: iso(core.now()) });
            core.audit(fam.id, { type: 'system' }, 'request.auto_approve', { request_id: r.id, child_id: child.id });
          } else T.requests.put({ ...r, auto_checked_at: iso(core.now()) });
        });
      }
    }
  }

  /** Nightly retention (spec 3.5, 7). */
  async function retention() {
    const now = core.now();
    for (const fam of T.families.all()) {
      for (const c of T.children.find((x) => x.family_id === fam.id)) {
        await core.store.lock(`child:${c.id}`, () => {
          const child = core.loadChild(c.id);
          const today = core.today(child);
          const cutoff = addDays(today, -fam.usage_retention_days);
          T.usage.delWhere((u) => u.child_id === c.id && u.day < cutoff);
          T.requests.delWhere((r) => r.child_id === c.id && r.source === 'auto_usage' && r.usage_day < cutoff);
          T.usage_deletions.delWhere((d) => d.child_id === c.id && d.to_day < addDays(today, -8));
          T.requests.delWhere((r) => r.child_id === c.id && r.source === 'child' && r.status !== 'pending' && now - Date.parse(r.created_at) > fam.request_retention_days * DAY);
          for (const r of T.requests.find((x) => x.child_id === c.id && x.source === 'child' && x.status === 'pending' && now - Date.parse(x.created_at) > 30 * DAY)) {
            T.requests.put({ ...r, status: 'withdrawn', decision_source: 'system', decided_at: iso(now), version: r.version + 1 });
          }
        });
      }
      core.gcLabels(fam.id);
    }
    T.upload_batches.delWhere((b) => now - b.received_ms > 8 * DAY);
    T.codes.delWhere((k) => now > k.expires_ms + DAY);
    T.devices.delWhere((d) => d.status === 'pending_confirm' && now - d.paired_ms > DAY);
    for (const e of T.exports.find((x) => x.status === 'ready' && now > x.expires_ms)) T.exports.put({ ...e, status: 'expired', file_enc: null });
    T.tombstones.delWhere((t) => now - t.deleted_ms > 35 * DAY);
    T.audit.delWhere((a) => now - a.at_ms > 365 * DAY);
    T.consent_proofs.delWhere((p) => now - p.at_ms > 365 * DAY);
    T.push_tokens.delWhere((t) => now - Date.parse(t.last_used_at ?? t.created_at) > 60 * DAY);
    T.idem.delWhere((i) => now - i.created_ms > DAY);
    T.child_sessions.delWhere((s) => s.revoked_at && now - Date.parse(s.revoked_at) > 90 * DAY && !T.children.get(s.child_id)); // stubs of deleted children
    for (const d of T.devices.find((x) => x.pending_token_hash && now - x.pending_created_ms > 30 * DAY)) T.devices.put({ ...d, pending_token_hash: null, pending_token_enc: null, pending_created_ms: null });
    for (const s of T.child_sessions.find((x) => !x.revoked_at && now - (x.last_used_ms ?? x.created_ms) > 90 * DAY)) T.child_sessions.put({ ...s, revoked_at: iso(now) });
    core.limiter.prune();
  }

  async function runAll() {
    core.processExports();
    await finalise();
    await retention();
  }
  return { finalise, retention, exports: async () => core.processExports(), runAll };
}
