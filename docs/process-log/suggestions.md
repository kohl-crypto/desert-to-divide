# Process suggestions

Written by the `process-monitor` agent; newest at the bottom. Each also goes to Dremur as a note on the Screen Time project. Proposals only: nothing here is applied without the owner's approval.

## 2026-12-09: Seed (written by the orchestrator, not the monitor) [SUPERSEDED]
> Superseded by the 2026-12-09 monitor run below. The daily-brief part no longer applies: the monitor definition now says this is a side project and nothing goes into the daily brief. The schedule question stays with the owner.

- **Observation:** the monitor has never run, and nothing yet carries its output into the daily brief.
- **Proposal:** put it on a recurring schedule and confirm how the brief picks up Dremur notes titled `Process suggestions <date>`.
- **Benefit:** suggestions actually reach the owner.
- **Effort:** low.
- **Recommendation:** do it once the owner confirms the schedule.

## 2026-12-09: First monitor run (chunk `usage-api-spec`, during revision 3)
**Self-review:** first run; no earlier monitor suggestions. The orchestrator's seed is superseded (daily brief dropped; schedule still open with the owner).

**Cost so far** (figures from the orchestrator; only 4 of 8 runs are in `metrics.csv`): researcher 12,846; architect 44,980 + 75,400; reviewers round 1 47,711 + 28,851; round 2 40,867 + 39,868; scribe 96,935. About 387k tokens. Spec revisions are about 31%, reviews about 41%, the scribe about 25%.

### 1. Stop review churn: revisions must check themselves, and an owner checkpoint comes after round 3
- **Observation:** round 2 found mostly new contradictions that revision 2 introduced: N1 (two throttle rules disagree, §2 vs §5), N3/N4 (delete and 401 paths), Q1 (the never-upload list is "hidden" in one place but public at `/catalog/never-upload`), Q2 (§7 over-promises again; this repeats round-1 P2), Q3 (new 90-day retention beyond the usage retention). The revision cost 75,400 tokens and 263 s, more than the draft (44,980 / 144 s). The 9 owner questions in the Dremur project note are still unanswered, so each round re-flags the same PROPOSED DEFAULTs (D5, D9, D16).
- **Proposal:** (a) add a revision rule to `architect.md`; (b) add a review cap to the playbook.
```diff
--- a/.claude/agents/architect.md
+++ b/.claude/agents/architect.md
@@
 - List open decisions separately instead of guessing.
+- When revising after a review: for each fix, list the other sections it touches (limits, error codes, retention, §7 promises, agent behaviour) and update them in the same pass. End with a short consistency table: rule -> every section that states it. Report any conflict you could not resolve instead of leaving it.
--- a/.claude/skills/orchestrate/SKILL.md
+++ b/.claude/skills/orchestrate/SKILL.md
@@
 - If a subagent fails twice on the same brief, stop, rewrite the brief, and tell `process-monitor`.
+- At most 3 review rounds per spec. After that, or earlier if open owner questions block the fixes, stop and ask the owner the open questions before any further revision. Round 2+ reviewers get the diff since the last round plus the consistency table, and are told to hunt regressions first.
```
- **Benefit:** fewer rounds (each round plus revision costs roughly 150k tokens) and no more fixes that reopen settled items.
- **Effort:** low (two lines).
- **Recommendation:** apply both before revision 3 goes to review.

### 2. The orchestrator writes `metrics.csv` rows itself; the scribe gets a narrower job
- **Observation:** `metrics.csv` has 4 rows, but 8 runs happened (architect rev 2, both round-2 reviewers and the scribe are missing). `screen-time.md` has no entry for revision 2 or round 2 (the commits 620cdcf and 60e8aaa exist). Token and duration figures are only visible to the orchestrator, not to the subagent. The scribe (haiku) used 96,935 tokens and 12 tool uses for a recording job, about 25% of the chunk.
- **Proposal:** change step 6 of the playbook.
```diff
--- a/.claude/skills/orchestrate/SKILL.md
+++ b/.claude/skills/orchestrate/SKILL.md
@@
-6. **Record** via `scribe`: a process-log entry in git, one `metrics.csv` row per agent run (time, tokens, outcome, rework), and a note or task update in Dremur, in the same turn as the work.
+6. **Record:** the orchestrator appends one `metrics.csv` row per agent run itself, right after the run returns (only it sees the token and time figures), including the scribe's own run. Then, for a large chunk, `scribe` writes the process-log entry and the Dremur update; for a short one (one or two lines), the orchestrator does it inline. Every review round and revision gets its own log entry.
```
- **Benefit:** complete cost data for the next monitor run; the most expensive recording step shrinks or disappears.
- **Effort:** low. Backfill the 4 missing rows now from the figures above.
- **Recommendation:** apply, and backfill before revision 3 is logged.

### 3. Fix tracker drift in Dremur (owner or orchestrator; the monitor changes no status)
- **Observation:** task "Set up orchestrator and subagent team" still has "[ ] Reusable template in templates/agent-team", but commit 8977fda added `templates/agent-team/`. Task "Process-monitor agent: scheduled run and daily-brief suggestions" still names the daily brief in its title, goal and a checklist item, which conflicts with the monitor definition (side project, no daily brief). Its item "First real run" can be ticked after this run.
- **Proposal:** tick the template item; rename the task to "Process-monitor agent: schedule and first runs", drop the daily-brief goal and checklist item, tick "First real run". Leave the schedule items open for the owner.
- **Benefit:** the board matches the repo; nobody builds a brief link that is not wanted.
- **Effort:** a few minutes.
- **Recommendation:** do it in the next scribe or orchestrator update.

## 2026-12-10: Owner decisions on the first monitor run
- Suggestion 1 (revisions self-check, max 3 review rounds per spec): **approved and applied** to `architect.md` and `orchestrate/SKILL.md`.
- Suggestion 2 (orchestrator logs `metrics.csv` rows itself; scribe no longer does): **approved and applied** to `orchestrate/SKILL.md` and `scribe.md`.
- Suggestion 3 (tracker drift): fixed on 2026-12-09.
- Owner also asked for a daily run and for automatic triggers. Added 11 triggers to `process-monitor.md`; a daily scheduled task was created (21:17 America/Denver). Scheduled sessions carry no Dremur connector in this organization, so the daily run writes to git only and skips the Dremur-dependent triggers; Dremur sync is deferred until that feature exists.
