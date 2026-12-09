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
