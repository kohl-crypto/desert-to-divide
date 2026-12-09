# Review findings: usage-reporting API spec, round 1 (2026-12-09)

Reviewers: `reviewer` (design/consistency) and `privacy-reviewer` (children's data). Both verdict: **fix first**; privacy also: **needs legal input** on consent, hosting region and teen rights. Reviewers read the spec only; no code exists yet.

## Design review (R)
1. **Pairing lockout cannot be built** (§2, §5): `POST /devices/pair` carries only the code, so "5 wrong tries per code" has nothing to attach to; 410 expired vs 400 invalid reveals that a code exists. Use per-IP and global rate limits and one generic error.
2. **Approval API missing** (§6, §1): no endpoints for child creating a request, parent approve/deny/adjust, child session issue/revoke, adding a child, inviting a parent.
3. **Races** (§6): approving a pending auto request whose minutes just changed; two devices creating two pending auto requests. Add `expected_minutes` (or version) with 409 on approve; unique constraint on (child, usage_day, pending, auto_usage).
4. **Negative minutes** (§6, §1): totals can fall (zero-fill, `DELETE /usage`), so total minus decided can go below 0 and turn a spend into a credit. Clamp at 0 and define what happens to a pending auto request when usage is deleted.
5. **Size limits clash** (§3.1, §5): 8 days x 300 apps cannot fit 64 KB; a single day cannot be split, and splitting a day across batches triggers zero-fill. Fix limits and the zero-fill rule.
6. **Shared `app_label` table** (§1): one tampered device can relabel an app for every family. Keep labels per family or use a curated list.
7. **Windows token storage contradicts the agent design** (§2 vs §8, D6): machine-scope DPAPI vs per-user no-admin agent. Use user-scope DPAPI / Credential Manager, bound to the OS account.
8. **Token rotation not idempotent** (§2): a lost response plus more than 10 minutes offline locks the device out. Retry with the old token during grace returns the same new token; revoke kills both.
9. **propose_auto details** (§6): no time zone on `child`; late uploads after day finalised undefined; per-request cap can be exceeded by splitting; the default for `usage_to_balance` is blank and must NOT be `propose_auto`.
10. **Validation too strict** (§3.1): day total <= 1440 rejects a 25-hour DST day; a 422 drops the whole batch. Ignore the bad day instead. Define `today_local`.
11. **Child can see usage** (§4 vs D4): request history includes auto requests with top apps.
12. **Smaller:** state the Idempotency-Key scope (per device); export `download_url` is a bearer token in a URL (contradicts "tokens never in URLs"); shared files (CI, root manifests, `screen-time/index.html`) have no owner.
13. **Unverified items without a fallback:** A1 (Play rules for usage access) has no fallback; name one (sideload/MDM, device-owner mode). A5 consent needs a stub consent method so builders can proceed. Mark as UNVERIFIED: EncryptedSharedPreferences status, Android 14+ foreground-service type requirement (WorkManager alone does not give a persistent notification).

## Privacy review (P)
1. **Per-app is the default** (§1 `app_key`, §3.2 `group=app`, §6 top apps, §7): package names can reveal health, religion, sexuality, dating apps, helplines. Default to category minutes; per-app detail is a parent opt-in recorded with consent; add an on-device never-upload list (crisis lines, helplines) that a parent cannot override.
2. **§7 promises more than the design delivers:** 15-minute running totals reveal when apps were used (coarsen to hourly or reduce precision); request logs keep IPs 14 days (location is inferable); "no staff access" ignores operators and backups; "no third parties" ignores hosting, identity provider and notification channel (name them); child notice wording about YouTube.
3. **Consent** (§7, D3, A5): gate creating a child profile and child session, not only pairing; withdrawal deletion may be legally required (legal to decide); no age field, so the app cannot tell if a child is past the consent age; check the amended COPPA rule.
4. **Child isolation** (§4): a `child:{id}` token must be checked against that child id, not just family id.
5. **Retention gaps:** `request` rows have no retention limit; no delete-family or delete-parent endpoint; data restored from backups; audit log keeps child ids 1 year after deletion; usage from a revoked device stays until retention runs out (offer deletion on revoke).
6. **Audit:** missing for settings, consent, retention and support-grant changes; parents cannot view the log.
7. **Shared PCs** (D6, §2 vs §8): same as R7; a parent's own account could be paired by mistake.
8. **Export link** (§3.3): bearer link in a URL; keep URLs out of request logs.
9. **Platform** (A1, §7): Play Families policy likely applies; Android 14+ foreground-service type; likely persistent notice requirement for monitoring apps (check the policy name); no persistent indicator specified for macOS/Windows; store distribution of desktop agents not covered.
10. **Hosting region** (D7) open; EU families make transfers a legal question.

## Questions for the owner (plain language)
1. Show app categories by default, per-app names only if a parent turns that on?
2. Should some apps (helplines) never be reported, even to parents?
3. Consent check: small card charge, ID check or other? Which countries?
4. Age of the oldest children? Should teens see or have a say in what is tracked?
5. Where should data live: EU, US, both?
6. Should anyone on our side ever see a family's data, and only with the parent's permission each time?
7. On a shared computer, is one login per child realistic at home?
8. How long to keep approved and denied requests?
9. When a parent withdraws consent, delete everything automatically?

## Revision instructions
Fix every item above that is unambiguous. Where an item depends on an owner answer, adopt the safer **proposed default**, mark it `PROPOSED DEFAULT (pending owner)` and keep it in the open-decisions list. Do not touch `screen-time/index.html`.
