# Review findings: usage-reporting API spec, round 2 (2026-12-09, revision 2)

Both reviewers: **fix first**, with small contract edits. Round-1 items R1-R13 are fixed except where noted. Building with the dev-only `stub_dev` consent is acceptable after these fixes; a lawyer must sign off before any real child's data is collected.

## Design review (N)
- **N1 Throttles contradict** (§2 line ~60 vs §5 line ~262): global 1 attempt/s per IP is looser than 10 failures/hour per IP. Reconcile. A pending (unconfirmed) device must NOT receive `config.time_zone` or settings in the pair response; return config only after a parent confirms.
- **N2 Auto-request race** (§6 vs §3.3): two devices uploading at once can write an older `tracked(D)` last. Recompute and upsert under the child-row lock.
- **N3 Deleted usage comes back** (§3.5 vs §3.1): agents resend full running totals for today, undoing a delete that includes today. Add a "deleted through" marker in `config` (or reject those days server-side).
- **N4 Agent error handling incomplete** (§5): no action for plain `401 unauthorized` (after rotation, or after an unconfirmed device is auto-deleted at 24 h; the agent should treat it like `device_revoked` and wipe local data); no per-reason action or item shape for `rejected_days` (remap and resend vs drop); idempotent replay response must state whether `accepted_days` is included.
- **N5** "Tracked on Family PC: 69m" names one device but auto requests combine all devices (§3.3, §6). Reword.
- **N6** An auto spend larger than the balance can never be approved; state the parent denies then adjusts (or add partial approve).
- **Missing endpoints/fields:** `GET /children`, `GET /children/{id}`; "Reminders" (§0) has no field or endpoint; push-token registration (FCM/APNs) endpoint; what happens when `child.time_zone` changes and on DST days at finalisation; `invites/accept` brute-force limit and code format; `decided_by` mixes parent ids with `auto_rule` (use a separate field); per-family label deletion (§3.4 line ~199) must not remove labels siblings use; agent keeps 7 days (§5) but window holds 8-9 days (§3.1).
- **Builders cannot run four-way parallel yet:** the contract slice (`screen-time/contract/`, §8) must be written and frozen first; nobody owns the research to fill `categories.json` and `never-upload.json` (per-platform app ids, helplines by country); D12 (stack) and D13 (identity provider) block the backend; CI (`.github/**`) not set up.

## Privacy review (Q)
- **Q1 (P1)** Withdrawing `per_app_detail` consent is undefined: switch the child to category level and delete app rows (§3.4). Line ~52 says parents "cannot see" the never-upload list but `/catalog/never-upload` is public: reword to "can see the list, never the time spent". Agents must refresh the list before uploading (an old list can count helpline time in `other`).
- **Q2 (P2) §7 still over-promises:** "session start and stop times never collected" and "at most hourly" conflict with uploads on shutdown/logout (§5 line ~272), retries, and the 30 uploads/hour limit. Per-key `usage_aggregate.updated_at` reveals when each category was last used: keep per day or round to the day. State honestly that the server sees hourly differences even though it does not store them.
- **Q3 (P5)** Auto requests keep daily tracked minutes for 90 days (D15), beyond the 7-90 day usage retention: delete them on the usage schedule. Encryption at rest is only stated for backups: state it for the main database and export files.
- **Q4 (P9)** Play "monitoring tool" declaration and Android 14 dismissible notification remain UNVERIFIED; keep D18 open.
- **Q5 (P10)** EU hosting alone does not avoid transfers (FCM, APNs, identity provider, on-call engineers): hand to legal.
- **Defaults:** D9 pick "no crash reporting in v1" (desktop crash dumps can contain user paths); D5 flag to owner: any non-owner parent can export or delete a child while only the owner can withdraw consent, which is a problem for separated co-parents; D16 safer form: offer export before withdrawal, then delete at once.
- **New risks:** `age_band` has no date or review prompt (store when set; ask parents to re-confirm yearly); `os_account_hint` may be the child's real name (drop after confirmation); an unconfirmed device deleted after 24 h gets `unauthorized` not `device_revoked` so it never wipes local data (see N4); the stub must state non-production environments never hold real children's data.

## For a lawyer before real data (keep as a list in the spec)
1. Consent method per country (COPPA verifiable consent; GDPR Art. 8 age per member state). 2. Teens 13-17: monitoring 16-17 year olds without consent; UK Children's Code incl. "obvious sign of monitoring". 3. Amended COPPA Rule: written retention policy, security programme, separate consent for third-party disclosure, compliance dates. 4. Transfers: hosting region, US processors, DPAs, SCCs. 5. Is a 7-day deletion window after withdrawal allowed; must proof of consent be kept after family deletion (line ~216 deletes it). 6. Which parent can give or withdraw consent. 7. Is a DPIA required.

## Revision instructions
Produce revision 3: fix all unambiguous items, keep owner-dependent items as `PROPOSED DEFAULT (pending owner)`, add the lawyer list as its own section, add to the Revision history. Do not write product code. Do not create `screen-time/contract/` yet; list it as the first builder slice.
