#!/usr/bin/env node
// Lints openapi.yaml with Redocly and validates every fixtures/*.json against the schemas in it.
// Tools are NOT in the repo. Install them in a throwaway dir and point TOOLS_DIR at it:
//   mkdir -p $TOOLS_DIR && cd $TOOLS_DIR && npm init -y && npm i @redocly/cli ajv ajv-formats yaml
//   TOOLS_DIR=$TOOLS_DIR node validate.mjs
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const toolsDir = process.env.TOOLS_DIR || '/tmp/claude-0/s/053915882791/scratchpad/tools';
const req = createRequire(join(toolsDir, 'package.json'));
const Ajv2020 = req('ajv/dist/2020').default;
const addFormats = req('ajv-formats');
const YAML = req('yaml');

let failures = 0;
const fail = (m) => { failures++; console.error('FAIL ' + m); };

// 1. Lint
const lint = spawnSync(join(toolsDir, 'node_modules/.bin/redocly'), ['lint', join(here, 'openapi.yaml')],
  { encoding: 'utf8', env: { ...process.env, REDOCLY_TELEMETRY: 'off' } });
console.log('Redocly lint: ' + (((lint.stdout || '') + (lint.stderr || '')).trim().split('\n').filter(Boolean).slice(-1)[0] || '(no output)') + ' [exit ' + lint.status + ']');
if (lint.status !== 0) { fail('redocly lint exited ' + lint.status + '\n' + lint.stdout + lint.stderr); }

// 2. Compile schemas
const doc = YAML.parse(readFileSync(join(here, 'openapi.yaml'), 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: 'https://contract.invalid/openapi', ...doc });
const ref = (ptr) => ajv.getSchema('https://contract.invalid/openapi#' + ptr);
const esc = (s) => s.replace(/~/g, '~0').replace(/\//g, '~1');

const ops = {};
for (const [path, item] of Object.entries(doc.paths)) {
  for (const [method, op] of Object.entries(item)) {
    if (!op.operationId) continue;
    if (ops[op.operationId]) fail('duplicate operationId ' + op.operationId);
    ops[op.operationId] = { path, method, op, base: `/paths/${esc(path)}/${method}` };
  }
}
console.log(`OpenAPI: ${Object.keys(ops).length} operations`);

const hasProp = (o, k) => o !== null && typeof o === 'object' && k in o;
const SECRET = /(AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.|-----BEGIN)/;

function walkStrings(v, cb, p = '') {
  if (typeof v === 'string') cb(v, p);
  else if (Array.isArray(v)) v.forEach((x, i) => walkStrings(x, cb, `${p}[${i}]`));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walkStrings(x, cb, `${p}.${k}`);
}

// Catalog placeholder files must match their schemas
for (const [file, schema] of [['categories.json', 'CategoriesCatalog'], ['never-upload.json', 'NeverUploadCatalog']]) {
  const v = ref(`/components/schemas/${schema}`);
  const data = JSON.parse(readFileSync(join(here, file), 'utf8'));
  if (!v(data)) fail(`${file}: ${ajv.errorsText(v.errors)}`); else console.log(`ok  ${file} matches ${schema}`);
}
const catEnum = doc.components.schemas.CategoryKey.enum;
if (JSON.stringify(catEnum) !== JSON.stringify(JSON.parse(readFileSync(join(here, 'categories.json'), 'utf8')).categories)) fail('categories.json categories differ from CategoryKey enum');

const fixDir = join(here, 'fixtures');
const files = readdirSync(fixDir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
const metaValidate = ajv.compile(JSON.parse(readFileSync(join(fixDir, '_fixture.schema.json'), 'utf8')));
let steps = 0;
for (const f of files) {
  const fx = JSON.parse(readFileSync(join(fixDir, f), 'utf8'));
  if (!metaValidate(fx)) { fail(`${f}: fixture envelope: ${ajv.errorsText(metaValidate.errors)}`); continue; }
  walkStrings(fx, (s, p) => {
    if (s.includes('@') && !/(^|[^@\s]*@)example\.invalid$/.test(s) && !/^Bearer /.test(s)) fail(`${f}${p}: email-like string not on example.invalid`);
    if (SECRET.test(s)) fail(`${f}${p}: looks like a real secret`);
  });
  fx.steps.forEach((st, i) => {
    steps++;
    const where = `${f} step ${i + 1} (${st.label})`;
    const o = ops[st.operationId];
    if (!o) return fail(`${where}: unknown operationId ${st.operationId}`);
    const neg = st.negative_test === true; // deliberately breaks request rules (e.g. missing Idempotency-Key)
    // required header parameters
    for (const prm of o.op.parameters || []) {
      const p = prm.$ref ? doc.components.parameters[prm.$ref.split('/').pop()] : prm;
      const bag = { header: st.request.headers, query: st.request.query, path: st.request.path_params }[p.in] || {};
      const lookup = p.in === 'header' ? Object.keys(bag || {}).find((k) => k.toLowerCase() === p.name.toLowerCase()) : p.name;
      if (!neg && p.required && (!bag || bag[lookup] === undefined)) fail(`${where}: missing required ${p.in} param ${p.name}`);
    }
    // security: declared scheme must be satisfiable by the Authorization header
    const sec = o.op.security ?? doc.security ?? [];
    const auth = (st.request.headers || {}).Authorization;
    if (sec.length && !auth) fail(`${where}: operation needs auth but no Authorization header`);
    if (!sec.length && auth) fail(`${where}: operation is unauthenticated but fixture sends Authorization`);
    if (sec.length && auth) {
      const want = { parentSession: /^Bearer \S+$/, childSession: /^Bearer cst_/, deviceToken: /^Bearer dvt_/ }[Object.keys(sec[0])[0]];
      if (!want.test(auth)) fail(`${where}: Authorization does not match scheme ${Object.keys(sec[0])[0]}`);
    }
    // request body
    const rb = o.op.requestBody?.content?.['application/json']?.schema;
    if (rb && !neg) {
      const v = ref(`${o.base}/requestBody/content/application~1json/schema`);
      if (st.request.body === undefined) fail(`${where}: request body required`);
      else if (!v(st.request.body)) fail(`${where}: request body: ${ajv.errorsText(v.errors)}`);
    } else if (!rb && st.request.body !== undefined) fail(`${where}: operation takes no body`);
    // idempotency: upload key must equal batch_id
    if (!neg && st.operationId === 'uploadUsageBatch' && st.request.body && st.request.headers['Idempotency-Key'] !== st.request.body.batch_id)
      fail(`${where}: Idempotency-Key must equal batch_id`);
    // response
    const code = String(st.response.status);
    const resp = o.op.responses[code] || o.op.responses[code[0] + 'XX'];
    if (!resp) return fail(`${where}: status ${code} not declared`);
    const rkey = o.op.responses[code] ? code : code[0] + 'XX';
    let r = resp;
    if (r.$ref) r = doc.components.responses[r.$ref.split('/').pop()];
    const rbase = resp.$ref ? `/components/responses/${resp.$ref.split('/').pop()}` : `${o.base}/responses/${rkey}`;
    const schema = r.content?.['application/json']?.schema;
    if (schema) {
      const v = ref(`${rbase}/content/application~1json/schema`);
      if (st.response.body === undefined) fail(`${where}: response body missing`);
      else if (!v(st.response.body)) fail(`${where}: response body: ${ajv.errorsText(v.errors)}`);
    } else if (st.response.body !== undefined) fail(`${where}: status ${code} declares no JSON body`);
    if (code === '429' && !hasProp(st.response.headers, 'Retry-After')) fail(`${where}: 429 needs Retry-After`);
    if (st.response.headers?.['Idempotent-Replay'] && !['uploadUsageBatch', 'createMyRequest', 'createAdjustment'].includes(st.operationId)) fail(`${where}: Idempotent-Replay only on upload, child requests and adjustments`);
  });
  console.log(`ok  ${f} (${fx.steps.length} steps)`);
}
console.log(`Fixtures: ${files.length} files, ${steps} steps`);
if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('ALL GREEN');
