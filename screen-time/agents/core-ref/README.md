# core-ref (v0.1.1): executable behaviour reference for the Screen Time device agents

Portable Node 22 (ESM, no runtime dependencies) reference of the device-agent logic in
`docs/specs/usage-reporting-api.md` rev 3.2 and the frozen contract `screen-time/contract` v0.2.1. The Kotlin (Android),
C# (Windows) and Swift (macOS) agents should reproduce this behaviour and be checked against the same fixtures.
Fixture data only. Never run it with a real account or a real child's data (spec 3.4, 8; legal gate in spec 11).

## Run

```sh
cd screen-time/agents/core-ref
node --test        # all tests, no install step
```

## Module map (`src/`)

| File | Role | Spec |
|---|---|---|
| `time.js` | Local-day maths with the tz database: `localDate`, `dayLengthMinutes` (1440/1380/1500), `makeZones` (bucketing rule incl. pending zone change) | 3.6 |
| `sampler.js` | Events (`foreground`, `input`, `lock`, `unlock`, `sleep`, `wake`, `tick`) to per-app ms per local day. Idle 120 s, lock/sleep, midnight, DST, collects nothing before `start()` | 8 |
| `classifier.js` | Never-upload drop; category mode: catalog, then OS hint via mapping, else `other`; app mode: catalogued id or `_other` | 1 (D28, D29) |
| `batcher.js` | Running TOTALS per key per day (floor minutes), whole days, 150 items (149 + `_other`), 8 days, 512 KB, oldest first, hourly floor | 3.1, 5 |
| `store.js` | `MemoryStore`, `JsonFileStore` (atomic, mode 0600, no token; `wipe()` deletes everything), `MemoryTokenStore` (test stand-in for the secret store) | 2, 5, 8 |
| `uploader.js` | Client interface, `NetworkError`, `assertBaseUrlAllowed` (dev/production URL guard), `HttpUploader` (fetch wrapper, untested) | 3, 3.4 |
| `fake-uploader.js` | `FakeUploader`: the server behaviours the fixtures show | 2, 3.1, 5 |
| `agent.js` | State machine: pair, pending (collect nothing), config, collect, map/drop, queue, upload, retry/backoff, rotate, 401 wipe | 8 |

`mapping/{android,windows,macos}.json`: category mapping tables. **These are PROPOSALS** (D28): each has a `version`,
a `status` saying proposal, and an `unverified` note. Android maps `ApplicationInfo.category` names (UNDEFINED to other),
macOS maps `public.app-category.*` (value list from memory, not checked), Windows maps nothing (everything `other`).
Nobody has reviewed or approved them, and none was checked on a device.

The host (the native app) calls `agent.tick()` periodically (about once a minute is enough) and forwards OS events to
`agent.foreground/input/lock/unlock/sleep/wake`. The agent creates no timers.

## Tests (`test/`, helpers in `testkit/`)

- `conformance.test.js`: for fixtures 01-10, (A) the fixture's device requests sent to `FakeUploader` must get the fixture's
  response; (B) the Agent is driven so that it makes the fixture's requests (method, path, headers, body compared
  exactly through `FixtureServer`) and must handle the fixture's responses. Also checks the operation table against
  `openapi.yaml`. Fixtures 04, 07, 08 are parent-side only (skipped for the agent).
- `sampler`, `classifier`, `batcher`, `fake-uploader`, `agent` unit and flow tests (idle, lock, midnight, DST 25 h day,
  never-upload, `other`/`_other`, totals not deltas, no day split, size limit, 401 wipe on a real JSON file, backoff,
  Retry-After, rotation, restart replay).

## What a native port must replicate

**Blocker first:** Android has NO idle or lock rule yet (GAP-2, owner decision). A Kotlin port cannot follow item 2 until it is decided.

1. **Consent and environment gate.** Default environment is production. Production refuses `stub_dev` (and the contract has no other method yet, GAP-15). Dev builds need the explicit not-a-real-child acknowledgement, may only talk to localhost or `*.example.invalid`, and never run on a real child's account (F6). Production requires https.
2. **Never collect while `pending_confirm`**; poll config every 5 min (403 `device_not_confirmed`; honour `Retry-After` on 429, a malformed value falls back to the default). Collection starts only after the first 200 AND a fetched, non-empty never-upload list for this platform at the config's version (fail closed, P3). Nothing about a listed app may reach local storage first.
3. **Sampler rules**: count only while unlocked, awake and within 120 s of the last input (the 120 s count, GAP-1); unlock and wake count as input, an app switch does not; split intervals at local midnight by the rule "zone in effect at that instant" (incl. `next_time_zone_from`); a DST day is 23/25 h; persist lock/sleep state across restarts. Windows: `SetWinEventHook`; macOS: `didActivateApplicationNotification`; Android: see the blocker.
4. **Local data**: daily per-app counters for 8 dates (today and 7 previous). Every tick deletes older days, their app metadata and their acknowledgements unsent (P1). Batches are always rebuilt from the counters.
5. **Never-upload**: listed apps are never counted. On an explicit list update (new fetched version): erase local counters of newly listed apps and discard a queued batch built on the old list (the only case besides consent withdrawal, item 8).
6. **Classify at build time**: category mode: catalog, then OS hint via the mapping table, else `other` (no label, no `_other`); app mode: catalogued id else `_other` (no label). Labels come ONLY from the catalog, never from the host or window titles (P6, GAP-7). Windows id: lowercase exe name, no path.
7. **Batches are totals** (floor minutes), whole days, oldest first, at most 8 days, 150 items (149 largest + `_other`), under 512 KB. A day is resent only when its items differ from what the server last accepted; a day whose items all disappeared is resent with `items: []` (GAP-10).
8. **Schedule**: read `GET /devices/me/config` before every build and every send (at most once per 200 s; PROPOSED default, GAP-5) and fail closed on failure. At most one new batch per `max(upload_interval_sec, 3600)` s and per clock hour. If the catalog or never-upload version differs from config, fetch the lists (bundled list as the starting copy, GAP-3); until they match, collect nothing, build nothing, send nothing. `seq` is saved to disk before each send. A queued batch is resent IDENTICALLY (same `batch_id`, `Idempotency-Key` = `batch_id`) with full-jitter backoff 30 s to 1 h on network error or 5xx, until a 2xx or 4xx; config adoption, rotation or a catalog version bump alone never replace it. New `batch_id` and `seq + 1` only after a 2xx/4xx. `429`: wait `Retry-After` (default 60 s). `403 device_not_confirmed`: hold the batch 5 minutes (GAP-11). A queued app-mode batch is also dropped when config drops to category (consent withdrawn).
9. **Responses**: adopt `config` from every 200 (incl. replays). Per-day reasons: `out_of_window`, `deleted`: wipe the day; `value_out_of_range`, `invalid_key`: wipe and log locally; `config_stale`: keep and rebuild next hour. Other 4xx: log and drop the batch (data stays). Remember which `deleted_ranges` were already applied; on first sight wipe past days and the day holding `deleted_at` (GAP-4).
10. **401** (`device_revoked` or `unauthorized`): if a rotated token is waiting try it once, otherwise delete the token and ALL local data, show "Not paired". If the secret store has lost the token, wipe likewise.
11. **Rotation** every 90 days: `rotate-token`, verify the new token with a config read, then switch. If the new token gets a 401, fall back to the old one and retry rotation in one hour (also after a rotate error or 429).
12. **Clock backwards**: if now is before `lastBuildAt`, `tokenIssuedAt` or the last config read, re-anchor them to now (elapsed 0) so a corrected clock does not stall builds or rotation; cap future retry times at one hour.
13. **Storage**: the counters/queue file is owner-only (0600). The token lives only in the platform secret store behind a `TokenStore` (get/set/clear): Android Keystore file, Windows DPAPI/Credential Manager, macOS Keychain.

## UNVERIFIED

- Nothing here ran on Android, Windows or macOS; no OS API, Keystore/DPAPI/Keychain, WorkManager or foreground service was used.
- `HttpUploader` was never run against a server or a mock; only `FakeUploader` was.
- `FakeUploader` models the device-side endpoints from the fixtures and spec text; it is not the backend and may differ from it
  (for example rate-limit windows are simple sliding windows).
- The three mapping tables are proposals; the Apple category list is from memory; the Android UNDEFINED rate is unknown.
- Time zone behaviour relies on the Node 22 ICU/tz data; a zone change (`next_time_zone`) is only unit-tested in the sampler.
- A restart loses the in-flight interval since the last `tick` (at most about one idle window); counters are otherwise persisted.
- Decisions the spec leaves open are in `GAPS.md` (17 items), each marked CHOSEN where the reference had to pick something.
