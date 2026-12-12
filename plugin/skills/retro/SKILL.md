---
name: retro
description: Find the gaps, conflicts, ambiguities, open questions and action items in an agent-flow epic, a list of tickets or the whole board, each with evidence, and propose a tracker operation to resolve each one; apply only what the owner picks. Use for "retro this epic", "what's missing or contradictory in these tickets", "check the epic against its spec", "/task:retro". Only in projects with an `.agent-flow/` folder.
capability: "ticket and epic retro: read-only findings with evidence, proposed tracker operations, one question, gated apply"
side_effect_level: local_write
approval_required: true
requires_tools: "agent-flow CLI"
output_schema: "A table id → kind → finding → evidence → proposed operation, one question, then the applied operations and the re-run checks."
risk_class: medium
---

# task:retro — gaps, conflicts and ambiguities in tickets and epics

Read the tracker, list what is missing, contradictory or unclear, propose a fix for each item, and ask once.
Everything before the question is read-only.

## 1. Scope (read-only)

- **An epic:** `agent-flow tree <epic> --json`, then `agent-flow show <id> --json` for each child. If the epic has
  a spec ref, read that spec and its tasks file.
- **A list of ids:** `agent-flow show <id> --json` for each.
- **The board:** `agent-flow board --json`, `agent-flow stats --json` and `agent-flow list --json`.
- **History:** `agent-flow log --limit 200` for claims, rejects, releases and handoff notes.
- **Another PC:** when a peer's snapshot is available (an exported `tickets.jsonl`, or the file on the peer's
  branch), read it as data for the claim comparison below.

## 2. Find, each with evidence

Every finding cites a ticket id, an AC id, a spec line or a log event. No evidence, no finding.

| Kind | What counts |
|---|---|
| Gap | A spec AC no ticket covers; an AC that can't be checked; a done ticket without AC evidence; a spec section with no ticket |
| Conflict | Overlapping or duplicate tickets; ACs that contradict each other or the spec; a dependency cycle or wrong order; the same ticket claimed on two PCs (local snapshot against the peer's) |
| Ambiguity | A vague AC; an unclear owner; a ticket whose scope names no files |
| Open question | A `needs-human` or blocked ticket whose unblock condition nobody has answered |
| Action item | A stale lease; a review waiting on a reviewer; a follow-up named in a handoff note and never filed |

## 3. Propose a resolution

Each finding gets one tracker operation and the check that shows it worked. These are proposals for the table;
nothing runs until step 5:

| Finding | Operation |
|---|---|
| Missing or uncheckable AC | `ac add <id> "<criterion>"` |
| Unclear title, body, scope or priority | `edit <id> --body-file … --scope …` |
| Wrong order or a cycle | `dep add <id> <depends-on>` or `dep rm …` |
| Uncovered spec AC or unfiled follow-up | `create "<title>" --discovered-from <id> --ac …` |
| Context the next agent needs | `comment <id> "<text>"` |
| Unanswered question | `block <id> --reason … --until "<unblock condition>"` |
| Duplicate ticket | `cancel <id>`, only if the owner picks it, because a cancelled ticket can't be reopened |

For a conflict, say which side wins and why (the spec over a ticket, a test over a claim, the later owner decision
over an earlier one), or "owner decides" with the options. For an ambiguity, give the recommended reading and the
question that settles it.

## 4. Ask once

Show one table: id, kind, finding, evidence, proposed operation. Then ask **one** question: which rows to apply,
with a recommended set and a "none" option. Without an answer, stop here; the table is the result.

## 5. Apply the picked rows

- Run only the picked operations, each with `--actor <harness>:<session>`.
- Never `approve`, `reject` or `claim`, and never review a ticket you worked on.
- `cancel` runs only for ids the owner named.
- Then re-run the step 1 reads for the touched tickets and confirm each finding is resolved.

## 6. Report

```markdown
| id | Kind | Finding | Operation | Result |
|---|---|---|---|---|
| R1 | gap | spec AC-4 has no ticket | create … (scf-ab123) | tree shows it under the epic |
```

List the rows that were not picked as "proposed, not applied".
