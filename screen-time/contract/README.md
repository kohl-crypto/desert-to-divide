# Contract slice (slice 0): usage reporting API

Source of truth: `docs/specs/usage-reporting-api.md` revision 3. Contract version: **0.1.0** (draft, not yet frozen; the orchestrator freezes it after review).

No real child's data may be collected before the legal gate (spec section 11). Everything here is synthetic.

## Files

| File | What |
|---|---|
| `openapi.yaml` | OpenAPI 3.1: 52 operations, three auth schemes (`parentSession`, `childSession`, `deviceToken`), shared error and 429 responses, `Idempotency-Key` parameter. `x-rate-limit` and `x-requires-recent-auth` mark spec limits and the RA rule. `x-spec-gap: README n` points at the ambiguity list below. |
| `fixtures/*.json` | Six flows: pair a device, upload with rejected days, offline replay, approve an auto request, token rotation, consent withdrawal. `fixtures/_fixture.schema.json` is the envelope schema. |
| `validate.mjs` | Lints the OpenAPI and validates each fixture step. |

Not created here: `categories.json` and `never-upload.json` (spec section 8 lists them under this slice, but the catalog research that supplies their contents is not done; the brief did not list them).

## Fixture format

Each step is `{label, operationId, request:{path_params, query, headers, body}, response:{status, headers, body}}`. The validator checks that the operation exists, required headers/params are present, the `Authorization` scheme matches the operation, the request body matches the operation's schema, the response status is declared, and the response body matches that status's schema. It also checks `Idempotency-Key == batch_id` on uploads, `Retry-After` on 429, that any email-like string ends in `example.invalid`, and that nothing looks like a real secret. Tokens are visibly fake (`EXAMPLE-FAKE-...-NOT-REAL`).

## How to validate

Tools live outside the repo (nothing is installed in it):

```sh
export TOOLS_DIR=/tmp/claude-0/s/053915882791/scratchpad/tools   # any throwaway dir
mkdir -p $TOOLS_DIR && cd $TOOLS_DIR && npm init -y && npm i @redocly/cli ajv ajv-formats yaml
cd <repo>/screen-time/contract && REDOCLY_TELEMETRY=off TOOLS_DIR=$TOOLS_DIR node validate.mjs
```

Exit code is 0 only if Redocly lint passes and every fixture step validates. Node 22 was used.

What this does NOT prove: that the spec's business rules hold (balances, totals, ordering); fixtures are shape-checked only. Redocly runs its built-in recommended ruleset.

## CHANGELOG

### v0.1.0 (2026-12-10)
Initial contract from spec revision 3: all endpoints in spec section 3 tables, 3.1 upload (batch, rejected-day reasons, replay header), pairing, device-token rotation, invites, consent, retention/export/delete, catalogs, push tokens, reminders, audit. Six fixtures. Schemas marked `x-spec-gap` are guesses to be confirmed before freeze.

## Ambiguities, contradictions and unimplementable points

The contract chooses a value only where a schema cannot be left empty; each choice is flagged. Please decide these before freezing.

1. **Base URL (spec 3 "Basics" vs tables).** Base is `https://api.<domain>/v1`, but the endpoint tables list paths without `/v1` (e.g. `/families`) and sections 2/3.1 mix both (`/devices/me/config`, `POST /v1/devices/pair`). Contract uses server `/v1` + the table paths. Domain is unchosen (placeholder `api.example.invalid`).
2. **Parent auth and "recent authentication" (spec 3, 4, D13).** Identity provider is open, so the token's claims are unknown. How the server knows "signed in within 5 minutes" (e.g. `auth_time`) is undefined. `PATCH /children/{id}` needs RA only when `usage_detail=app` (3.4), so RA is conditional inside one operation. Error when RA is missing is assumed `401 reauth_required`.
3. **Success status codes.** Only `201` (pair), `202` (export), `200` (upload, approve) are stated. All other success codes (201 vs 200 vs 204) are my choice.
4. **Rate-limit subjects (spec 5).** "Child requests 30 per hour" (per child? per session?), "Parent reads 120 per minute" (per parent? per family?), "Exports 3 per day per child", "Issuing codes and invites 10 per hour per parent" (is that one shared bucket with child sessions?). Only `Retry-After` is defined; no `X-RateLimit-*`. Pending (unconfirmed) devices have no config limit stated.
5. **Code format (spec 2).** "8 characters ... shown as `K7QM-3XRP`": is the dash part of the stored/accepted value, and case-sensitivity? Response body of issuing a pairing code or invite is not given (contract: `{code, expires_at}`).
6. **Pairing failures vs throttling (spec 2 step 3, 5).** "Every failure returns the same response, `400 pairing_failed`" conflicts with throttling returning `429 rate_limited`; a 429 tells an attacker the guess volume is high but reveals nothing about a code. Contract allows both.
7. **Idempotency (spec 3.1, 3.3, 5).** Key format is unspecified (UUID? max length?). Missing key on required operations, or `Idempotency-Key != batch_id`, has no named error (assumed `400 bad_request`). `batch_id` format is only shown as a UUID-looking example.
8. **Token rotation (spec 2).** Response body is not specified (contract: `{device_token}`). Returning "the same new token" on retry requires the server to hold the pending token recoverably (`pending_token_enc`), yet "the server stores only its SHA-256 hash". Not a contradiction if encrypted pending tokens are accepted; confirm. Whether rotation needs an `Idempotency-Key` is not stated.
9. **401 codes (spec 5).** When is `unauthorized` used versus `device_revoked`? A deleted unconfirmed device gets `unauthorized`; the agent treats both identically. Child-token failures (expired, ended session) have no stated code or lifetime.
10. **`request_changed` body (spec 3.3).** "with the current request in the body" but the error envelope has no such field. Contract adds optional `error.current`.
11. **Brief vs spec: `expected_minutes`.** The brief asks for an approve fixture "with expected_minutes". The spec defines `expected_version` only (3.3). Fixture `04` uses `expected_version`. Confirm no `expected_minutes` guard is intended (it would protect against changed minutes explicitly).
12. **`deleted` rejection (spec 3.1 table).** "earlier than the date of `deleted_at`" is ambiguous: compare days in which time zone, and what about a day containing `deleted_at` itself (agent resets counters at that instant, so a same-day upload should be accepted)?
13. **Time-zone transition limit (spec 3.1, 3.6).** "`1500 + offset increase`" has no units or formula. Also 1500 minutes per day exceeds 1440 even on a normal day; the intent of the headroom is unstated.
14. **Usage keys (spec 1, 3.1).** The schema cannot enforce category vs app keys (depends on child mode). Undefined: unknown category key in category mode (reject whole body `422`, reject day, or coerce to `other`?); `_other` allowed in category mode?; `label` present in category mode; the response to a never-upload key (spec says the server "drops" it, silently?). Key rule "printable, no path separators" is encoded as no `/`, `\`, control characters.
15. **Sequence rules (spec 3.1, 5).** Undefined: a new `batch_id` with `seq` lower than `last_seq`; gaps in `seq`; duplicate days within a batch; more than 8 days in one batch (413 vs 422 vs per-day rejection); a batch with zero days.
16. **Replay edge cases (spec 3.1).** Upload batches are kept 8 days; behaviour of a replay after that, and whether replay detection runs before or after the config-staleness check, is undefined. A batch carrying a version NEWER than the server's is not addressed.
17. **Upload from non-active devices.** A pending device presumably gets `403 device_not_confirmed` on upload and a revoked one `401 device_revoked`; only config is specified.
18. **Interval vs limit (spec 3 config, 5).** `upload_interval_sec: 3600` is a server value while the agent builds "at most one batch per clock hour". Which wins if the server changes the interval?
19. **`deleted_ranges` lifetime (spec 1, 3.1).** `usage_deletion` is kept 9 days but agents may be offline longer. Which ranges does config list, and what happens to an agent that missed one?
20. **Parent usage read (spec 3.2).** Only `group=key` has an example; shapes for `group=device` and `group=day` are undefined. `from`/`to` defaults, and the error for a range over 92 days, are unspecified (assumed `400 bad_request`).
21. **Zone (spec 3 table).** `ok`/`low`/`high` computation from `balance_min` against `low_min`/`high_min` (strict or inclusive) is not defined.
22. **No pagination.** Lists with unbounded growth (family requests, audit events kept 1 year, child sessions, requests) define no limit/cursor. The audit log cannot be served without one. Contract adds none.
23. **`usage_to_balance` change (spec 6).** "A change applies from `today_local` onward": how existing pending auto requests are handled on switching to `off` is undefined.
24. **Settings validation.** Allowed range of `earn_ratio` and `auto_approve_daily_cap_min` (nullable?) is not given.
25. **Export (spec 3.5).** File format and contents, status values, the `202` body, and the download media type are unspecified. Download requires an `Authorization` header, so no signed URL. Contract uses `application/octet-stream` and statuses `pending/ready/failed/expired`.
26. **Audit (spec 3.5).** Query parameters, `actor` format, `target_ids` shape and action names are unspecified. "Every usage read is audited" and "all parents can read the log" means audit reads of audit are possible; unstated.
27. **Who may consent (spec 3 tables, D5, L6).** `POST /families/me/consent` is owner-only but `DELETE /children/{id}/consent/per-app` is any parent. Per-app consent is per child; who grants it (owner only?) is not said. Lawyer item L6 is open.
28. **Consent body (spec 3 table).** Grant takes `scope`, `method`, `policy_version`, but a `per_app_detail` consent is per child (data model has `child_id`), so a child id is needed. Contract adds optional `child_id`. `method` values besides `stub_dev` are open (D3).
29. **Withdraw by id (spec 3 table).** `DELETE /families/me/consent/{id}` is documented only for base consent; the effect of passing a `per_app_detail` consent id is undefined.
30. **Missing conflict codes (spec 5).** `409` is defined only for `idempotency_conflict`, `request_changed`, `insufficient_balance`. No code for: creating a family when already in one, accepting an invite when already in a family, removing the last owner, pairing beyond a device limit, or setting `usage_detail=app` without consent beyond `consent_required`.
31. **Time zone in config (spec 2, 3.6).** The config example omits `next_time_zone_from`, but agents need it to know when to switch. Contract adds it (nullable). A second `PATCH time_zone` while one is pending is undefined.
32. **Child creation (spec 3 table, 1).** Required fields, defaults for `low_min`/`high_min`/`balance_min`/`usage_detail`, and who sets `age_band_set_at` are undefined. Contract requires `display_name`, `age_band`, `time_zone`.
33. **Catalogs (spec 1, 8).** Response shapes of `GET /catalog/categories` and `/never-upload` are undefined (contract shape is a guess). Contents depend on catalog research that is not done, so `categories.json` and `never-upload.json` do not exist; spec 8 says this slice should own them while another says research supplies them.
34. **ID formats (spec 1).** Only `dev_`, `chd_`, `req_`, `cs_`, `dvt_`, `cst_` appear. Prefixes for family, parent, consent, reminder, push token, adjustment, export, audit event are unspecified (fixtures use invented ones). The spec says `session_id` is `cs_...` while the data model calls the table `child_session`.
35. **Child token (spec 2, 4).** Token length, lifetime, refresh, and the error for an ended session are undefined. Pattern is `cst_[A-Za-z0-9_-]+`.
36. **Child self views (spec 3.2, 3.3).** Fields of `GET /children/me` are undefined (contract: id, display_name, avatar_emoji, balance_min). How an auto request is represented in the child's list ("Tracked today on all your devices: 69m") is undefined: a text field, a different type, or omitted? `usage-summary` shape is a guess.
37. **Spend request body (spec 3.3).** Only the earn body is shown. Contract assumes `{type:"spend", minutes}`; note length limit is a guess (200).
38. **Decision responses.** `deny` response body is not shown (contract: `{id,status,balance_min?}`). Whether a parent can approve a `late` auto request with a changed `version` is not shown; approval of an auto request requires current `version`.
39. **Earn rounding (spec 3.3).** `round(exercise_min x earn_ratio)`: rounding mode unspecified, and a result of 0 conflicts with `request.minutes > 0` (error code undefined).
40. **Pending parent (spec 4).** A `pending_confirm` parent gets `403 forbidden` except `GET /families/me/parents`, yet must call `POST /invites/accept` (before they are a parent) and needs a way to see they were confirmed.
41. **Removing parents (spec 3 table).** "O, or the parent themself": can the owner remove themself (orphaned family)? Ownership transfer is not specified.
42. **Reminders (spec 1).** `days?` (0 to 6) is plural but the type is unclear (array vs one value) and the weekday numbering (0 = Sunday or Monday) is undefined. Contract uses an array. Field combinations for `every` mode (`time` allowed?) are undefined.
43. **Deleting usage (spec 3.5).** Response code and range limits undefined. "Revoking a device with `delete_usage=true` does the same for that device's usage" is **not implementable as written**: `usage_deletion` has only `child_id, from_day, to_day`, so it cannot express a per-device deletion, and `config_version` is per child, not per device.
44. **Push tokens (spec 1, 3).** Token max length undefined; status for a re-registration is not stated (contract: `200` repeat, `201` new). `apns` is allowed although iOS is out of scope (parent app only?).
45. **Request retention (spec 3.5, D15).** Allowed range of `request_retention_days` undefined. Pending child requests never appear in the retention job; do they expire?
46. **Finalisation (spec 3.6, 6).** Nothing says what triggers auto-approval at finalisation (a scheduled job? on next upload?) or how `late` is set relative to the 7-day backfill window.
47. **Push payload (spec 6).** "Generic text plus an id": which id (request id would reveal activity type)? Delivery is out of scope for v1; only registration is in the contract.
48. **Device `usage_permission` (spec 1, 3.1).** Only `granted`/`revoked`/`unknown` exist; which transitions notify parents (only to `revoked`) and what a pending device reports before confirmation is unstated.
