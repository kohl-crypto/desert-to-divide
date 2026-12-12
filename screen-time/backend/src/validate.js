// Tiny JSON-schema-subset checker (type, enum, const, min/max, multipleOf, length, pattern, items, required,
// properties, additionalProperties:false, uniqueItems). Returns an error string or null. No dependencies.
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
function isType(v, t) {
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (t === 'integer') return typeof v === 'number' && Number.isInteger(v);
  return typeOf(v) === t;
}
export function check(s, v, path = 'body') {
  if (s.type) {
    const ts = Array.isArray(s.type) ? s.type : [s.type];
    if (!ts.some((t) => isType(v, t))) return `${path} must be ${ts.join(' or ')}`;
  }
  if (v === null) return null;
  if ('const' in s && v !== s.const) return `${path} must be ${JSON.stringify(s.const)}`;
  if (s.enum && !s.enum.includes(v)) return `${path} must be one of ${s.enum.join(', ')}`;
  if (typeof v === 'number') {
    if (s.minimum !== undefined && v < s.minimum) return `${path} must be >= ${s.minimum}`;
    if (s.maximum !== undefined && v > s.maximum) return `${path} must be <= ${s.maximum}`;
    if (s.multipleOf && Math.abs(v / s.multipleOf - Math.round(v / s.multipleOf)) > 1e-9) return `${path} must be a multiple of ${s.multipleOf}`;
    if (s.not && 'const' in s.not && v === s.not.const) return `${path} must not be ${s.not.const}`;
  }
  if (typeof v === 'string') {
    if (s.minLength !== undefined && v.length < s.minLength) return `${path} is too short`;
    if (s.maxLength !== undefined && v.length > s.maxLength) return `${path} is too long`;
    if (s.pattern && !new RegExp(s.pattern).test(v)) return `${path} has the wrong format`;
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) return `${path} needs at least ${s.minItems} items`;
    if (s.maxItems !== undefined && v.length > s.maxItems) return `${path} has too many items`;
    if (s.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) return `${path} must not repeat items`;
    if (s.items) for (let i = 0; i < v.length; i++) { const e = check(s.items, v[i], `${path}[${i}]`); if (e) return e; }
  }
  if (typeOf(v) === 'object') {
    for (const r of s.required ?? []) if (!(r in v)) return `${path}.${r} is required`;
    const props = s.properties ?? {};
    if (s.additionalProperties === false) for (const k of Object.keys(v)) if (!(k in props)) return `${path}.${k} is not allowed`;
    for (const [k, sub] of Object.entries(props)) if (k in v) { const e = check(sub, v[k], `${path}.${k}`); if (e) return e; }
  }
  return null;
}
