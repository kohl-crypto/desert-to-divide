// Usage reads, usage deletion, and the child's own views.
import { err, iso } from './util.js';
import { isValidDay, addDays, daysBetween } from './time.js';
import { OVERLAP_NOTE } from './core.js';

const bad = (m) => err(400, 'bad_request', m);

export function registerUsage(core, add) {
  const { T } = core;
  const actor = (p) => ({ type: 'parent', id: p.parent.id });

  /** from/to default to the last `defDays` days ending today (child's zone); maxDays is the longest allowed span. */
  function range(query, child, defDays, maxDays) {
    for (const k of ['from', 'to']) if (query[k] !== undefined && !isValidDay(query[k])) throw bad(`${k} must be YYYY-MM-DD.`);
    const to = query.to ?? core.today(child);
    const from = query.from ?? addDays(to, -(defDays - 1));
    if (from > to) throw bad('from is after to.');
    if (daysBetween(from, to) + 1 > maxDays) throw bad(`Range is longer than ${maxDays} days.`);
    return { from, to };
  }

  add('GET', '/children/{id}/usage', 'getChildUsage', 'parent', {}, (ctx) => {
    const p = ctx.principal;
    const child = core.requireChild(p, ctx.params.id);
    const group = ctx.query.group ?? 'key';
    if (!['key', 'device', 'day'].includes(group)) throw bad('group must be key, device or day.');
    const { from, to } = range(ctx.query, child, 7, 92);
    const rows = core.usageRows(child.id, from, to).filter((u) => u.minutes > 0);
    const total = rows.reduce((a, u) => a + u.minutes, 0);
    const labelOf = (u) => T.app_labels.get(`${child.family_id}|${u.platform}|${u.key}`)?.label;
    const now = core.now();
    const devices = T.devices.find((d) => d.child_id === child.id && d.status === 'active').sort((a, b) => a._ord - b._ord).map((d) => {
      const ref = d.last_upload_ms ?? Date.parse(d.confirmed_at ?? d.paired_at);
      return { device_id: d.id, label: d.label, last_upload_at: d.last_upload_at ?? null, usage_permission: d.usage_permission, stale: now - ref > 26 * 3600000 };
    });
    const body = { child_id: child.id, usage_detail: child.usage_detail, total_minutes: total, devices, overlap_note: OVERLAP_NOTE };
    const dayTotals = (rs) => {
      const m = new Map();
      for (const u of rs) m.set(u.day, (m.get(u.day) ?? 0) + u.minutes);
      return [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, total_minutes]) => ({ day, total_minutes }));
    };
    if (group === 'day') body.days = dayTotals(rows);
    else if (group === 'key') {
      body.days = dayTotals(rows).map((d) => {
        const m = new Map();
        for (const u of rows.filter((r) => r.day === d.day)) { const e = m.get(u.key) ?? { key: u.key, minutes: 0 }; e.minutes += u.minutes; const l = child.usage_detail === 'app' && u.key !== '_other' ? labelOf(u) : undefined; if (l) e.label = l; m.set(u.key, e); }
        return { ...d, items: [...m.values()].sort((a, b) => b.minutes - a.minutes || (a.key < b.key ? -1 : 1)).map((e) => ({ key: e.key, ...(e.label ? { label: e.label } : {}), minutes: e.minutes })) };
      });
    } else {
      const ids = [...new Set(rows.map((u) => u.device_id))];
      body.by_device = ids.map((id) => {
        const d = T.devices.get(id); const rs = rows.filter((u) => u.device_id === id);
        return { device_id: id, label: d?.label ?? '', total_minutes: rs.reduce((a, u) => a + u.minutes, 0), days: dayTotals(rs) };
      });
    }
    core.audit(p.family.id, actor(p), 'usage.read', { child_id: child.id });
    return { status: 200, body };
  });

  add('DELETE', '/children/{id}/usage', 'deleteChildUsage', 'parent', { ra: true }, async (ctx) => {
    const p = ctx.principal;
    core.requireChild(p, ctx.params.id);
    const { from, to } = ctx.query;
    if ((from === undefined) !== (to === undefined)) throw bad('Give both from and to, or neither.');
    if (from !== undefined && (!isValidDay(from) || !isValidDay(to) || from > to)) throw bad('from and to must be dates with from <= to.');
    await core.store.lock(`child:${ctx.params.id}`, () => {
      const c = core.loadChild(ctx.params.id);
      if (!c) return;
      const today = core.today(c);
      const rows = core.usageRows(c.id);
      let rec;
      if (from !== undefined) rec = { from_day: from, to_day: to };
      else {
        const ds = rows.map((u) => u.day).sort();
        rec = { from_day: ds[0] ?? today, to_day: ds.length && ds[ds.length - 1] > today ? ds[ds.length - 1] : today }; // M5
      }
      const gone = rows.filter((u) => u.day >= rec.from_day && u.day <= rec.to_day);
      const affected = new Set(gone.map((u) => u.day));
      for (const r of T.requests.find((x) => x.child_id === c.id && x.source === 'auto_usage' && x.status === 'pending' && x.usage_day >= rec.from_day && x.usage_day <= rec.to_day)) affected.add(r.usage_day);
      T.usage.delWhere((u) => u.child_id === c.id && u.day >= rec.from_day && u.day <= rec.to_day);
      core.gcLabels(c.family_id);
      const nc = T.children.put({ ...c, config_version: c.config_version + 1 });
      T.usage_deletions.put({ id: `ud_${nc.id}_${core.now()}_${nc.config_version}`, child_id: c.id, ...rec, deleted_at: iso(core.now()), deleted_ms: core.now(), config_version: nc.config_version });
      core.recompute(c.id, affected);
      core.audit(p.family.id, actor(p), 'usage.delete', { child_id: c.id }); // the audit log is how parents are told (GAP-B5)
    });
    return { status: 204 };
  });

  // ---- the child's own views ----
  add('GET', '/children/me', 'getMe', 'child', {}, (ctx) => {
    const c = ctx.principal.child;
    return { status: 200, body: { id: c.id, display_name: c.display_name, avatar_emoji: c.avatar_emoji ?? null, balance_min: c.balance_min, low_min: c.low_min, high_min: c.high_min, zone: core.zoneOf(c) } };
  });
  add('GET', '/children/me/usage-summary', 'getMyUsageSummary', 'child', {}, (ctx) => {
    const c = ctx.principal.child;
    const { from, to } = range(ctx.query, c, 7, 31);
    const m = new Map();
    for (const u of core.usageRows(c.id, from, to)) if (u.minutes > 0) m.set(u.day, (m.get(u.day) ?? 0) + u.minutes);
    return { status: 200, body: { days: [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, total_minutes]) => ({ day, total_minutes })) } }; // totals only, no keys (D4)
  });
}
