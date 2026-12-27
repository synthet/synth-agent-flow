---
name: agent-flow
description: Core rules for projects tracked by agent-flow, meaning the repo root has an `.agent-flow/` folder. Use there whenever the user mentions tickets, backlog, queue, "what's next", claiming work, blockers, handoffs, review, or epics, or when you find work outside your current ticket. In those projects agent-flow is the only place work is tracked. Without that folder, do not use this skill.
capability: "agent-flow ticket workflow rules"
side_effect_level: local_write
approval_required: false
requires_tools: "agent-flow CLI or the synth-agent-flow MCP server (flow_* tools)"
output_schema: "Ticket ids and state changes reported inline."
risk_class: low
---

# agent-flow: how work is tracked here

The tracker lives in `.agent-flow/`. `flow.db` holds live state and is shared by every worktree. `tickets.jsonl` is the committed snapshot.
You can drive it two ways, and they behave the same:
- the MCP tools `flow_*` of the server `synth-agent-flow` (older entries: `agent-flow`). **Prefer these when they are connected**, and call them yourself. Read `flow://workflow/overview` once if it isn't in context. Their errors name the next `flow_*` call to make.
- the CLI `agent-flow` (alias `af`), shown in brackets below. Add `--json` for machine-readable output. Use it for sessions without the MCP and for commands with no MCP tool (`dod`, `worktree`, `export`, `github`, `serve`).

Don't ask the user to run tracker commands in another shell: make the call yourself.

Your actor id looks like `claude:1a2b3c4d`. If the hooks are installed they inject it at session start and the CLI reads it from `AGENT_FLOW_ACTOR`. Without the hooks, pass `--actor <harness>:<short-id>` to every CLI call, because the CLI otherwise acts as `human:<user>`. The MCP server sets its own actor, and it refuses `human:` and `system:` actors from an agent.

## Rules
1. **The tracker is the source of truth.** Never keep work in TODO.md files, checklists in chat, or code comments.
   - Use Claude Code's own task list only for steps *inside* one ticket.
2. **Pull, don't invent.** Take work from the ready queue (`flow_ready` [`agent-flow ready`]).
   - When the user asks for work that has no ticket, file it first (`flow_create {title, acceptance, ready: true}` [`agent-flow create "<title>" --ready --ac "<result>"`], or
     `task:plan` for a feature), then claim it. Don't work untracked.
   - If the queue is empty and the user asked for nothing specific, stop and ask the maintainer to promote or create tickets.
3. **Claim before touching code.**
   - Claim with `flow_claim {id}` or `flow_claim {next: true}` [`agent-flow claim <id>` or `claim --next`]. The claim is atomic and leased.
   - `CLAIM_CONFLICT` means someone else won; pick again.
   - `WIP_LIMIT` means finish or release what you hold.
4. **One ticket = one branch = one PR.** Use the branch the claim returns (`af/<id>-<slug>`).
   - With several agents in parallel, use `agent-flow worktree create <id>`.
5. **Scope discipline.** Found something else (a bug, a refactor, a missing test)? File it and keep going:
   `flow_create {title, body, discovered_from: <current-id>}` [`agent-flow create "<title>" --discovered-from <current-id> --body "<what/where/why>"`].
6. **Block loudly.** The moment progress stops: `flow_transition {id, action: "block", reason, unblock_condition}` [`agent-flow block <id> --reason "<why>" --until "<unblock condition>"`].
7. **Evidence, not vibes.** Every acceptance criterion gets a verdict with evidence:
   `flow_ac {id, op: "verify", ac_id: "AC-n", verdict: "Verified", evidence}` [`agent-flow ac verify <id> AC-n --evidence "<test output / command / file:line>"`].
   - `Unknown` never counts as a pass.
8. **Handoff before you stop.** `flow_comment {id, kind: "handoff", body}` [`agent-flow note <id> --handoff "<what changed · decisions and why · what's left · gotchas>"`].
   - If the hooks are installed, the Stop hook reminds you.
9. **Never self-approve.** `submit` moves the ticket to review. An agent can approve only if it never worked on the ticket and recorded its own verdict on every criterion. To get your ticket approved, use the `task:request-review` skill. Reviewers:
   - an independent `task:reviewer` subagent, given the brief from `flow_review_brief {id}` [`agent-flow review <id> --brief`],
   - `agent-flow review <id> --swarm`,
   - or a human on the dashboard (`agent-flow serve`),
   - or the user in this session, when they say they approve it: `flow_human_action {id, action: "approve", reason}` shows them a dialog.

   Never run `approve` on your own ticket, not even to show that the gate refuses it; cite the gate's test instead. Spawn a reviewer for your own ticket only when the user has asked for one. An approval you arranged for your own work is what the gate exists to stop.
10. **The user's authority, in this session.** Approving as the user, closing past the review gate (`force`), setting a status directly and answering a `needs-human` escalation (unblock) are the user's. So are changing the criteria on the user's say-so, waiving one, and recording their decision. Call `flow_human_action {id, action: "approve" | "close" | "set_status" | "unblock", reason, force?, status?}` yourself, or `action: "ac_add"` (text), `"ac_verdict"` (ac_id, verdict; `Waived` sets it aside) or `"note"` (text, the user's decision). The server shows the user an approval dialog you cannot answer; its box defaults to Yes, so Accept approves and Decline refuses, and the event keeps you as the actor and records their approval.
    - State only facts you checked yourself in the text the user approves. Check a reviewer's or author's claim first, or name it as their claim. Why: the text is recorded as the user's decision, so an unchecked claim becomes part of the record.
    - Never hand the user a tracker command to run in another shell, a terminal window or with `!`. Those run as your actor and are refused too; that is a dead end, not a workaround. If a CLI call comes back `UNAUTHORIZED`, switch to `flow_human_action`.
    - Refused or timed out: say in one line what the dialog asked and that it waits in this session, then call again once the user is here. Don't retry it in a loop.
    - Only when the MCP client cannot show a dialog does the user act on the dashboard (`agent-flow serve`).
11. **PRs reference the ticket.** Put `Refs <id>` in the PR body, plus `Closes #<n>` if the ticket is mirrored to a GitHub issue.
12. **After a merge, regenerate the snapshot; don't commit it.** `.agent-flow/tickets.jsonl` is derived from the database, which is the truth. If the hooks are installed, they and the dashboard's lease reaper rewrite it after your last commit, so after a squash merge it is usually dirty and blocks `git switch`:
    ```
    git checkout -- .agent-flow/tickets.jsonl
    git switch <default-branch>
    git fetch && git merge --ff-only origin/<default-branch>
    agent-flow import .agent-flow/tickets.jsonl
    agent-flow export
    ```
    The re-exported snapshot carries current ticket states.
    Import before the first tracker write whenever a pull, merge or branch switch changed `tickets.jsonl`, not only here. Before committing the snapshot, check that no ticket id in `git show HEAD:.agent-flow/tickets.jsonl` is missing from the working copy. Why: a write keeps rows it has not imported in the file, but you don't see or work on their current state until the import, and enough local edits to an outdated ticket outrank the other PC's copy. An agent-flow older than this rule, or a server started before the update, still drops them without an error. If a command says `tickets.jsonl` was left as it is, repair the named line (remove conflict markers, keep every ticket line), then import and export. Commit it in a `chore(tracker)` PR, never straight to the default branch.
    Keep the snapshot in **one open PR at a time**. Leave it out of the others and re-export after each merge. Why: GitHub's merge ignores the `merge=union` rule in `.gitattributes`, so two open PRs that both change `tickets.jsonl` conflict.

## Lifecycle at a glance
`backlog → ready → claimed → in_progress → review → done` (plus `blocked`, `cancelled`).

| Situation | MCP | CLI |
|---|---|---|
| What's next? | `flow_ready` · `flow_context` | `agent-flow ready` · `agent-flow prime` |
| Take it | `flow_claim {next: true, label?}` | `agent-flow claim --next [--label agent-ok]` |
| First commit | `flow_transition {id, action: "start"}` | `agent-flow start <id>` (automatic if the hooks are installed) |
| Still working | `flow_heartbeat {id}`, or claim with `lease_minutes` | `agent-flow heartbeat <id>`, or claim with `--lease <minutes>` (automatic if the hooks are installed) |
| Stuck | `flow_transition {id, action: "block", reason, unblock_condition}` | `agent-flow block <id> --reason … --until …` |
| Done | the `task:complete` skill | |
| Give it back | `flow_release {id, reason}` | `agent-flow release <id> --reason "<why it failed>"` |

## Related skills
- `task:next`, `task:work`, `task:complete` — the three steps for one ticket.
- `task:request-review` — get your own ticket approved by an independent reviewer subagent.
- `task:review` — review someone else's ticket.
- `task:plan` — spec → tasks → tickets.
- `task:loop` — capped autonomous run.
- `task:land` — end-of-session wrap-up.

## Cross-machine handoffs
If the synthet-agent-mailbox `agent-mailbox` skill is available, publish blockers and handoffs there as well. agent-flow can also notify the mailbox automatically (`mailbox.enabled` in `.agent-flow/config.json`).
