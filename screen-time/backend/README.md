# Screen Time backend (reference implementation, development only)

Zero-dependency Node 22 (ESM) server for the usage-reporting API in `docs/specs/usage-reporting-api.md` (rev 3.2), checked against `screen-time/contract` (frozen v0.2.1).

## Run

```
cd screen-time/backend
node --test                                  # 75 tests, no install step
ENV=dev I_AM_NOT_A_REAL_CHILD_ACCOUNT=1 node bin/serve.js   # dev server; prints stub parent tokens
```

`createApp({env, idp, clock, store, catalogs})` is transport-free (`app.handle({method,url,headers,body,ip})`); `src/server.js` wraps it in node:http (512 KB body limit). Helpers for tests are in `testkit/` (not `test/`, where Node would run every file).

## Stack decisions (PROPOSED DEFAULTS, pending the owner)

- D12: Node 22, ESM, no runtime dependencies. A `store` interface (`table(name)`, `lock(key, fn)`) with an in-memory implementation only. No sqlite store yet.
- D13: dev-only stub identity provider (`sub`, `email` on example.invalid, `auth_time`). Real OIDC is out of scope and refused in production.
- Consent: dev-only `stub_dev`, refused (403 `consent_method_unavailable`) when the environment is production.
- The default environment is `production` (fail closed). Production refuses a stub or missing identity provider and an empty never-upload list. Because there is no real IdP and no durable store, production cannot start. This is by design.
- Never run this against real children's data.

## Operation status (54 of 54 in openapi.yaml)

IMPLEMENTED = handler present and exercised by tests. STUBBED (501) = none. NOT STARTED = none. A test checks the table against openapi.yaml (method and path).

| operationId | route | status |
|---|---|---|
| createFamily | POST /families | IMPLEMENTED |
| listConsent | GET /families/me/consent | IMPLEMENTED |
| grantConsent | POST /families/me/consent | IMPLEMENTED |
| withdrawBaseConsent | DELETE /families/me/consent/{id} | IMPLEMENTED |
| withdrawPerAppConsent | DELETE /children/{id}/consent/per-app | IMPLEMENTED |
| getFamilySettings | GET /families/me/settings | IMPLEMENTED |
| putFamilySettings | PUT /families/me/settings | IMPLEMENTED |
| createInvite | POST /families/me/invites | IMPLEMENTED |
| acceptInvite | POST /invites/accept | IMPLEMENTED |
| listParents | GET /families/me/parents | IMPLEMENTED |
| confirmParent | POST /families/me/parents/{id}/confirm | IMPLEMENTED |
| removeParent | DELETE /families/me/parents/{id} | IMPLEMENTED |
| deleteFamily | DELETE /families/me | IMPLEMENTED |
| putNotificationSettings | PUT /parents/me/notification-settings | IMPLEMENTED |
| registerPushToken | POST /parents/me/push-tokens | IMPLEMENTED |
| deletePushToken | DELETE /parents/me/push-tokens/{id} | IMPLEMENTED |
| listReminders | GET /families/me/reminders | IMPLEMENTED |
| createReminder | POST /families/me/reminders | IMPLEMENTED |
| patchReminder | PATCH /reminders/{id} | IMPLEMENTED |
| deleteReminder | DELETE /reminders/{id} | IMPLEMENTED |
| listChildren | GET /children | IMPLEMENTED |
| createChild | POST /children | IMPLEMENTED |
| getChild | GET /children/{id} | IMPLEMENTED |
| patchChild | PATCH /children/{id} | IMPLEMENTED |
| deleteChild | DELETE /children/{id} | IMPLEMENTED |
| createChildSession | POST /children/{id}/sessions | IMPLEMENTED |
| listChildSessions | GET /children/{id}/sessions | IMPLEMENTED |
| deleteChildSession | DELETE /child-sessions/{id} | IMPLEMENTED |
| createPairingCode | POST /children/{id}/pairing-codes | IMPLEMENTED |
| pairDevice | POST /devices/pair | IMPLEMENTED |
| confirmDevice | POST /devices/{id}/confirm | IMPLEMENTED |
| listChildDevices | GET /children/{id}/devices | IMPLEMENTED |
| revokeDevice | DELETE /devices/{id} | IMPLEMENTED |
| uploadUsageBatch | POST /devices/me/usage-batches | IMPLEMENTED |
| getDeviceConfig | GET /devices/me/config | IMPLEMENTED |
| rotateDeviceToken | POST /devices/me/rotate-token | IMPLEMENTED |
| getCategoriesCatalog | GET /catalog/categories | IMPLEMENTED |
| getNeverUploadCatalog | GET /catalog/never-upload | IMPLEMENTED |
| getChildUsage | GET /children/{id}/usage | IMPLEMENTED |
| deleteChildUsage | DELETE /children/{id}/usage | IMPLEMENTED |
| getMe | GET /children/me | IMPLEMENTED |
| getMyUsageSummary | GET /children/me/usage-summary | IMPLEMENTED |
| createMyRequest | POST /children/me/requests | IMPLEMENTED |
| listMyRequests | GET /children/me/requests | IMPLEMENTED |
| listFamilyRequests | GET /families/me/requests | IMPLEMENTED |
| approveRequest | POST /requests/{id}/approve | IMPLEMENTED |
| denyRequest | POST /requests/{id}/deny | IMPLEMENTED |
| createAdjustment | POST /children/{id}/adjustments | IMPLEMENTED |
| createExport | POST /children/{id}/exports | IMPLEMENTED |
| getExport | GET /exports/{id} | IMPLEMENTED |
| downloadExport | GET /exports/{id}/download | IMPLEMENTED |
| listAuditEvents | GET /families/me/audit-events | IMPLEMENTED |
| getMyParent | GET /parents/me | IMPLEMENTED |
| transferOwnership | POST /families/me/owner | IMPLEMENTED |

## Tests (`node --test`, 75 pass)

- conformance (`test/conformance.test.js`): all 10 fixtures (74 steps) replayed in-process; statuses, headers and bodies compared strictly on key sets, types, enums and values. Ids, tokens, codes, timestamps, messages and request ids are matched by shape and aliased. Plus a check that the registered routes equal openapi.yaml.
- e2e (`test/e2e.test.js`): real HTTP server on a random port, core-ref agent through HttpUploader, parity with FakeUploader.
- permissions, race, privacy, flows-core, flows-more.

Fixture setup is seeded straight into the store (ids and tokens of the fixtures), with a few documented per-fixture hooks (config bumps, pre-exhausted rate limits, stale auth_time, clock). Where a fixture cannot be reproduced exactly it is noted in `GAPS.md` (fixture 07 steps 4 and 6).

## UNVERIFIED

- Real concurrency: handlers are single-threaded and awaits only happen at the lock, so races are tested through the lock and with parallel requests, not with multiple processes. A real database needs the same per-child lock and the unique partial index.
- Durability, restarts, multi-process behaviour (no persistent store).
- Real OIDC, real consent proof storage, real push delivery (the outbox holds constant payloads only; nothing is sent).
- Behaviour of the jobs on a real schedule (`bin/serve.js` runs them every 15 s in dev; tests call `runJobs` with a fake clock).
- Fixture 07 audit step bodies (see GAPS.md); load and performance.
- The time-zone and DST logic is tested for Europe/Tallinn and a few others only.
