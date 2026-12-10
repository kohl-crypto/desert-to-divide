# core-ref: executable behaviour reference for the Screen Time device agents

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
| `store.js` | `MemoryStore`, `JsonFileStore` (atomic write; `wipe()` deletes everything) | 5, 8 |
| `uploader.js` | Client interface, `NetworkError`, `HttpUploader` (fetch wrapper, untested) | 3 |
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

1. **Never collect while `pending_confirm`**; poll config every 5 min (403 `device_not_confirmed`); collect from the first 200.
2. **Sampler rules**: count only while unlocked, awake and within 120 s of the last input; split intervals at local midnight by the
   rule "zone in effect at that instant" (incl. `next_time_zone_from`); a DST day is 23/25 h. Windows: `SetWinEventHook`;
   macOS: `didActivateApplicationNotification`; Android: translate `queryEvents`. See GAP-1, GAP-2.
3. **Keep daily per-app counters locally for 8 dates** (today and 7 previous); always rebuild batches from them, so catalog,
   never-upload and detail changes just need a rebuild. Never-upload apps are never counted (also erased on a list update).
4. **Classify at build time**: category mode catalog then OS hint then `other` (no label, no `_other`); app mode
   catalogued id with label else `_other` (no label). Windows id: lowercase exe name, no path.
5. **Batches are totals** (floor minutes), whole days, oldest first, at most 8 days, 150 items (149 largest + `_other`), under 512 KB.
   A day is resent only when its item list differs from what the server last accepted.
6. **Schedule**: at most one new batch per `max(upload_interval_sec, 3600)` s and per clock hour. `seq` saved to disk before
   each send. Retries resend the identical batch (same `batch_id`, `Idempotency-Key` equal to it) with full-jitter backoff
   30 s to 1 h; honour `Retry-After` on 429. New `batch_id` and `seq + 1` only after a 2xx or 4xx.
7. **Responses**: adopt `config` from every 200 (incl. replays). Per-day reasons: `out_of_window`, `deleted`: wipe the day;
   `value_out_of_range`, `invalid_key`: wipe and log locally; `config_stale`: keep, rebuild next hour.
   Other 4xx: log and drop the batch (data stays and is rebuilt).
8. **401** (`device_revoked` or `unauthorized`): try a waiting rotated token once, otherwise delete the token and ALL local data, show "Not paired".
9. **Rotation** every 90 days: `rotate-token`, verify the new token, switch; retries return the same token.
10. **Token storage** must be the platform secret store. The reference keeps the token in its JSON file only for testing.
11. Deleted ranges: wipe past days; today restarts (see GAP-4 for why a faithful port needs finer local counters).

## UNVERIFIED

- Nothing here ran on Android, Windows or macOS; no OS API, Keystore/DPAPI/Keychain, WorkManager or foreground service was used.
- `HttpUploader` was never run against a server or a mock; only `FakeUploader` was.
- `FakeUploader` models the device-side endpoints from the fixtures and spec text; it is not the backend and may differ from it
  (for example rate-limit windows are simple sliding windows).
- The three mapping tables are proposals; the Apple category list is from memory; the Android UNDEFINED rate is unknown.
- Time zone behaviour relies on the Node 22 ICU/tz data; a zone change (`next_time_zone`) is only unit-tested in the sampler.
- A restart loses the in-flight interval since the last `tick` (at most about one idle window); counters are otherwise persisted.
- Decisions the spec leaves open are in `GAPS.md` (14 items), each marked CHOSEN where the reference had to pick something.
