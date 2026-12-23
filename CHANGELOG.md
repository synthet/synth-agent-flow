# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Private names stay out of the committed `tickets.jsonl`. List them, one `label = word` per line, in `~/.agent-flow/private-words.txt` or the file `AGENT_FLOW_PRIVATE_WORDS` names. Export writes `redacted-<label>` instead, in every text field, in old notes and in rows from other PCs; the database keeps the original. `check-snapshot` exits 1 while a listed word is left, and names the ticket, line and label but never the word. A list inside the repository is refused, and a list that can't be used stops the file from being written. Restart running MCP servers and dashboards, or they write the names back. See `docs/architecture.md`.
- `plugin/` is also a native Antigravity plugin: its own manifest, `mcp_config.json`, `hooks.json` and `planner`/`reviewer` agents. `hook.mjs --antigravity` translates the session-start, pre-tool, post-tool and stop hooks. Claude Code's MCP config, hooks and agents moved unchanged to `plugin/.claude-plugin/`, because `agy plugin validate --strict` rejects them at the plugin root. Claude Code may note that the default `agents/` folder is ignored; that is expected. Plugin 0.4.6.
- `flow_human_action` gains `ac_add`, `ac_verdict` and `note`: with the user's approval in the dialog, an agent can add a criterion, record a verdict on one, and record the user's decision as a note. The new verdict `Waived` sets a criterion aside; only a human, or an agent with their approval, can set it, and the approve gates need no verdict on it. A waiver counts only while the event log records the approval for the same text and reason: one brought in by `import` still needs a verdict. The review brief and `agent-flow show` state what the owner approved in one JSON block written from the event log. All other ticket text in the brief, `show`, `log`, `ac list` and ticket rows is quoted, marked or escaped (`src/core/render.ts`), so it cannot imitate an approval. The dialog shows everything it records: a reason over 600 characters, a criterion over 1000, or an invisible character is refused before the user is asked. This also applies to `approve`, `close`, `set_status` and `unblock`, whose reason was cut at 300 characters in the dialog but recorded whole.
- agent-flow-mod 0.1.2: `AGENT_FLOW_MOD_STATUS=off` turns off the mod's status line entry, for users with their own `statusLine` command. The pane, band and toasts stay. Unset or any other value keeps the entry.
- Nothing the tracker refuses sends the user to another shell. `flow_human_action` gains `unblock`, which answers a `needs-human` escalation as the user. In its dialog the approval box now defaults to Yes, so Accept as shown approves; a user pressing Accept with the box at No was refused. Decline, cancel, no answer, an explicit No, or an accept without the box set to Yes (an empty or malformed answer) still refuse. A client that fills the form with its defaults sends Yes, which approves. The `--force` and direct status-set refusals name the `flow_human_action` call as their next step, the dialog-less fallback names only the dashboard, and a timeout says the dialog waits in the session. A new `PostToolUseFailure` hook (`agent-flow hook post-tool-failure`) tells an agent whose `agent-flow` Bash call was refused `UNAUTHORIZED` to use the dialog. Plugin 0.4.1: `agent-flow`, `loop`, `review`, `request-review`, `status` and `complete` route the user's steps through `flow_human_action`; `needs-human` no longer ends a loop by itself.
- `/task:work` checks evidence against the base branch: a criterion counts as already true only if `git diff origin/<base>` shows it there, and a pre-existing worktree or changes the agent didn't make mean it stops and asks before recording a verdict. `/task:plan` keeps private repository, skill and host names out of tickets in a public tracker and writes such criteria as a public/private split.
- `/task:retro`: a read-only pass over an epic, a list of tickets or the board that lists gaps (spec ACs no ticket covers, uncheckable ACs, done tickets without evidence), conflicts (duplicates, contradicting ACs, dependency cycles, a ticket claimed on two PCs), ambiguities, unanswered questions and action items, each with evidence. It proposes one tracker operation per finding, asks once, and applies only the picked rows with `--actor`. It never approves, rejects or claims, and cancels only on the owner's pick. Plugin 0.4.0.
- MCP `flow_human_action`: approve a ticket as the user (also the agent's own), close past the review gate with `force`, or set a status, from an agent session. The server asks the user through an MCP elicitation dialog the model cannot answer, and acts only if they tick it. No elicitation support, decline, cancel or an unticked box refuse with `UNAUTHORIZED` and write nothing. `FlowStore` accepts a `humanApproval` only from a `human:` actor; the event keeps the agent as actor and records `approved_by` and `via`. Sessions no longer need the user to run `agent-flow approve` or `close --force` in a separate terminal. Plugin 0.3.2: the `agent-flow` skill says so.

### Fixed
- Writing `tickets.jsonl` no longer drops tickets this database has not imported. Any tracker write, `agent-flow export` or a second `agent-flow init` rewrote the file from the local database alone, so tickets a `git pull` had brought in disappeared, and newer copies of known tickets were reverted; committing the file did that for everyone. A write now keeps each row that `import` would accept, and stderr names those rows until they are imported. Older rows still lose, including rows of a ticket that an import removed here. A file with conflict markers or a torn line is left as it is instead of being overwritten: the command still succeeds, and `agent-flow export` fails and names the line. Two processes that write at the same time no longer leave the file one ticket short. Restart running MCP servers and dashboards to get the fix. Plugin 0.4.7: the `agent-flow` skill says so.
- `agent-flow import` no longer drops a link to a ticket that is neither in the database nor in the snapshot. The link is kept as pending, listed under `pending_links`, shown by `show` and the dashboard, and still written to `tickets.jsonl`; the import that brings the ticket restores it (`restored_links`), also when the linking ticket's own row is skipped. Until then a pending `blocks` link keeps the ticket out of the ready queue and refuses a claim; `dep rm` drops a link nobody needs. A link target that is not a plain ticket id is refused. Links an earlier version already dropped do not come back by themselves: restore them with `agent-flow dep add`.
- The pre-tool hook no longer refuses `docker exec <container> rm -r <path>` as outside the worktree: the path is in the container. This applies only when every `rm` in the command is in a plain `docker exec [-i -t -d --privileged -u -w -e] <container> rm …`. Quotes, substitution, redirects, other options and any host `rm` beside it keep the check. A container path on a bind mount is not detected. The check now reads every `rm -r` in a command, not only the first, so `rm -rf node_modules && rm -rf /etc/x` is refused.
- The dashboard header shows the Agent Flow app icon (`/favicon.svg`, the ticket and arrow mark) instead of the old three-bar glyph drawn inline.
- `/task:land` says how to publish the ticket list of a public repository without private names, and `/task:request-review` asks reviewers whether merging without a fix would do harm. Plugin 0.4.5.
- `/task:request-review` starts the reviewer in the background, asks the user before a finished ticket is reopened (the CLI route doesn't ask by itself), and pins the merge to the reviewed commit. Plugin 0.4.5.
- `/task:request-review` keeps reviewers away from permission prompts, replaces one that stopped making progress, and reads the whole report before a merge. An approval covers the reviewed commit only. Plugin 0.4.4.
- `/task:plan` says that the framework importer keeps only `T-n` dependencies and exact `AC-n` entries, and drops anything else, such as `AGT-02/AC-1`, without a warning. Plugin 0.4.3.
- Plugin 0.4.2: the reviewer agent trusts only the Owner approvals block in the review brief for what the owner approved. Raised so Claude Code picks up the guide that came with PR #57.
- An agent can no longer put text in its own name that hides the real request in the approval dialog: the MCP tools refuse an actor that is not a plain `<harness>:<session>` id, also when it is the server's default.
- `review --harness human` (or `system`) is refused: the reviewer id it gave out counted as the owner.
- `agent-flow import` refuses a snapshot with a ticket id, criterion id, branch name, status, verdict or note kind the tracker would never write, and names the ticket; nothing is imported then. Criterion ids and branch names are checked when they are set, too. An invalid date no longer fails the import with a database error.
- A loop armed again after an in-session unblock keeps what was left of its budget. The new `agent-flow loop resume` arms the same run again; the loop skill used `loop start`, which gave it a full new `--max`. The Stop hook now counts each ticket once, however often it was rejected and submitted again, and not while the session holds it, so an escalated ticket no longer uses up the budget by itself. It also reads the newest events, so the count works in trackers with more than 10,000. Plugin 0.4.8.
- A refused `unblock --force` points the agent at `flow_human_action` with action `unblock`. It named `set_status`, which leaves the `needs-human` escalation standing.
- `ac add` numbers a new criterion one past the highest, not by the count, which could silently replace an existing criterion after a gap.
- `agent-flow import` no longer deletes a ticket, and the links to it, when its `external_key` moves to another ticket in the same snapshot, such as two tickets that swap keys. A local ticket that is in the snapshot only gives up the key. One that is not in it is still replaced by the ticket that takes the key, but the import now lists it under `takeovers` with every link that went with it, and the `snapshot.imported` event records the same.
- `agent-flow import` no longer drops links to the tickets it updates. Each updated row was deleted and inserted again, so the cascade removed every other ticket's `blocks`, `parent` and `discovered-from` link to it and detached its sessions, without a message. The row is now updated in place. Links an earlier import already dropped do not come back by themselves: compare an export with the snapshot and restore them with `agent-flow dep add`.
- `agent-flow import` no longer regresses a closed ticket. The copy with the higher `version` wins, then the newer `updated_at`, so a stale row on another PC (a released claim, say) can no longer beat a close just by being touched later. An open copy never replaces a done or cancelled ticket: the import keeps the closed row and lists it under `conflicts`, because only `reopen` reopens a ticket. A closed copy wins a version tie; an open row with a higher version is kept and the close is listed under `conflicts`. Equal version and timestamp still keep the local row.
- `/task:request-review` says what to do when a ticket is rejected again on the same criterion for a new edge case each time: scope the guarantee with a threat model, give the next reviewer explicit rejection grounds, and file other edge cases as discovered tickets. The framework's copy had this; the plugin is now the only source. Plugin 0.4.0.
- MCP sessions no longer get steered to the CLI. An MCP tool error rewrites each CLI next step that has an MCP equivalent into the `flow_*` call (`agent-flow submit <id>` → `flow_transition {"id":…,"action":"submit"}`, and the same for `note --handoff`, `ac verify`, `review --brief`, `release`, `promote`, `show`, `list`, `ready` and `claim --next`); the CLI prints the same steps as before. The session-start context and the untracked-work nudge name the `flow_*` tools first, with the CLI form as the fallback. Plugin 0.3.1: the `agent-flow`, `next`, `work` and `complete` skills name the MCP tool first and tell the agent to make tracker calls itself, not to ask the user to run them in another shell.

### Changed
- **Breaking:** the Claude Code plugin is now named `task`, and its skills drop the `flow-` prefix: `/task:next`, `/task:work`, `/task:plan`, `/task:status`, `/task:loop`, `/task:review`, `/task:land`, `/task:complete`, `/task:triage` and `/task:request-review`. The agents are `task:reviewer` and `task:planner`. The `agent-flow` rules skill keeps its name. This frees the `flow:` namespace for a stateless conversation-loop plugin. Reinstall as `task@synthet-agent-flow`. The MCP tools' prefix becomes `mcp__plugin_task_agent-flow__*`, so allowlists naming the old prefix need updating. `loop run` now prompts `/task:next`.

### Added
- `agent-flow check-snapshot [<file>]`: a read-only lint for a committed `tickets.jsonl`, for CI or a pre-commit hook. A duplicate ticket id or a torn line exits 1; a `claimed` or `in_progress` ticket whose lease has run out is a warning. `merge=union` keeps both versions of a ticket that both sides of a merge changed, so the file can hold it twice until the next export.
- `claims.home` (ADR 0002, step 1): with it set, a claim on any other host is refused with `NOT_CLAIM_HOME`, naming the claim home, so two PCs can no longer claim the same ticket. Heartbeat and release still work. The host is `AGENT_FLOW_HOST`, else `os.hostname()`, compared case-insensitively; `agent-flow where` shows it. `claims.transport` (`local` or `mailbox`) is validated; the mailbox transport comes in a later step.
- Independent review: `agent-flow review <id> --brief` (MCP `flow_review_brief`) returns a fresh reviewer identity and a complete review prompt for a subagent. The `flow-request-review` skill hands that prompt to the `flow-reviewer` agent, and `flow-complete` now ends by requesting review. Plugin 0.2.0.
- `run.cmd`: starts the dashboard on Windows, or opens it if it is already running.
- CI runs on `windows-latest`.

### Changed
- Plugin 0.2.1: the `agent-flow` skill explains how to clear the derived `tickets.jsonl` after a merge, and says never to run `approve` on your own ticket, even as a demonstration.
- An agent or system approver must never have claimed, started or submitted the ticket, and must record its own `Verified` verdict on every criterion before `approve` (`independentReview`, on by default). Humans still approve on the owner's evidence. Swarm auto-approval records its own verdicts.
- Plugin skills are safe to install at user level: they apply only in projects with `.agent-flow/`, name the manual commands when hooks are absent, and no longer use `git push -u`.
- Upgraded zod to 4 and vitest to 5, which clears `npm audit`.
- The dashboard default port is now 8791, because 8790 clashes with AI Quotas. Projects with `server.port` set in their config keep it.

### Fixed
- `start`, `unblock` and `reject` no longer cut a longer lease back to `leaseMinutes`. A `claim --lease 180` followed by the first-commit `start` hook used to drop to 30 minutes, and the reaper expired long work.
- Integrations launch Windows `.cmd` and `.bat` CLIs safely: paths with spaces work, bare npm-installed names are found, and arguments are escaped for `cmd.exe`, so an argument cannot run a second command. An argument with a newline is refused, because `cmd.exe` would cut it short.
- `runShell` keeps quotes on Windows, so a DoD command with a quoted path works.
- An agent can import a task file with checked items, and a failed snapshot export is retried by the next transaction.
- The MCP server no longer defaults to the privileged `human:<user>` actor, and an agent session cannot pass a `human:` or `system:` actor to a tool. An explicit `--actor` or `AGENT_FLOW_ACTOR` still decides.
- A failed `tickets.jsonl` write no longer fails an operation that has already committed, and transient Windows rename errors are retried. A claim could be reported as failed while it stayed leased to that agent.
- Importers parse CRLF markdown. Spec Kit and OpenSpec files with CRLF line endings used to yield no tasks.
- Plugin hook and MCP shims launch a `.cmd` CLI from a path containing a space. Hooks used to exit 1 with no output instead of failing open.
- The `rm -r` worktree check handles Windows 8.3 short paths. It used to deny harmless deletes inside the worktree.
- `agent-flow init` marks `tickets.jsonl` as `eol=lf`, so autocrlf checkouts stay clean. Existing projects keep their current rule.

## [0.1.0] - 2026-11-06

### Added
- **Core store**: built on SQLite via `node:sqlite` and shared across git worktrees. It provides:
  - a dependency-aware ready queue,
  - atomic, leased claims with WIP limits,
  - the lifecycle state machine with gates (handoff, DoD, evidence-backed acceptance criteria, no self-approval, escalation to needs-human),
  - epic rollup,
  - a hash-chained append-only audit log,
  - deterministic `tickets.jsonl` snapshots.
- **CLI** `agent-flow` / `af`, covering the full lifecycle plus prime/context, branch naming, DoD, tree, stats, export/import and audit.
- **SDD importers**: framework `/tasks` T-n tables, Spec Kit `tasks.md`, OpenSpec change folders, and Local Markdown backlogs.
- **MCP server**: `flow_*` tools; `flow://workflow/overview`, `flow://board` and `flow://ticket/{id}` resources; confirmation on destructive and bulk tools.
- **REST/SSE server and web dashboard**:
  - board with swimlanes, WIP limits and drag-to-transition,
  - ticket drawer, review queue, activity feed, agents view, epic dependency graphs, stats,
  - light and dark themes.
- **Claude Code plugin**: nine skills, reviewer/planner agents, hooks (context, safety/WIP, auto-start, heartbeats, loop controller, StopFailure, transcript pointers, DoD gate) and an MCP config. Also a statusline command.
- **Claude Code mod**: `/flow-board` pane, attention band, status entry, toasts.
- **Integrations**:
  - GitHub one-way mirror (issues, sub-issues, labels, PR creation, reconcile, signed webhook),
  - synthet-agent-mailbox notifications via a retrying outbox,
  - synthet-agent-swarm multi-harness review,
  - per-ticket worktrees,
  - an outer autonomous loop runner,
  - an installer with receipts and rollback for Claude Code, Cursor, Codex and synthet-code-framework projects.
