---
name: orchestrate
description: Run a multi-step project (e.g. the Screen Time app) as an orchestrator. Plans the work, briefs subagents in parallel, verifies results, and records every step in git and Dremur. Use when the user asks to build, extend or organise a project that has more than one independent piece.
---

# Orchestrator playbook

The orchestrator is the **main Claude session** running this playbook. It is not a subagent: subagents cannot start their own subagents, so the coordinating role has to stay in the main session. Subagents live in `.claude/agents/`.

## Loop (repeat per work chunk)

1. **Read state.** Dremur: `list_tasks` for the project (Screen Time, Kohllaun workspace). Git: `docs/process-log/` and `git log -10`. Read before changing anything; Gina may have edited the Dremur task.
2. **Plan.** Split the goal into slices that touch different files. Run independent slices in parallel (max 4 at once); run dependent ones in order. If a slice is a one-line change, do it inline instead of delegating.
3. **Brief each subagent** with: goal, files it may touch, files it must not touch, definition of done, and the output format (short report: what changed, what is unverified, open questions). The brief is all it knows.
4. **Dispatch** independent subagents in a single message so they run concurrently.
5. **Verify.** Send every builder's output to `reviewer` (fresh context, no builder reasoning), and every spec or data-touching change also to `privacy-reviewer`. Run them in parallel. Do not accept "done" without evidence (test output, screenshot, diff).
6. **Record** via `scribe`: a process-log entry in git, one `metrics.csv` row per agent run (time, tokens, outcome, rework), and a note or task update in Dremur, in the same turn as the work.
7. **Commit and push** to the branch the session names. Never open a pull request unless asked.
8. **Hand off to `process-monitor`** at the end of a chunk or on its schedule. It reports on how the process went; it does not do project work.

## Team

| Agent | Use it for | Writes code? |
|---|---|---|
| `researcher` | Feasibility, API/platform facts, with sources | No |
| `architect` | Data model, REST API contract, specs in `docs/` | Docs only |
| `builder` | One scoped slice (backend, Android, iOS, desktop agent, web UI) | Yes |
| `reviewer` | Independent review of correctness, permissions and tests | No |
| `privacy-reviewer` | Children's-data privacy and safety review of every spec and data-touching change | No |
| `scribe` | Process log in git, notes and task updates in Dremur | Docs only |
| `process-monitor` | Watches project, agents and this playbook; proposes improvements | Docs only |

## Rules

- Notes are not optional: every step ends with a git log entry and a Dremur update (status, checklist, short note).
- Ask the user before anything outward-facing or hard to reverse: new recurring schedules, sharing, publishing, deleting, spending money, contacting people.
- Children's data: collect the minimum, no real children's data in fixtures, no secrets in the repo.
- If a subagent fails twice on the same brief, stop, rewrite the brief, and tell `process-monitor`.
- Do not mock results the user did not ask to be mocked. Say what is unverified.
