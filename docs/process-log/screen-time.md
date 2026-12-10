# Screen Time project: process log

Newest entry at the bottom. Never rewrite old entries; add a correction entry instead.
Dremur: project "Screen Time" in the Kohllaun workspace (shared with Gina).

## 2026-12-07: Request and mockup
- **Request:** kids' screen-time app. Children log exercise to earn minutes and log use to subtract; parents approve every change; parent push notifications with on/off; reminders on a custom schedule; low/high balance warnings; links to Google Family Link, Microsoft Family Safety, Apple and Android.
- **Done (orchestrator, no subagents yet):** built `screen-time/index.html`, a single-file clickable mockup with fake data. Ran it headless: no console errors, approving a request moved a balance 45 -> 75.
- **Finding:** Family Link and Microsoft Family Safety have no public REST API; Apple Screen Time needs a native iOS app with the FamilyControls entitlement; real push needs FCM and APNs.
- **Blocked:** push to GitHub returned 403 (Claude GitHub App not installed on the repo). Creating a Dremur task was first denied by the permission check.

## 2026-12-07: Dremur set up
- Created project **Screen Time** in the Kohllaun workspace (readable by Lance and Gina).
- Created tasks: "Build clickable mockup of the screen-time app" and "REST APIs to auto-track app usage time on computers and phones".
- A first attempt to create a task with a "started" status failed (that status does not exist in this workspace); retried with the default.

## 2026-12-09: GitHub fixed, mockup closed
- Claude GitHub App installed on `kohl-crypto/desert-to-divide`; push to `claude/screen-time-management-app-htab3v` succeeded.
- Mockup task updated and marked Done in Dremur.

## 2026-12-09: Agent team scaffolded
- Added `.claude/skills/orchestrate/SKILL.md` (orchestrator playbook, run by the main session) and subagents in `.claude/agents/`: researcher, architect, builder, reviewer, scribe, process-monitor.
- Design note: the orchestrator is a skill, not a subagent, because subagents cannot spawn subagents.
- Not yet done: the monitor has no schedule, and nothing yet connects its output to the daily brief (see `suggestions.md`).

## 2026-12-09: First real test: usage-reporting API spec
- **Chunk:** feasibility of auto-tracking app usage per platform, then a draft spec for the usage-reporting API.
- **Research (researcher):** ran with 0 tool uses and answered from memory; its report said so. The researcher definition was then changed to require real searches and to label unverified claims UNVERIFIED.
- **Orchestrator re-check (web search, 3 claims):**
  1. iOS per-app usage cannot leave the report extension. Confirmed only by Apple engineer answers on developer forums, not by official docs.
  2. Microsoft Family Safety has no public API. Only old forum posts found.
  3. Google Play's rule for the usage-access permission could NOT be confirmed. Only the general permissions-declaration process was found.
- **Draft (architect):** `docs/specs/usage-reporting-api.md` (draft).
- **Review (reviewer and privacy-reviewer, in parallel):** both said fix first. Privacy also needs legal input on consent, hosting region and teen rights. Findings in `docs/specs/review-2026-12-09-usage-reporting-api.md`: 13 design items, 10 privacy items, 9 owner questions.
- **Evidence:** the three re-checked claims above; the review file; token and duration figures in `docs/process-log/metrics.csv` (rows dated 2026-12-09, chunk `usage-api-spec`).
- **Rework:** researcher output redone (unsourced); architect spec under revision after the reviews.
- **Open items:**
  - Architect revises the spec to address the 13 design items and 10 privacy items.
  - Legal input needed for consent, hosting region and teen rights.
  - The 9 owner questions are open. They are recorded as a Dremur note on the project "Screen Time".
  - Google Play usage-access rule still unverified.
  - Scope line recorded in Dremur for the REST API task: iOS cannot report per-app usage; v1 = Android, Windows, macOS. Stated by the orchestrator; not yet a decision by the owner.
- **Not committed or pushed** at time of writing; the orchestrator will commit.

## 2026-12-09: Spec revisions 2 and 3, round-2 reviews, first monitor run
- **Revision 2** (architect): fixed R1-R13 and most privacy items; proposed defaults added for owner-dependent items. Spec grew from about 4 to 8 pages.
- **Round 2** (reviewer + privacy-reviewer): both "fix first". Mostly new gaps introduced by revision 2 (contradicting throttles, deleted usage reappearing, incomplete agent error handling, section 7 still over-promising). Findings: `docs/specs/review-2026-12-09-round2-usage-reporting-api.md`.
- **Revision 3** (architect): fixed N1-N6, missing endpoints/fields and Q1-Q5; lawyer list added as section 11; about 10 pages. **Not re-reviewed.**
- **Process monitor, first run:** 3 suggestions in `suggestions.md` (cap review rounds and make revisions self-checking; orchestrator logs cost rows itself; Dremur tracker drift). Tracker drift and the 4 missing metrics rows were fixed by the orchestrator. The two playbook changes wait for the owner's approval.
- **Cost so far:** about 0.6M tokens across 11 agent runs (see `metrics.csv`).
- **Open:** owner answers to 9 questions; stack and identity provider; lawyer review before any real child's data; app catalog and helpline research; CI.

## 2026-12-10: Monitor changes approved, daily run, build starts
- Owner approved both monitor suggestions; applied to the playbook, architect and scribe (and synced to `templates/agent-team/`).
- Added 11 automatic triggers to `process-monitor.md`.
- Created the daily scheduled task for the monitor (21:17 America/Denver). Limitation: connectors cannot be attached to scheduled tasks here, so its sessions have no Dremur tools; it records in git and skips Dremur-dependent triggers. Owner will revisit when Dremur sync is available.
- Owner said to start building. Wave 1 started: contract slice (`screen-time/contract/`) by a builder. Later waves (agents, backend) depend on the frozen contract; backend still needs a stack and identity provider decision.

## 2026-12-10: Contract slice built; spec gaps found by building
- **Builder** wrote `screen-time/contract/` (OpenAPI 3.1, 52 operations; 6 fixture flows, 35 steps, all synthetic; validator). Redocly lint and fixture validation green; the validator catches a deliberately broken fixture but checks shapes only, not business rules.
- **Finding:** building exposed 48 ambiguities that two review rounds missed (no pagination for the audit log, undefined success codes and rotate-token body, `delete_usage` on revoke cannot be implemented as written, "every pairing failure is 400" vs 429 throttling, brief said `expected_minutes` while the spec has `expected_version`). Lesson: a contract builder is a cheap, strong spec reviewer.
- **Not done:** `categories.json` and `never-upload.json` (need research); contract is NOT frozen.
- **In progress:** architect resolving the 48 items as spec patch 3.1; researcher checking on-device app categorisation to avoid a large central catalog.
- **Cost:** builder 155,838 tokens, 352 s.

## 2026-12-10: Round 3 reviews (final allowed round) and decisions
- **Contract v0.2.0** committed (54 operations, 8 fixture flows, validator green). Placeholder `categories.json` / `never-upload.json` added with no curated content.
- **Round 3, design review:** fix first. 17 operations spot-checked against the spec, all match. 8 small mismatches (idempotent-replay header on child requests, narrower child-facing type, `pairing_failed` for malformed codes, 0-minute auto requests, `deleted_ranges` for delete-all, 31-day summary error code, README version, missing fixtures). One blocker: the category key set (README item 50).
- **Round 3, privacy review:** ok to build collectors against the stub consent with fake data only. F1: revoking a device with usage deletion must also emit `usage.delete` in the audit log. F2: pairing error ordering and constant-time lookup. F3: the research doc contradicts itself on unclassified apps. Fixtures are clean (no real-looking data).
- **Orchestrator decisions (proposed defaults pending owner):** D28 keep the spec's nine category keys; D29 for unclassified apps drop the identity, not the time (category mode: `other`; app mode: `_other`; never-upload apps dropped entirely).
- **Review cap reached (3 rounds).** No fourth review round; remaining fixes are mechanical: architect patch 3.2, then builder contract v0.2.1, validated by the script. Then freeze and start the Android, Windows and macOS collectors.

## 2026-12-10: Contract v0.2.1 frozen for collector work; build plan changed
- **Patch 3.2** (architect) applied the round-3 fixes (F1 audit event on device revoke with usage deletion, pairing error ordering, six small contract mismatches, D28/D29 proposed defaults). **Contract v0.2.1** (builder): 54 operations, 10 fixture flows (74 steps), validator green. Frozen at commit `ce02f69`. Open owner items remain (9 original + D28/D29 + F2a invite-order).
- **Toolchain check:** this container has no .NET, Swift or Android SDK (node, python, java, gradle without SDK, cargo are present). Native collectors cannot be compiled or tested here.
- **Plan change:** build a portable **reference implementation** of the agent logic first (`screen-time/agents/core-ref/`, Node), tested here against the contract fixtures through a FakeUploader. Native Android/Windows/macOS ports follow, using its tests as the behaviour reference. Native code will be labelled uncompiled until built on real toolchains. Section 8 of the spec needs a one-line update for the new slice.

## 2026-12-10: core-ref reference agent built and reviewed
- **Builder:** `screen-time/agents/core-ref/` (Node, no dependencies): sampler, classifier, batcher, store, uploader + FakeUploader, agent state machine, mapping proposals, README with a "what a native port must replicate" list, 14 spec gaps in `GAPS.md`. `node --test`: 72 tests, 69 pass, 0 fail, 3 skipped (verified by the orchestrator).
- **Privacy review:** ok for fake-data dev only. Fix first: app list never pruned; first batch after a config change built on stale config; never-upload apps counted until the first list fetch; no dev-build guard; plaintext store; labels not restricted to the catalog. No forbidden data is sent or logged; nothing is collected before parent confirmation (proved from code).
- **Design review:** fix first. A rotation can discard a pending batch (breaks "only after a 2xx or 4xx"); clock-backwards and malformed Retry-After stalls; blanket `catch`. Six one-line mutations left all tests passing (never-upload drop, list-update discard, 8-day purge, old-token fallback), so the tests do not protect the most important rules.
- **Decisions taken as proposed defaults (pending owner):** poll config before each build; labels come only from the catalog.
- **Owner decision needed:** Android has no idle or lock rule (GAP-2), so the Kotlin port cannot follow the spec yet.
- **Next:** fix pass on core-ref (builder), then native ports.

## 2026-12-10: core-ref v0.1.1 fix pass verified
- Builder applied all privacy (P1-P6) and design (D1-D5) fixes: apps pruned with days; config read before each build; fail closed until a non-empty never-upload list is fetched; production is the default env, dev needs an acknowledgement flag and only localhost or `*.example.invalid`; JSON file mode 0600 and no token (a `tokenStore` seam); labels only from the catalog; rotation no longer discards a pending batch; clock-backwards and malformed Retry-After guarded. README port list rewritten (13 items).
- **Orchestrator verification:** `node --test` 84 tests, 81 pass, 0 fail, 3 skipped. Re-ran one mutation myself (never-upload filter disabled on a scratch copy): 3 tests now fail, where before the fix none did.
- **New gaps (17 total):** no production consent method (GAP-15); an empty never-upload list blocks collection (GAP-16); the narrow batch-discard exception needs owner sign-off (GAP-17); the frozen catalog has no label field, so app-mode items carry no label until the owner extends it.
- **Blocked on owner:** Android idle/lock rule (GAP-2), consent method, never-upload list contents.
