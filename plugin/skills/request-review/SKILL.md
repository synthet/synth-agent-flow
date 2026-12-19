---
name: request-review
description: Get your submitted agent-flow ticket approved by an independent reviewer subagent, because you cannot approve a ticket you worked on. Use right after `submit`, when approve fails with "self-approval is disabled" or "cannot be its reviewer", or when the user says "get it reviewed", "review and merge", "approve it". Only in projects with an `.agent-flow/` folder.
argument-hint: "[ticket-id]"
capability: "request an independent subagent review of a ticket in review"
side_effect_level: local_write
approval_required: false
requires_tools: "agent-flow CLI or MCP (flow_review_brief), a subagent tool (Claude Code: Agent with task:reviewer)"
output_schema: "Reviewer id, verdict per criterion, and the ticket's new state (done, or back in progress with fixes)."
risk_class: medium
---

# task:request-review — an independent reviewer approves

You wrote the change, so the tracker will not take your approval. It approves an agent only when that agent:
- never claimed, started or submitted the ticket, and
- recorded its **own** `Verified` verdict on every acceptance criterion.

A fresh subagent with its own reviewer identity meets both. Your evidence is something it checks, not something it inherits.

1. **Make sure the ticket is in review.** If not, finish it with `task:complete` first.
2. **Get a brief.** It records `review.requested` and returns a fresh reviewer id plus a complete review prompt:
   - CLI: `agent-flow review <id> --brief --json` (fields `reviewer`, `prompt`, `commands`)
   - MCP: `flow_review_brief` with `{ id }`
3. **Hand the prompt to a fresh subagent.** Don't review it yourself under the new name.
   - **Claude Code:** call the Agent tool with `subagent_type: "task:reviewer"` and the brief's `prompt` as the prompt.
     The subagent passes `--actor <reviewer>` (or MCP `actor`) on every tracker call.
   - **Leave out steps that can wait for a permission prompt**, such as SSH, deletes or installs. The user may never see a
     subagent's prompt, and the review then stops without an error. Name the claims the reviewer can't check, so it says so.
   - **Check that it makes progress.** A long test run is progress. If it writes nothing for about 5 minutes and runs no
     command, stop it, get a new brief (it has a fresh reviewer id) and start a new reviewer.
   - **Other harnesses:** give the same prompt to the harness's own subagent or a separate session.
   - **No subagent available:** run `agent-flow review <id> --swarm` for a multi-harness vote (it approves only on a real majority, when `swarm.autoApproveOnMajority` is on), or, when the user says they approve it, call `flow_human_action {id, action: "approve", reason}`, which asks them in a dialog.
4. **Act on the result.**
   - **Approved:** the ticket is `done`. Read the whole report before anything else: an approval can carry comments. Fix each one or file it with `--discovered-from <id>`.
     If the user asked you to merge, the PR can be merged after that. Merging stays a separate step, so never let a script merge on the approval status alone.
   - **Rejected:** the ticket is back `in_progress` with numbered fixes in a review comment. Fix them, then `task:complete` and this skill again.
     After `maxAttempts` rejections the ticket escalates to `needs-human`. Ask the user in-session to answer it: `flow_human_action {id, action: "unblock", reason}` shows them the escalation in a dialog. Don't send them to a terminal.
   - **Rejected again on the same criterion, each time for a new edge case** (a new adversarial path, not a regression):
     the guarantee has no stated scope, so no fix can satisfy it. Before resubmitting:
     - write the threat model into the artifact's docs: what the guarantee covers, and what is out of scope;
     - give the next reviewer explicit rejection grounds in the brief: the criterion fails through the real interface, or a
       documented rule breaks, shown by an attached repro, or an earlier reviewer probe is accepted again;
     - route every other new edge case to `agent-flow create "<title>" --discovered-from <id>`, not a rejection.
     Why: an unbounded guarantee ends in `needs-human` after `maxAttempts` rejections, while the real interface may
     never have had a hole.
5. **Report** the reviewer id, its verdict table and the ticket state.

Never record verdicts or approve under the reviewer id yourself. The id is for the subagent, and the audit log shows who requested the review.
Don't run `approve` under your own id either, not even to show it fails. If the user only asked you to build or ship something, ask before spawning a reviewer for your own ticket.
