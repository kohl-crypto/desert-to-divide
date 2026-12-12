// Catalogs, exports, audit log.
import { err, notFound, newId, iso, seal, open } from './util.js';
import { isValidDay } from './time.js';
import { DAY } from './ratelimit.js';

const bad = (m) => err(400, 'bad_request', m);
export const AUDIT_ACTIONS = ['consent.grant', 'consent.withdraw', 'settings.update', 'child.create', 'child.update', 'child.detail_change', 'child_deleted', 'session.create', 'session.revoke',
  'pairing_code.issue', 'device.pair', 'device.confirm', 'device.revoke', 'invite.issue', 'parent.join', 'parent.confirm', 'parent.remove', 'owner.transfer', 'request.approve',
  'request.deny', 'request.auto_approve', 'adjustment.create', 'usage.read', 'usage.delete', 'export.create', 'export.download', 'reminder.change'];

export function registerMisc(core, add) {
  const { T } = core;
  const actor = (p) => ({ type: 'parent', id: p.parent.id });

  add('GET', '/catalog/categories', 'getCategoriesCatalog', 'none', {}, () => ({ status: 200, body: core.catalogs.categories }));
  add('GET', '/catalog/never-upload', 'getNeverUploadCatalog', 'none', {}, () => ({ status: 200, body: core.catalogs.neverUpload }));

  // ---- exports (owner + RA) ----
  const serExport = (e) => ({ export_id: e.id, status: e.status, created_at: e.created_at, ...(e.expires_at ? { expires_at: e.expires_at } : {}) });
  const loadExport = (ctx) => {
    let e = T.exports.get(ctx.params.id);
    if (!e || e.family_id !== ctx.principal.family.id) throw notFound();
    if (e.status === 'ready' && core.now() > e.expires_ms) e = T.exports.put({ ...e, status: 'expired', file_enc: null });
    return e;
  };
  /** Builds the export file (spec 3.5). Called by the job runner. */
  core.buildExport = (e) => {
    const c = T.children.get(e.child_id);
    const rows = core.usageRows(c.id);
    const labels = T.app_labels.find((l) => l.family_id === c.family_id && rows.some((u) => u.kind === 'app' && u.platform === l.platform && u.key === l.app_key));
    return {
      schema_version: 1, exported_at: iso(core.now()), child: core.serChild(c),
      devices: T.devices.find((d) => d.child_id === c.id).sort((a, b) => a._ord - b._ord).map(core.serDevice),
      consents: T.consents.find((k) => k.family_id === c.family_id && (k.scope === 'base' || k.child_id === c.id)).sort((a, b) => a._ord - b._ord).map(core.serConsent),
      usage: rows.sort((a, b) => a._ord - b._ord).map((u) => ({ device_id: u.device_id, day: u.day, kind: u.kind, key: u.key, minutes: u.minutes })),
      app_labels: labels.map((l) => ({ platform: l.platform, app_key: l.app_key, label: l.label })),
      requests: T.requests.find((r) => r.child_id === c.id).sort((a, b) => a._ord - b._ord).map(core.serRequest),
      adjustments: T.adjustments.find((a) => a.child_id === c.id).sort((a, b) => a._ord - b._ord).map((a) => ({ id: a.id, child_id: a.child_id, parent_id: a.parent_id, delta_min: a.delta_min, applied_delta_min: a.applied_delta_min, balance_min: a.balance_min, note: a.note ?? null, created_at: a.created_at })),
      audit_events: T.audit.find((a) => a.target_ids.child_id === c.id).sort((a, b) => a._ord - b._ord).map(core.serAudit),
    };
  };
  add('POST', '/children/{id}/exports', 'createExport', 'parent', { owner: true, ra: true }, (ctx) => {
    const p = ctx.principal;
    const c = core.requireChild(p, ctx.params.id);
    const w = core.limiter.hit(`export:${c.id}`, 3, DAY);
    if (w) throw err(429, 'rate_limited', 'Export limit reached.', {}, { 'retry-after': String(w) });
    const e = T.exports.put({ id: newId('exp'), child_id: c.id, family_id: p.family.id, requested_by: p.parent.id, status: 'pending', file_enc: null, created_at: iso(core.now()), created_ms: core.now(), expires_at: null, expires_ms: null });
    core.audit(p.family.id, actor(p), 'export.create', { child_id: c.id, export_id: e.id }); // the audit log is how all parents are told (GAP-B5)
    return { status: 202, body: { export_id: e.id, status: 'pending' } };
  });
  add('GET', '/exports/{id}', 'getExport', 'parent', { owner: true, ra: true }, (ctx) => ({ status: 200, body: serExport(loadExport(ctx)) }));
  add('GET', '/exports/{id}/download', 'downloadExport', 'parent', { owner: true, ra: true }, (ctx) => {
    const e = loadExport(ctx);
    if (e.status === 'expired') throw notFound();
    if (e.status !== 'ready') throw err(409, 'export_not_ready', 'Export is not ready.');
    core.audit(ctx.principal.family.id, actor(ctx.principal), 'export.download', { child_id: e.child_id, export_id: e.id });
    return { status: 200, body: JSON.parse(open(core.secrets.seal, e.file_enc)),
      headers: { 'content-disposition': `attachment; filename="earnit-export-${e.child_id}-${iso(core.now()).slice(0, 10)}.json"` } };
  });
  core.processExports = () => {
    for (const e of T.exports.find((x) => x.status === 'pending')) {
      if (!T.children.get(e.child_id)) { T.exports.put({ ...e, status: 'failed' }); continue; }
      const now = core.now();
      T.exports.put({ ...e, status: 'ready', file_enc: seal(core.secrets.seal, JSON.stringify(core.buildExport(e))), expires_ms: now + DAY, expires_at: iso(now + DAY) });
    }
  };

  // ---- audit log ----
  add('GET', '/families/me/audit-events', 'listAuditEvents', 'parent', {}, (ctx) => {
    const q = ctx.query;
    for (const k of ['from', 'to']) if (q[k] !== undefined && !isValidDay(q[k])) throw bad(`${k} must be YYYY-MM-DD.`);
    if (q.action !== undefined && !AUDIT_ACTIONS.includes(q.action)) throw bad('Unknown action.');
    const today = iso(core.now()).slice(0, 10);
    const to = q.to ?? today;
    const from = q.from ?? iso(core.now() - 30 * DAY).slice(0, 10);
    const rows = T.audit.find((a) => a.family_id === ctx.principal.family.id && a.at.slice(0, 10) >= from && a.at.slice(0, 10) <= to && (!q.action || a.action === q.action));
    return { status: 200, body: core.paginate(rows, q, core.serAudit) }; // reading the log is not itself audited
  });
}
