---
name: work
description: Implement the claimed agent-flow ticket test-first against its acceptance criteria, recording evidence and filing discovered work. Use after task:next, or when resuming a ticket you hold. Only in projects with an `.agent-flow/` folder.
argument-hint: "[ticket-id]"
capability: "implement claimed ticket"
side_effect_level: local_write
approval_required: false
requires_tools: "agent-flow MCP (flow_*) or CLI, git, project build/test commands"
output_schema: "Changes made and AC evidence recorded on the ticket."
risk_class: medium
---

# task:work — implement the ticket

Ticket: `$ARGUMENTS`. If no id is given, use the ticket bound to the current branch (`flow_context` [`agent-flow show`]).

Use the agent-flow MCP tools (`flow_*`) when they are connected, and call them yourself. The CLI form in brackets is for sessions without the MCP. Don't ask the user to run tracker commands in another shell.

1. **Re-read the ticket.** `flow_get {id}` [`agent-flow show <id>`]. The spec is your prompt.
   - Stay inside `scope_paths` unless the spec says discovery is needed.
   - Follow the "pattern" files it names.
2. **Plan small.** Use your own task list for steps inside this ticket only. One ticket is meant to fit one context window and one PR.
3. **Write tests first** for each acceptance criterion where that is feasible. Then make the smallest change that turns them green.
4. **Commit early.** Use Conventional Commits, for example `feat(orders): add pagination`.
   - After the first commit: `flow_transition {id, action: "start"}` [`agent-flow start <id>`].
   - Before the lease ends: `flow_heartbeat {id}` [`agent-flow heartbeat <id>`]. If the hooks are installed, this and `start` are automatic.
5. **Record evidence as you go.** For each criterion:
   `flow_ac {id, op: "verify", ac_id: "AC-n", verdict: "Verified", evidence: "<command + result, or file:line>"}`
   [`agent-flow ac verify <id> AC-n --evidence "…"`]. Use verdict `Failed` with the reason if one cannot be met.
   - Evidence comes from your own committed change. A criterion is "already true" only if `git diff origin/<base> -- <paths>` shows it on the base branch, not because the working tree looks right.
   - If the worktree already existed when you set up, or `git status --short` shows changes you didn't make, another session may hold this ticket. Stop and ask before recording any verdict. Two sessions can share one actor id, so the tracker can't tell you.
6. **Discovered work.** `flow_create {title, body, discovered_from: <id>, type?}` [`agent-flow create "<title>" --discovered-from <id> --body "<details>"`].
   - Do not expand scope.
   - If the discovered work blocks you: `flow_dep {id, depends_on: <new-id>}` [`agent-flow dep add <id> <new-id>`], then block as in step 7.
7. **Blocked by something outside your control** (credentials, a decision, another ticket):
   `flow_transition {id, action: "block", reason, unblock_condition}` [`agent-flow block <id> --reason "<why>" --until "<condition>"`]. Then stop and say so.
8. When every criterion has evidence, continue with `task:complete`.
