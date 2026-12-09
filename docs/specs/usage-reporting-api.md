# Spec: Usage reporting API (v1)

Status: revision 2, 2026-12-09, by the architect subagent. It applies review round 1 (`docs/specs/review-2026-12-09-usage-reporting-api.md`). The privacy reviewer asked for **legal input** on consent, hosting region and teen rights (D3, D7, D17).
Applies to: the Screen Time ("Earn It") app. Mockup: `screen-time/index.html`, which this work does not change.

Items marked `PROPOSED DEFAULT (pending owner)` are safe defaults that builders implement now. Each one is also listed in section 10 for the owner to confirm.

## 0. Goal and rules carried over from the mockup

Device agents on a child's Android phone, Windows PC or Mac report **daily screen minutes** to our backend. By default these are per category; per app only if a parent opts in. Parents see real usage. Optionally, usage becomes a **proposed** subtract that follows the existing approval rule.

The mockup's rules still apply:
- **Children** can only create `earn` (exercise) and `spend` (screen use) requests. Every request starts `pending`.
- **Parents** approve or deny requests and adjust balances directly. A balance never goes below 0.
- Parents set thresholds, the earning ratio and reminders, and add or remove children.
- An approval that would take the balance below 0 is refused.
- **Device agents** are a new, third principal. They can only upload usage for the one child they are paired to, and they cannot read any family data.

Out of scope for v1: iOS/iPadOS (A2), the parent usage UI (a later slice), and how push messages are delivered.

## 1. Data model

IDs are opaque strings with a type prefix. Instants are UTC ISO 8601. A usage `day` is a `YYYY-MM-DD` date in the **child's time zone** (`child.time_zone`). The server sends that time zone to agents, and agents bucket usage by it. `today_local` means the current date in `child.time_zone` when the server receives a request.

| Table | Fields (all required unless marked ?) | Notes |
|---|---|---|
| `family` | id, created_at, earn_ratio (default 1), usage_retention_days (30), request_retention_days (90, D15), usage_to_balance (`off`/`propose`/`propose_auto`; default `off`, D1), auto_approve_daily_cap_min? | |
| `parent` | id, family_id, auth_subject, display_name, role (`owner`/`parent`), created_at | Email stays in the identity provider. |
| `consent` | id, family_id, child_id?, scope (`base`/`per_app_detail`), method, policy_version, parent_id, granted_at, withdrawn_at? | `base` is per family. `per_app_detail` is per child. |
| `child` | id, family_id, display_name (≤ 40 chars), avatar_emoji?, age_band (`under_13`/`13_15`/`16_17`), time_zone (IANA), usage_detail (`category`/`app`, default `category`), balance_min, low_min, high_min, created_at | No birth date, photo or surname. |
| `child_session` | id, child_id, token_hash, created_by, created_at, revoked_at? | Login for the child app. |
| `device` | id, child_id, platform (`android`/`windows`/`macos`), label (≤ 40), os_account_hint? (≤ 40, desktop only), agent_version, token_hash, pending_token_hash?, pending_token_enc?, status (`pending_confirm`/`active`/`revoked`), paired_at, confirmed_at?, last_upload_at?, last_seq, usage_permission (`granted`/`revoked`/`unknown`) | One device = one OS user account. |
| `pairing_code` | code_hash, child_id, created_by, expires_at, used_at? | Single use, valid 10 minutes. |
| `usage_aggregate` | device_id, child_id, day, kind (`category`/`app`), key, minutes (0..1500), source_seq, updated_at | Primary key (device_id, day, kind, key). Only the latest totals are stored, no history. |
| `app_label` | family_id, platform, app_key, label (≤ 60) | Per family. Exists only in `app` detail mode. |
| `upload_batch` | device_id, batch_id, seq, body_sha256, received_at, status_code | Idempotency record only. The body is not stored. Kept 8 days. |
| `request` | id, child_id, type (`earn`/`spend`), minutes (> 0), exercise_min?, note?, status (`pending`/`approved`/`denied`/`withdrawn`), source (`child`/`auto_usage`), usage_day?, late (bool), version (int), decided_by?, created_at, decided_at? | Unique partial index on (child_id, usage_day) where source=`auto_usage` and status=`pending`. `withdrawn` is set only by the system, for auto requests. |
| `adjustment` | id, child_id, parent_id, delta_min, applied_delta_min, note?, created_at | Direct parent changes to the balance. |
| `invite` | code_hash, family_id, created_by, expires_at (24 h), used_at? | Invites a second parent. |
| `audit_event` | id, family_id, actor (`par_…`/`chd_…`/`dev_…`/`system`), action, target_ids, at | Holds IDs only, never usage values. |
| `tombstone` | entity, entity_id_hash, deleted_at | Replayed after a backup restore. Kept 35 days. |

**Usage keys**
- **`category` mode (default):** the key is one of `games`, `video`, `social`, `communication`, `browser`, `education`, `creativity`, `productivity`, `other`.
  - Agents map apps to categories with the curated `screen-time/contract/categories.json`, versioned and served at `GET /v1/catalog/categories`.
  - Apps the catalog does not list go to `other`. Agents may use an OS category hint (Android `ApplicationInfo.category`, macOS `LSApplicationCategoryType`) only when it maps to one of the categories above.
  - There is deliberately no health, religion, dating or similar category. Such apps count as `other`.
- **`app` mode (parent opt-in, section 3.5):** the key is the platform identifier and never a window title or URL.
  - Android: the package name.
  - Windows: the lowercase executable name with no path.
  - macOS: the bundle id.
- **Never-upload list:** `screen-time/contract/never-upload.json` lists crisis lines, helplines and similar apps per platform. Their time is dropped on the device. It is never uploaded, never counted in any category and never subtracted from a balance. The server also drops any matching key. Parents cannot see or change this list. `PROPOSED DEFAULT (pending owner)`, see D14.

## 2. Pairing and sessions

### Device pairing
1. A parent calls `POST /v1/children/{id}/pairing-codes`. It needs base consent. The server returns an 8-character code from the alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (about 8.5 × 10¹¹ combinations), shown as `K7QM-3XRP`. It is valid for 10 minutes and works once. Issuing a new code invalidates the child's previous one.
2. The parent enters the code in the agent on the child's device, signed in to the child's own OS account. On a desktop where that account is an administrator, the agent first warns: "This looks like a parent or admin account. Pair only the child's own login."
3. The agent calls `POST /v1/devices/pair`. Every failure returns the same response, `400 pairing_failed`, whether the code is wrong, expired or used, so a failure gives nothing away.
   - Brute force is limited per IP (section 5) and globally: more than 500 failures per hour slows all pairing to 1 attempt per second per IP and alerts the operators.
   - The code is the only identifier sent, so no per-code counter is kept.
4. The device starts as `pending_confirm`. Its uploads get `403 device_not_confirmed`, and the agent keeps the data locally.
5. The parent confirms with `POST /v1/devices/{id}/confirm`. The app shows the platform, label and OS account hint before confirming. Devices not confirmed within 24 h are deleted. Because of this step, a guessed code cannot inject usage.

```http
POST /v1/devices/pair
{"code":"K7QM-3XRP","platform":"windows","agent_version":"1.0.0","label":"Family PC","os_account_hint":"mia"}
→ 201 {"device_id":"dev_41a","device_token":"dvt_Zq…","status":"pending_confirm",
       "config":{"usage_detail":"category","time_zone":"Europe/Tallinn","upload_interval_sec":3600,
                 "max_backfill_days":7,"catalog_version":"2026-12-01","never_upload_version":"2026-12-01"}}
```

### Device token
- The token is `dvt_` followed by 32 random bytes in base64url. The server stores only its SHA-256 hash.
- **Where agents store it:**
  - Android: a key in the Android Keystore that wraps an app-private file. EncryptedSharedPreferences is not used (A1b).
  - Windows: **user-scope** DPAPI or Windows Credential Manager, tied to the OS account.
  - macOS: the user's login Keychain.
- **Rotation is idempotent.** `POST /v1/devices/me/rotate-token` creates a new token. The server keeps its hash and a server-key-encrypted copy until the new token is first used.
  - A retry with the old token before then returns **the same** new token.
  - The first use of the new token invalidates the old one and deletes the encrypted copy.
  - If the new token is never used, the old token keeps working and the pending one is discarded after 30 days, so the device is never locked out.
  - Agents rotate every 90 days.
- **Revocation** (`DELETE /v1/devices/{id}`) kills both the current and the pending token.

### Child session
1. The parent signs in on the child's app and taps "Hand this device to Mia".
2. The app calls `POST /v1/children/{id}/sessions`, which needs base consent. The server returns `{"session_id":"cs_…","child_token":"cst_…"}`.
3. The app discards the parent token and keeps only the child token, in OS secure storage.

Parents can list sessions with `GET /v1/children/{id}/sessions` and revoke one with `DELETE /v1/child-sessions/{id}`.

## 3. Endpoints

The base URL is `https://api.<domain>/v1`. Requests and responses are JSON. Request bodies are limited to 512 KB. Every response carries `X-Request-Id`. URLs never contain tokens.

The roles below are: P = parent, O = owner only, C = child, D = device. **RA** means the parent must have signed in within the last 5 minutes.

| Method and path | Role | Purpose |
|---|---|---|
| POST `/families` | signed-in adult | Create a family. The caller becomes the owner. |
| GET/POST/DELETE `/families/me/consent` | P / O / O | View, grant (with `scope`, `method`, `policy_version`) or withdraw consent |
| GET/PUT `/families/me/settings` | P | earn_ratio, usage_to_balance, auto_approve_daily_cap_min, usage_retention_days (7–90), request_retention_days |
| POST `/families/me/invites`, POST `/invites/accept` | O / signed-in adult | Invite a parent with a 24 h single-use code |
| DELETE `/families/me/parents/{id}` | O, or the parent themself | Remove a parent |
| DELETE `/families/me` | O + RA | Delete the family and all its data |
| POST `/children`, PATCH/DELETE `/children/{id}` | P (DELETE: P + RA) | Add, edit (name, emoji, age_band, time_zone, thresholds, usage_detail) or delete a child. Needs base consent. |
| POST/GET `/children/{id}/sessions`, DELETE `/child-sessions/{id}` | P | Issue, list or revoke child sessions |
| POST `/children/{id}/pairing-codes`, POST `/devices/pair`, POST `/devices/{id}/confirm` | P / none / P | Pairing (section 2) |
| GET `/children/{id}/devices`, DELETE `/devices/{id}?delete_usage=true\|false` | P | List or revoke devices. The UI must ask the parent whether to delete usage. |
| POST `/devices/me/usage-batches`, GET `/devices/me/config`, POST `/devices/me/rotate-token` | D | Upload, fetch config, rotate token |
| GET `/catalog/categories`, GET `/catalog/never-upload` | none | Public catalogs with no child data |
| GET `/children/{id}/usage` | P | Read usage |
| GET `/children/me`, GET `/children/me/usage-summary` | C | Own balance and own daily totals (D4) |
| POST/GET `/children/me/requests` | C | Create an earn or spend request; own history |
| GET `/families/me/requests?status=pending` | P | Approval queue |
| POST `/requests/{id}/approve`, POST `/requests/{id}/deny` | P | Decide a request (with `expected_version`) |
| POST `/children/{id}/adjustments` | P | Change a balance directly |
| DELETE `/children/{id}/usage?from=&to=` | P + RA | Delete usage |
| POST `/children/{id}/exports`, GET `/exports/{id}`, GET `/exports/{id}/download` | P + RA | Export a child's data |
| GET `/families/me/audit-events?from=&to=` | P | Read the audit log |

### 3.1 Upload usage

```http
POST /v1/devices/me/usage-batches
Authorization: Bearer dvt_Zq…
Idempotency-Key: 7b1d0c1e-5a8e-4f7e-9d0a-2c1f3e9b6a11
{"batch_id":"7b1d0c1e-5a8e-4f7e-9d0a-2c1f3e9b6a11","seq":214,"sent_at":"2026-12-09T17:00:04Z",
 "usage_detail":"category","catalog_version":"2026-12-01",
 "agent":{"version":"1.0.0","usage_permission":"granted"},
 "days":[{"day":"2026-12-09","items":[{"key":"games","minutes":47},{"key":"video","minutes":22}]}]}
→ 200 {"batch_id":"7b1d…","accepted_days":["2026-12-09"],"rejected_days":[],
       "config":{"usage_detail":"category","time_zone":"Europe/Tallinn","upload_interval_sec":3600,"max_backfill_days":7,
                 "catalog_version":"2026-12-01","never_upload_version":"2026-12-01"}}
```

In `app` mode, each item is `{"key":"com.mojang.minecraftpe","label":"Minecraft","minutes":47}`. The response never echoes usage back.

**Upload rules**
- **Totals.** `minutes` is the device's running total for that key on that day, rounded down to whole minutes. The server never adds values together.
- **A day is never split across batches.** A day in a batch is always its complete item list. In `app` mode a day may hold at most 150 items. If there are more, the agent sends the 149 largest and puts the rest into `_other`.
- **Ordering and zero-fill.** For each (device, day, kind, key) the server keeps the value with the highest `seq`. A day in a batch replaces that day's whole list: a stored key that is missing from the batch is set to 0, but only if its `source_seq` is lower than the batch's `seq`. A late, older batch therefore never overwrites newer data.
- **Idempotency.** The `Idempotency-Key` header must equal `batch_id`, and its scope is **per device**, as the pair (device_id, key).
  - Same key and same body hash: the server replays the stored status with an empty-usage response and the header `Idempotent-Replay: true`.
  - Same key with a different body: `409 idempotency_conflict`.
  - Keys are remembered for 8 days.
- **Size limits.**
  - At most 8 days per batch.
  - Keys are 1 to 150 printable characters with no path separators. Labels are at most 60 characters.
  - In the worst case a batch stays under about 320 KB, within the 512 KB limit.
- **Per-day validation.** A day is listed in `rejected_days` with a reason, and the other days in the batch are still applied, when:
  - it is outside `[today_local − 7, today_local + 1]` (`out_of_window`);
  - any value is outside `0..1500`, or the day's total is over 1500, which allows a 25-hour DST day (`value_out_of_range`);
  - its `usage_detail` differs from the child's setting (`detail_mismatch`). The server discards the day without storing it, and the agent fetches the config again.
  - `422 usage_invalid` is returned only when the body as a whole is malformed (missing `batch_id` or `seq`, wrong types).
- **Health.** `agent.usage_permission` updates the device record. A change to `revoked` notifies the parents.

### 3.2 Parent reads usage

```http
GET /v1/children/chd_8f2/usage?from=2026-12-03&to=2026-12-09&group=key
→ 200 {"child_id":"chd_8f2","usage_detail":"category","total_minutes":512,
 "days":[{"day":"2026-12-09","total_minutes":69,"items":[{"key":"games","minutes":47},{"key":"video","minutes":22}]}],
 "devices":[{"device_id":"dev_41a","label":"Family PC","last_upload_at":"2026-12-09T17:00:04Z","usage_permission":"granted","stale":false}],
 "overlap_note":"Minutes on different devices at the same time are counted on each."}
```
- `group` can be `key` (the default: categories, or apps in app mode), `device` or `day`. The range is at most 92 days.
- A device is `stale` when it has not uploaded for more than 26 h.
- Every read is audited.

**Child view** (`/children/me/usage-summary`): daily total minutes per device label, with no category or app breakdown. `PROPOSED DEFAULT (pending owner)`, D4.

### 3.3 Requests and approvals

```http
POST /v1/children/me/requests            (child token; Idempotency-Key required, scoped per child session)
{"type":"earn","exercise_min":30,"note":"Soccer"}
→ 201 {"id":"req_51","type":"earn","minutes":30,"status":"pending","source":"child","version":1}
```
- The server computes `minutes = round(exercise_min × earn_ratio)` for `earn`. For `spend` the child sends `minutes`.
- A `spend` request larger than the current balance is refused with `409 insufficient_balance`, as in the mockup.
- The child's history shows auto requests only as "Tracked on Family PC: 69m", with no categories or apps (R11).

```http
POST /v1/requests/req_77/approve   {"expected_version":3}
→ 200 {"id":"req_77","status":"approved","balance_min":21}
```
- A version mismatch returns `409 request_changed` with the current request in the body. Approving a `spend` larger than the balance returns `409 insufficient_balance`. `deny` takes the same body.
- Every change to a balance (approval, adjustment, auto-approval) runs in a transaction that locks the child row.

`POST /v1/children/{id}/adjustments` takes `{"delta_min":-15,"note":"…"}` and needs an `Idempotency-Key`, scoped per parent. The balance is clamped at 0, and the response returns `applied_delta_min`.

### 3.4 Consent and detail level

- `POST /v1/families/me/consent` takes `{"scope":"base","method":"…","policy_version":"2026-12"}`. Base consent is required before creating a child, issuing a child session or issuing a pairing code; otherwise the server returns `403 consent_required`.
- **Consent stub.** Until D3 is decided, builders use `method:"stub_dev"`. The server accepts it only when `ENV != production`, and production refuses it with `403 consent_method_unavailable`.
- **Switching a child to per-app detail.** `PATCH /children/{id} {"usage_detail":"app"}` needs RA and a `per_app_detail` consent row for that child. It takes effect from the next upload; agents learn it from `config`.
- **Switching back to `category`.** The server converts the stored app rows into category totals using the catalog, then deletes the app rows and the family's labels for that child's apps.
- **Withdrawing base consent.** All devices and child sessions are revoked at once and uploads stop. All children's data is then deleted after a 7-day window in which the parent can export it. `PROPOSED DEFAULT (pending owner and legal)`, D16.

### 3.5 Retention, delete, export, audit

- **Retention job (nightly).**
  - Deletes usage older than `usage_retention_days` (default 30) and withdraws pending auto requests for those days.
  - Deletes decided requests older than `request_retention_days` (default 90, `PROPOSED DEFAULT (pending owner)`, D15).
- **`DELETE /children/{id}/usage`.** A range, or everything if no dates are given. The response is `204`, and the delete is hard.
  - Pending auto requests for the affected days are set to `withdrawn`.
  - Decided requests and balances are not changed retroactively.
- **Revoking a device** with `delete_usage=true` deletes that device's usage in the same way.
- **Export.**
  1. `POST /children/{id}/exports` returns `202 {"export_id":"exp_…","status":"pending"}`.
  2. `GET /exports/{id}` returns `{"status":"ready","expires_at":"…"}`.
  3. `GET /exports/{id}/download` with the parent's `Authorization` header returns the JSON file. No link-as-token is used.
  4. Export files are deleted after 24 h, and a child can have at most 3 exports per day.
- **Deletion.** `DELETE /children/{id}`, `DELETE /families/me` and removing a parent are hard deletes. Each writes a `tombstone`, and tombstones are replayed after any backup restore.
- **Audit log.** Audit events about a deleted child are deleted, leaving one `child_deleted` event with no child id. Family deletion removes the audit log too. A removed parent's actor id becomes `former_parent`.
- **Audited actions:**
  - consent grant or withdrawal, and detail-level changes
  - settings and retention changes
  - child create, edit and delete
  - child session issue and revoke
  - pairing-code issue, device pair, confirm and revoke
  - approvals, denials, auto-approvals and adjustments
  - usage reads, exports and deletes
  - parent invite and removal
  - support grants (none in v1)
- Any parent in the family can read the audit log.

## 4. Auth and roles

| Principal | Credential | Can | Cannot |
|---|---|---|---|
| Owner | OIDC access token (15 min) and refresh token | Everything a parent can, plus invites, removing a parent, withdrawing consent and deleting the family | Touch other families |
| Parent | Same as the owner | Approve, deny, adjust, settings, children, sessions, pairing, devices, usage reads, deletion and export of children, audit | The owner-only actions (D5) |
| Child | `cst_` token bound to **one child_id** | `/children/me/*` only: create earn or spend requests, own history, own balance, own daily totals | Anything else |
| Device | `dvt_` token bound to one device and child | Upload, read its own config, rotate its token | Read any family data |

- **How access is checked.** The server derives the child_id from the token itself for child and device principals; `me` paths take no id (P4). Parent calls must use a `family_id` that matches the caller's family.
- **Other families' resources** return `404`.
- **Transport and logging.** TLS 1.2 or newer. Tokens never appear in URLs. Logs drop the `Authorization` header and all bodies.
- **Trust limit.** The agent runs on a device the child controls, so its numbers are self-reported. The design detects revoked permission, devices that stop reporting and uninstalls, and tells the parents. It does not claim tamper-proofing.

## 5. Errors, rate limits, offline batching

The error body is always `{"error":{"code":"…","message":"…","request_id":"…"}}`.

| HTTP | code | Agent or client action |
|---|---|---|
| 400 | `bad_request`, `pairing_failed` | Fix the request; do not retry it unchanged |
| 401 | `unauthorized`, `device_revoked`, `reauth_required` | On `device_revoked`, wipe the token and local usage and show "Unpaired by parent" |
| 403 | `forbidden`, `consent_required`, `consent_method_unavailable`, `device_not_confirmed` | On `device_not_confirmed`, keep the local data and retry hourly |
| 404 | `not_found` | — |
| 409 | `idempotency_conflict`, `request_changed`, `insufficient_balance` | Reload, or send a new key |
| 413 | `payload_too_large` | Send fewer days per batch |
| 422 | `usage_invalid` | The body is malformed: log it locally and drop it |
| 429 | `rate_limited` | Honour `Retry-After` |
| 5xx | `internal`, `unavailable` | Retry with backoff |

**Rate limits**
- Uploads: 30 per hour per device.
- Pairing: 10 failures per hour per IP, plus the global throttle in section 2.
- Codes and invites: 10 per hour per parent.
- Parent reads: 120 per minute.
- Child requests: 30 per hour.
- Exports: 3 per day per child.

Rate-limit counters are kept in memory for at most 1 h.

**Agent behaviour**
- Upload every `upload_interval_sec`, which is **3600 s**. Hourly uploads keep the server from learning *when* within the hour an app was used.
- Also upload at the end of the local day, and on shutdown or logout where the OS allows it.
- Keep at most 7 days of totals locally and send unsent days oldest first.
- On a network error, 429 or 5xx, retry the **same** batch. Back off from 30 s up to 1 h with full jitter.
- Build a new batch (new `batch_id`, `seq + 1`) only after a 2xx or 4xx response.
- Persist `seq` before sending.

## 6. How usage becomes a balance change

This is set by `family.usage_to_balance`. The default is **`off`**: usage is display only. `PROPOSED DEFAULT (pending owner)`, D1. A parent can switch it on in settings, and the pairing flow offers the choice. A change applies from `today_local` onward and never creates requests for past days.

**`propose`**
- After each upload the server computes `tracked(D)`: the child's total across devices for day D, excluding never-upload apps.
- It then computes `x = max(0, tracked(D) − sum of minutes of approved or denied auto requests for D)`.
- If a pending auto request exists for D, the server updates its `minutes` and bumps its `version`. If x is 0, it sets the request to `withdrawn`.
- If no pending auto request exists and x > 0, it creates one.
- A denial counts as "decided", so the same minutes are never proposed twice.
- If usage falls below what was already decided, for example after a deletion, nothing is refunded. The parent can adjust the balance directly.

**`propose_auto`**
- Day D is **finalised** at 02:00 on D+1 in `child.time_zone`.
- At finalisation the pending request is auto-approved only if all of these hold:
  - auto-approved minutes for D, including this request, ≤ `auto_approve_daily_cap_min`;
  - minutes ≤ balance;
  - the family has set a cap.

  The decision is recorded as `decided_by=auto_rule`. Because the cap is per day and the server makes at most one auto decision per day, splitting a request cannot get around it.
- Any auto request created or updated after finalisation is flagged `late=true` and always needs a parent's decision.
- **This mode is never the default.**

**Approval screen.** It shows the auto request with its breakdown at the child's detail level, next to the child's manual `spend` requests for the same day. The parent decides; they are not netted automatically (D2).

**Push notifications** go through FCM (Android) and APNs (Apple). Their payload is generic, for example "Something needs your attention in Earn It", with a notification id. It never includes a child's name, minutes, categories or apps; the app loads the details after the parent signs in.

The `device` notification type covers a revoked usage permission, a device that has not uploaded for more than 26 h, and a device that is revoked or pending confirmation.

## 7. Privacy (children's data)

- **Collected, and nothing else:**
  - About the child: display name, optional emoji, age band and time zone.
  - About each device: platform, label, an optional OS account hint and the agent version.
  - Usage: daily minutes per category, or per app if the parent opted in.
  - Upload times and the permission state.
- **Never collected:**
  - Window titles, URLs, history, keystrokes, screenshots, or the content of notifications or messages.
  - Location, contacts, IMEI, serial number, MAC address, advertising ID, birth date or photos.
  - Session start and stop times, or usage more detailed than whole days.
  - The server stores only the latest daily totals. Uploads come at most hourly, and batch bodies are not kept.
  - Minutes stay at whole-minute precision because the balance needs it.
- **IP addresses.** Rate-limit counters (in memory, at most 1 h) see the full IP. Request logs keep only a truncated IP (IPv4 /24, IPv6 /48) for 14 days. Logs never contain tokens, bodies or query values tied to a child.
- **Retention:**
  - Usage: 30 days by default, adjustable from 7 to 90.
  - Decided requests: 90 days (D15).
  - Unconfirmed devices and expired pairing codes: 24 h.
  - Upload batches: 8 days.
  - Exports: 24 h.
  - Tombstones: 35 days, with hashes only.
  - Backups: 35 days, encrypted, in the same region (D7).
  - Audit events: 1 year, IDs only, deleted together with the child.
- **Consent** (A5, D3):
  - Base consent gates child profiles, child sessions and pairing.
  - Per-app detail needs a separate consent row for each child.
  - Withdrawal stops collection immediately and deletes the data after 7 days (D16).
  - `age_band` is stored so that the consent age and teen rules can be applied once legal decides them (D17).
- **Notice to the child.** Each agent shows this on first run and in its window:
  - Category mode: "This device tells your parents how many minutes you spend on each kind of app, like games or videos. It does not see what you type, read or watch inside apps."
  - Per-app mode adds: "Your parents can see the names of the apps you use."
- **Persistent indicator:**
  - Android: a persistent notification (A1c).
  - Windows: a tray icon, with the first-run notice explaining where to find it.
  - macOS: a menu-bar icon.
- **Who can access the data:**
  - Parents of that family only.
  - Each child can see their own balance, their own requests and their own daily totals.
  - **Staff:** there is no support access path in v1 (D8, `PROPOSED DEFAULT (pending owner)`).
  - **Operators** (our on-call engineers and the hosting provider) can technically reach the database and backups. Production access uses named accounts only, needs a stated reason, is logged, and is never routine.
- **Third parties that process data:**
  - The hosting provider (D7; EU region, `PROPOSED DEFAULT (pending owner and legal)`).
  - The identity provider (D13), for parent accounts only.
  - FCM and APNs, which receive push tokens and generic payloads only.
  - No ads, analytics, attribution or third-party crash SDKs (D9).
  - Fixtures use synthetic children only.

## 8. Module ownership (parallel builders)

| Slice | Owns (may write) | Must not touch |
|---|---|---|
| Contract (backend builder, done first) | `screen-time/contract/openapi.yaml`, `screen-time/contract/categories.json`, `screen-time/contract/never-upload.json`, `screen-time/contract/fixtures/*.json` (synthetic) | agent dirs |
| Backend | `screen-time/backend/**` | contract (after it is frozen), agents, mockup |
| Android agent | `screen-time/agents/android/**` | everything else |
| Windows agent | `screen-time/agents/windows/**` | everything else |
| macOS agent | `screen-time/agents/macos/**` | everything else |
| Shared and repo files | Orchestrator only: repo root files, `.github/**` (CI), `.claude/**`, `docs/process-log/**` (via scribe). The architect: `docs/specs/**` | builders |
| Mockup `screen-time/index.html` | Frozen: nobody in this project edits it | everyone |

- Agents read the contract and fixtures only. They ask the orchestrator for changes rather than editing the contract.
- Each agent has a `FakeUploader` that checks its JSON against the fixtures.
- Every agent follows the same state machine:
  1. pair
  2. wait for confirmation
  3. collect totals
  4. map to categories and drop never-upload apps
  5. queue batches
  6. upload with retry
  7. handle `device_revoked`

**Per-platform notes**
- **Android:**
  - Read usage with `UsageStatsManager.queryEvents` and walk through the grant flow for `PACKAGE_USAGE_STATS`.
  - Use WorkManager for hourly uploads.
  - Use a foreground service for the persistent notification. Its service type on Android 14+ is UNVERIFIED (A1c).
- **Windows:**
  - Runs as a per-user process started at logon (HKCU Run or a logon task) and needs no admin rights.
  - Uses `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)`, with `GetForegroundWindow` as a fallback.
  - Time is not counted while the session is locked, or when `GetLastInputInfo` shows more than 120 s idle.
- **macOS:**
  - Uses `NSWorkspace.didActivateApplicationNotification`.
  - Time is not counted while the screen is locked or asleep, or after more than 120 s idle (`CGEventSourceSecondsSinceLastEventType`).

## 9. Assumptions to verify (UNVERIFIED, from model memory)

| # | Assumption | Depends on it | Fallback if false |
|---|---|---|---|
| A1 | Android `UsageStatsManager` gives per-app foreground time. Google Play allows `PACKAGE_USAGE_STATS` for parental-control apps after a declaration. The child can revoke the permission or uninstall the app unless the device is device-owner managed. | The Android agent, `usage_permission`, the trust limit | Distribute the APK by sideload from our site or by MDM. Consider device-owner mode (D11, D19). |
| A1b | Jetpack EncryptedSharedPreferences is deprecated or not recommended. | Android token storage | Already designed around: the spec uses a Keystore-wrapped file. |
| A1c | Android 14+ needs a declared foreground-service type for a persistent notification. WorkManager alone shows none, and users may be able to dismiss such notifications. | The Android indicator | A notice in the app plus a `device` alert to the parent when the agent is stopped |
| A1d | The Play Families policy, and possibly a persistent-notice rule for monitoring apps, applies to the agent. | Play listing, notice wording | Sideload (D19) |
| A2 | iOS per-app usage is visible only inside the sandboxed report extension and cannot be uploaded. | iOS excluded; no `ios` platform value | — |
| A3 | Windows foreground hooks plus idle detection work per user without admin rights. Family Safety and Family Link have no public API. | The Windows agent, D6 | A service-based agent needing admin rights (would change token storage) |
| A4 | The macOS frontmost app needs no special permission. | No privacy prompts on macOS | Ask for the needed permission during pairing |
| A5 | COPPA and GDPR-K require verifiable parental consent, data minimisation, retention limits, and no ads or analytics. | Sections 3.4 and 7; D3, D16, D17 | — |
| A6 | The amended COPPA Rule (believed to have been finalised in 2025) adds duties such as a written retention policy, a security programme, and separate consent for disclosure to third parties. | Section 7; legal review | — |

## 10. Open decisions (owner questions Q1–Q9 in brackets)

| # | Decision | Status |
|---|---|---|
| D1 | Default `usage_to_balance` | `PROPOSED DEFAULT (pending owner)`: `off`. Never `propose_auto`. |
| D2 | Net manual spends against tracked usage? | Proposed: show them side by side, no automatic netting |
| D3 | Verifiable consent method and countries [Q3] | **Open, needs legal.** The dev stub is in section 3.4. |
| D4 | What the child sees of their own usage | `PROPOSED DEFAULT (pending owner)`: daily totals per device, no breakdown |
| D5 | Owner vs parent powers | `PROPOSED DEFAULT (pending owner)`: as in the table in section 4 |
| D6 | Shared computers [Q7] | `PROPOSED DEFAULT (pending owner)`: one OS login per child; unpaired accounts are not tracked; admin-account warning |
| D7 | Hosting region and backups [Q5] | `PROPOSED DEFAULT (pending owner and legal)`: EU for all families, 35-day backups |
| D8 | Staff and support access [Q6] | `PROPOSED DEFAULT (pending owner)`: none in v1; later only a parent-granted, per-incident, time-limited, audited grant |
| D9 | Crash reporting | `PROPOSED DEFAULT (pending owner)`: none, or our own endpoint with no usage data |
| D10 | Exempt categories or apps (for example, education) | Open |
| D11 | Android device-owner mode | Open |
| D12 | Backend and agent stack | Open; the spec is stack-neutral |
| D13 | Identity provider | Open |
| D14 | Categories as default, plus the never-upload list [Q1, Q2] | `PROPOSED DEFAULT (pending owner)`: categories; per-app only by opt-in; the list is curated by us and cannot be overridden |
| D15 | How long to keep requests [Q8] | `PROPOSED DEFAULT (pending owner)`: 90 days |
| D16 | Deletion when consent is withdrawn [Q9] | `PROPOSED DEFAULT (pending owner and legal)`: automatic, after a 7-day export window |
| D17 | Ages, and teens' say in tracking [Q4] | **Open, needs legal.** `age_band` is stored; the same rules currently apply to all bands. |
| D18 | Desktop distribution (signed installer, notarisation, stores) | Open |
| D19 | Android distribution if Play refuses the usage permission | Proposed: sideload or MDM |

## 11. Revision history

**Revision 2 (2026-12-09)** applies review round 1.

**Fixed:**
- **R1:** one generic `pairing_failed`, per-IP and global throttles, and parent confirmation of new devices.
- **R2:** endpoints for children, sessions, invites, requests, approvals and adjustments.
- **R3:** `version` and `expected_version` with `409 request_changed`, a unique pending-auto index and a lock on the child row.
- **R4:** clamp at 0, `withdrawn`, no refunds.
- **R5:** 512 KB body, 150 items per day with `_other` overflow, days never split.
- **R6:** labels per family.
- **R7 and P7 (storage):** user-scope DPAPI or Credential Manager.
- **R8:** idempotent rotation with no lockout.
- **R9 (mechanics):** `child.time_zone`, finalisation time, `late` requests, a per-day cap.
- **R10:** limit of 1500, per-day rejection, `today_local` defined.
- **R11:** the child sees totals only.
- **R12:** per-device idempotency scope, download through an authenticated endpoint, owners for shared files.
- **R13:** fallbacks, the consent stub, and A1b and A1c marked UNVERIFIED.
- **P2:** hourly uploads, no stored history, truncated IPs, operators and third parties named, the notice reworded, generic push.
- **P3 (gating):** consent required for children, sessions and pairing.
- **P4:** tokens bound to one child.
- **P5:** request retention, delete-family and delete-parent endpoints, tombstones, audit cleanup, delete on revoke.
- **P6:** full list of audited actions and a parent read endpoint.
- **P8:** no link-as-token.
- **P9:** indicators per platform, and A1c and A1d added.

**Adopted as proposed defaults (pending owner):**
- **R9:** `usage_to_balance=off` (D1).
- **P1:** categories by default plus the never-upload list (D14).
- **P3:** withdrawal deletion (D16) and `age_band` (D17).
- **P5:** a 90-day request retention (D15).
- **P7:** one login per child (D6).
- **P10:** EU hosting (D7).
- Also D4, D5, D8 and D9.

**Deliberately left open:**
- **D3** (consent method) and **D17** (teen rights): both need legal input, and builders proceed with the stub and `age_band`.
- **A6:** the amended COPPA Rule needs legal verification.
- **D10, D11, D12, D13, D18:** product or stack choices that do not block the contract.
- **P2's "reduce precision":** not adopted, because the balance needs whole minutes. Hourly uploads and no stored history are used instead.

**Revision 1 (2026-12-09):** first draft.
