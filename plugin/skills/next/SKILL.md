---
name: next
description: Pick and claim the next agent-flow ticket, then set up its branch or worktree. Use when the user says "next ticket", "pick up work", "what should I do next", or when the loop asks for the next ticket. Only in projects with an `.agent-flow/` folder.
argument-hint: "[ticket-id] [--label agent-ok] [--epic <id>]"
capability: "claim next ready ticket"
side_effect_level: local_write
approval_required: false
requires_tools: "agent-flow MCP (flow_*) or CLI, git"
output_schema: "Claimed ticket id, branch, acceptance criteria."
risk_class: low
---

# task:next — claim the next ticket

Arguments: `$ARGUMENTS`, either a ticket id or filters like `--label agent-ok --epic af-xxxx`.

Use the agent-flow MCP tools (`flow_*`) when they are connected, and call them yourself. The CLI form in brackets is for sessions without the MCP. Don't ask the user to run tracker commands in another shell.

1. **Check what you already hold.** `flow_list {owner: <your actor>, status: ["claimed", "in_progress"]}` [`agent-flow list --mine --status claimed,in_progress`].
   If you hold a ticket, resume it with `task:work` instead of claiming another.
2. **Look at the queue.** `flow_ready {label?, epic?}` [`agent-flow ready $ARGUMENTS`].
   - Empty → don't pick work on your own. If the user asked for specific work, file it first
     (`flow_create {title, acceptance, ready: true}` [`agent-flow create "<title>" --ready --ac "<result>"`] for a bug or chore, or `task:plan` for a feature), then claim that ticket.
     Otherwise stop and report "ready queue empty".
   - Prefer the head of the queue unless the user named a ticket. The queue is already ordered: expedite lane, then priority, then age.
3. **Claim it atomically.** `flow_claim {id}` or `flow_claim {next: true, label?, epic?}` [`agent-flow claim <id> --json`, or `agent-flow claim --next $ARGUMENTS --json`].
   - `CLAIM_CONFLICT` → run `ready` again and pick the next one.
   - `WIP_LIMIT` → finish or release your current ticket first.
4. **Set up the workspace on the returned `branch`.**
   - Single agent: `git switch -c <branch>`, or `git switch <branch>` if it already exists.
   - Parallel agents: `agent-flow worktree create <id>`, then work inside the printed path. Worktrees are created one at a time.
5. **Load the context.** `flow_get {id}` [`agent-flow show <id>`] and read:
   - the spec,
   - the scope paths,
   - the acceptance criteria,
   - any earlier handoff or review notes. A ticket that was rejected before has reviewer feedback; address it first.
6. Report back: id, title, branch, and the acceptance criteria. Continue with the `task:work` skill.
