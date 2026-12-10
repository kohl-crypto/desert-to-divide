# Contract slice (slice 0): usage reporting API

Source of truth: `docs/specs/usage-reporting-api.md` revision 3. Contract version: **0.2.0** (spec revision 3.2; draft until the orchestrator freezes it after review).

No real child's data may be collected before the legal gate (spec section 11). Everything here is synthetic.

## Files

| File | What |
|---|---|
| `openapi.yaml` | OpenAPI 3.1: 54 operations, three auth schemes (`parentSession`, `childSession`, `deviceToken`), shared error and 429 responses, `Idempotency-Key` parameter. `x-rate-limit` and `x-requires-recent-auth` mark spec limits and the RA rule. `x-owner-decision` marks a PROPOSED DEFAULT or OWNER DECISION (D-number from spec section 10). |
| `fixtures/*.json` | Ten flows: pair a device, upload with rejected days, offline replay, approve an auto request, token rotation, consent withdrawal, export/audit/device delete, family ownership and limits, delete-all with a `deleted` rejected day, app-mode upload with labels and `_other`. Steps marked `negative_test` deliberately break a request rule. `fixtures/_fixture.schema.json` is the envelope schema. |
| `validate.mjs` | Lints the OpenAPI and validates each fixture step. |

| `categories.json`, `never-upload.json` | Schema-valid PLACEHOLDERS required by spec section 8 (the contract may freeze with the nine categories and no apps, and an empty never-upload list). Contents need curation and are NOT written here. The validator checks them against `CategoriesCatalog` / `NeverUploadCatalog`. |

## Fixture format

Each step is `{label, operationId, request:{path_params, query, headers, body}, response:{status, headers, body}}`. The validator checks that the operation exists, required headers/params are present, the `Authorization` scheme matches the operation, the request body matches the operation's schema, the response status is declared, and the response body matches that status's schema. It also checks `Idempotency-Key == batch_id` on uploads, `Retry-After` on 429, that any email-like string ends in `example.invalid`, and that nothing looks like a real secret. Tokens are visibly fake (`EXAMPLE-FAKE-...-NOT-REAL`).

## How to validate

Tools live outside the repo (nothing is installed in it):

```sh
export TOOLS_DIR=/tmp/claude-0/s/053915882791/scratchpad/tools   # any throwaway dir
mkdir -p $TOOLS_DIR && cd $TOOLS_DIR && npm init -y && npm i @redocly/cli ajv ajv-formats yaml
cd <repo>/screen-time/contract && REDOCLY_TELEMETRY=off TOOLS_DIR=$TOOLS_DIR node validate.mjs
```

Exit code is 0 only if Redocly lint passes and every fixture step validates. Node 22 was used. The script also checks the two catalog placeholder files.

What this does NOT prove: that the spec's business rules hold (balances, totals, ordering); fixtures are shape-checked only. Rules the schema cannot express (listed under "Not expressible" below) are documented in descriptions only. Redocly runs its built-in recommended ruleset.

## CHANGELOG

### v0.2.1 (2026-12-10), spec patch 3.2
Text-only patch on 3.1 (spec sections 12 to 14). No endpoints added.
- **F1** `DELETE /devices/{id}?delete_usage=true` also writes a `usage.delete` audit event (target_ids child_id + device_id) and is announced to all parents (documented). The audit action enum already contained `usage.delete`, and the spec's action table still lists 27 actions, not 28, so the enum is unchanged at 27.
- **F2/M3** The pairing and invite `code` fields are now unconstrained in the schema: any wrong, expired, used or malformed code is `400 pairing_failed` / `400 invite_failed`, never `bad_request`. Invite order is throttle, code, then `409 already_in_family` (code not consumed). The `Code` schema is removed. Fixtures 01 and 08 cover these.
- **M1** `Idempotent-Replay: true` declared on `createMyRequest` and `createAdjustment` (replay returns the stored 201); `validate.mjs` allows it there.
- **M2** `createMyRequest` returns `ChildRequest`, now exactly ten fields including `version`, nullable fields always present.
- **M4** `Request.minutes` minimum is 0 (0 only on withdrawn auto requests); `ChildRequest.minutes` stays at least 1.
- **M5** `deleteChildUsage` with no range records earliest stored day to the later of the latest stored day and `today_local` (documented; fixture 09).
- **M6** `getMyUsageSummary` declares `400 bad_request` for a range over 31 days.
- **S0** Device agents may rotate their own token and `deleteChild` needs owner plus RA (descriptions).
- **D28/D29** `x-owner-decision` on `CategoryKey` (nine fixed keys) and on `UsageItem` / `uploadUsageBatch` (unlisted apps upload as `_other` in app mode; `other` in category mode; `_other` carries no label). Fixture 10.
- New fixtures 09 (`deleted` rejected day, delete-all range) and 10 (app-mode labels and `_other`). 10 fixtures, 74 steps.

### v0.2.0 (2026-12-10), spec revision 3.1
Applies spec section 12 ("Contract changes the builder must make") and section 14.
- **New endpoints:** `GET /parents/me` (`getMyParent`), `POST /families/me/owner` (`transferOwnership`, RA). 54 operations.
- **Success codes** per spec section 3: `204` for all DELETEs including `DELETE /children/{id}/consent/per-app` (was `200` with a child), `201` on invite accept (`{parent_id, family_id, status}`), `201`/`200` push-token, `202` export.
- **Errors:** new codes `idempotency_key_required`, `idempotency_key_mismatch`, `request_too_small`, `session_ended`, `already_in_family`, `last_owner`, `limit_reached`, `export_not_ready`; new field `error.balance_min`; `error.current` is now spec-defined. Throttling (429) is checked before pairing/invite codes.
- **Rotate-token** response is `{device_token, rotated_at}`; pending devices get `403 device_not_confirmed` on upload and rotate; rotate limit 10/day.
- **Config:** `next_time_zone_from` is required (nullable); `upload_interval_sec` minimum 3600.
- **Upload:** `seq >= 1`, `days` 1-8, per-item/day limit 3000 (`day_length(D)`), new rejection reason `invalid_key`, order of checks documented, idempotency keys are UUIDs.
- **Pagination** (`limit` max 200, `cursor`, `{items, next_cursor}`, newest first) on `listFamilyRequests`, `listMyRequests`, `listAuditEvents`, `listChildSessions`.
- **Export:** `application/json` file (`ExportFile`), `export_id`, `Content-Disposition`, `409 export_not_ready`. **Audit:** `from/to/action`, structured `actor` and `target_ids`, closed action enum.
- **Device revoke** `delete_usage=true`: documented as deleting rows and recomputing, with no `usage_deletion` record. **Delete usage:** `from`/`to` both or neither.
- **Approvals:** `expected_version` only; results carry `version`; deny result `{id, status, version}`. Child request list has its own `ChildRequest` schema with no category/app fields. `GET /children/me` gains `low_min`, `high_min`, `zone`.
- **Consent:** `ConsentGrant` requires `child_id` for `per_app_detail` and forbids it for `base`; `method` enum is `[stub_dev]`.
- **Settings:** `earn_ratio` 0.25-10 step 0.25, cap null or 1-1440 and required for `propose_auto`, `request_retention_days` 30-365. **Children:** thresholds default 30/180, max 10080. **Reminders:** `weekly` / `every` variants, `days` array with 0 = Sunday. **IDs:** `prefix_` + 20 chars `[a-z2-7]`; tokens are prefix + 43 chars.
- **Catalogs:** `CategoryKey` closed enum (nine keys); `CategoriesCatalog` and `NeverUploadCatalog` shapes from spec section 8; placeholder files added.
- **Owner-decision markers** (`x-owner-decision`): D1, D3, D4, D5, D13, D14, D15, D16, D20, D21, D22, D23, D24, D25, D26, D27.
- Removed: all `x-spec-gap` markers (replaced by the table below).

### v0.1.0 (2026-12-10)
Initial contract from spec revision 3: all endpoints in spec section 3 tables, upload, pairing, token rotation, invites, consent, retention/export/delete, catalogs, push tokens, reminders, audit. Six fixtures.

## Status of the 48 v0.1.0 ambiguities (spec rev 3.1)

Legend: **Resolved** = decided in the spec text and applied here. **Owner** = implemented as the spec's PROPOSED DEFAULT / OWNER DECISION (marked `x-owner-decision`). **Open** = still undecided. Section numbers are spec sections (section 12 is the master table).

| # | Topic | Status | Spec section / decision |
|---|---|---|---|
| 1 | Base URL and paths | Owner | 3 Basics; D27 (domain, OWNER DECISION) |
| 2 | Parent auth and RA | Resolved (needs IdP support) | 3, 4; D13 must support `auth_time`/`max_age` |
| 3 | Success status codes | Resolved | 3 |
| 4 | Rate-limit subjects | Resolved | 5 |
| 5 | Code format | Resolved | 2 |
| 6 | Pairing failures vs throttling | Resolved | 2, 5 |
| 7 | Idempotency | Resolved | 3, 3.1, 3.3, 5 |
| 8 | Token rotation | Resolved | 2 |
| 9 | 401 codes, child session | Owner | 2, 4, 5; D25 |
| 10 | `request_changed` body | Resolved | 3.3, 5 |
| 11 | `expected_minutes` vs `expected_version` | Resolved | 3.3 (`expected_version` only) |
| 12 | `deleted` rejection | Resolved | 3.1 |
| 13 | Day limit on zone change | Resolved | 3.6 `day_length(D)` |
| 14 | Usage key validation | Resolved | 1, 3.1 |
| 15 | Sequence rules | Resolved | 3.1 |
| 16 | Replay and check order | Resolved | 3.1 |
| 17 | Non-active devices | Resolved | 2, 3.1, 4 |
| 18 | Interval vs limit | Resolved | 5 |
| 19 | `deleted_ranges` lifetime | Resolved | 3.1, 3.5 |
| 20 | Usage read shapes | Resolved | 3.2 |
| 21 | Zone computation | Resolved | 3 |
| 22 | Pagination, family limits | Owner | 3; D21 |
| 23 | `usage_to_balance` switch | Resolved | 6 |
| 24 | Settings ranges | Owner | 1, 3; D22 |
| 25 | Export format | Resolved | 3.5 |
| 26 | Audit shape | Resolved | 3.5 |
| 27 | Who may consent | Owner | 3, 3.4; D5, L6 |
| 28 | Consent body | Resolved | 3.4 |
| 29 | Withdraw by id | Resolved | 3 |
| 30 | Conflict codes | Owner | 2, 3, 5; D23 |
| 31 | Time zone in config | Resolved | 2, 3.6 |
| 32 | Child creation | Owner | 1, 3; D24 |
| 33 | Catalog shapes | Resolved (shapes); contents Open (research/curation) | 3, 8; D14 |
| 34 | ID formats | Resolved | 1 |
| 35 | Child token | Owner | 1, 2, 4; D25 |
| 36 | Child self views | Resolved | 3.2, 3.3 |
| 37 | Spend body | Resolved | 3.3 |
| 38 | Decision responses | Resolved | 3.3 |
| 39 | Earn rounding | Resolved | 3.3 |
| 40 | Pending parent | Resolved | 2, 3, 4 |
| 41 | Removing parents, ownership transfer | Resolved | 3, 4 |
| 42 | Reminders | Resolved | 1, 3 |
| 43 | Deleting usage, device revoke | Resolved | 3.5 |
| 44 | Push tokens | Resolved | 0, 1, 3 |
| 45 | Request retention | Owner | 3.5; D15, D26 |
| 46 | Finalisation | Resolved | 3.6 |
| 47 | Push payload | Resolved | 6 |
| 48 | `usage_permission` | Resolved | 2, 3.1 |

**Count: 39 Resolved, 9 Owner (items 1, 9, 22, 24, 27, 30, 32, 35, 45), 0 Open.** Two of the Resolved items carry a residual: item 2 (the identity provider must support `auth_time`, D13 open) and item 33 (catalog contents not written). Four new open items (49-52) are listed below.

## New ambiguities found in v0.2.0 (49 and 52 open; 50 and 51 resolved as owner defaults in 3.2)

Also open for the owner: spec F2a notes that checking `already_in_family` after the code reveals code validity to an in-family adult; the contract follows the spec order. The brief mentioned 28 audit actions; the spec table lists 27 (`usage.delete` already existed), so the enum stays at 27.

49. **OPEN.** Owner transfer and confirm responses.** `POST /families/me/owner` and `POST /families/me/parents/{id}/confirm` have no response body in the spec (only "200"). The contract returns the `Parent` record. (spec 3 tables)
50. **Research vs spec on category buckets. RESOLVED (owner default D28, spec 1, 10):** the nine keys stay; mapping tables are versioned separately. Original note: `research-app-categorisation.md` recommends about 8 buckets that the platforms already provide (Android `ApplicationInfo.category`: games, audio, video, image, social, news, maps, productivity; macOS `public.app-category.*`; Windows: all `other`) with UNDEFINED mapped to `other`. Spec rev 3.1 keeps nine keys (games, video, social, communication, browser, education, creativity, productivity, other). Android AUDIO, IMAGE, NEWS, MAPS and most macOS values map onto none of the nine, and communication/browser/education/creativity have no platform source. The contract uses the spec's nine as the closed enum. The mapping table is the collectors' blocker (see below).
51. **Fail-closed rule. RESOLVED (owner default D29, spec 1, 3.1):** drop the app's identity, not its time. Original note: The research recommends dropping unclassified apps that are not on a known-safe list. The spec (section 1) sends unlisted apps to `other` and counts them. These conflict; the contract follows the spec.
52. **OPEN.** `day_length(D)` is server-computed** (spec 3.6) and not carried in the API; a schema cannot cap each item by it, so the contract caps items at 3000 and the server enforces the real limit.

## Not expressible in the schema (documented in descriptions)

Category-mode vs app-mode key rules (`invalid_key` is a per-day rejection, not a 422); duplicate days in a batch; `low_min < high_min`; 0 < `day_length(D)` limits; `Idempotency-Key == batch_id` (checked by the validator on fixtures); weekly/every field rules on PATCH; family limits; RA.
