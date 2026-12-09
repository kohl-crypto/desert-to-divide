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
