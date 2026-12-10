// Classifier: platform app id -> upload key. Spec 1 "Usage keys", "Drop the app's identity, not its time" (D29),
// "Never-upload list", D28 (nine fixed keys; mapping tables versioned separately).

export const CATEGORY_KEYS = ['games', 'video', 'social', 'communication', 'browser', 'education', 'creativity', 'productivity', 'other'];
export const OTHER_APP = '_other';

/** Windows: lowercase executable name without the path. Android package / macOS bundle id: unchanged. */
export function normalizeAppId(platform, id) {
  if (platform === 'windows') return String(id).split(/[\\/]/).pop().toLowerCase();
  return String(id);
}

/** Never-upload comparison is case-insensitive on every platform (errs on the side of dropping). */
export function isNeverUpload(platform, appId, neverUpload) {
  const list = neverUpload?.apps?.[platform] ?? [];
  const id = normalizeAppId(platform, appId).toLowerCase();
  return list.some((x) => String(x).toLowerCase() === id);
}

/**
 * Classify one app.
 * @returns {{drop:true}|{key:string,label?:string}}
 *  - never-upload: dropped entirely (identity and time)
 *  - category mode: catalog entry, else OS hint via mapping table (only if it maps to one of the nine), else 'other'
 *  - app mode: the app id if listed in the catalog for the platform, else '_other' (no label)
 */
export function classifyApp({ platform, mode, appId, osCategory, catalog, neverUpload, mapping }) {
  const id = normalizeAppId(platform, appId);
  if (isNeverUpload(platform, id, neverUpload)) return { drop: true };
  const listed = catalog?.apps?.[platform] ?? {};
  if (mode === 'app') {
    if (Object.hasOwn(listed, id)) {
      const out = { key: id };
      // P6/GAP-7: a label comes ONLY from the catalog (never from host-supplied strings or window titles).
      const label = catalog?.labels?.[platform]?.[id];
      if (typeof label === 'string' && label) out.label = label.slice(0, 60);
      return out;
    }
    return { key: OTHER_APP };
  }
  if (Object.hasOwn(listed, id) && CATEGORY_KEYS.includes(listed[id])) return { key: listed[id] };
  const hint = osCategory != null ? mapping?.map?.[osCategory] : undefined;
  if (hint && CATEGORY_KEYS.includes(hint)) return { key: hint };
  return { key: 'other' };
}

/**
 * Classify a day of local counters. Re-run on every build so a catalog / never-upload update rebuilds the day
 * from local counters (spec 1 "Local data on the agent").
 * @param {Object<string,number>} dayMs appId -> ms
 * @param {Object<string,{osCategory}>} apps
 * @returns {Map<string,{ms:number,label?:string}>} key -> total ms (never-upload apps absent)
 */
export function classifyDay(dayMs, apps, ctx) {
  const out = new Map();
  for (const [appId, ms] of Object.entries(dayMs)) {
    const meta = apps[appId] || {};
    const r = classifyApp({ ...ctx, appId, osCategory: meta.osCategory });
    if (r.drop) continue;
    const cur = out.get(r.key) || { ms: 0 };
    cur.ms += ms;
    if (r.label && !cur.label) cur.label = r.label;
    out.set(r.key, cur);
  }
  return out;
}
