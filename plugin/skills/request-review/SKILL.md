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
     The subagent passes `--actor <reviewer>` (or MCP `actor`) on every tracker call. Start it in the background where the
     harness can, so you can follow its progress.
   - **Other harnesses:** give the same prompt to the harness's own subagent or a separate session.
   - **No subagent available:** run `agent-flow review <id> --swarm` for a multi-harness vote (it approves only on a real majority, when `swarm.autoApproveOnMajority` is on), or, when the user says they approve it, call `flow_human_action {id, action: "approve", reason}`, which asks them in a dialog.

   **Keep the reviewer away from permission prompts.** The user may never see a subagent's prompt, and the review then
   stops without an error. Keep the generated prompt as it is and add below it:
   - the path of a worktree that already has the branch checked out, so it neither creates nor removes one;
   - not to run SSH, installs or deletes, and to report a refused command instead of working around it;
   - which claims it can't check because of that. If a criterion needs such a check, run it yourself and give the output as
     evidence. The reviewer still decides whether that is enough.

   **Ask about harm, not only for a verdict.** Every criterion can pass while a step is still unsafe. Add to the prompt:
   - for each comment, say whether merging without a fix would do harm;
   - when the change is text an agent will follow (a skill, a prompt, a runbook), read it as that agent and name every step
     that is wrong, ambiguous or unsafe.

   **Check that it makes progress.** A command that waits for a prompt looks like one that runs. Look at when its output
   file last changed and which command it is on. About 5 minutes without output is a stall, unless that command normally
   takes longer, such as a full test run. Then check the ticket first: the reviewer may have decided already. If the
   ticket is still in review, stop that subagent, get a new brief (it has a fresh reviewer id) and start a new one.
4. **Act on the result.**
   - **Approved:** the ticket is `done`. Read the whole report before anything else: an approval can carry comments. File each one with `--discovered-from <id>`, or give the reason to skip it.
     Fix one before the merge only when the change would do harm without it. **The approval covers the reviewed commit only**, so note its full id. A new commit needs a new review, in one of two ways:
     - file the fix as a follow-up ticket (`--discovered-from <id>`), commit it on the same PR, and have that ticket's review cover the whole PR;
     - or reopen the ticket, only after the user agrees. MCP `flow_reopen` needs `confirmed: true` for that. The CLI (`agent-flow reopen <id> --reason "<why>"`) doesn't ask, so ask the user first there too.

     If the user asked you to merge, merge the reviewed commit after that and pin the merge to it: `gh pr merge <n>` with the repository's usual merge method and `--match-head-commit <full id>`. Merging stays a separate step, so never let a script merge on the approval status alone.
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
