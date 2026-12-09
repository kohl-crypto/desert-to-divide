# Spec: Usage reporting API (v1)

**Status:** revision 3, written 2026-12-09 by the architect subagent. It applies two reviews:
- Round 1: `docs/specs/review-2026-12-09-usage-reporting-api.md`
- Round 2: `docs/specs/review-2026-12-09-round2-usage-reporting-api.md`

**Legal gate.** Building with the dev-only `stub_dev` consent is allowed. No real child's data may be collected until a lawyer signs off on section 11.

**Scope.** This spec covers the Screen Time ("Earn It") app. The mockup is `screen-time/index.html`, and this work does not change it.

**How to read the labels.** Anything marked `PROPOSED DEFAULT (pending owner)` is a safe default that builders implement now. Each one is also listed in section 10.

## 0. Goal and rules carried over from the mockup

Device agents run on a child's Android phone, Windows PC or Mac. They report **daily screen minutes** to our backend.
- By default the minutes are reported per category.
- They are reported per app only if a parent opts in.

Parents see real usage. If the family turns it on, that usage becomes a **proposed** subtraction that follows the existing approval rule.

The mockup's rules still apply:

| Who | What they can do |
|---|---|
| Children | Create only `earn` requests (for exercise) and `spend` requests (for screen use). Every request starts as `pending`. |
| Parents | Approve or deny requests. Adjust a balance directly. Set thresholds, the earning ratio, reminders and notification settings. Add or remove children. |

Two balance rules hold throughout:
- A balance never goes below 0.
- An approval that would make a balance negative is refused.

**Device agents** are a third principal. Each one can only:
- upload usage for the one child it is paired to;
- read its own config.

**Out of scope for v1:**
- iOS and iPadOS (assumption A2)
- the parent UI for viewing usage (a later slice)
- delivering push messages, beyond registering push tokens

## 1. Data model

**Conventions**
- IDs are opaque strings with a type prefix.
- Instants are UTC ISO 8601.
- A usage `day` is a `YYYY-MM-DD` date in the time zone that applies to that day for the child (section 3.6).
- `today_local` is the current date in the child's time zone at the moment the server receives a request.

| Table | Fields (required unless `?`) | Notes |
|---|---|---|
| `family` | id, created_at, earn_ratio (1), usage_retention_days (30), request_retention_days (90, D15), usage_to_balance (`off`/`propose`/`propose_auto`, default `off`, D1), auto_approve_daily_cap_min? | |
| `parent` | id, family_id, auth_subject, display_name, role (`owner`/`parent`), status (`pending_confirm`/`active`), notify_prefs (`{"push":true,"types":{"request":true,"low":true,"high":true,"reminder":true,"device":true}}`), created_at | Email stays in the identity provider. |
| `push_token` | id, parent_id, provider (`fcm`/`apns`), token_enc, created_at, last_used_at | Deleted after 60 days unused, or when the provider reports the token invalid. Parents only. |
| `reminder` | id, family_id, label (≤ 40), mode (`weekly`/`every`), days? (0–6), time? (HH:MM), every?, unit? (`hours`/`days`), time_zone (IANA), on, last_fired_at? | Matches the mockup schedules. Push goes to every active parent who has `reminder` alerts on. |
| `consent` | id, family_id, child_id?, scope (`base`/`per_app_detail`), method, policy_version, parent_id, granted_at, withdrawn_at? | |
| `consent_proof` | family_id_hash, scope, method, policy_version, granted_at, withdrawn_at? | Holds no child data. Kept 1 year after family deletion: `PROPOSED DEFAULT (pending lawyer, L5)`. |
| `child` | id, family_id, display_name (≤ 40), avatar_emoji?, age_band (`under_13`/`13_15`/`16_17`), age_band_set_at, time_zone, next_time_zone?, next_time_zone_from?, usage_detail (`category`/`app`, default `category`), config_version (int), balance_min, low_min, high_min, created_at | No birth date, photo or surname. |
| `child_session` | id, child_id, token_hash, created_by, created_at, revoked_at? | |
| `device` | id, child_id, platform (`android`/`windows`/`macos`), label (≤ 40), os_account_hint? (≤ 40), agent_version, token_hash, pending_token_hash?, pending_token_enc?, status (`pending_confirm`/`active`/`revoked`), paired_at, confirmed_at?, last_upload_at?, last_seq, usage_permission (`granted`/`revoked`/`unknown`) | One OS user account = one device. `os_account_hint` is set to null when the device is confirmed. |
| `pairing_code`, `invite` | code_hash, family_id or child_id, created_by, expires_at, used_at? | Pairing codes last 10 min, invites 24 h. Both are single use. |
| `usage_aggregate` | device_id, child_id, day, kind (`category`/`app`), key, minutes (0..1500), source_seq | Primary key (device_id, day, kind, key). There is **no per-key timestamp** and no history. |
| `usage_deletion` | child_id, from_day, to_day, deleted_at, config_version | Kept 9 days. Used to stop deleted usage from being uploaded again (section 3.1). |
| `app_label` | family_id, platform, app_key, label (≤ 60) | Per family, and used only in `app` mode. A label is removed only when no app row in the family references it. |
| `upload_batch` | device_id, batch_id, seq, body_sha256, received_at, status_code, result_days_json (`accepted_days` and `rejected_days`, which hold dates and reasons only, no minutes) | Kept 8 days. |
| `request` | id, child_id, type (`earn`/`spend`), minutes (> 0), exercise_min?, note?, status (`pending`/`approved`/`denied`/`withdrawn`), source (`child`/`auto_usage`), usage_day?, late, version, decision_source? (`parent`/`auto_rule`/`system`), decided_by_parent_id?, created_at, decided_at? | Unique partial index on (child_id, usage_day) where source=`auto_usage` and status=`pending`. |
| `adjustment` | id, child_id, parent_id, delta_min, applied_delta_min, note?, created_at | |
| `audit_event` | id, family_id, actor, action, target_ids, at | Holds IDs only. |
| `tombstone` | entity, entity_id_hash, deleted_at | Kept 35 days. Replayed after any backup restore. |

**Usage keys**

*`category` mode (the default).* The key is one of these:
- `games`
- `video`
- `social`
- `communication`
- `browser`
- `education`
- `creativity`
- `productivity`
- `other`

How agents assign categories:
- They map each app using the curated `categories.json` catalog (section 8), which is also served at `GET /v1/catalog/categories`.
- An app the catalog does not list goes to `other`.
- An OS category hint may be used only when it maps to one of the keys above.
- There is no health, religion, dating or similar category, so those apps count as `other`.

*`app` mode (parent opt-in).* The key is the platform's own app identifier:
- Android: the package name.
- Windows: the lowercase executable name, without the path.
- macOS: the bundle id.

The key is never a window title or a URL.

**Never-upload list.** This is a curated list of crisis lines, helplines and similar apps for each platform. Time spent in these apps:
- is dropped on the device;
- is never uploaded;
- is never counted in any category;
- is never subtracted from a balance.

Parents can see the list itself, because it is public at `GET /v1/catalog/never-upload`. They never see time spent in those apps, and they cannot change the list. The server also drops any key that matches the list. This is a `PROPOSED DEFAULT (pending owner)`, D14.

**Local data on the agent.** Agents keep per-app counters locally, even in category mode. This lets them rebuild a day after a catalog or list update. These counters:
- are never uploaded unless the child is in app mode;
- are deleted after 8 days.

## 2. Pairing, invites and sessions

### Device pairing

1. **Issue a code.** The parent calls `POST /v1/children/{id}/pairing-codes`, which requires base consent.
   - The code has 8 characters from the alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, shown as `K7QM-3XRP`.
   - It is valid for 10 minutes and can be used once.
   - Issuing a new code invalidates the previous one.
2. **Enter the code.** The parent enters it in the agent while signed in to the child's own OS account. On desktop, if that account is an administrator, the agent warns: "This looks like a parent or admin account. Pair only the child's own login."
3. **Pair.** The agent calls `POST /v1/devices/pair`.
   - Every failure returns the same response, `400 pairing_failed`.
   - Brute-force attempts are throttled as described in section 5.
4. **Wait for confirmation.** The device is now `pending_confirm`. The pair response contains **no config, time zone or settings**.
   - The agent **does not collect usage** until the device is confirmed.
   - It polls `GET /devices/me/config` every 5 minutes. Until confirmation, that call returns `403 device_not_confirmed`.
5. **Confirm.** The parent confirms with `POST /v1/devices/{id}/confirm`, after seeing the platform, label and OS account hint.
   - Confirming sets `os_account_hint` to null.
   - A device that is not confirmed within 24 hours is deleted. After that its token gets `401 unauthorized` (see section 5).

Pair request and response:

```http
POST /v1/devices/pair
{"code":"K7QM-3XRP","platform":"windows","agent_version":"1.0.0","label":"Family PC","os_account_hint":"mia"}
→ 201 {"device_id":"dev_41a","device_token":"dvt_Zq…","status":"pending_confirm"}
```

Config, once the device is confirmed:

```http
GET /v1/devices/me/config   (confirmed device)
→ 200 {"config_version":12,"usage_detail":"category","time_zone":"Europe/Tallinn",
       "next_time_zone":null,"upload_interval_sec":3600,"max_backfill_days":7,
       "catalog_version":"2026-12-01","never_upload_version":"2026-12-01",
       "deleted_ranges":[{"from":"2026-12-08","to":"2026-12-09","deleted_at":"2026-12-09T10:12:00Z"}]}
```

### Device token

**Format.** `dvt_` followed by 32 random bytes encoded in base64url. The server stores only its SHA-256 hash.

**Storage on the device**

| Platform | Where the token is kept |
|---|---|
| Android | A file encrypted with a key from the Android Keystore |
| Windows | User-scope DPAPI or Credential Manager |
| macOS | The login Keychain |

**Rotation** (`POST /v1/devices/me/rotate-token`) is idempotent:
- If the device retries with its old token before using the new one, it gets **the same** new token back.
- The first call made with the new token invalidates the old one.
- If the new token is never used, the old token keeps working, and the pending one is discarded after 30 days.
- Agents rotate their token every 90 days.

**Revoking** a device (`DELETE /v1/devices/{id}`) kills both its current and its pending token.

### Parent invites

1. The owner calls `POST /families/me/invites`.
   - The response holds a code in the same 8-character format as pairing codes.
   - The code is valid for 24 hours and can be used once.
2. The invited adult signs in and calls `POST /invites/accept` with body `{"code":"…"}`.
   - Every failure returns `400 invite_failed`.
   - Limits: 10 failures per hour per account and per IP.
3. The new parent starts as `pending_confirm`. They get no access until the owner confirms them with `POST /families/me/parents/{id}/confirm`.

### Child session

1. The parent signs in on the child's app and taps "Hand this device to Mia".
2. The app calls `POST /v1/children/{id}/sessions`, which requires base consent.
3. The response is `{"session_id":"cs_…","child_token":"cst_…"}`.
4. The app keeps only the child token.

## 3. Endpoints

**Basics**
- Base URL: `https://api.<domain>/v1`.
- Bodies are JSON, up to 512 KB.
- Every response has an `X-Request-Id` header.
- Tokens never appear in URLs.

**Role codes:**
- **P** — an active parent
- **O** — the owner only
- **C** — a child
- **D** — a device agent
- **RA** — recent authentication (signed in within the last 5 minutes)

### Family, consent, parents and settings

| Method and path | Role | Purpose |
|---|---|---|
| POST `/families` | signed-in adult | Create a family. The caller becomes its owner. |
| GET / POST `/families/me/consent` | P / O | List consent, or grant it with `scope`, `method` and `policy_version` |
| DELETE `/families/me/consent/{id}` | O | Withdraw base consent (section 3.4) |
| DELETE `/children/{id}/consent/per-app` | P | Withdraw per-app consent for one child (section 3.4) |
| GET / PUT `/families/me/settings` | P | earn_ratio, usage_to_balance, auto_approve_daily_cap_min, usage_retention_days (7–90), request_retention_days |
| POST `/families/me/invites` | O | Invite another parent |
| POST `/invites/accept` | signed-in adult | Accept an invite |
| POST `/families/me/parents/{id}/confirm` | O | Confirm an invited parent |
| GET `/families/me/parents` | P | List parents |
| DELETE `/families/me/parents/{id}` | O, or the parent themself | Remove a parent |
| DELETE `/families/me` | O + RA | Delete the family |
| PUT `/parents/me/notification-settings` | P | Push on/off and alert types (as in the mockup) |
| POST `/parents/me/push-tokens` | P | Register `{"provider":"fcm","token":"…"}`. Re-registering returns the same id. |
| DELETE `/parents/me/push-tokens/{id}` | P | Remove a push token |
| GET / POST `/families/me/reminders` | P | List or create reminders |
| PATCH / DELETE `/reminders/{id}` | P | Change or delete a reminder |

### Children, sessions and devices

| Method and path | Role | Purpose |
|---|---|---|
| GET `/children` | P | List children with balance, zone (`ok`/`low`/`high`) and device count |
| GET `/children/{id}` | P | One child, in full |
| POST `/children` | P | Add a child (base consent required) |
| PATCH `/children/{id}` | P | Change name, emoji, age_band, time_zone, thresholds or usage_detail |
| DELETE `/children/{id}` | O + RA | Delete a child (D5) |
| POST / GET `/children/{id}/sessions` | P | Create or list child sessions |
| DELETE `/child-sessions/{id}` | P | End a child session |
| POST `/children/{id}/pairing-codes` | P | Issue a pairing code |
| POST `/devices/pair` | none | Pair a device |
| POST `/devices/{id}/confirm` | P | Confirm a paired device |
| GET `/children/{id}/devices` | P | List a child's devices |
| DELETE `/devices/{id}?delete_usage=` | P | Revoke a device, optionally deleting its usage |
| POST `/devices/me/usage-batches` | D | Upload usage |
| GET `/devices/me/config` | D | Read config |
| POST `/devices/me/rotate-token` | D | Rotate the device token |
| GET `/catalog/categories`, GET `/catalog/never-upload` | none | Public catalogs |

### Usage, requests, exports and audit

| Method and path | Role | Purpose |
|---|---|---|
| GET `/children/{id}/usage` | P | Read usage |
| GET `/children/me`, GET `/children/me/usage-summary` | C | The child's own balance and own daily totals |
| POST / GET `/children/me/requests` | C | Create or list the child's own requests |
| GET `/families/me/requests?status=` | P | The approval queue |
| POST `/requests/{id}/approve`, POST `/requests/{id}/deny` | P | Approve or deny a request |
| POST `/children/{id}/adjustments` | P | Adjust a balance directly |
| DELETE `/children/{id}/usage?from=&to=` | P + RA | Delete usage in a date range |
| POST `/children/{id}/exports` | O + RA | Start an export (D5) |
| GET `/exports/{id}`, GET `/exports/{id}/download` | O + RA | Export status and download |
| GET `/families/me/audit-events` | P | Read the audit log |

### 3.1 Upload usage

Example upload:

```http
POST /v1/devices/me/usage-batches
Authorization: Bearer dvt_Zq…
Idempotency-Key: 7b1d0c1e-5a8e-4f7e-9d0a-2c1f3e9b6a11
{"batch_id":"7b1d0c1e-…","seq":214,"sent_at":"2026-12-09T17:00:04Z","config_version":12,
 "usage_detail":"category","catalog_version":"2026-12-01","never_upload_version":"2026-12-01",
 "agent":{"version":"1.0.0","usage_permission":"granted"},
 "days":[{"day":"2026-12-09","items":[{"key":"games","minutes":47},{"key":"video","minutes":22}]}]}
→ 200 {"batch_id":"7b1d…","accepted_days":["2026-12-09"],
       "rejected_days":[{"day":"2026-12-01","reason":"out_of_window"}],"config":{…as GET /devices/me/config…}}
```

In app mode, each item looks like `{"key":"com.mojang.minecraftpe","label":"Minecraft","minutes":47}`.

**Totals and ordering**
- **Totals.** `minutes` is the running total for that day on that device, rounded down to a whole minute. The server never adds values together.
- **Whole days.** A day is never split across batches. Each day in a batch carries its complete list of items, up to 150 in app mode. When there are more, the 149 largest are sent and the rest go into `_other`.
- **Ordering.**
  - For each (device, day, kind, key), the value with the highest `seq` wins.
  - A day in a batch replaces the stored list for that day. Any stored key missing from the batch is set to 0, but only if its `source_seq` is lower than the batch's `seq`.

**Upload window**
- The server accepts days in the range `[today_local − 7, today_local + 1]`. The `+1` exists only to absorb clock skew.
- The agent keeps today plus the 7 previous days (8 dates), and sends at most 8 days per batch.

**Idempotency**
- The `Idempotency-Key` must equal `batch_id`. Keys are scoped per device.
- Same key with the same body: the server replies with the stored status and the stored `accepted_days` and `rejected_days`, plus the **current** `config`. The reply carries the header `Idempotent-Replay: true`.
- Same key with a different body: `409 idempotency_conflict`.

**Size limits**
- A key is 1–150 printable characters with no path separators.
- A label is at most 60 characters.

**Config check (rejects the whole batch).** If `config_version`, `catalog_version` or `never_upload_version` is older than the server's, every day in the batch is rejected with reason `config_stale`. This covers changes to the detail level, deletions, time zone changes and list updates.

**Per-day rejections.** All other days in the batch are still applied.

| Reason | When | Agent action |
|---|---|---|
| `out_of_window` | The day is outside the window | Drop it locally |
| `value_out_of_range` | A value is outside 0..1500, or the day total is above 1500 (above `1500 + offset increase` on a time-zone transition day) | Drop it locally and log locally |
| `config_stale` | See the config check above | Fetch config, rebuild the day from local counters, resend in a new batch |
| `deleted` | The day lies in a `usage_deletion` range and is earlier than the date of `deleted_at` | Wipe that day locally |

`422 usage_invalid` is returned only when the body as a whole is malformed.

**Applying deletions on the agent.** For each entry in `deleted_ranges`:
- Past days in the range are wiped locally and never resent.
- If today is in the range, the agent resets today's counters at `deleted_at`. Only usage after that moment counts.

**Transaction and lock (N2).** All of the following happen in one transaction that holds an exclusive lock on the child row:
1. Upsert the usage rows.
2. Recompute `tracked(D)` from the stored rows.
3. Upsert the auto request (section 6).

So the last writer always works from current totals.

**Health.** `agent.usage_permission` is stored on the device record. A change to `revoked` notifies parents.

### 3.2 Parent reads usage

```http
GET /v1/children/chd_8f2/usage?from=2026-12-03&to=2026-12-09&group=key
→ 200 {"child_id":"chd_8f2","usage_detail":"category","total_minutes":512,
 "days":[{"day":"2026-12-09","total_minutes":69,"items":[{"key":"games","minutes":47},{"key":"video","minutes":22}]}],
 "devices":[{"device_id":"dev_41a","label":"Family PC","last_upload_at":"2026-12-09T17:00:04Z","usage_permission":"granted","stale":false}],
 "overlap_note":"Minutes on different devices at the same time are counted on each."}
```

- `group` can be `key`, `device` or `day`.
- The range is at most 92 days.
- A device is `stale` when it has not uploaded for more than 26 hours.
- Every read is audited.

**What the child sees.** `/children/me/usage-summary` returns only the daily total across all devices, with no breakdown. This is a `PROPOSED DEFAULT (pending owner)`, D4.

### 3.3 Requests and approvals

```http
POST /v1/children/me/requests     (child token; Idempotency-Key required, scoped per child session)
{"type":"earn","exercise_min":30,"note":"Soccer"}
→ 201 {"id":"req_51","type":"earn","minutes":30,"status":"pending","source":"child","version":1}
```

**Creating requests**
- For an `earn` request, `minutes = round(exercise_min × earn_ratio)`.
- A `spend` request for more than the current balance returns `409 insufficient_balance`.
- In the child's history, an auto request appears only as "Tracked today on all your devices: 69m" (N5).

**Approving and denying**

```http
POST /v1/requests/req_77/approve   {"expected_version":3}
→ 200 {"id":"req_77","status":"approved","balance_min":21}
```

- If the request changed since the parent loaded it, the response is `409 request_changed`, with the current request in the body.
- Approving would make the balance negative: `409 insufficient_balance`.
- `deny` takes the same body.

**An auto spend larger than the balance (N6)** can never be approved. The approval screen says so and offers "Deny and adjust": the parent denies the request, then adjusts the balance by any amount down to 0. Partial approval is open (D20).

**Locking.** Every change to a balance takes the lock on the child row.

**Adjustments.** `POST /children/{id}/adjustments` takes `{"delta_min":-15,"note":"…"}`.
- It requires an `Idempotency-Key`, scoped per parent.
- The result is clamped at 0, and the response reports `applied_delta_min`.

### 3.4 Consent and detail level

**Base consent** is required before any of these: creating a child, issuing a session, issuing a pairing code. Without it the response is `403 consent_required`.

**The `stub_dev` consent method** is accepted only when `ENV != production`. Production refuses it with `403 consent_method_unavailable`. Non-production environments must **never hold real children's data**; they use synthetic fixtures only.

**Turning on app detail.** `PATCH /children/{id} {"usage_detail":"app"}` requires RA and a `per_app_detail` consent for that child. It bumps `config_version`.

**Back to category detail.** This happens when a parent sets `usage_detail` back to `category`, or withdraws per-app consent with `DELETE /children/{id}/consent/per-app` (Q1). The server then:
1. Converts the app rows into category totals.
2. Deletes the app rows.
3. Deletes the family's labels that no remaining app row uses.
4. Bumps `config_version`.

**Withdrawing base consent** (owner only). This is a `PROPOSED DEFAULT (pending owner and lawyer)`, D16.
1. The app first offers an export.
2. `DELETE /families/me/consent/{id}` then revokes every device and child session, and **deletes all children's data immediately**.
3. The family keeps its parents and settings, and only a `consent_proof` record remains.

**Age band.** `age_band_set_at` is stored. Once a year the parent app asks a parent to confirm or update the age band. If nobody answers, nothing happens automatically.

### 3.5 Retention, delete, export, audit

**Nightly retention job.** It deletes:
- usage older than `usage_retention_days`;
- **auto requests of any status** whose `usage_day` is older than the usage retention (Q3);
- decided child requests older than `request_retention_days` (90 days, D15);
- labels that nothing references any more.

**Deleting usage.** `DELETE /children/{id}/usage?from=&to=` permanently deletes the rows. It also:
- writes a `usage_deletion` record and bumps `config_version`;
- withdraws pending auto requests for those days.

Decided requests and balances are not changed.

**Revoking a device with `delete_usage=true`** does the same for that device's usage.

**Export** (owner only, `PROPOSED DEFAULT (pending owner)`, D5):
1. `POST /children/{id}/exports` returns `202`.
2. Poll `GET /exports/{id}` for status.
3. Fetch the file from `GET /exports/{id}/download`. The parent's `Authorization` header is required.

Export files are encrypted at rest and deleted after 24 hours. Every export and every deletion is announced in the app to all parents in the family.

**Hard deletes.** Deleting a child, deleting the family and removing a parent are all hard deletes. Each writes a tombstone.
- Audit events about a deleted child are removed, except one `child_deleted` event with no child id.
- Deleting the family removes its audit log.

**Audited actions:**
- consent changes and detail changes
- settings, retention and reminder changes
- child changes
- sessions
- pairing and device changes
- invites and parent changes
- approvals, denials, auto-approvals and adjustments
- usage reads, exports and deletes
- support grants (there are none in v1)

All parents can read the audit log.

### 3.6 Time zones and day finalisation

**Changing the time zone.** `PATCH /children/{id} {"time_zone":"America/New_York"}` sets `next_time_zone` and `next_time_zone_from = today_local + 1`, counted in the old zone, and bumps `config_version`.
- Days before `next_time_zone_from` use the old zone. Later days use the new one.
- The transition day may be shorter or longer than 24 hours, and its limit is adjusted to match (section 3.1).
- When the change takes effect, `next_time_zone` is copied into `time_zone`.

**Finalising a day.** Day D is finalised at the first instant of D+1 in D's zone, plus 2 hours of elapsed time. This is unambiguous on DST days.

## 4. Auth and roles

| Principal | Credential | Can | Cannot |
|---|---|---|---|
| Owner | OIDC access token (15 min) plus a refresh token | Everything a parent can, plus: invites, confirming or removing parents, withdrawing consent, export, deleting a child or the family (D5) | Anything in other families |
| Parent (active) | Same as the owner | Approve, deny and adjust; settings; reminders and notifications; children; sessions; pairing and devices; reading usage; deleting usage ranges; the audit log | The owner-only actions above |
| Child | A `cst_` token bound to one `child_id` | Only `/children/me/*` | Everything else |
| Device | A `dvt_` token bound to one device and one child | Upload usage, read its own config (once confirmed), rotate its token | Reading any family data |

**How access is checked**
- For a child or device, the server derives the child from the token itself.
- For a parent, the resource's `family_id` must match the parent's family.
- Resources in other families return `404`.
- A parent in `pending_confirm` gets `403 forbidden` on everything except `GET /families/me/parents`.

**Transport and logging**
- TLS 1.2 or later.
- Logs never contain the `Authorization` header or request bodies.

**Trust limit.** The agent runs on a device the child controls, so its numbers are self-reported. The design detects a revoked permission, a device that stops reporting and an uninstalled agent, and tells the parents. It does not claim to be tamper-proof.

## 5. Errors, rate limits, offline batching

Every error uses the body `{"error":{"code":"…","message":"…","request_id":"…"}}`.

| HTTP | Code | What the agent or client does |
|---|---|---|
| 400 | `bad_request`, `pairing_failed`, `invite_failed` | Fix the request. Do not retry it unchanged. |
| 401 | `device_revoked`, `unauthorized` | Device agent: if a rotated token is waiting, try it once. Otherwise treat both codes the same way: wipe the token and all local usage, and show "Not paired" (N4). |
| 401 | `reauth_required` | Ask the parent to sign in again. |
| 403 | `forbidden`, `consent_required`, `consent_method_unavailable` | Do not retry. |
| 403 | `device_not_confirmed` | Keep polling config every 5 minutes. No data is collected meanwhile. |
| 404 | `not_found` | — |
| 409 | `idempotency_conflict`, `request_changed`, `insufficient_balance` | Reload and decide again, or use a new key. |
| 413 | `payload_too_large` | Send fewer days. |
| 422 | `usage_invalid` | Log locally and drop. |
| 429 | `rate_limited` | Wait for the time in `Retry-After`. |
| 5xx | `internal`, `unavailable` | Retry with backoff. |

**Rate limits** (N1 reconciled)

| What | Limit |
|---|---|
| Pairing, per IP | 10 failures per hour |
| Pairing, across all IPs | Once there are more than 500 failures per hour, all pairing is capped at 100 attempts per minute and operators are alerted |
| Invite accepts | 10 failures per hour, per account and per IP |
| Issuing codes and invites | 10 per hour per parent |
| Uploads | 30 per hour per device (mostly retries) |
| Config polls | 20 per hour per device |
| Parent reads | 120 per minute |
| Child requests | 30 per hour |
| Exports | 3 per day per child |

Rate-limit counters are kept in memory for at most 1 hour.

**Agent schedule** (Q2)
- The agent builds **at most one new batch per clock hour**. The final total for a day goes out in the first upload after midnight.
- There are no separate uploads at shutdown or logout. Data waits for the next hourly upload.
- Retries resend the identical batch and carry no new data. They back off from 30 seconds up to 1 hour, with full jitter.
- A new `batch_id` and `seq + 1` are used only after a 2xx or 4xx response.
- `seq` is saved to disk before each send.
- Unsent days are sent oldest first.

## 6. How usage becomes a balance change

The family setting `usage_to_balance` defaults to **`off`**, which means usage is for display only. This is a `PROPOSED DEFAULT (pending owner)`, D1.
- A change applies from `today_local` onward.
- **`propose_auto` is never the default.**

**`propose` mode.** On every upload, under the child-row lock (section 3.1), for each affected day D:
1. Compute `tracked(D)`: the total across all devices, excluding never-upload apps.
2. Compute `decided(D)`: the sum of minutes of auto requests for day D that were approved or denied.
3. Compute `x = max(0, tracked(D) − decided(D))`.
4. Act on x:
   - **A pending auto request exists:** set its minutes to x and bump its `version`. If x = 0, withdraw it (`decision_source=system`).
   - **No pending auto request exists:** create one if x > 0.
5. If usage drops below what was already decided, nothing is refunded. The parent can adjust the balance.

**`propose_auto` mode.** When day D is finalised (section 3.6), the server auto-approves the pending request only if all of these hold:
- a cap is set;
- the minutes auto-approved for D, including this request, are within `auto_approve_daily_cap_min`;
- the minutes are within the balance.

An auto-approval is recorded with `decision_source=auto_rule`. Anything created or updated after finalisation is marked `late=true`, and only a parent can approve it.

**Approval screen.** It shows the auto request broken down at the child's detail level, next to the child's manual `spend` requests for the same day. There is no automatic netting (D2).

**Push notifications.**
- They go to every token registered by every active parent who has that alert type switched on.
- The payload is generic: "Something needs your attention in Earn It" plus an id. It never includes a name, minutes, a category or an app.
- The `device` alert type covers four events: usage permission revoked, a device silent for more than 26 hours, a device revoked, and a device waiting for confirmation.

## 7. Privacy (children's data)

**What is collected**
- About the child: display name, optional emoji, age band (with the date it was set), and time zone.
- About each device: platform, label and agent version. The OS account hint is kept only until the device is confirmed.
- Usage: daily minutes per category. Per app only if a parent opts in.
- Upload timestamps for the whole device, and the permission state.

**What the device never sends**
- window titles, URLs, history, keystrokes, screenshots, or notification and message content;
- location, contacts, hardware identifiers or the advertising ID;
- a birth date or photos;
- session start and stop times.

**What the server can see, stated honestly (Q2).**
- Uploads carry new data at most once per hour, so while processing them the server can work out roughly how much was used in each hour.
- It **does not store** that. It keeps only the latest daily totals: no per-key timestamps and no batch bodies.
- Minutes stay at whole-minute precision because balances need it.

**IP addresses**
- Rate-limit counters see full IPs, in memory, for at most 1 hour.
- Logs keep IPs truncated (IPv4 to /24, IPv6 to /48) for 14 days.

**Retention**

| Data | Kept for |
|---|---|
| Usage, plus auto requests for those days | 30 days by default; adjustable from 7 to 90 |
| Decided child requests | 90 days (D15) |
| Unconfirmed devices and codes | 24 hours |
| Upload batches | 8 days |
| Usage-deletion records | 9 days |
| Exports | 24 hours |
| Tombstones | 35 days |
| Backups | 35 days (D7) |
| Audit events | 1 year |
| Consent proof | 1 year after family deletion (L5) |

**Encryption at rest** covers the main database, backups and export files. Tokens are stored as hashes. Push tokens are encrypted.

**Consent**
- Base consent gates profiles, sessions and pairing.
- Per-app detail needs a separate consent for each child, and withdrawing it reverts that child to category detail (section 3.4).
- Withdrawing base consent deletes the data immediately, after an export is offered (D16).
- Rules by age band wait for the lawyer (L1, L2).

**Notice to the child**
- On first run, and in the agent window, the child sees: "This device tells your parents how many minutes you spend on each kind of app, like games or videos. It does not see what you type, read or watch inside apps."
- In per-app mode it also says: "Your parents can see the names of the apps you use."

**Persistent indicator** that the agent is running:
- Android: a persistent notification (A1c, UNVERIFIED).
- Windows: a tray icon.
- macOS: a menu-bar icon.

**Who can access the data**
- Parents in that family who have been confirmed.
- Each child, for their own data only.
- No staff support access in v1 (D8).
- Operators (our on-call engineers and the hosting provider) technically can reach the data. Their access goes through named accounts, needs a stated reason, is logged, and is never routine.

**Third parties**
- The hosting provider (D7).
- The identity provider (D13), for parents only.
- FCM and APNs, which receive push tokens and generic payloads only.
- No ads, analytics or attribution SDKs.
- **No crash reporting in v1**, because desktop crash dumps can contain user paths. This is a `PROPOSED DEFAULT (pending owner)`, D9.

**International transfers.** EU hosting alone does **not** avoid transfers: FCM, APNs, the identity provider and on-call engineers may be outside the EU. This is lawyer item L4 (Q5).

## 8. Module ownership and build order

| Slice | Owns (may write) | Must not touch |
|---|---|---|
| **1. Contract (first, frozen before others start)**, backend builder | `screen-time/contract/openapi.yaml`, `screen-time/contract/categories.json`, `screen-time/contract/never-upload.json`, `screen-time/contract/fixtures/*.json` (synthetic). Not created yet. | agent dirs |
| Catalog research, researcher | Research notes only. It hands the per-platform app ids for categories, and helplines by country for the never-upload list, to the contract slice. | any code |
| Backend | `screen-time/backend/**` | contract (once frozen), agents, mockup |
| Android, Windows, macOS agents | `screen-time/agents/{android,windows,macos}/**`, one builder each | everything else |
| CI, orchestrator | `.github/**`, repo root files, `.claude/**`. Process logs via the scribe. | — |
| Specs, architect | `docs/specs/**` | code |
| Mockup `screen-time/index.html` | Frozen | everyone |

**Build order**
1. The contract slice runs first, together with catalog research. The orchestrator freezes the contract after review.
2. The agents can then start in parallel, each testing against a `FakeUploader` and the fixtures.
3. The backend is **blocked** on D12 (stack) and D13 (identity provider).
4. Merging any builder's work is blocked until CI exists.

**Agent state machine**
1. Pair.
2. Wait for confirmation, without collecting anything.
3. Fetch config.
4. Collect usage.
5. Map apps to categories and drop never-upload apps, using the current list versions.
6. Queue batches.
7. Upload hourly, with retries.
8. On a `401` response, wipe local data.

**Per-platform collection**
- **Android:** `UsageStatsManager.queryEvents` with the `PACKAGE_USAGE_STATS` grant flow. Uploads run through WorkManager. A foreground service shows the persistent notification; its service type is UNVERIFIED (A1c).
- **Windows:** a per-user process started at logon, without admin rights. Foreground changes come from `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)`. Time is not counted while the session is locked or after 120 seconds of idle.
- **macOS:** `NSWorkspace.didActivateApplicationNotification`. Time is not counted while the screen is locked or asleep, or after 120 seconds of idle.

## 9. Assumptions to verify (UNVERIFIED, from model memory)

| # | Assumption | Depends on it | Fallback if false |
|---|---|---|---|
| A1 | Android `UsageStatsManager` gives per-app time. Play allows the permission for parental-control apps, with a declaration. A child can revoke it or uninstall the agent unless the device is in device-owner mode. | The Android agent; the trust limit | Sideload or MDM (D19); device-owner mode (D11) |
| A1b | EncryptedSharedPreferences is deprecated. | Android token storage | Already avoided: the spec uses a Keystore-wrapped file |
| A1c | Android 14+ needs a foreground-service type for a persistent notification, and users can dismiss those notifications. | The Android indicator | In-app notice, plus an alert to the parent when the agent stops |
| A1d | Play's Families policy and "monitoring tool" declaration apply to the agent. | The Play listing | Sideload (D19) |
| A2 | On iOS, per-app usage stays inside the report extension and cannot be uploaded. | iOS is excluded | — |
| A3 | Windows foreground hooks and idle detection work per user without admin rights. Family Safety and Family Link have no public API. | The Windows agent; D6 | A service-based agent |
| A4 | Reading the frontmost app on macOS needs no special permission. | No prompts on macOS | Ask for the permission while pairing |
| A5 | COPPA and GDPR-K require verifiable parental consent, data minimisation and retention limits, and forbid ads and analytics. | Sections 3.4 and 7 | — |
| A6 | The amended COPPA Rule (believed 2025) requires a written retention policy, a security programme and separate consent for third-party disclosure. | Section 7 | — (L3) |

## 10. Open decisions (owner questions in brackets)

| # | Decision | Status |
|---|---|---|
| D1 | Default for `usage_to_balance` | `PROPOSED DEFAULT (pending owner)`: `off`. Never `propose_auto`. |
| D2 | Net manual spends against tracked usage? | Proposed: show them side by side |
| D3 | Consent method, by country [Q3] | **Open: lawyer (L1)**. The dev stub is used until then. |
| D4 | What the child sees of their own usage | `PROPOSED DEFAULT (pending owner)`: the daily total across devices only |
| D5 | Owner versus parent powers | `PROPOSED DEFAULT (pending owner)`: only the owner can export, delete a child, delete the family or withdraw consent, and all parents are told about exports and deletions. **Flag:** this may not suit separated co-parents. See L6. |
| D6 | Shared computers [Q7] | `PROPOSED DEFAULT (pending owner)`: one OS login per child, with an admin-account warning |
| D7 | Hosting region and backups [Q5] | `PROPOSED DEFAULT (pending owner and lawyer)`: EU, 35-day backups. Transfers still go to the lawyer (L4). |
| D8 | Staff access [Q6] | `PROPOSED DEFAULT (pending owner)`: none in v1 |
| D9 | Crash reporting | `PROPOSED DEFAULT (pending owner)`: none in v1 |
| D10 | Exempt categories or apps | Open |
| D11 | Android device-owner mode | Open |
| D12 | Stack | **Open; blocks the backend** |
| D13 | Identity provider | **Open; blocks the backend** |
| D14 | Categories by default, plus the never-upload list [Q1, Q2] | `PROPOSED DEFAULT (pending owner)`: yes to both. The list's contents come from catalog research. |
| D15 | How long requests are kept [Q8] | `PROPOSED DEFAULT (pending owner)`: 90 days for child requests. Auto requests follow usage retention. |
| D16 | Withdrawing consent [Q9] | `PROPOSED DEFAULT (pending owner and lawyer)`: offer an export, then delete immediately (L5) |
| D17 | Teens [Q4] | **Open: lawyer (L2)** |
| D18 | Distributing the desktop agents | Open |
| D19 | Android distribution if Play refuses the permission | Proposed: sideload or MDM. **Open** until A1 and A1d are verified. |
| D20 | Partial approval of an auto spend | Open. Until decided: deny, then adjust. |

## 11. For a lawyer, before any real child's data

| # | Question | Bears on |
|---|---|---|
| L1 | Which consent method is acceptable in each country (COPPA verifiable consent; the GDPR Art. 8 age in each member state)? | D3 |
| L2 | Teens aged 13 to 17: may we monitor 16 and 17 year olds without their consent? How does the UK Children's Code apply, including its "obvious sign of monitoring" requirement? | D17 |
| L3 | Under the amended COPPA Rule: the written retention policy, the security programme, separate consent for third-party disclosure, and the compliance dates. | A6 |
| L4 | International transfers: the hosting region, US processors (FCM, APNs, the identity provider), DPAs and SCCs. | D7 |
| L5 | Is deleting immediately after withdrawal, with an export offered first, acceptable? Must proof of consent be kept after the family is deleted, and for how long? | D16, `consent_proof` |
| L6 | Which parent may give or withdraw consent, including for separated co-parents? | D5 |
| L7 | Is a DPIA required? | all |

## 12. Revision history

**Revision 3 (2026-12-09)** applies the round-2 review.

Fixed:
- **N1.** Reconciled the pairing throttles. A pending device gets no config, and no data is collected before confirmation.
- **N2.** The auto-request recompute and upsert happen under the child-row lock.
- **N3.** Added `usage_deletion` records, `deleted_ranges` in config, `config_version`, and the `config_stale` and `deleted` rejection reasons.
- **N4.** A plain `401` now wipes the device's local data, after one try with a rotated token. Each rejection reason has a defined action. The replay response is defined.
- **N5.** The child sees "all your devices" wording.
- **N6.** An auto spend larger than the balance is handled by "deny and adjust".
- **Missing endpoints and fields.** Added:
  - `GET /children` and `GET /children/{id}`;
  - reminders, notification settings and push-token endpoints;
  - time zone change handling and DST-safe finalisation (section 3.6);
  - the invite code format, generic error, limits and owner confirmation;
  - `decision_source` split out from `decided_by_parent_id`;
  - label deletion that protects labels a sibling still uses;
  - an aligned 8-date upload window.
- **Build order.** The contract slice comes first; it is listed but not created. A catalog research owner is added, the D12/D13 and CI blockers are stated, and CI is owned by the orchestrator.
- **Q1.** Withdrawing per-app consent reverts the child to category detail. The never-upload wording is corrected. List versions are enforced.
- **Q2.** At most one new batch per hour, no shutdown uploads, no per-key `updated_at`, and an honest statement of what the server can see.
- **Q3.** Auto requests follow usage retention. Encryption at rest is stated for the database and export files.
- **Q4.** A1c and A1d stay UNVERIFIED, and D18 and D19 stay open.
- **Q5.** Transfers go to the lawyer (L4).
- **New risks.**
  - `age_band_set_at` plus a yearly re-confirm prompt.
  - `os_account_hint` is set to null when the device is confirmed.
  - An auto-deleted pending device now gets a `401`, which wipes its local data.
  - A statement that non-production environments hold no real children's data.
- **Lawyer list.** Added as section 11.

Adopted as proposed defaults (pending owner):
- D9: no crash reporting.
- D16: export, then delete immediately.
- D5: owner-only export and delete, flagged for separated co-parents.
- `consent_proof` kept for 1 year (pending the lawyer).

Deliberately left open:
- D3 and D17: these need the lawyer.
- D12 and D13: owner choices that block the backend.
- D18, D19 and D20: platform or product choices.
- **Not resolvable in this spec:** the contents of the catalog and never-upload list, which need research; CI setup.

**Revision 2 (2026-12-09)** applied review round 1:
- Fixed R1 to R13 and P2 to P9.
- Proposed defaults for P1, P3, P5, P7 and P10.
- D3 and D17 left open for legal input.

**Revision 1 (2026-12-09):** first draft.
