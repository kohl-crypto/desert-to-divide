// Public catalogs (spec 8): served from contract/categories.json and contract/never-upload.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONTRACT_DIR = path.resolve(here, '../../contract');
export const PLATFORMS = ['android', 'windows', 'macos'];
export const CATEGORY_KEYS = ['games', 'video', 'social', 'communication', 'browser', 'education', 'creativity', 'productivity', 'other'];

export function loadCatalogs(dir = DEFAULT_CONTRACT_DIR) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  return makeCatalogs(read('categories.json'), read('never-upload.json'));
}

export function makeCatalogs(categories, neverUpload) {
  if (typeof categories?.version !== 'string' || !Array.isArray(categories.categories) || typeof categories.apps !== 'object') throw new Error('bad categories catalog');
  if (typeof neverUpload?.version !== 'string' || typeof neverUpload.apps !== 'object') throw new Error('bad never-upload catalog');
  for (const p of PLATFORMS) if (!Array.isArray(neverUpload.apps[p])) throw new Error(`never-upload list missing ${p}`);
  const never = Object.fromEntries(PLATFORMS.map((p) => [p, new Set(neverUpload.apps[p].map((k) => k.toLowerCase()))]));
  return {
    categories, neverUpload,
    isNeverUpload: (platform, key) => never[platform]?.has(String(key).toLowerCase()) ?? false,
    isCatalogued: (platform, key) => Object.hasOwn(categories.apps[platform] ?? {}, key),
    categoryOf: (platform, key) => (Object.hasOwn(categories.apps[platform] ?? {}, key) ? categories.apps[platform][key] : 'other'),
    neverUploadEmpty: PLATFORMS.every((p) => neverUpload.apps[p].length === 0),
  };
}
