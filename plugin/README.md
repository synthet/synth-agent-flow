# agent-flow — plugin for Claude Code and Antigravity

This page describes Claude Code. For Antigravity, see [the section below](#antigravity).

Install: `/plugin install task --marketplace synthet/synthet-agent-flow`. It was `agent-flow` before 0.3.0; uninstall that one first.

This plugin connects Claude Code to [agent-flow](https://github.com/synthet/synthet-agent-flow), a tracker built for coding agents. The tracker gives agents:
- a dependency-aware ready queue
- atomic, leased claims
- review gates that need evidence
- a hash-chained audit log
- a live Kanban dashboard

## What you get
- **Skills**
  - `/task:next` claims the next ticket and sets up its branch or worktree.
  - `/task:work` implements test-first against the acceptance criteria.
  - `/task:complete` runs DoD, pushes, opens the PR, writes a handoff and submits.
  - `/task:request-review` gets your own ticket approved by an independent `task:reviewer` subagent.
  - `/task:review` is the review gate (optionally with synthet-agent-swarm).
  - `/task:plan` turns a spec into tasks, then an epic and tickets.
  - `/task:loop` runs a capped autonomous loop.
  - `/task:land` wraps up a session.
  - `/task:status` summarises the board.
  - `/task:triage` finds stale tickets; an agent describes them, Jev decides flag/cancel/keep, cancels need approval.
  - `/task:retro` lists the gaps, conflicts, ambiguities and open questions in an epic, a set of tickets or the board, with evidence, proposes a tracker operation for each, asks once and applies only the picked rows.
  - `agent-flow` holds the core rules and is model-invoked.
- **Hooks**
  - SessionStart injects the ticket bound to your branch (spec, AC, last handoff) or the ready queue, and exports your actor id.
  - PreToolUse blocks force-pushes, pushes to the default branch and `rm -r` outside the worktree, and enforces WIP.
  - PostToolUse auto-starts a ticket on its first commit and sends heartbeats.
  - Stop runs the capped next-ticket loop and nudges you to write a handoff.
  - StopFailure halts the loop.
  - PreCompact and SessionEnd record transcript pointers.
  - TaskCompleted is an optional DoD gate.
- **Agents**: `task:reviewer` (independent AC verification under its own reviewer id; the `task:request-review` skill spawns it with a brief) and `task:planner` (spec → ticket graph).
- **MCP**: the `synth-agent-flow` server with `flow_*` tools and `flow://workflow/overview`.

## Setup
1. The MCP server needs only Node 22.13 or newer: the plugin has its own copy of the CLI. For the hooks and for `agent-flow` in your shell, install the CLI: `npm i -g github:synthet/synthet-agent-flow`, or clone, then `npm i && npm link`. Set `AGENT_FLOW_BIN` to use a specific build, either as a command (`node /path/bin/agent-flow.js`) or, for paths with spaces, a JSON array (`["node","C:\\agent flow\\bin\\agent-flow.js"]`). Hooks and the MCP server launch through `node` shims, so they work on macOS, Linux and Windows without `sh`. On Windows, npm's `.cmd` shim is resolved to its JS entry.
2. In your repo, run `agent-flow init --dod "npm test"`.
3. Add the plugin:
   ```
   /plugin marketplace add synthet/synthet-agent-flow
   /plugin install task@synthet-agent-flow
   ```
4. Optional status line (merge into `settings.json`): `{"statusLine": {"type": "command", "command": "agent-flow statusline"}}`.

Hooks fail open: if the CLI is missing, or the repo has no `.agent-flow/`, they do nothing.

## Antigravity
The same folder is a native Antigravity plugin with the same skills, agents and MCP server. It needs Antigravity CLI 1.5.30 or the Antigravity App 2.41.1, or later: earlier versions block a tool call when a hook has no opinion. Install the agent-flow CLI as in Setup, from the same release as the plugin, then run this from a checkout:

```
agy plugin validate plugin --strict
agy plugin install ./plugin
```

- **Identity.** Hooks act as `antigravity:<conversation>`, and a conversation's subagents share it. Antigravity doesn't pass that id on to shell commands or to the MCP server, whose default is `antigravity:mcp`. The session-start message therefore tells the agent to pass its id on every call. Without `--actor`, a CLI command acts as you, with your authority to approve and force. Subagents don't get that message, so the agent that starts one must put the id in its prompt; a review brief already names the reviewer's id.
- **Stop.** The loop and the handoff reminder continue only a turn that finished normally. A cancelled turn, a spent budget or running background work is left alone, and an error halts the loop.
- **Not available in Antigravity.** Its tool hooks can't add a note for the agent, so there is no reminder about untracked commits and no message when a ticket starts (it still starts). There is no hook for compaction, session end or completed tasks.
- **MCP.** The server looks for the project in the folder Antigravity starts it in. If the `flow_*` tools answer `NOT_INITIALIZED`, use the CLI with `-C <project>`.
