# Spec: Usage reporting API (v1)

Status: draft for owner review. Author: architect subagent, 2026-12-09.
Applies to: Screen Time ("Earn It") app. Mockup: `screen-time/index.html`.

## 0. Goal and rules carried over from the mockup

Device agents on a child's Android phone, Windows PC or Mac report **per-app foreground minutes per day** to our backend. Parents see real usage. Optionally, usage becomes a **proposed** subtract that follows the existing approval rule.

The mockup's rules still apply and the API must not weaken them:
- **Children** can only create `earn` (exercise) and `spend` (screen use) requests. Every request starts `pending`.
- **Parents** approve or deny requests, adjust balances directly, set thresholds, the earning ratio, reminders and links, and add or remove children.
- An approved `spend` can never take a balance below 0. In the mockup, approval is refused if `min > balance`.
- **Device agents** are a new, third principal. They can only upload usage for the one child they are paired to. They cannot read anything.

Out of scope for v1: iOS/iPadOS (separate track, see A2), the parent UI for usage (later slice), push delivery (FCM/APNs), and how parents sign in (assumed to be an existing OIDC session).

## 1. Data model

IDs are opaque strings with a type prefix (`fam_`, `par_`, `chd_`, `dev_`, `req_`). All times are UTC ISO 8601. A usage `day` is the child's **local calendar date** as seen by the device (`YYYY-MM-DD`).

| Table | Fields (all required unless marked ?) | Notes |
|---|---|---|
| `family` | id, created_at, consent_id?, usage_retention_days (default 30), usage_to_balance (`off`/`propose`/`propose_auto`, default see D1), auto_approve_max_minutes? | One family has many parents and children. |
| `parent` | id, family_id, auth_subject, display_name, role (`owner`/`parent`), created_at | `auth_subject` comes from the identity provider. Email lives in the IdP, not here. |
| `consent` | id, family_id, parent_id, method, policy_version, granted_at, withdrawn_at? | Verifiable parental consent record (section 7). |
| `child` | id, family_id, display_name (max 40 chars), avatar_emoji?, balance_min, low_min, high_min, created_at | No birth date, no photo, no email, no surname needed. |
| `device` | id, child_id, platform (`android`/`windows`/`macos`), label (max 40, parent-editable), agent_version, token_hash, status (`active`/`revoked`), paired_at, last_upload_at?, last_seq (int, default 0), usage_permission (`granted`/`revoked`/`unknown`) | One device belongs to one child. A shared PC means one device per OS user account (D6). |
| `pairing_code` | code_hash, child_id, created_by_parent_id, expires_at, attempts, used_at? | Single use, 10 min TTL. |
| `usage_aggregate` | device_id, child_id, day, app_key, minutes (0..1440), source_seq, updated_at | Primary key (device_id, day, app_key). Stored per device, summed per child at read time. |
| `upload_batch` | device_id, batch_id (UUID), seq, body_sha256, received_at, response_json | Idempotency record. Kept 8 days. |
| `request` (existing) | id, child_id, type (`earn`/`spend`), minutes, exercise_min, note?, status (`pending`/`approved`/`denied`), source (`child`/`auto_usage`), usage_day?, decided_by (`par_…`/`auto_rule`)?, created_at, decided_at? | `source` and `usage_day` are new. |
| `audit_event` | id, family_id, actor, action, target, at | Covers reads of usage, exports, deletes, pairing and revocation. |

**`app_key`** is the platform's stable app identifier, never a window title or URL:
- Android: package name, for example `com.mojang.minecraftpe`.
- Windows: the lowercase executable file name with no path, for example `minecraft.exe`.
- macOS: the bundle identifier, for example `com.apple.Safari`.

The agent may also send an optional `app_label` (the OS display name, max 60 chars). The server keeps one label per `(platform, app_key)` in a shared `app_label` table, which holds no child data.

## 2. Device pairing

1. A parent, in the parent app, asks for a code for a child:
   `POST /v1/children/{child_id}/pairing-codes` (parent auth).
2. The server returns an 8-character code from the alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, shown as `K7QM-3XRP`. It is valid for 10 minutes, works once, and allows 5 wrong tries per code. A child can have only one live code at a time, and a new code replaces the old one.
3. The parent types the code into the agent on the child's device. This is done with the parent present, because the agent needs OS permission grants anyway.
4. The agent calls `POST /v1/devices/pair` with no auth. The server returns a device token once.
5. The agent stores the token in OS secure storage: Android Keystore-backed EncryptedSharedPreferences, Windows DPAPI (machine scope, service account), or the macOS Keychain.

**Device token:** `dvt_` plus 32 random bytes in base64url. Only its SHA-256 hash is stored. It does not expire on a timer. It is invalidated when a parent revokes the device, when the child is deleted, or when the token is rotated. Tokens can be rotated with `POST /v1/devices/me/rotate-token`. Agents rotate every 90 days, and the old token stays valid for 10 minutes after rotation.

```http
POST /v1/children/chd_8f2/pairing-codes
Authorization: Bearer <parent access token>
→ 201
{"code":"K7QM-3XRP","expires_at":"2026-12-09T18:10:00Z","child_id":"chd_8f2"}
```
```http
POST /v1/devices/pair
{"code":"K7QM-3XRP","platform":"android","agent_version":"1.0.0","label":"Mia's phone"}
→ 201
{"device_id":"dev_41a","device_token":"dvt_Zq…","child_id":"chd_8f2",
 "upload_interval_sec":900,"max_backfill_days":7}
```
Pairing errors: `pairing_code_invalid` (400, covers wrong and already-used codes so the two cannot be told apart), `pairing_code_expired` (410), `pairing_code_locked` (429, after 5 bad tries), `consent_required` (403, the family has no active consent).

`GET /v1/children/{id}/devices` lists a child's devices with id, platform, label, status, last_upload_at and usage_permission. `DELETE /v1/devices/{device_id}` revokes a device; after that its token gets `401 device_revoked`. Both are parent only.

## 3. Endpoints

Base URL is `https://api.<domain>/v1`. Requests and responses are JSON (UTF-8), and request bodies are limited to 64 KB. Every response carries `X-Request-Id`.

| Method and path | Auth | Purpose |
|---|---|---|
| POST `/children/{id}/pairing-codes` | parent | Issue a pairing code |
| POST `/devices/pair` | none (code) | Exchange the code for a device token |
| POST `/devices/me/usage-batches` | device | Upload usage (idempotent) |
| POST `/devices/me/rotate-token` | device | Rotate the token |
| GET `/children/{id}/devices`, DELETE `/devices/{id}` | parent | List or revoke devices |
| GET `/children/{id}/usage` | parent | Read usage |
| GET/PUT `/families/me/usage-settings` | parent | Retention and the usage-to-balance rule |
| DELETE `/children/{id}/usage` | parent, recent auth | Delete usage (a range or all of it) |
| POST `/children/{id}/exports`, GET `/exports/{id}` | parent, recent auth | Export a child's data |
| DELETE `/children/{id}` | parent, recent auth | Delete the child and all their data |

### 3.1 Upload usage

```http
POST /v1/devices/me/usage-batches
Authorization: Bearer dvt_Zq…
Idempotency-Key: 7b1d0c1e-5a8e-4f7e-9d0a-2c1f3e9b6a11
{
  "batch_id": "7b1d0c1e-5a8e-4f7e-9d0a-2c1f3e9b6a11",
  "seq": 214,
  "sent_at": "2026-12-09T17:45:02Z",
  "agent": {"version": "1.0.0", "usage_permission": "granted"},
  "days": [
    {"day": "2026-12-09", "utc_offset_min": 120,
     "apps": [{"app_key": "com.mojang.minecraftpe", "app_label": "Minecraft", "minutes": 47},
              {"app_key": "com.google.android.youtube", "minutes": 22}]}
  ]
}
→ 200
{"batch_id":"7b1d0c1e-…","accepted_days":["2026-12-09"],"ignored_days":[],
 "next_upload_after_sec":900}
```

The upload rules:
- **Totals, not deltas.** `minutes` is the device's running total for that app on that day, rounded down to whole minutes. Sending a total again is harmless, and a later batch corrects an earlier one. The server never adds values together.
- **Ordering.** `seq` is an integer that goes up by one for each new batch the device sends. For each `(device, day, app_key)` the server keeps the value from the batch with the highest `seq`. A day that appears in the batch replaces that day's whole app list: any stored app for that day that is missing from the batch is set to 0, but only if its `source_seq` is lower than the batch's `seq`. Batches with `seq <= device.last_seq` are still applied per row by that rule, so a late older batch never overwrites newer data.
- **Idempotency.** The `Idempotency-Key` header must equal `batch_id`. If the same key arrives with the same body hash, the server returns the stored response with `200` and the header `Idempotent-Replay: true`. If the same key arrives with a different body, the server returns `409 idempotency_conflict`. Keys are remembered for 8 days.
- **Validation.**
  - `day` must be within `[today_local − 7, today_local + 1]`. Days outside that range are listed in `ignored_days` and the batch is not rejected.
  - A batch may hold at most 8 days and at most 300 apps per day.
  - `0 ≤ minutes ≤ 1440`, and one day's total must be ≤ 1440. Any other value gets `422 usage_invalid` and nothing in the batch is applied.
  - `app_key` must be 1 to 200 printable characters with no path separators. Windows agents strip paths before sending.
- **Agent health.** `agent.usage_permission` updates `device.usage_permission`. When it changes to `revoked`, the parent is notified (section 6).

### 3.2 Parent reads usage

```http
GET /v1/children/chd_8f2/usage?from=2026-12-03&to=2026-12-09&group=app
→ 200
{"child_id":"chd_8f2","from":"2026-12-03","to":"2026-12-09","total_minutes":512,
 "days":[{"day":"2026-12-09","total_minutes":69,
   "apps":[{"app_key":"com.mojang.minecraftpe","label":"Minecraft","platform":"android","minutes":47},
           {"app_key":"com.google.android.youtube","label":"YouTube","platform":"android","minutes":22}]}],
 "devices":[{"device_id":"dev_41a","label":"Mia's phone","last_upload_at":"2026-12-09T17:45:02Z",
             "usage_permission":"granted","stale":false}]}
```
- `group` can be `app` (the default), `device` or `day`. The range is at most 92 days.
- A device is `stale` when it has not uploaded for more than 24 hours.
- Totals add up the devices. Two devices used at the same time are counted twice, and the response says so in `"overlap_note"`.
- Every read is written to `audit_event`.

### 3.3 Retention, delete, export

```http
PUT /v1/families/me/usage-settings
{"usage_retention_days":30,"usage_to_balance":"propose","auto_approve_max_minutes":null}
→ 200 (echoes the settings)
```
- `usage_retention_days` accepts 7 to 90 and defaults to 30. A nightly job deletes `usage_aggregate` rows older than the retention period. Lowering the value takes effect at the next run.
- `DELETE /v1/children/{id}/usage?from=&to=` deletes a range. Leaving out both dates deletes all usage. The response is `204`. Deletion is hard and happens immediately in the primary database; backups expire within 35 days (D7).
- `POST /v1/children/{id}/exports` returns `202 {"export_id":"exp_…","status":"pending"}`. `GET /v1/exports/{id}` returns `{"status":"ready","download_url":"…","expires_at":"…"}`. The link is valid for 15 minutes, works for one download, and holds a JSON file with the child profile, devices, usage and requests. The export file is deleted after 24 hours.
- `DELETE /v1/children/{id}` removes the child, their devices, tokens, usage, requests and exports. The response is `204`.
- These calls need a parent session that signed in within the last 5 minutes. Without it the server returns `401 reauth_required`.

## 4. Auth and roles

| Principal | Credential | Can | Cannot |
|---|---|---|---|
| Parent (`owner`, `parent`) | OIDC access token (15 min) and refresh token | Everything in their own family: approve and deny, adjust, settings, pairing, revoking, reading usage, retention, export, delete | Touch other families. Only the `owner` can delete the family or remove another parent (D5). |
| Child | Child session token issued from a parent's account on the child's app (scope `child:{id}`) | Create `earn` and `spend` requests, read their own balance and request history | Approve, adjust, pair, read the usage endpoints (D4), change settings, delete, export |
| Device agent | `dvt_` token | Upload usage for its child, rotate its own token | Every read endpoint, and every other child |

Authorization is checked on every request: the `family_id` of the resource must match the caller's family. Return `404` rather than `403` for resources in another family, so that IDs from other families cannot be discovered. TLS 1.2 or newer only. Tokens never go in URLs or logs.

**Trust limit:** the agent runs on a device the child controls. Usage numbers are self-reported and may be missing or tampered with. The design catches the cheap failures (a revoked permission, a silent device, an uninstall) and reports them to parents. It does not claim tamper-proofing.

## 5. Errors, rate limits, offline batching

The error body is always `{"error":{"code":"usage_invalid","message":"minutes must be 0..1440","request_id":"req_9c…"}}`.

| HTTP | code | When | Agent action |
|---|---|---|---|
| 400 | `bad_request`, `pairing_code_invalid` | Malformed JSON or a bad code | Fix it, do not retry the same request |
| 401 | `unauthorized`, `device_revoked`, `reauth_required` | The token is bad or revoked | On `device_revoked`, wipe the token and local usage and show "Unpaired by parent" |
| 403 | `forbidden`, `consent_required` | Wrong role, or no consent | Do not retry |
| 404 | `not_found` | The resource is missing or in another family | — |
| 409 | `idempotency_conflict` | The same key came with a different body | Bug: log it locally and send a new batch_id |
| 410 | `pairing_code_expired` | — | Ask the parent for a new code |
| 413 | `payload_too_large` | More than 64 KB | Split by day |
| 422 | `usage_invalid` | Validation failed | Drop the batch and log it locally |
| 429 | `rate_limited`, `pairing_code_locked` | Over the limit | Honour `Retry-After` |
| 5xx | `internal`, `unavailable` | — | Retry with backoff |

**Rate limits** (per token or IP, sliding window):
- Uploads: 30 per hour per device. The normal rate is 4 per hour.
- Pairing: 10 attempts per hour per IP, and 5 per code.
- Pairing-code issue: 10 per hour per parent.
- Parent reads: 120 per minute per parent.
- Exports: 3 per day per child.

**Agent schedule and offline behaviour:**
- Upload every `upload_interval_sec` (900 s by default), and also on shutdown, sleep or logout where the OS allows it.
- Keep running daily totals in a local store for at most `max_backfill_days` (7). When back online, send the unsent days oldest first, up to 8 days per batch. Delete local days older than 7 days without sending them.
- On a network error, 429 or 5xx, retry the **same** `batch_id` and body. Back off exponentially from 30 s to 1 h with full jitter. Build a new batch (new `batch_id`, `seq + 1`) only once the previous one got a 2xx or 4xx response.
- Persist `seq` before sending, so it never goes backwards after a crash.

## 6. How usage becomes a balance change (proposal; owner decides, D1)

This is controlled by `family.usage_to_balance`:
- **`off`:** usage is display only. Balances change only through child requests and parent adjustments, exactly as in the mockup.
- **`propose`:** for each child and local day, the server keeps **one** `pending` `spend` request with `source=auto_usage` and `usage_day=D`.
  - `minutes` = (the child's tracked total for day D) − (minutes of auto-usage requests already decided for day D).
  - While the request is pending, new uploads update its `minutes`. Once a parent approves or denies it, it is frozen, and later usage that day opens a new pending request for the extra minutes.
  - Approving follows the existing rule: it is refused if `minutes > balance`. The parent can deny it, or adjust the balance directly.
  - A denied auto request is not proposed again for the same minutes.
  - The parent's approval list shows `"Tracked on Mia's phone: 69m"` along with the top apps.
- **`propose_auto`:** the same as `propose`, plus a rule set by a parent. When the request is finalised (local day end plus a 2 h grace period, or a parent's "settle now"), it is auto-approved if `minutes ≤ auto_approve_max_minutes` **and** `minutes ≤ balance`. The decision is recorded as `decided_by=auto_rule`. Anything else stays pending and the parent is notified. Auto-approval never makes a balance negative.

**Double counting.** A child may also log "Minecraft 60m" by hand. The server does not try to match the two. Instead, the approval screen shows the child's manual `spend` requests for the same day next to the auto request, and the parent decides. D2 asks whether to automate this.

**Notifications** use the existing types: `request` for a new or updated auto request, and `low`/`high` after an approval. A new type, `device`, covers usage permission revoked, a device silent for more than 24 h, and a device revoked.

## 7. Privacy (children's data)

- **Collected, and nothing else:**
  - Child display name and optional emoji.
  - Device platform, label and agent version.
  - Per-app daily minutes with app_key and optional label.
  - Upload timestamps and the permission state.
- **Never collected:**
  - Window titles, URLs, browsing history, keystrokes, screenshots, notification content or message content.
  - Location, contacts, IMEI, serial number, MAC address or advertising ID.
  - Birth date or photos.
  - Raw event streams or session start and stop times. Only daily totals leave the device.
- **IP addresses** are used only for rate limiting and are not stored with usage. Request logs keep IP addresses for at most 14 days and never contain bodies or tokens.
- **Retention:**
  - Usage: 30 days by default, adjustable from 7 to 90.
  - Upload batches: 8 days.
  - Pairing codes: deleted 24 h after they expire.
  - Exports: 24 h.
  - Audit events: 1 year, holding IDs only and no usage values.
  - When a device is revoked, its usage is kept until it reaches retention, unless the parent deletes it.
- **Consent:** a family must have an active `consent` record (verifiable parental consent, method D3, plus policy version) before any pairing code is issued. If consent is withdrawn, all devices are revoked, uploads stop, and the parent is offered deletion.
- **Transparency for the child:** each agent shows a visible, age-appropriate notice: "This device tells your parents how many minutes you use each app. It does not see what you type or watch." It also shows a persistent indicator where the OS has one (on Android, a foreground notification).
- **Access:**
  - Parents of that family only.
  - Children cannot read raw usage in v1 (D4).
  - No staff access by default. Support access needs a parent-granted, time-limited, audited grant (D8).
- **No third parties:** no ads, analytics, crash-reporting or attribution SDKs in the agents or the backend. Crash logs, if any, stay on the device or go to our own endpoint with no usage data (D9).
- **Security:**
  - Encryption at rest for the database and backups.
  - Tokens stored as hashes.
  - Fixtures use synthetic children only, for example "Test Child A".

## 8. Module ownership (parallel builders)

| Slice | Owns (may write) | Reads only | Must not touch |
|---|---|---|---|
| Contract (backend builder, done first and small) | `screen-time/contract/openapi.yaml`, `screen-time/contract/fixtures/*.json` (synthetic) | this spec | agent dirs |
| Backend | `screen-time/backend/**` | contract | agent dirs, `screen-time/index.html` |
| Android agent | `screen-time/agents/android/**` | contract, fixtures | everything else |
| Windows agent | `screen-time/agents/windows/**` | contract, fixtures | everything else |
| macOS agent | `screen-time/agents/macos/**` | contract, fixtures | everything else |
| Parent usage UI (later) | `screen-time/index.html` or `screen-time/web/**` | contract | backend, agents |

- Only the contract owner changes `openapi.yaml`. Agent builders who need a change ask the orchestrator for it instead of editing the file.
- Each agent includes a `FakeUploader` test double that checks its JSON against `fixtures/`. This lets agents be built and tested before the backend runs.
- Agents implement the same state machine:
  1. pair
  2. collect local daily totals
  3. queue batches
  4. upload with retry
  5. handle `device_revoked`

**What each agent must do:**
- **Android:** `UsageStatsManager` (via `queryEvents`, computing foreground time per package per local day), the `PACKAGE_USAGE_STATS` grant flow, a check for revoked permission, and WorkManager for 15-minute uploads.
- **Windows:** a per-user background process using `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)`, with `GetForegroundWindow` as a fallback. Idle means `GetLastInputInfo` shows more than 120 s idle, and idle time is not counted. Locked sessions are not counted. Store the executable name only.
- **macOS:** `NSWorkspace.didActivateApplicationNotification` and the frontmost app's bundle id. Idle is measured with `CGEventSourceSecondsSinceLastEventType` at more than 120 s. Do not count time while the screen is locked or asleep.

## 9. Assumptions to verify (from model memory, UNVERIFIED)

| # | Assumption | Decisions that depend on it |
|---|---|---|
| A1 | Android `UsageStatsManager` and `PACKAGE_USAGE_STATS` give per-app foreground time. Google Play allows it for parental-control apps, likely after a declaration form. The child can revoke the permission or uninstall the app unless the device is device-owner managed. | Android agent design; the `usage_permission` field and `device` alerts; the trust limit in section 4; D10 |
| A2 | iOS FamilyControls/DeviceActivity tokens are opaque. Per-app usage can only be shown inside the sandboxed report extension and cannot be uploaded. | iOS excluded from v1; the `platform` enum has no `ios` value; the mockup's "iPhone" child gets no usage data |
| A3 | Windows: our own agent using `GetForegroundWindow`/`SetWinEventHook` plus idle detection works without admin rights. Microsoft Family Safety and Google Family Link have no public API. | Windows agent design; no third-party integration endpoints; D6 |
| A4 | macOS: the frontmost app from `NSWorkspace` needs no special permission. | No Accessibility or Screen Recording prompt; minimal data (bundle id only) |
| A5 | COPPA and GDPR-K require verifiable parental consent, data minimisation, a retention limit, and no ads or analytics. | Section 7 as a whole; `consent_required`; the 30-day default; D3, D7, D9 |

## 10. Open decisions (for the owner)

- **D1. Usage to balance.** What should the default `usage_to_balance` be? My recommendation is `propose`. Keep `propose_auto`? What should the auto-approve cap be, and should it be daily or per request?
- **D2. Double counting.** Should manual `spend` requests be netted against tracked usage automatically, or only shown side by side (the current proposal)?
- **D3. Consent method.** Which verifiable parental consent method should be used (for example, a card check or ID check)? It may differ by country.
- **D4. Child view.** Should children see their own tracked usage? If so, totals only, or per app?
- **D5. Parent roles.** Are all parents equal, or does `owner` alone get delete, export and remove-parent?
- **D6. Shared computers.** How should a PC that several children or a parent share be handled? The proposal is one device per OS account, with nothing tracked on accounts that are not paired.
- **D7. Backups.** How long are backups kept (the proposal is 35 days), and where is data hosted (EU or US)?
- **D8. Support access.** Should there be any staff access path at all?
- **D9. Crash reporting.** Should agents have crash reporting? The proposal is none, or our own endpoint only.
- **D10. Exempt apps.** Should there be a parent-managed list of apps that do not count toward subtracts (homework apps, phone calls)? It would add one table and a settings field.
- **D11. Device-owner mode on Android.** Use it for tamper resistance? It is harder to set up and needs a factory reset.
- **D12. Stack.** Which backend language, database and hosting? Agent languages: Kotlin, C#/.NET or Rust for Windows, Swift. The spec is stack-neutral.
