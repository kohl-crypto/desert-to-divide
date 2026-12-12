#!/usr/bin/env node
// Dev server. Needs ENV=dev (anything else, including unset, is production, which cannot start: no real IdP exists).
import { createApp } from '../src/app.js';
import { listen } from '../src/server.js';
import { StubIdp } from '../src/idp.js';

const env = process.env.ENV === 'dev' ? 'dev' : process.env.ENV === 'test' ? 'test' : 'production';
if (env !== 'production' && process.env.I_AM_NOT_A_REAL_CHILD_ACCOUNT !== '1') {
  console.error('Dev servers hold synthetic data only. Set I_AM_NOT_A_REAL_CHILD_ACCOUNT=1 to confirm no real child is involved.');
  process.exit(2);
}
let app;
try { app = createApp({ env, idp: env === 'production' ? undefined : new StubIdp() }); } catch (e) { console.error(`refusing to start: ${e.message}`); process.exit(1); }
const { port, baseUrl } = await listen(app, { port: Number(process.env.PORT ?? 8787) });
console.log(`Screen Time backend (${env}) listening: ${baseUrl}`);
if (env !== 'production') {
  console.log('Dev parent tokens (stub identity provider, synthetic only):');
  for (const sub of ['dev-owner', 'dev-parent']) console.log(`  ${sub}: ${app.idp.mint({ sub })}`);
}
setInterval(() => app.runJobs().catch((e) => console.error('job failed', e.message)), 15000).unref();
