---
name: loop
description: Start a capped autonomous next-ticket loop over agent-flow tickets labelled agent-ok — claim, implement, verify, submit, repeat — under an explicit run contract with budget and stop conditions. Only when the user explicitly asks to run autonomously. Only in projects with an `.agent-flow/` folder.
argument-hint: "[--max 3] [--label agent-ok] [--outer]"
disable-model-invocation: true
capability: "autonomous ticket loop"
side_effect_level: remote_write
approval_required: true
requires_tools: "agent-flow CLI, git, gh (optional)"
output_schema: "Run contract, then a per-ticket summary when the loop stops."
risk_class: high
---

# task:loop — capped autonomous run

## 1. Write the run contract first
This follows the synthet-code-framework `autonomous-run-contract`. State it to the user and get a yes:
- **Scope:** tickets labelled `--label` (default `agent-ok`). Nothing else.
- **Budget:** at most `--max` tickets (default 3). If the hooks are installed, the Stop hook also caps continuations.
- **Stop conditions:**
  - the ready queue is empty,
  - the `.agent-flow/STOP` file exists,
  - a StopFailure (rate limit, billing, …),
  - no progress since the last continuation,
  - a ticket goes `blocked`, or `needs-human` comes up.
  Stopping is not handing off to a terminal. For `needs-human`, ask the user in this session with `flow_human_action {id, action: "unblock", reason}` (the reason names the escalation). If they decline or don't answer, report the blocker and stop; if they accept, run `agent-flow loop resume`, which arms the same run again with the budget it has left (not `loop start`, which gives a full new one).
  - **The user stopped the loop** (`.agent-flow/STOP` exists and you did not create it): don't resume it unless they say so, because `loop resume` deletes that file.
  - **No budget left:** report and stop. Only the user gives a new budget.
  - **`loop resume` says `NOT_OWNER`:** another session armed this loop. Report which one and stop. Only the user can decide on a new loop, because `loop start` replaces that session's.
  - **`loop resume` is a usage error:** the installed CLI is older than this skill. Report that and stop; don't fall back to `loop start`.
  - **`loop run` has no resume.** First work out what is left: the old `--max` lowered by every ticket that run claimed, the escalated one included. If that leaves 0, don't start a new run: report that the ticket is unblocked but unfinished. Otherwise tell the user how long the unblocked ticket's lease still runs (`lease_until` in `agent-flow show <id> --json`; null means there is nothing to wait for). Then wait until it has expired, because `loop run` takes only `ready` tickets and can end with "ready queue empty", and start the new run with what is left as `--max`.
- **Revert rule:** never leave red work. Release with a reason, or block, instead.
- **Human gates:** PR merges, and anything destructive.

## 2. Arm the loop
```
agent-flow loop start --max <N> --label agent-ok
```
`loop start` always begins a new run with the full budget. This writes `.agent-flow/loop.json`. If the hooks are installed, the Stop hook then keeps the session going while matching ready work remains. Without the hooks, use `loop run` below. It does not re-feed one prompt; it tells you the next concrete step.

For long runs, prefer fresh contexts per ticket. That is the most robust tier, and it avoids context rot:
```
agent-flow loop run --max <N> --label agent-ok --max-turns 80
```
This starts one headless `claude -p` session per ticket.

## 3. Per iteration
`task:next` → `task:work` → `task:complete`. One ticket at a time; WIP stays at 1.

## 4. Stopping
- Halt: `touch .agent-flow/STOP`, or `agent-flow loop stop`.
- Report every ticket touched: id → final state → PR.
- If the hooks are installed, Claude Code caps consecutive Stop-hook continuations at 8 by default. Raise `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`, or use `loop run`, for longer loops.
