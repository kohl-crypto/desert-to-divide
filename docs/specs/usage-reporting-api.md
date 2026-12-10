# Spec: Usage reporting API (v1)

**Status:** revision 3.2 (patch on 3.1), written 2026-12-10 by the architect subagent. It applies two reviews and the contract builder's list:
- Round 1: `docs/specs/review-2026-12-09-usage-reporting-api.md`
- Round 2: `docs/specs/review-2026-12-09-round2-usage-reporting-api.md`
- Contract ambiguity list: items 1–48 in `screen-time/contract/README.md` (contract draft v0.1.0). Section 12 says where each item was resolved. Section 14 lists every section that states each cross-cutting rule.

**Legal gate.** Building with the dev-only `stub_dev` consent is allowed. No real child's data may be collected until a lawyer signs off on section 11.

**Scope.** This spec covers the Screen Time ("Earn It") app. The mockup is `screen-time/index.html`, and this work does not change it.

**How to read the labels.**
- `PROPOSED DEFAULT (pending owner)` marks a safe default that builders implement now. Each one is also listed in section 10.
- `OWNER DECISION` marks something builders cannot choose. The contract keeps a placeholder for it.

## 0. Goal and rules carried over from the mockup

Device agents run on a child's Android phone, Windows PC or Mac. They report **daily screen minutes** to our backend.
- By default the minutes are reported per category.
- They are reported per app only if a parent opts in.

Parents see real usage. If the family turns it on, that usage becomes a **proposed** subtraction that follows the existing approval rule.

The mockup's rules still apply:

| Who | What they can do |
|---|---|
| Children | Create only `earn` requests (for exercise) and `spend` requests (for screen use). Every request starts as `pending`. |
| Parents | Approve or deny requests. Adjust a balance directly. Set thresholds, the earning ratio, reminders and notification settings. Add children. Deleting a child needs the owner and a recent sign-in (RA; D5). |

Two balance rules hold throughout:
- A balance never goes below 0.
- An approval that would make a balance negative is refused.

**Device agents** are a third principal. Each one can only:
- upload usage for the one child it is paired to;
- read its own config;
- rotate its own token.

**Out of scope for v1:**
- usage agents for iOS and iPadOS (assumption A2). The parent app may still run on iPhone, which is why `apns` push tokens are accepted (item 44).
- the parent UI for viewing usage (a later slice)
- delivering push messages, beyond registering push tokens

## 1. Data model

**Conventions**
- **IDs** are opaque strings: a type prefix followed by 20 characters from `[a-z2-7]`. The examples in this spec are shortened, for example `chd_8f2`. Prefixes (item 34):

  | Prefix | Entity |
  |---|---|
  | `fam_` | family |
  | `par_` | parent |
  | `chd_` | child |
  | `cs_` | child session |
  | `dev_` | device |
  | `con_` | consent |
  | `rem_` | reminder |
  | `pt_` | push token |
  | `req_` | request |
  | `adj_` | adjustment |
  | `exp_` | export |
  | `aud_` | audit event |

  Batch ids and idempotency keys are UUIDs instead.
- **Tokens:** `dvt_` for device tokens and `cst_` for child tokens. Each is the prefix plus 32 random bytes in base64url (43 characters).
- **Instants** are UTC ISO 8601.
- **Family limits** (item 22): at most 8 children per family, 4 parents per family, 10 active devices per child, 20 reminders per family and 10 push tokens per parent. Going over a limit returns `409 limit_reached`. `PROPOSED DEFAULT (pending owner)`, D21.
- A usage `day` is a `YYYY-MM-DD` date in the time zone that applies to that day for the child (section 3.6).
- `today_local` is the current date in the child's time zone at the moment the server receives a request.

| Table | Fields (required unless `?`) | Notes |
|---|---|---|
| `family` | id, created_at, earn_ratio (default 1; 0.25–10 in steps of 0.25, D22), usage_retention_days (default 30; 7–90), request_retention_days (default 90; 30–365, D15), usage_to_balance (`off`/`propose`/`propose_auto`, default `off`, D1), auto_approve_daily_cap_min? (null, or 1–1440; must be non-null for `propose_auto`) | |
| `parent` | id, family_id, auth_subject, display_name, role (`owner`/`parent`), status (`pending_confirm`/`active`), notify_prefs (`{"push":true,"types":{"request":true,"low":true,"high":true,"reminder":true,"device":true}}`), created_at | Email stays in the identity provider. An adult belongs to at most one family (D23). A family has exactly one owner. |
| `push_token` | id, parent_id, provider (`fcm`/`apns`), token_enc (≤ 4096 characters before encryption), created_at, last_used_at | Deleted after 60 days unused, or when the provider reports the token invalid. Parents only. |
| `reminder` | id, family_id, label (≤ 40), mode (`weekly`/`every`), days? (array of 0–6, where 0 = Sunday), time? (HH:MM), every?, unit? (`hours`/`days`), time_zone (IANA), on, last_fired_at? | Matches the mockup schedules. Field rules by mode are in item 42. Push goes to every active parent who has `reminder` alerts on. |
| `consent` | id, family_id, child_id?, scope (`base`/`per_app_detail`), method, policy_version, parent_id, granted_at, withdrawn_at? | |
| `consent_proof` | family_id_hash, scope, method, policy_version, granted_at, withdrawn_at? | Holds no child data. Kept 1 year after family deletion: `PROPOSED DEFAULT (pending lawyer, L5)`. |
| `child` | id, family_id, display_name (≤ 40), avatar_emoji?, age_band (`under_13`/`13_15`/`16_17`), age_band_set_at (set by the server), time_zone, next_time_zone?, next_time_zone_from?, usage_detail (`category`/`app`, always `category` at creation), config_version (int), balance_min (starts at 0, D24), low_min (default 30), high_min (default 180), created_at | No birth date, photo or surname. Required: 0 ≤ low_min < high_min ≤ 10080. |
| `child_session` | id, child_id, token_hash, created_by, created_at, last_used_at, revoked_at? | Ends after 90 days without use (D25). |
| `device` | id, child_id, platform (`android`/`windows`/`macos`), label (≤ 40), os_account_hint? (≤ 40), agent_version, token_hash, pending_token_hash?, pending_token_enc?, status (`pending_confirm`/`active`/`revoked`), paired_at, confirmed_at?, last_upload_at?, last_seq, usage_permission (`granted`/`revoked`/`unknown`) | One OS user account = one device. `os_account_hint` is set to null when the device is confirmed. |
| `pairing_code`, `invite` | code_hash, family_id or child_id, created_by, expires_at, used_at? | Pairing codes last 10 min, invites 24 h. Both are single use. |
| `usage_aggregate` | device_id, child_id, day, kind (`category`/`app`), key, minutes (0..`day_length(D)`), source_seq | Primary key (device_id, day, kind, key). There is **no per-key timestamp** and no history. `day_length(D)` is defined in section 3.6 and is at most 3000. |
| `usage_deletion` | child_id, from_day, to_day, deleted_at, config_version | One record per child-wide deletion. Revoking a device with usage deletion writes none (section 3.5). Kept until `to_day < today_local − 8`, so it outlives the upload window (item 19). Used to stop deleted usage from being uploaded again (section 3.1). |
| `app_label` | family_id, platform, app_key, label (≤ 60) | Per family, and used only in `app` mode. A label is removed only when no app row in the family references it. |
| `upload_batch` | device_id, batch_id, seq, body_sha256, received_at, status_code, result_days_json (`accepted_days` and `rejected_days`, which hold dates and reasons only, no minutes) | Kept 8 days. |
| `request` | id, child_id, type (`earn`/`spend`), minutes (> 0 for `source=child`; ≥ 0 for `source=auto_usage`, where 0 occurs only on a `withdrawn` request, M4), exercise_min?, note?, status (`pending`/`approved`/`denied`/`withdrawn`), source (`child`/`auto_usage`), usage_day?, late, auto_checked_at?, version, decision_source? (`parent`/`auto_rule`/`system`), decided_by_parent_id?, created_at, decided_at? | Unique partial index on (child_id, usage_day) where source=`auto_usage` and status=`pending`. Only the system sets `withdrawn`: for auto requests, and for child requests left pending for 30 days (D26). |
| `adjustment` | id, child_id, parent_id, delta_min, applied_delta_min, note?, created_at | |
| `audit_event` | id, family_id, actor (`{"type":"parent\|child\|device\|system\|former_parent","id"?}`), action, target_ids (object, e.g. `{"child_id":…,"device_id":…}`), at | Holds IDs only. The shape is in section 3.5. |
| `export` | id, child_id, requested_by, status (`pending`/`ready`/`failed`/`expired`), file_enc?, created_at, expires_at | The file is deleted 24 h after it becomes ready. |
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

**These nine keys are fixed** (D28, `PROPOSED DEFAULT (pending owner)`):
- The `CategoryKey` enum does not change.
- The platform-to-category mapping tables are versioned separately (section 8).
- The "about 8 buckets" in the research doc was only a suggestion.

*`app` mode (parent opt-in).* The key is the platform's own app identifier:
- Android: the package name.
- Windows: the lowercase executable name, without the path.
- macOS: the bundle id.

The key is never a window title or a URL.

**Drop the app's identity, not its time** (D29, `PROPOSED DEFAULT (pending owner)`; item 51):
- **Category mode:** apps that are unlisted or unclassified count as `other`.
- **App mode:** only apps listed in the catalog for that platform are ever named. The time of every other app goes under `_other`. Their names never leave the device.
- **Never-upload apps** are dropped entirely, both identity and time, as before.
- Why time is kept: dropping unclassified time would make Windows report almost nothing, because there every app is unclassified.

**Key validation** (item 14). The server checks these per day:
- **Category mode:**
  - The key must be one of the nine category names.
  - Items must not carry a `label`.
  - `_other` is not allowed.
- **App mode:**
  - The key is 1–150 characters, with no `/`, no `\` and no control characters.
  - The key must be either `_other` or listed in the catalog for the device's platform (D29). `_other` holds the time of unlisted apps, plus any overflow beyond 149 items.
  - A `label` is optional, up to 60 characters. `_other` carries no label.

A day that breaks any of these rules is rejected with `invalid_key` (section 3.1).

A key on the never-upload list is **dropped silently**. The day is still accepted, and nothing in the response mentions the dropped key.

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
   - The code has 8 characters from the alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789`.
   - **Format** (item 5):
     - The response always shows it as `XXXX-XXXX`.
     - The server normalises input before comparing: uppercase, then remove dashes and spaces. Input is therefore case-insensitive, and the dash is optional.
     - The server stores the hash of the normalised 8-character value.
   - It is valid for 10 minutes and can be used once.
   - Issuing a new code invalidates the previous one.
   - Response: `201 {"code":"K7QM-3XRP","expires_at":"…","child_id":"chd_8f2"}`.
2. **Enter the code.** The parent enters it in the agent while signed in to the child's own OS account. On desktop, if that account is an administrator, the agent warns: "This looks like a parent or admin account. Pair only the child's own login."
3. **Pair.** The agent calls `POST /v1/devices/pair`.
   - **Code failures** (M3) all return the same response, `400 pairing_failed`, never `bad_request`. That covers:
     - a wrong, expired or used code;
     - a malformed code: missing, not a string, the wrong length after normalisation, or a character outside the alphabet.
   - **Throttling** (item 6) is checked **before** the code is looked at. A throttled caller gets `429 rate_limited` with `Retry-After`. That 429 reveals nothing about any code, because no code was checked. The same rule applies to `invite_failed`.
   - **Uniform lookup** (F2b). The server always:
     - hashes the normalised input;
     - looks it up with a single indexed query;
     - compares in constant time;
     - does the same work, and returns after the same response path, whether or not a matching code exists.

     The response time therefore does not reveal whether a code exists. This applies to invite codes too.
4. **Wait for confirmation.** The device is now `pending_confirm`. The pair response contains **no config, time zone or settings**.
   - The agent **does not collect usage** until the device is confirmed.
   - It polls `GET /devices/me/config` every 5 minutes. Until confirmation, that call returns `403 device_not_confirmed`.
   - While pending (item 17):
     - uploads and token rotation also return `403 device_not_confirmed`;
     - the device's `usage_permission` stays `unknown` until its first upload after confirmation (item 48).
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
       "next_time_zone":null,"next_time_zone_from":null,"upload_interval_sec":3600,"max_backfill_days":7,
       "catalog_version":"2026-12-01","never_upload_version":"2026-12-01",
       "deleted_ranges":[{"from":"2026-12-08","to":"2026-12-09","deleted_at":"2026-12-09T10:12:00Z"}]}
```

### Device token

**Format.** `dvt_` followed by 32 random bytes encoded in base64url.

**What the server stores** (item 8):
- An **active** token is stored only as its SHA-256 hash.
- A **pending** token (during rotation) is stored as a hash **plus** a copy encrypted with a server-held key (`pending_token_enc`). That copy is what lets a retry get back the same new token. It is deleted the first time the new token is used, or after 30 days.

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
- **Response** (item 8): `200 {"device_token":"dvt_…","rotated_at":"…"}`. A retry returns the same body.
- No `Idempotency-Key` is needed, because the server keeps the pending token itself.

**Revoking** a device (`DELETE /v1/devices/{id}`) kills both its current and its pending token.

### Parent invites

1. The owner calls `POST /families/me/invites`.
   - The response is `201 {"code":"…","expires_at":"…"}`. The code uses the same format and normalisation as pairing codes.
   - The code is valid for 24 hours and can be used once.
2. The invited adult signs in and calls `POST /invites/accept` with body `{"code":"…"}`.
   - Every code failure returns `400 invite_failed`. Throttling returns `429`, checked first (item 6).
   - Limits: 10 failures per hour per account and per IP.
   - An adult who already belongs to a family gets `409 already_in_family` (D23).
   - **Order of checks** (F2a):
     1. Throttling (`429`).
     2. Code validation (`400 invite_failed`).
     3. `already_in_family` (`409`).

     The 409 is evaluated only after the code is validated, so an invalid code always gets `400 invite_failed`, never `409`. A caller already in a family who sends a valid code gets 409, and the code is **not** consumed.

     **Residual risk, accepted.** With this order, a 409 does tell an adult who is already in a family that the code they sent is valid. This is accepted for three reasons:
     - guessing is capped at 10 failures per hour per account and per IP;
     - the code is not consumed;
     - joining a family would still need the owner's confirmation.

     The alternative, checking `already_in_family` first, would reveal nothing about codes. It is listed in section 12 for the owner.
   - On success: `201 {"parent_id":"par_…","family_id":"fam_…","status":"pending_confirm"}`.
3. The new parent starts as `pending_confirm`. They get no access until the owner confirms them with `POST /families/me/parents/{id}/confirm`.
   - Meanwhile they can check their status with `GET /parents/me` (item 40).

### Child session

1. The parent signs in on the child's app and taps "Hand this device to Mia".
2. The app calls `POST /v1/children/{id}/sessions`, which requires base consent.
3. The response is `201 {"session_id":"cs_…","child_token":"cst_…"}`.
4. The app keeps only the child token.

**When a child token stops working** (items 9, 35):
- It works until a parent revokes the session, or until 90 days pass without it being used. The 90 days is `PROPOSED DEFAULT (pending owner)`, D25.
- After either, it gets `401 session_ended`. The child app then shows "Ask a parent to set up this device again".
- There is no refresh token.

## 3. Endpoints

**Basics**
- Base URL: `https://api.<domain>/v1`. The domain is an `OWNER DECISION` (D27); the contract uses `api.example.invalid`.
- Paths in the tables are relative to the base URL. Examples that start with `/v1/` mean the same thing (item 1).
- Bodies are JSON (UTF-8), up to 512 KB. The one exception is the export download (section 3.5).
- Every response has an `X-Request-Id` header.
- Tokens never appear in URLs.

**Success codes** (item 3), unless a row says otherwise:

| Call | Success response |
|---|---|
| Creating a resource (POST to a collection, pairing, invites, sessions, consent grant, child requests, adjustments) | `201` with the resource |
| Re-registering a push token that is already registered | `200` with the same id |
| PUT or PATCH | `200` with the updated resource |
| DELETE (including withdrawing consent and revoking a device) | `204` with no body |
| Action POSTs (approve, deny, confirm, rotate-token, transfer ownership) | `200` |
| Upload | `200` |
| Starting an export | `202` |

**Lists and pagination** (item 22). These lists are paginated:
- `GET /families/me/requests`
- `GET /children/me/requests`
- `GET /families/me/audit-events`
- `GET /children/{id}/sessions`

How it works:
- They take `?limit=` (default 50, maximum 200) and `?cursor=`.
- They return `{"items":[…],"next_cursor":"…"|null}`, newest first.
- The cursor is opaque.

All other lists are small because of the family limits in section 1. They return `{"items":[…]}` without a cursor.

**Idempotency keys** (item 7):
- Format: a UUID string of up to 36 characters.
- **Required on:**
  - uploads, where it must equal `batch_id`, scoped per device;
  - `POST /children/me/requests`, scoped per child session;
  - `POST /children/{id}/adjustments`, scoped per parent.
- Missing on those calls: `400 idempotency_key_required`.
- On an upload, a key that does not equal `batch_id`: `400 idempotency_key_mismatch`.
- Upload keys are remembered for 8 days. The other keys are remembered for 24 hours.
- Same key with the same body: the stored response (status and body) is returned with the header `Idempotent-Replay: true` (M1).
  - This applies to all three keyed operations: uploads, `POST /children/me/requests` and `POST /children/{id}/adjustments`.
  - The header is declared on the replayed responses of those operations.
  - On a first-time response the header is absent.
- Same key with a different body: `409 idempotency_conflict`.

**Role codes:**
- **P** — an active parent
- **O** — the owner only
- **C** — a child
- **D** — a device agent
- **RA** — recent authentication (item 2). It means the parent's token has an OIDC `auth_time` claim no more than 300 seconds old.
  - The identity provider chosen under D13 **must** support `auth_time` and `max_age`.
  - If RA is missing, the response is `401 reauth_required`.
  - RA can depend on the request. `PATCH /children/{id}` needs it only when it sets `usage_detail` to `app`.

### Family, consent, parents and settings

| Method and path | Role | Purpose |
|---|---|---|
| POST `/families` | signed-in adult | Create a family. The caller becomes its owner. `409 already_in_family` if the caller already belongs to one (D23). |
| GET `/parents/me` | any signed-in adult | Own `{parent_id, family_id, role, status}`. `404` if not a parent anywhere. Allowed while `pending_confirm` (item 40). |
| GET / POST `/families/me/consent` | P / O | List consent, or grant it. Body in section 3.4 (item 28). |
| DELETE `/families/me/consent/{id}` | O | Withdraw **base** consent only. A `per_app_detail` id gets `400 bad_request` (item 29). |
| DELETE `/children/{id}/consent/per-app` | P | Withdraw per-app consent for one child (section 3.4) |
| GET / PUT `/families/me/settings` | P | earn_ratio (0.25–10, step 0.25), usage_to_balance, auto_approve_daily_cap_min (null or 1–1440), usage_retention_days (7–90), request_retention_days (30–365). Out of range: `400 bad_request`. |
| POST `/families/me/owner` | O + RA | Transfer ownership: `{"parent_id":"par_…"}`. The target must be an active parent; the old owner becomes `parent` (item 41). |
| POST `/families/me/invites` | O | Invite another parent |
| POST `/invites/accept` | signed-in adult | Accept an invite |
| POST `/families/me/parents/{id}/confirm` | O | Confirm an invited parent |
| GET `/families/me/parents` | P | List parents |
| DELETE `/families/me/parents/{id}` | O, or the parent themself | Remove a parent. The owner cannot remove themself (`409 last_owner`); they transfer ownership first or delete the family. |
| DELETE `/families/me` | O + RA | Delete the family |
| PUT `/parents/me/notification-settings` | P | Push on/off and alert types (as in the mockup) |
| POST `/parents/me/push-tokens` | P | Register `{"provider":"fcm"\|"apns","token":"…"}` (token ≤ 4096 characters). New: `201`. Re-registering the same token: `200` with the same id (item 44). |
| DELETE `/parents/me/push-tokens/{id}` | P | Remove a push token |
| GET / POST `/families/me/reminders` | P | List or create reminders. `weekly` needs `days` (a non-empty array of 0–6, 0 = Sunday) and `time`, and must not have `every` or `unit`. `every` needs `every` (1–168 hours or 1–30 days) and `unit`, and must not have `days` or `time` (item 42). |
| PATCH / DELETE `/reminders/{id}` | P | Change or delete a reminder |

### Children, sessions and devices

| Method and path | Role | Purpose |
|---|---|---|
| GET `/children` | P | List children with balance, zone and device count. Zone: `low` if `balance_min < low_min`, `high` if `balance_min > high_min`, otherwise `ok` (strict, as in the mockup; item 21). |
| GET `/children/{id}` | P | One child, in full |
| POST `/children` | P | Add a child (base consent required). Required: `display_name`, `age_band`, `time_zone`. Optional: `avatar_emoji`, `low_min`, `high_min`. `usage_detail` cannot be set here (item 32). |
| PATCH `/children/{id}` | P | Change name, emoji, age_band, time_zone, thresholds or usage_detail. RA only when setting `usage_detail=app`. |
| DELETE `/children/{id}` | O + RA | Delete a child (D5) |
| POST / GET `/children/{id}/sessions` | P | Create or list child sessions |
| DELETE `/child-sessions/{id}` | P | End a child session |
| POST `/children/{id}/pairing-codes` | P | Issue a pairing code |
| POST `/devices/pair` | none | Pair a device |
| POST `/devices/{id}/confirm` | P | Confirm a paired device |
| GET `/children/{id}/devices` | P | List a child's devices |
| DELETE `/devices/{id}?delete_usage=true\|false` | P | Revoke a device. `delete_usage` defaults to `false`; the UI must ask. Response `204` (section 3.5, item 43). |
| POST `/devices/me/usage-batches` | D | Upload usage |
| GET `/devices/me/config` | D | Read config |
| POST `/devices/me/rotate-token` | D | Rotate the device token |
| GET `/catalog/categories`, GET `/catalog/never-upload` | none | Public catalogs. Shapes in section 8 (item 33). |

### Usage, requests, exports and audit

| Method and path | Role | Purpose |
|---|---|---|
| GET `/children/{id}/usage` | P | Read usage |
| GET `/children/me`, GET `/children/me/usage-summary` | C | The child's own balance and own daily totals |
| POST / GET `/children/me/requests` | C | Create or list the child's own requests |
| GET `/families/me/requests?status=` | P | The approval queue |
| POST `/requests/{id}/approve`, POST `/requests/{id}/deny` | P | Approve or deny a request |
| POST `/children/{id}/adjustments` | P | Adjust a balance directly |
| DELETE `/children/{id}/usage?from=&to=` | P + RA | Delete usage in a date range. Response `204` (section 3.5). |
| POST `/children/{id}/exports` | O + RA | Start an export (D5). Response `202`. |
| GET `/exports/{id}`, GET `/exports/{id}/download` | O + RA | Export status and download (section 3.5) |
| GET `/families/me/audit-events?from=&to=&action=&limit=&cursor=` | P | Read the audit log, paginated (section 3.5) |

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
- **Whole days.** A day is never split across batches. Each day in a batch carries its complete list of items, up to 150 in app mode. Unlisted apps always go into `_other` (D29). If there are still more than 150 items, the 149 largest named apps are sent and the rest are added to `_other` too.
- **Ordering.**
  - For each (device, day, kind, key), the value with the highest `seq` wins.
  - A day in a batch replaces the stored list for that day. Any stored key missing from the batch is set to 0, but only if its `source_seq` is lower than the batch's `seq`.

**Upload window**
- The server accepts days in the range `[today_local − 7, today_local + 1]`. The `+1` exists only to absorb clock skew.
- The agent keeps today plus the 7 previous days (8 dates), and sends at most 8 days per batch.

**Idempotency**
- The `Idempotency-Key` must equal `batch_id`. Keys are scoped per device. The general rules are in section 3 under "Idempotency keys".
- Same key with the same body: the server replies with the stored status and the stored `accepted_days` and `rejected_days`, plus the **current** `config`. The reply carries the header `Idempotent-Replay: true`.
- Same key with a different body: `409 idempotency_conflict`.

**Order of checks** (item 16):
1. **Auth and device status.**
   - Unknown token: `401 unauthorized`.
   - Revoked device: `401 device_revoked`.
   - Pending device: `403 device_not_confirmed`.
2. **Idempotency lookup.** A replay is answered here, before any staleness check.
3. **Body validation** (whole batch). The response is `422 usage_invalid` if any of these hold:
   - fields are missing or of the wrong type;
   - the batch has zero days or more than 8 days;
   - the same day appears twice in the batch;
   - a day has more than 150 items.
   - A body over 512 KB gets `413 payload_too_large` instead.
4. **Config check** (whole batch).
5. **Per-day checks.**

**After 8 days** a key is forgotten. A resent old batch is then processed as new. This is harmless:
- the ordering rule below never lets older data overwrite newer data;
- its days will mostly be `out_of_window`.

**Sequence numbers** (item 15):
- `seq` must be ≥ 1.
- Gaps are allowed, for example when a batch is dropped after a 4xx.
- A new batch whose `seq` is ≤ `device.last_seq` is still processed under the per-row ordering rule, so it cannot overwrite newer values.
- After each batch, `last_seq` becomes the larger of its old value and the batch's `seq`.

**Size limits.** Key and label rules are in section 1, "Key validation".

**Config check (rejects the whole batch).** This applies when `config_version`, `catalog_version` or `never_upload_version` in the batch **differs from** the server's value, whether older or newer (item 16). Every day in the batch is then rejected with reason `config_stale`. This covers changes to the detail level, deletions, time zone changes and list updates. The agent always adopts the server's values.

**Per-day rejections.** All other days in the batch are still applied.

| Reason | When | Agent action |
|---|---|---|
| `out_of_window` | The day is outside the window | Drop it locally |
| `value_out_of_range` | A value is outside `0..day_length(D)`, or the day total exceeds `day_length(D)` (section 3.6, item 13) | Drop it locally and log locally |
| `invalid_key` | The day breaks the key validation rules in section 1 (item 14) | Drop it locally and log locally (an agent bug) |
| `config_stale` | See the config check above | Fetch config, rebuild the day from local counters, resend in a new batch |
| `deleted` | The day D lies in a child-wide `usage_deletion` range **and** D is earlier than the date of `deleted_at`, taken in the time zone in effect for D. The day that **contains** `deleted_at` is accepted, because the agent counts only usage after `deleted_at` (item 12). | Wipe that day locally |

`422 usage_invalid` is returned only for the whole-body errors in step 3 of the order of checks.

**Which deletions config lists** (item 19). `deleted_ranges` in config lists every `usage_deletion` record that has not yet expired; records expire when `to_day < today_local − 8`. Each deletion bumps `config_version`, so an agent that missed a deletion gets `config_stale` on its next upload, fetches config, and sees the range. An agent offline for longer than the window will have dropped those days already (section 5).

**Applying deletions on the agent.** For each entry in `deleted_ranges`:
- Past days in the range are wiped locally and never resent.
- If today is in the range, the agent resets today's counters at `deleted_at`. Only usage after that moment counts.

**Transaction and lock (N2).** All of the following happen in one transaction that holds an exclusive lock on the child row:
1. Upsert the usage rows.
2. Recompute `tracked(D)` from the stored rows.
3. Upsert the auto request (section 6).

So the last writer always works from current totals.

**Health** (item 48). `agent.usage_permission` is stored on the device record. Parents are notified on any change **to** `revoked`, and on a change **from** `revoked` back to `granted` ("restored"). Other transitions are silent.

### 3.2 Parent reads usage

```http
GET /v1/children/chd_8f2/usage?from=2026-12-03&to=2026-12-09&group=key
→ 200 {"child_id":"chd_8f2","usage_detail":"category","total_minutes":512,
 "days":[{"day":"2026-12-09","total_minutes":69,"items":[{"key":"games","minutes":47},{"key":"video","minutes":22}]}],
 "devices":[{"device_id":"dev_41a","label":"Family PC","last_upload_at":"2026-12-09T17:00:04Z","usage_permission":"granted","stale":false}],
 "overlap_note":"Minutes on different devices at the same time are counted on each."}
```

- `group` can be `key`, `device` or `day` (item 20). The fields that never change are `child_id`, `usage_detail`, `total_minutes`, `devices` and `overlap_note`.
  - `group=key`: as in the example above.
  - `group=day`: `days:[{"day","total_minutes"}]`, with no `items`.
  - `group=device`: `days` is replaced by `by_device:[{"device_id","label","total_minutes","days":[{"day","total_minutes"}]}]`.
- **Dates.** The default `to` is `today_local`. The default `from` is `to − 6`. Each bound is inclusive.
- **Bad ranges** get `400 bad_request`: `from > to`, a range longer than 92 days, or a bad date.
- Days with no data are left out of the response.
- A device is `stale` when it has not uploaded for more than 26 hours.
- Every read is audited (action `usage.read`).

**What the child sees** (item 36):
- `GET /children/me` returns `{id, display_name, avatar_emoji, balance_min, low_min, high_min, zone}`.
- `/children/me/usage-summary?from=&to=` returns `{"days":[{"day","total_minutes"}]}`. This is the daily total across all devices, with no breakdown. The default range is the last 7 days, and the maximum is 31. This is a `PROPOSED DEFAULT (pending owner)`, D4. **Bad ranges** (M6) get `400 bad_request`: a range over 31 days, `from > to`, or a bad date. This is the same code the parent read uses.

### 3.3 Requests and approvals

```http
POST /v1/children/me/requests     (child token; Idempotency-Key required, scoped per child session)
{"type":"earn","exercise_min":30,"note":"Soccer"}
→ 201 {"id":"req_51","type":"earn","minutes":30,"status":"pending","source":"child","usage_day":null,
       "note":"Soccer","version":1,"created_at":"2026-12-10T15:02:00Z","decided_at":null}
```

The child-facing response is the narrower **ChildRequest** type (M2). It is used by both `POST` and `GET /children/me/requests`. Its fields are exactly `{id, type, minutes, status, source, usage_day, note, version, created_at, decided_at}`; nullable fields are always present as `null`.
- **`version` is included.** Every request object, for parents and children alike, carries `version`. This gives the child app one rule for noticing that a request changed between polls: for example, an auto request whose minutes were updated, or which was withdrawn. Without it the app would have to compare field by field.
- **Fields a child never sees:** `exercise_min`, `late`, `auto_checked_at`, `decision_source`, `decided_by_parent_id`, and any category or app data.

**Creating requests**
- **Earn.** Body: `{"type":"earn","exercise_min":1..600,"note"?}`.
  - `minutes = round(exercise_min × earn_ratio)`, rounding half up as in the mockup's `Math.round` (item 39).
  - A result of 0 gets `400 request_too_small`.
- **Spend** (item 37). Body: `{"type":"spend","minutes":1..1440,"note"?}`.
  - A `spend` request for more than the current balance returns `409 insufficient_balance`.
- `note` is at most 200 characters.
- **How a child sees requests.** A child's request list holds ChildRequest objects, with the fields listed above. Auto requests have `source="auto_usage"` and `note: null`.
- **0-minute requests** (M4) are always `withdrawn` auto requests.
  - The parent app shows them in recent decisions as "Withdrawn: no tracked time left for <day>".
  - The child app hides them, because there is nothing to tell the child. The child app renders them as "Tracked on all your devices on <day>: 69m" (N5). The child-facing request type has **no fields for categories or apps** (item 36).

**Approving and denying**

```http
POST /v1/requests/req_77/approve   {"expected_version":3}
→ 200 {"id":"req_77","status":"approved","version":4,"balance_min":21}
```

- **The guard is `expected_version` only** (item 11). No `expected_minutes` field exists. Every change to `minutes` bumps `version`, so the version guard already covers changed minutes, and one guard is simpler than two.
- If the request changed since the parent loaded it, the response is `409 request_changed`. The error carries the current request in `error.current` (item 10).
- If approving would make the balance negative, the response is `409 insufficient_balance` with `error.balance_min`.
- `deny` takes the same body. It responds `200 {"id","status":"denied","version"}` (item 38).
- `late` auto requests are approved or denied the same way, with their current version.

**An auto spend larger than the balance (N6)** can never be approved. The approval screen says so and offers "Deny and adjust": the parent denies the request, then adjusts the balance by any amount down to 0. Partial approval is open (D20).

**Locking.** Every change to a balance takes the lock on the child row.

**Adjustments.** `POST /children/{id}/adjustments` takes `{"delta_min":-15,"note":"…"}`.
- It requires an `Idempotency-Key`, scoped per parent.
- The result is clamped at 0, and the response reports `applied_delta_min`.

### 3.4 Consent and detail level

**Base consent** is required before any of these: creating a child, issuing a session, issuing a pairing code. Without it the response is `403 consent_required`.

**Grant body** (`POST /families/me/consent`, item 28):

```http
POST /v1/families/me/consent
{"scope":"per_app_detail","child_id":"chd_8f2","method":"stub_dev","policy_version":"2026-12"}
→ 201 {"id":"con_…","scope":"per_app_detail","child_id":"chd_8f2","method":"stub_dev","policy_version":"2026-12","granted_at":"…"}
```

- `child_id` is **required** for `per_app_detail` and **forbidden** for `base`. Breaking either rule gets `400 bad_request`.
- `method` takes only `stub_dev` until D3 is decided.

**Who may grant and withdraw** (item 27). `PROPOSED DEFAULT (pending owner and lawyer L6)`, D5:
- Only the owner grants either scope. More monitoring needs the owner.
- Any active parent may withdraw `per_app_detail`, which means less data.
- Only the owner may withdraw `base`.

The asymmetry is deliberate: it is always easy to collect less.

**The `stub_dev` consent method** is accepted only when `ENV != production`. Production refuses it with `403 consent_method_unavailable`. Non-production environments must **never hold real children's data**; they use synthetic fixtures only.

**Dev builds of agents** (F6) must never run on a real child's OS account. That includes developers' own children. They run only on test accounts that hold no real child's activity.

A dev build is any agent build that points at a non-production backend or is not release-signed. Section 8 repeats this rule for agent builders.

**Turning on app detail.** `PATCH /children/{id} {"usage_detail":"app"}` requires RA and an active `per_app_detail` consent for that child. Without the consent it gets `403 consent_required`. It bumps `config_version`.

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
- decided child requests older than `request_retention_days` (default 90 days, range 30–365, D15);
- labels that nothing references any more;
- `usage_deletion` records whose `to_day < today_local − 8`.

It also sets **pending child requests** older than 30 days to `withdrawn` (`decision_source=system`). After that they follow `request_retention_days`. `PROPOSED DEFAULT (pending owner)`, D26, item 45.

**Deleting usage** (item 43). `DELETE /children/{id}/usage?from=&to=` responds `204`.
- **Range:** give both `from` and `to`, or neither. Neither means all usage. Only one, or `from > to`, gets `400 bad_request`. There is no length limit.
- It permanently deletes the rows for all of the child's devices.
- It writes a `usage_deletion` record and bumps the child's `config_version`.
  - **With a range**, the record holds the given `from` and `to`.
  - **With no range** (M5):
    - `from_day` is the earliest stored day for the child, or `today_local` if nothing is stored.
    - `to_day` is the later of the latest stored day and `today_local`.

    `today_local` is included because agents still hold today's running totals in local counters. Leaving today out would let them upload again usage the parent deleted.
  - `deleted_ranges` in config lists exactly these `from_day` and `to_day` values.
- It then **recomputes** the auto requests for the affected days under the child-row lock (section 6). With `tracked(D)` now 0, any pending auto request is withdrawn.
- It is audited as `usage.delete` with `target_ids: {"child_id"}`, and announced to all parents.

Decided requests and balances are not changed.

**Revoking a device with `delete_usage=true`** (item 43, the fix for "not implementable"):
- It deletes that device's `usage_aggregate` rows, then recomputes the auto requests for the affected days as above. A pending request may shrink or be withdrawn.
- It writes **no** `usage_deletion` record and does **not** bump `config_version`. The revoked device's tokens are dead, so it cannot upload the data again, and the child's other devices never held that device's rows.
- `usage_deletion` therefore needs no device field. No `usage_deletion` record is created in this case.
- **Audit and announcement** (F1): it writes a `usage.delete` audit event with `target_ids: {"child_id","device_id"}`, alongside the `device.revoke` event. It is announced to all parents like every other deletion.

**Export** (owner only, `PROPOSED DEFAULT (pending owner)`, D5; item 25):
1. `POST /children/{id}/exports` returns `202 {"export_id":"exp_…","status":"pending"}`.
2. Poll `GET /exports/{id}`. It returns `{"export_id","status","created_at","expires_at"?}`. The status is one of:
   - `pending`
   - `ready`
   - `failed`
   - `expired`, after 24 hours
3. Fetch the file from `GET /exports/{id}/download`. The parent's `Authorization` header is required.
   - When ready: `200`, `Content-Type: application/json`, `Content-Disposition: attachment; filename="earnit-export-<child_id>-<YYYY-MM-DD>.json"`.
   - Otherwise: `409 export_not_ready`, or `404` once expired.
   - It may be downloaded any number of times until it expires. Each download is audited.

**What the export file contains.** One JSON document:
- `schema_version` and `exported_at`;
- the `child` profile;
- `devices`, without tokens or hashes;
- `consents`: the base consent and the child's per-app consent;
- `usage`: all `usage_aggregate` rows;
- `app_labels` used by the child's rows;
- `requests` and `adjustments`;
- `audit_events` whose targets include the child.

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

**Reading the audit log** (item 26). `GET /families/me/audit-events` takes these parameters:
- `from` and `to`: ISO dates, inclusive. The default is the last 30 days.
- `action`: an optional exact match.
- `limit` and `cursor`: pagination, as in section 3.

Each item looks like this:

```json
{"id":"aud_…","at":"2026-12-10T08:00:00Z","actor":{"type":"parent","id":"par_…"},"action":"usage.read","target_ids":{"child_id":"chd_8f2"}}
```

- `actor.type` is one of `parent`, `child`, `device`, `system`, `former_parent`. A `former_parent` actor has no id.
- `target_ids` holds only the ids that apply: `child_id`, `device_id`, `request_id`, `parent_id`, `export_id`, `consent_id`, `reminder_id`.

**Action names:**

| Group | Actions |
|---|---|
| Consent | `consent.grant`, `consent.withdraw` |
| Settings | `settings.update` |
| Children | `child.create`, `child.update`, `child.detail_change`, `child_deleted` |
| Child sessions | `session.create`, `session.revoke` |
| Devices | `pairing_code.issue`, `device.pair`, `device.confirm`, `device.revoke` |
| Parents | `invite.issue`, `parent.join`, `parent.confirm`, `parent.remove`, `owner.transfer` |
| Requests | `request.approve`, `request.deny`, `request.auto_approve`, `adjustment.create` |
| Usage | `usage.read`, `usage.delete` |
| Exports | `export.create`, `export.download` |
| Reminders | `reminder.change` |

**Reading the audit log is not itself audited.** The log holds no usage values, and auditing its reads would add noise without protecting a child.

All parents can read the audit log.

### 3.6 Time zones and day finalisation

**Changing the time zone.** `PATCH /children/{id} {"time_zone":"America/New_York"}` sets `next_time_zone` and `next_time_zone_from = today_local + 1`, counted in the old zone. It also bumps `config_version`.
- **When the switch happens.** The switch instant is the first instant of `next_time_zone_from` in the **old** zone.
- **Bucketing rule.** Every instant belongs to its local date in the zone in effect at that instant: the old zone before the switch, the new zone from the switch on. Agents and the server both use this rule.
- When the switch takes effect, `next_time_zone` is copied into `time_zone`, and both `next_*` fields are cleared.
- **A second PATCH while a change is pending** (item 31):
  - It replaces `next_time_zone`; `next_time_zone_from` is recomputed the same way.
  - Setting `time_zone` equal to the current zone cancels the pending change.
  - Both bump `config_version`.

**Day length** (item 13). `day_length(D)` is the number of minutes of real time that the bucketing rule assigns to day D. The server computes it from the tz database.

| Kind of day | `day_length(D)` |
|---|---|
| Normal | 1440 |
| DST spring-forward | 1380 |
| DST fall-back | 1500 |
| Zone change to a zone behind | The last day in the old zone gets longer, by at most 26 h, so at most 3000 |
| Zone change to a zone ahead | The first day in the new zone gets shorter |

It is never negative. The upload limits in section 3.1 use this value: each item ≤ `day_length(D)`, and the day total ≤ `day_length(D)`. That replaces the flat 1500 used in rev 3.

**Finalising a day** (item 46). Day D is finalised 2 hours of elapsed time after the last instant the bucketing rule assigns to D. This is unambiguous on DST and zone-change days.

**What triggers finalisation.** A scheduled job runs every 15 minutes. It looks at families in `propose_auto` mode and at their pending auto requests that meet all of these:
- `late=false`;
- `auto_checked_at` is null;
- the finalisation instant has passed.

It evaluates each once under the child-row lock (section 6) and sets `auto_checked_at`.

**When a request becomes `late`.** An auto request is created, or its minutes are updated, at or after D's finalisation instant. This mostly happens to backfilled days, up to 7 days old.

## 4. Auth and roles

| Principal | Credential | Can | Cannot |
|---|---|---|---|
| Owner | OIDC access token (15 min) plus a refresh token. RA uses `auth_time` (section 3). | Everything a parent can, plus: invites, confirming or removing parents, transferring ownership, granting any consent, withdrawing base consent, export, deleting a child or the family (D5) | Anything in other families. Removing themself (`409 last_owner`). |
| Parent (active) | Same as the owner | Approve, deny and adjust; settings; reminders and notifications; children; sessions; pairing and devices; reading usage; deleting usage ranges; withdrawing per-app consent; the audit log | The owner-only actions above |
| Child | A `cst_` token bound to one `child_id`. Ends on revocation or after 90 days unused (`401 session_ended`). | Only `/children/me/*` | Everything else |
| Device | A `dvt_` token bound to one device and one child | Upload usage, read its own config (once confirmed), rotate its token | Reading any family data |

**How access is checked**
- For a child or device, the server derives the child from the token itself.
- For a parent, the resource's `family_id` must match the parent's family.
- Resources in other families return `404`.
- A parent in `pending_confirm` gets `403 forbidden` on everything except `GET /parents/me` and `GET /families/me/parents` (item 40).
- `POST /families` and `POST /invites/accept` are open to any signed-in adult who is not yet in a family.
- **Which 401 code a device gets** (item 9):
  - The token matches a revoked device: `device_revoked`.
  - The token matches no device, for example because it was never issued or the device was deleted, such as an unconfirmed device removed after 24 hours: `unauthorized`.
  - Agents treat both the same way (section 5).
- A parent token that is invalid or expired gets `401 unauthorized`.

**Transport and logging**
- TLS 1.2 or later.
- Logs never contain the `Authorization` header or request bodies.

**Trust limit.** The agent runs on a device the child controls, so its numbers are self-reported. The design detects a revoked permission, a device that stops reporting and an uninstalled agent, and tells the parents. It does not claim to be tamper-proof.

## 5. Errors, rate limits, offline batching

Every error uses the body `{"error":{"code":"…","message":"…","request_id":"…"}}` (item 10). Two codes add one optional field:
- `request_changed` adds `error.current`, the request as it is now;
- `insufficient_balance` adds `error.balance_min`.

| HTTP | Code | What the agent or client does |
|---|---|---|
| 400 | `bad_request`, `pairing_failed`, `invite_failed`, `idempotency_key_required`, `idempotency_key_mismatch`, `request_too_small` | Fix the request. Do not retry it unchanged. |
| 401 | `device_revoked`, `unauthorized` | Device agent: if a rotated token is waiting, try it once. Otherwise treat both codes the same way: wipe the token and all local usage, and show "Not paired" (N4). Parent app: sign in again. |
| 401 | `session_ended` | Child app: wipe the child token and show "Ask a parent to set up this device again". |
| 401 | `reauth_required` | Ask the parent to sign in again. |
| 403 | `forbidden`, `consent_required`, `consent_method_unavailable` | Do not retry. |
| 403 | `device_not_confirmed` | Keep polling config every 5 minutes. No data is collected meanwhile. |
| 404 | `not_found` | — |
| 409 | `idempotency_conflict`, `request_changed`, `insufficient_balance` | Reload and decide again, or use a new key. |
| 409 | `already_in_family`, `last_owner`, `limit_reached`, `export_not_ready` | Show the reason. Do not retry unchanged. |
| 413 | `payload_too_large` | The body is over 512 KB; send fewer days. |
| 422 | `usage_invalid` | The whole upload body is malformed (section 3.1). Log locally and drop. |
| 429 | `rate_limited` | Wait for the time in `Retry-After`. Throttling is checked before codes (section 2). |
| 5xx | `internal`, `unavailable` | Retry with backoff. |

Only `Retry-After` is sent. There are no `X-RateLimit-*` headers.

**Rate limits** (N1 reconciled)

| What | Limit |
|---|---|
| Pairing, per IP | 10 failures per hour |
| Pairing, across all IPs | Once there are more than 500 failures per hour, all pairing is capped at 100 attempts per minute and operators are alerted |
| Invite accepts | 10 failures per hour, per account and per IP |
| Issuing pairing codes | 10 per hour per parent (its own bucket) |
| Issuing invites | 10 per hour per parent (its own bucket) |
| Issuing child sessions | 10 per hour per parent (its own bucket) |
| Uploads | 30 per hour per device, mostly retries. Applies to pending devices too. |
| Config polls | 20 per hour per device, pending or active |
| Token rotation | 10 per day per device |
| Parent reads (all GETs) | 120 per minute per parent |
| Child requests | 30 per hour per child, shared across all of that child's sessions |
| Exports | 3 per day per child |

Rate-limit counters are kept in memory for at most 1 hour.

**Agent schedule** (Q2)
- The agent builds **at most one new batch per `upload_interval_sec`, and never more than one per clock hour** (item 18).
  - The server's value wins when it is longer. The server never sends less than 3600.
  - An agent that receives less than 3600 treats it as 3600.
- The final total for a day goes out in the first upload after the day ends.
- Local data covers today plus the 7 previous days. Older days are dropped without being sent.
- There are no separate uploads at shutdown or logout. Data waits for the next hourly upload.
- Retries resend the identical batch and carry no new data. They back off from 30 seconds up to 1 hour, with full jitter.
- A new `batch_id` and `seq + 1` are used only after a 2xx or 4xx response.
- `seq` is saved to disk before each send.
- Unsent days are sent oldest first.

## 6. How usage becomes a balance change

The family setting `usage_to_balance` defaults to **`off`**, which means usage is for display only. This is a `PROPOSED DEFAULT (pending owner)`, D1.
- A change applies from `today_local` onward.
- **`propose_auto` is never the default.** Choosing it requires a non-null `auto_approve_daily_cap_min`; without one the request gets `400 bad_request`.

**Switching modes** (item 23), applied under each child's lock:

| From → to | What happens |
|---|---|
| any → `off` | All pending auto requests are `withdrawn` (`decision_source=system`). No new ones are created. |
| `off` → `propose` or `propose_auto` | Auto requests start from `today_local`. Earlier days never get one. |
| `propose` → `propose_auto` | Existing pending auto requests become `late=true`. They predate the rule and need a parent. |
| `propose_auto` → `propose` | Pending requests stay pending. The finalisation job stops evaluating them. |

**`propose` mode.** On every upload, and after any usage deletion (section 3.5), under the child-row lock, for each affected day D:
1. Compute `tracked(D)`: the total across all devices, excluding never-upload apps.
2. Compute `decided(D)`: the sum of minutes of auto requests for day D that were approved or denied.
3. Compute `x = max(0, tracked(D) − decided(D))`.
4. Act on x:
   - **A pending auto request exists:** set its minutes to x and bump its `version`. If x = 0, withdraw it (`decision_source=system`). It then keeps `minutes: 0` (M4).
   - **No pending auto request exists:** create one if x > 0.
5. If usage drops below what was already decided, nothing is refunded. The parent can adjust the balance.

**`propose_auto` mode.** When the finalisation job (section 3.6) reaches day D, the server auto-approves the pending request only if all of these hold:
- a cap is set (always true in this mode);
- the minutes auto-approved for D, including this request, are within `auto_approve_daily_cap_min`;
- the minutes are within the balance.

An auto-approval is recorded with `decision_source=auto_rule`. Anything created or updated after finalisation is marked `late=true`, and only a parent can approve it.

**Approval screen.** It shows the auto request broken down at the child's detail level, next to the child's manual `spend` requests for the same day. There is no automatic netting (D2).

**Push notifications.**
- They go to every token registered by every active parent who has that alert type switched on.
- The payload is constant (item 47): the text "Something needs your attention in Earn It" and `{"v":1}`.
  - It carries **no id and no alert type**, because a request id or a type such as `low` would reveal activity.
  - The app loads what is pending after the parent signs in.
  - It never includes a name, minutes, a category or an app.
- Delivery itself is out of scope for v1. Only token registration is in the contract.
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
- Uploads carry new data at most once per hour, never more often whatever `upload_interval_sec` says (section 5). So while processing them the server can work out roughly how much was used in each hour.
- It **does not store** that. It keeps only the latest daily totals: no per-key timestamps and no batch bodies.
- Minutes stay at whole-minute precision because balances need it.

**IP addresses**
- Rate-limit counters see full IPs, in memory, for at most 1 hour.
- Logs keep IPs truncated (IPv4 to /24, IPv6 to /48) for 14 days.

**Retention**

| Data | Kept for |
|---|---|
| Usage, plus auto requests for those days | 30 days by default; adjustable from 7 to 90 |
| Decided child requests | 90 days by default; adjustable from 30 to 365 (D15) |
| Pending child requests | Withdrawn after 30 days, then kept as decided requests (D26) |
| Child sessions | Until revoked, or 90 days without use (D25) |
| Unconfirmed devices and codes | 24 hours |
| Upload batches | 8 days |
| Usage-deletion records | Until `to_day < today_local − 8` |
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
| **1. Contract (first, frozen before others start)**, contract builder | `screen-time/contract/**`: `openapi.yaml`, fixtures (synthetic), `validate.mjs`, the README, and the **schemas** and files for `categories.json` and `never-upload.json`. Draft v0.1.0 exists. | agent dirs |
| Catalog research, researcher | Research notes only. It supplies the **contents** (per-platform app ids by category, and helplines by country), which the contract builder writes into the two catalog files. | any code |
| Backend | `screen-time/backend/**` | contract (once frozen), agents, mockup |
| Android, Windows, macOS agents | `screen-time/agents/{android,windows,macos}/**`, one builder each | everything else |
| CI, orchestrator | `.github/**`, repo root files, `.claude/**`. Process logs via the scribe. | — |
| Specs, architect | `docs/specs/**` | code |
| Mockup `screen-time/index.html` | Frozen | everyone |

**Catalog shapes** (item 33). These are served by `GET /catalog/categories` and `GET /catalog/never-upload`, and are the same as the files:

```json
{"version":"2026-12-01","categories":["games","video","social","communication","browser","education","creativity","productivity","other"],
 "apps":{"android":{"com.mojang.minecraftpe":"games"},"windows":{"minecraft.exe":"games"},"macos":{"com.apple.Safari":"browser"}}}
```

```json
{"version":"2026-12-01","apps":{"android":["…"],"windows":["…"],"macos":["…"]}}
```

- **The schemas are part of the frozen contract.** Their contents are versioned on their own. Updating the contents bumps `catalog_version` or `never_upload_version` (section 3.1), not the contract version.
- **Freezing does not wait for research.** The contract can freeze with an empty `never-upload.json` and a categories file that lists only the nine categories and no apps.
- **Real children's data waits for the list.** No real data may be collected until the never-upload list has real contents (D14).

**Build order**
1. The contract slice runs first, together with catalog research. The orchestrator freezes the contract after review.
2. The agents can then start in parallel, each testing against a `FakeUploader` and the fixtures.
3. The backend is **blocked** on D12 (stack) and D13 (identity provider).
4. Merging any builder's work is blocked until CI exists.

**Dev builds** (F6): agent builders test only on test OS accounts, never on a real child's account, including their own children's (section 3.4).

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
| D5 | Owner versus parent powers | `PROPOSED DEFAULT (pending owner)`: only the owner can export, delete a child, delete the family, grant any consent, withdraw base consent and transfer ownership. Any parent may withdraw per-app consent. All parents are told about exports and deletions. **Flag:** this may not suit separated co-parents. See L6. |
| D6 | Shared computers [Q7] | `PROPOSED DEFAULT (pending owner)`: one OS login per child, with an admin-account warning |
| D7 | Hosting region and backups [Q5] | `PROPOSED DEFAULT (pending owner and lawyer)`: EU, 35-day backups. Transfers still go to the lawyer (L4). |
| D8 | Staff access [Q6] | `PROPOSED DEFAULT (pending owner)`: none in v1 |
| D9 | Crash reporting | `PROPOSED DEFAULT (pending owner)`: none in v1 |
| D10 | Exempt categories or apps | Open |
| D11 | Android device-owner mode | Open |
| D12 | Stack | **Open; blocks the backend** |
| D13 | Identity provider | **Open; blocks the backend.** Constraint: it must issue OIDC tokens with `auth_time` and support `max_age`, which RA needs (item 2). |
| D14 | Categories by default, plus the never-upload list [Q1, Q2] | `PROPOSED DEFAULT (pending owner)`: yes to both. The list's contents come from catalog research. |
| D15 | How long requests are kept [Q8] | `PROPOSED DEFAULT (pending owner)`: 90 days for child requests, adjustable from 30 to 365. Auto requests follow usage retention. |
| D16 | Withdrawing consent [Q9] | `PROPOSED DEFAULT (pending owner and lawyer)`: offer an export, then delete immediately (L5) |
| D17 | Teens [Q4] | **Open: lawyer (L2)** |
| D18 | Distributing the desktop agents | Open |
| D19 | Android distribution if Play refuses the permission | Proposed: sideload or MDM. **Open** until A1 and A1d are verified. |
| D20 | Partial approval of an auto spend | Open. Until decided: deny, then adjust. |
| D21 | Family limits (item 22) | `PROPOSED DEFAULT (pending owner)`: 8 children, 4 parents, 10 active devices per child, 20 reminders, 10 push tokens per parent. Bounded lists keep the API simple, and the limits cap the damage if a pairing code leaks. |
| D22 | Range of the earning ratio (item 24) | `PROPOSED DEFAULT (pending owner)`: 0.25–10 in steps of 0.25. The mockup allowed 0, but a ratio of 0 makes every earn request round to 0. |
| D23 | One family per adult (item 30) | `PROPOSED DEFAULT (pending owner)`: yes for v1 (`409 already_in_family`). Separated co-parents who each run their own family are not supported yet. Linked to D5 and L6. |
| D24 | Starting balance of a new child (item 32) | `PROPOSED DEFAULT (pending owner)`: 0, so no screen time is granted without an approval. The mockup used 60. Thresholds default to 30 and 180 as in the mockup. |
| D25 | Child session lifetime (items 9, 35) | `PROPOSED DEFAULT (pending owner)`: until revoked, or 90 days without use, so a lost tablet does not stay signed in forever. |
| D26 | Pending child requests that are never decided (item 45) | `PROPOSED DEFAULT (pending owner)`: withdrawn after 30 days, then deleted under request retention. |
| D27 | API domain (item 1) | `OWNER DECISION`. The contract keeps `api.example.invalid`. |
| D28 | Category keys | `PROPOSED DEFAULT (pending owner)`: keep the nine keys and the `CategoryKey` enum as they are. The platform-to-category mapping tables are versioned separately (section 8). The research doc's "about 8 buckets" was only a suggestion. |
| D29 | Apps that are not catalogued (item 51) | `PROPOSED DEFAULT (pending owner)`: drop the app's identity, not its time. In category mode such apps count as `other`. In app mode they go under `_other`, and only catalogued apps are named. Never-upload apps are dropped entirely. |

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

## 12. Contract ambiguity list: resolutions (rev 3.1)

Item numbers are those in `screen-time/contract/README.md`.

**Status codes used in the table**
- **R**: resolved in the spec text.
- **R+PD**: resolved, but one part is a `PROPOSED DEFAULT (pending owner)`.
- **PD**: the whole item is a proposed default.
- **OD**: `OWNER DECISION`.

| # | Resolution (short) | Sections updated | Status |
|---|---|---|---|
| 1 | Table paths are relative to `/v1`. Domain left to the owner (D27). | 3, 10 | R + OD |
| 2 | RA means an OIDC `auth_time` at most 300 s old. The identity provider must support it. RA is required only for `usage_detail=app`. Missing RA gets `401 reauth_required`. | 3, 4, 10 (D13) | R |
| 3 | Success code table. | 3, 2, 3.1, 3.5 | R |
| 4 | Each rate limit has a subject. Separate buckets for codes, invites and sessions. Only `Retry-After`. Pending devices are limited too. | 5, 2 | R |
| 5 | Codes are shown as `XXXX-XXXX`. Input is normalised (case-insensitive, dash optional). Issue response bodies given. | 2 | R |
| 6 | Throttling is checked before the code: 429 reveals nothing; code failures are always 400. | 2, 5 | R |
| 7 | Keys are UUIDs. Lists which calls need a key and its scope. New `idempotency_key_required` and `idempotency_key_mismatch`. | 3, 3.1, 3.3, 5 | R |
| 8 | Rotation response `{device_token, rotated_at}`. The encrypted pending copy is confirmed. No key needed. | 1, 2, 5 | R |
| 9 | `device_revoked` vs `unauthorized` defined. Child sessions get `session_ended`. | 2, 4, 5 | R + PD (D25) |
| 10 | `error.current` and `error.balance_min`. | 3.3, 5 | R |
| 11 | `expected_version` only. A minutes change always bumps the version. | 3.3 | R |
| 12 | `deleted` compares dates in D's zone. The day containing `deleted_at` is accepted. | 3.1 | R |
| 13 | `day_length(D)` replaces the flat 1500. | 1, 3.1, 3.6 | R |
| 14 | Key validation by mode. New `invalid_key`. Never-upload keys dropped silently. | 1, 3.1 | R |
| 15 | `seq` rules: low seq accepted, gaps allowed. Zero days, more than 8 days or duplicate days get 422. | 3.1 | R |
| 16 | Order of checks. Expired keys. Newer versions also get `config_stale`. | 3.1 | R |
| 17 | Pending devices get 403 on upload and rotate. Revoked or unknown devices get 401. | 2, 3.1, 4 | R |
| 18 | The longer interval wins, with a floor of 3600 s. | 5, 7 | R |
| 19 | Deletion records live until `to_day < today_local − 8`. A version bump forces a refetch. | 1, 3.1, 3.5, 7 | R |
| 20 | Shapes for `group=day` and `group=device`. Default dates. `400` for a bad range. | 3.2 | R |
| 21 | Strict comparisons, as in the mockup. | 3 | R |
| 22 | Cursor pagination on four lists. Family limits. | 3, 1, 5, 10 | R + PD (D21) |
| 23 | Mode-switch table. | 6 | R |
| 24 | Cap is null or 1–1440, and required for `propose_auto`. Ratio range. | 1, 3, 6, 10 | R + PD (D22) |
| 25 | JSON export, its contents, statuses, `202` body, download headers. | 1, 3, 3.5 | R |
| 26 | Audit parameters, actor, `target_ids` and action names. Reading the log is not audited. | 1, 3, 3.5 | R |
| 27 | Owner grants consent. Any parent withdraws per-app. Owner withdraws base. | 3, 3.4, 4, 10 | PD (D5, L6) |
| 28 | Consent body with `child_id` rules. | 3, 3.4 | R |
| 29 | Withdrawing by id is base-only; a per-app id gets `400`. | 3 | R |
| 30 | `already_in_family`, `last_owner`, `limit_reached`. Missing per-app consent stays `403 consent_required`. | 2, 3, 3.4, 5, 10 | R + PD (D23) |
| 31 | `next_time_zone_from` in config. A second PATCH replaces or cancels. | 2, 3.6 | R |
| 32 | Required and optional fields, defaults, `age_band_set_at` set by the server. | 1, 3 | R + PD (D24) |
| 33 | Catalog shapes and ownership of schema vs contents. Contents still need research. | 3, 8 | R (contents: research) |
| 34 | Full prefix list. `cs_` kept. | 1 | R |
| 35 | Token format, no refresh, 90-day idle end. | 1, 2, 4, 10 | R + PD (D25) |
| 36 | `GET /children/me` fields. Child request fields. Usage-summary shape. | 3.2, 3.3 | R |
| 37 | Spend body. Note at most 200 characters. | 3.3 | R |
| 38 | Deny response. `late` requests are approved with their version. | 3.3 | R |
| 39 | Round half up. A result of 0 gets `400 request_too_small`. | 3.3, 5 | R |
| 40 | `GET /parents/me`. Accept response. Pending parents' allowed calls. | 2, 3, 4 | R |
| 41 | Owner cannot remove themself. Ownership transfer endpoint. | 3, 4 | R |
| 42 | `days` is an array, 0 = Sunday. Field rules per mode. | 1, 3 | R |
| 43 | `204`, range rules. Revoking with `delete_usage` deletes rows, recomputes, writes no `usage_deletion` record. | 1, 3, 3.5, 6 | R |
| 44 | Token up to 4096. `201` new, `200` repeat. `apns` is for the parent app. | 0, 1, 3 | R |
| 45 | Retention 30–365. Pending child requests withdrawn after 30 days. | 1, 3, 3.5, 7, 10 | PD (D15, D26) |
| 46 | 15-minute finalisation job. `auto_checked_at`. When a request becomes `late`. | 1, 3.6, 6 | R |
| 47 | Constant payload with no id and no type. | 6 | R |
| 48 | Notify on change to `revoked` and on restore. Pending devices report `unknown`. | 2, 3.1 | R |

**Totals**
- 39 items fully resolved: R, including item 33's shapes.
- 9 items with an owner-dependent part: 1, 9, 22, 24, 27, 30, 32, 35 and 45.

**Not resolvable in this spec**
- The contents of the catalog and the never-upload list (research).
- Whether the chosen identity provider supports `auth_time` (D13).

**Rev 3.2 additions**, from the round-3 reviews. These are text-only fixes.

| # | Resolution | Sections updated | Status |
|---|---|---|---|
| F1 | Revoking with `delete_usage=true` also writes a `usage.delete` audit event with `device_id` and is announced to all parents. No `usage_deletion` record is created. | 3.5 | R |
| F2a | Invite order: throttle, then code, then `already_in_family`. The residual risk is stated: a 409 shows an in-family adult that the code is valid. **Conflict:** the brief said this order "cannot reveal" validity, but it can. Checking `already_in_family` first would close that gap; left for the owner. | 2 | R (conflict noted) |
| F2b | Code lookup is uniform and constant-time. | 2 | R |
| F6 | Dev builds of agents never run on a real child's account. | 3.4, 8 | R |
| M1 | `Idempotent-Replay: true` is returned on replays of child requests and adjustments, and declared for both. | 3 | R |
| M2 | ChildRequest has a fixed field list that includes `version`. The example matches. | 3.3 | R |
| M3 | A malformed pairing code gets `400 pairing_failed`, never `bad_request`. | 2 | R |
| M4 | Auto requests can have `minutes ≥ 0`. A 0-minute request is always withdrawn; parents see it, the child app hides it. | 1, 3.3, 6 | R |
| M5 | Deleting everything records the range from the earliest stored day to the later of the latest stored day and `today_local`. | 3.5 | R |
| M6 | A usage-summary range over 31 days gets `400 bad_request`. | 3.2 | R |
| S0 | Section 0 now says devices can rotate their token, and that deleting a child needs the owner plus RA. | 0 | R |
| D28 | The nine category keys stay. | 1, 10 | PD |
| D29 / 51 | Drop the app's identity, not its time (`other` / `_other`). The research doc is aligned. | 1, 3.1, 10, research doc | PD |

**Contract changes the builder must make** to match rev 3.1 (rev 3.2 adds: in app mode, accept a key only if it is `_other` or in the catalog; `minutes ≥ 0` for auto requests; the ChildRequest field list; `Idempotent-Replay` on child requests and adjustments; `pairing_failed` for malformed codes):
- the export media type becomes `application/json`;
- the new error codes and the `error.balance_min` field;
- pagination;
- `GET /parents/me` and `POST /families/me/owner`;
- `next_time_zone_from` in config;
- the `invalid_key` reason.

## 13. Revision history

**Revision 3.2 (2026-12-10)** contains small text-only fixes from the round-3 reviews: F1, F2a, F2b, F6, M1 to M6 and S0. It also adds D28 and D29 as proposed defaults, and aligns `docs/specs/research-app-categorisation.md` with D29. There is no redesign.

**Revision 3.1 (2026-12-10)** is a patch for the contract builder's 48 items (section 12). It added sections 12 and 14. It also added D21 to D27, `auto_checked_at`, the `export` table, `GET /parents/me` and `POST /families/me/owner`. It replaced the flat 1500-minute limit with `day_length(D)`.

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

## 14. Consistency table (rule → every section that states it)

Change a rule in every section listed here, in the same pass.

| Rule | Stated in |
|---|---|
| Code failures get `400 pairing_failed` / `invite_failed`; throttling gets `429`, checked first | 2, 5 |
| Success codes (201 create, 200 update/action, 204 delete, 202 export) | 3 (Basics), 2, 3 tables, 3.5 |
| Idempotency keys: UUID; required on upload, child request and adjustment; scopes; 8 days or 24 h | 3 (Basics), 3.1, 3.3, 5 |
| Rotation needs no key and returns the same new token | 2 |
| Upload ordering: highest `seq` wins per row; zero-fill only for lower `source_seq`; low `seq` accepted | 3.1 |
| At most one new batch per hour (floor 3600 s) | 5, 7 |
| Day limit is `day_length(D)`, at most 3000 | 1, 3.1, 3.6 |
| Upload window `[today_local − 7, +1]`; agent keeps 8 dates; at most 8 days per batch | 3.1, 5 |
| Deleted usage is never re-uploaded (`usage_deletion`, `deleted_ranges`, `config_stale`, `deleted`) | 1, 2 (config), 3.1, 3.5, 7 |
| Revoking with `delete_usage` deletes rows and recomputes; no deletion record | 1, 3 tables, 3.5 |
| Auto requests are recomputed under the child-row lock after uploads and deletions | 3.1, 3.3, 3.5, 6 |
| Approval guard is `expected_version`; `409 request_changed` with `error.current` | 3.3, 5 |
| An approval never makes a balance negative; auto spend over balance means deny, then adjust | 0, 3.3, 6, 10 (D20) |
| `usage_to_balance` defaults to `off`; the mode-switch rules; `propose_auto` needs a cap | 1, 3 tables, 6, 10 (D1) |
| Finalisation: 2 h after the end of D; 15-minute job; `late` | 1, 3.6, 6 |
| Time zone switch at old-zone midnight; bucketing rule; `next_time_zone_from` | 1, 2 (config), 3.6 |
| Category default; per-app needs owner-granted consent and RA; withdrawal reverts | 1, 3 tables, 3.4, 4, 7, 10 (D5, D14) |
| Never-upload apps are dropped on the device and on the server, and never counted | 1, 3.1, 6, 7, 8 |
| Base consent gates children, sessions and pairing | 3 tables, 3.4, 7 |
| Who grants and withdraws consent | 3 tables, 3.4, 4, 10 (D5) |
| Pending devices: no config, no collection, 403 on upload and rotate; `unknown` permission | 2, 3.1, 4, 5 |
| A device's 401 (`device_revoked` or `unauthorized`) wipes local data | 2, 4, 5, 8 |
| Child session ends on revocation or 90 days idle (`session_ended`) | 1, 2, 4, 5, 7, 10 (D25) |
| RA = `auth_time` at most 300 s old; `401 reauth_required` | 3 (Basics), 3 tables, 4, 10 (D13) |
| Owner cannot remove themself; ownership transfer | 3 tables, 4 |
| One family per adult (`409 already_in_family`) | 1, 2, 3 tables, 10 (D23) |
| Family limits (`409 limit_reached`) | 1, 5, 10 (D21) |
| Usage retention also removes auto requests for those days | 3.5, 7, 10 (D15) |
| Request retention 30–365; pending child requests withdrawn after 30 days | 1, 3 tables, 3.5, 7, 10 (D15, D26) |
| Export: owner + RA; JSON; 24 h; download with an auth header only | 1, 3 tables, 3.5, 7, 10 (D5) |
| Audit log: IDs only; pagination; action names; reads not audited; cleanup on child deletion | 1, 3 (Basics), 3.5 |
| What the child sees: daily totals only, no categories or apps | 3.2, 3.3, 10 (D4) |
| Zone: strict `<` / `>` comparisons | 3 tables, 3.2 |
| Push payload is constant, with no id and no type | 6, 7 |
| Pagination: `limit` (max 200), `cursor`, newest first | 3 (Basics), 3.5 |
| Parent notified when usage permission changes to or from `revoked` | 3.1, 6 |
| Every usage deletion, including revoke with `delete_usage`, is audited as `usage.delete` and announced to all parents | 3.5 |
| `usage_deletion` records only child-wide deletions; deleting everything means earliest stored day to max(latest stored day, `today_local`) | 1, 3.1, 3.5 |
| Invite order: throttle, then code, then `already_in_family`; uniform constant-time code lookup | 2 |
| Malformed pairing code gets `400 pairing_failed` | 2 |
| `Idempotent-Replay: true` on replays of uploads, child requests and adjustments | 3 (Basics), 3.1 |
| ChildRequest fields, including `version`; no category or app fields | 3.3 |
| Auto requests may have 0 minutes only when withdrawn; the child app hides them | 1, 3.3, 6 |
| Child usage-summary: default 7 days, maximum 31, otherwise `400 bad_request` | 3.2 |
| Dev agent builds never run on a real child's account | 3.4, 8 |
| Nine fixed category keys (D28); identity dropped but time kept (`other` / `_other`, D29) | 1, 3.1, 10, research doc |
| Devices: upload, read config, rotate token. Deleting a child needs owner + RA | 0, 3 tables, 4 |
