# Agent team starter

An orchestrator playbook plus seven subagents, a process log and a cost/time log. Built and tested on the Screen Time project; copy it into a new project.

## Install
1. Copy `.claude/` and `docs/` into the new repo root.
2. Rename `docs/process-log/PROJECT.md` to `<project>.md` and fill in the header.
3. Append a pointer to the repo `CLAUDE.md` (see the "Agent team" section in this repo's CLAUDE.md).
4. Create the matching Dremur project and give the scribe its project id in each brief.

## Adapt per project
- `privacy-reviewer.md` is written for a children's-data app. Rewrite its checklist for the new domain (or delete it if no personal data is involved).
- `reviewer.md` step 3 (permissions) names the Screen Time roles; replace with the new project's rules.
- Pick models per agent for cost (`model:` line): cheap for scribe, strongest for architect/reviewers.
- Keep the rules in `orchestrate/SKILL.md`: independent review before accepting work, notes in git and Dremur every step, ask before outward-facing actions.

## Lessons from the first run (2026-12-09)
- Subagents cannot spawn subagents, so the orchestrator is a skill run by the main session.
- A researcher that answers from memory is useless; the definition now requires real searches and UNVERIFIED labels. Spot-check key claims anyway.
- Two reviews in parallel on every spec caught 20+ real flaws before any code existed.
