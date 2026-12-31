# Architecture

```text
             ┌──────────── surfaces ─────────────┐
 agents ───▶ │ CLI (agent-flow)  MCP (flow_*)    │ ─┐
 humans ───▶ │ REST + SSE  ·  web dashboard      │  │   service layer (src/core/service.ts)
 Claude ───▶ │ hooks · statusline · mod snapshot │  │   DoD runner · branch naming
             └───────────────────────────────────┘  ▼
                         FlowStore (src/core/store.ts) ── transitions (states.ts) · gates · WIP · leases
                                   │
                 .agent-flow/flow.db (SQLite, WAL)  ◀── shared by every worktree (git-common-dir)
                                   │
              events (append-only, hash-chained) ──▶ listeners ──▶ outbox ──▶ agent-mail / gh
                                   │
                 .agent-flow/tickets.jsonl (deterministic snapshot, committed)
```

## Storage

- **Location.** `resolveRoot()` follows `git rev-parse --git-common-dir`, so linked worktrees share one tracker. `AGENT_FLOW_HOME` overrides the location. Outside git it walks up looking for `.agent-flow/`, but stops at the home folder without checking it: `~/.agent-flow/` holds the workspace registry and the hub token, not a project tracker. For the same reason `init` refuses the home folder unless it is named explicitly, with `--allow-home` or `AGENT_FLOW_HOME`.
- **`node:sqlite`.** The tracker uses Node's built-in SQLite, so there are no native modules and no ABI rebuilds. Settings: WAL, `busy_timeout = 10s`, foreign keys on. Migrations are append-only and keyed on `PRAGMA user_version`.
- **Tables.**
  - Work items: `tickets`, `acceptance_criteria`, `deps` (kinds `blocks`, `parent`, `discovered-from`), `pending_deps` (links to a ticket an import has not brought yet), `comments` (kinds `note`, `handoff`, `review`, `system`).
  - People and runs: `sessions` holds transcript *pointers*, never transcripts. `agents` records who has been seen.
  - Infrastructure: `events`, `outbox`, `locks`, `kv`.
- **Snapshot.** `tickets.jsonl` holds one ticket per line in canonical JSON (sorted keys), sorted by id. It is rewritten atomically (tmp file plus rename) after every committed mutation. A write merges with the file on disk, under the database's write lock: a row that `import` would accept (a ticket this database lacks, or a newer copy) stays in the file, and stderr names it until it is imported. An older row loses to the database, and so does a row of a ticket that an import removed here, unless it is newer than the removed copy. The database itself changes only through `import`. A file with conflict markers, a torn line or an invalid row is left as it is: the mutation still succeeds, stderr names the line, and an explicit `agent-flow export` fails. `export --stdout` and `--out <file>` write the database alone. Git does not take the lock, so a pull during a write can still be overwritten. `.gitattributes` marks it `merge=union`. On a fresh clone the DB is rebuilt from it. `agent-flow import` merges a teammate's snapshot: the copy with the higher `version` wins, then the newer `updated_at`. An open copy never replaces a done or cancelled ticket; the import keeps the closed row and lists it under `conflicts`, since only `reopen` reopens a ticket. A closed copy replaces an open row of the same or a lower version; an open row with a higher version is kept, and the close is listed under `conflicts`. The `snapshot.imported` event records the conflicts, also when the import changed nothing else, and the rebuild on a fresh clone names them on stderr. When an imported ticket has the `external_key` of a local ticket that is not in the snapshot, the local one is removed. When two tickets in the snapshot claim one key, the one created first keeps it (then the lower id), so every PC picks the same one; the other keeps its row and links and only gives up the key. That moves its `updated_at` by 1 ms and leaves its `version`, so it replaces the same copy with the old key on another PC but never a real change there. Earlier versions left `updated_at` alone, so a local row without a key that otherwise equals its snapshot row claims the key again, by the same rule. `takeovers` lists both cases, with the ticket that holds the key when the import ends and the links a removed ticket had. Of several lines for one ticket, only the winning one is applied. A link to a ticket that is neither in the database nor in the snapshot is kept in `pending_deps`, listed under `pending_links` and still exported; the import that brings the ticket restores it and lists it under `restored_links`. Until then a pending `blocks` link counts as an open blocker.
- **Private names.** See [below](#private-names).
- **IDs** look like `<prefix>-<5 base36>`. They are hash-style, so tickets created on different branches or machines never collide.

### Private names

`tickets.jsonl` is committed, often to a public repository. Export removes machine paths by their shape, but a PC name, a private repository, a client or an address has no shape, so you list them in a file outside the repository:

```text
# ~/.agent-flow/private-words.txt
pc-1 = <a PC name>
lan-1 = <an address, with or without a port>
```

- **Export** writes `redacted-pc-1` for the first word, in every text field and also in rows another PC wrote. The database keeps the original, so the event log and its hashes don't change, and old notes are covered on the next write.
- **Matching** ignores case, hidden characters and the kind of hyphen or apostrophe, and also finds a word inside a longer one. A path with a listed word in it becomes `<path>` as a whole. A word needs at least 3 characters; write it without quotes, and put comments on their own line.
- **Labels** are yours: lower-case letters, digits and `-`. A label that repeats or would contain a listed word is refused. Keep a label when you edit the list, and copy the same file to every PC that exports; otherwise their snapshots differ.
- **`agent-flow check-snapshot`** exits 1 while a listed word is left. It names the ticket, the line and the label, never the word. A word in a ticket or criterion id is reported too (`private_id`), but export can't replace it. CI has no list, so run the check before you push.
- **Refusals.** A list inside the repository or one of its worktrees, one that `AGENT_FLOW_PRIVATE_WORDS` names but that is missing, or one that can't be read: `export` and `check-snapshot` fail, and other commands do their work but leave the file as it was. `import` then refuses a snapshot that has replaced words, because it would overwrite local text. Without a list, both commands say so and go on.
- **Import** keeps the local owner, branch, key, labels and similar fields when the incoming copy differs only by replaced words. Titles, bodies, criteria, notes and `created_by` of a newer copy arrive with the placeholder. A PC without the list, or that never had the original, keeps the placeholder everywhere.
- **Limits.** Only listed words are replaced, so still read what you publish. A word that is encoded (`%20`), spelled another way or split by other characters is not found. An agent-flow without the list may already have cut a name inside a path in half. Text already pushed stays in the history. An agent-flow version without this feature, such as a server that was not restarted, writes the names back.

## Concurrency

- Every mutation runs in `BEGIN IMMEDIATE`, so writers serialise on the SQLite write lock.
- **Claim** is a compare-and-set: `UPDATE … WHERE status='ready' AND (lease expired)`, and it only succeeds if exactly one row changed. The WIP check, dependency check and reap all happen inside the same transaction.
  - `test/cli.test.ts` spawns 8 processes racing for 5 tickets. Exactly 5 claims succeed, all on different tickets, and the other 3 get `NOT_FOUND`.
- **Leases** default to 30 minutes and are extended by `heartbeat`. The PostToolUse hook heartbeats every 5 minutes while the owner works. `reap()` runs lazily on reads and on a server timer.
- **Optimistic concurrency** for edits: `version` is incremented on every change, and `update(…, expectedVersion)` throws `VERSION_CONFLICT` if it doesn't match.
- **Worktree creation** is serialised through a TTL lock row. Parallel `git worktree add` races on `.git` locks; see anthropics/claude-code#55724 and #104026.

## Lifecycle rules (`src/core/states.ts`)

A single transition table decides which actions are legal from which statuses. Some actions need the owner, some need a reason, and `unblock` resolves dynamically: back to `in_progress` if the ticket has an owner, otherwise to `ready`. On top of the table, the store enforces these gates:

| Gate | Rule |
|---|---|
| claim | with `claims.home` set, only that host may claim (`NOT_CLAIM_HOME` elsewhere); heartbeat and release are not gated |
| submit | handoff note since claim (`requireHandoff`), DoD passed, no AC marked Failed |
| approve | every AC Verified (Verified requires evidence), approver ≠ owner (`allowSelfApprove`). An agent or system approver must also never have claimed, started or submitted the ticket, and must have recorded the latest `Verified` on every AC itself (`independentReview`, read from the event log). Humans approve on the owner's verdicts. |
| close | only when `requireReview` is off, or with `--force` from a human |
| reject | reason required; `rework_count++`; at `maxAttempts` the ticket goes to `blocked` with `needs-human`; a human `unblock`, or closing the ticket, drops the label |
| force | only `human:` and `system:` actors |

Submit runs the Definition of Done in the worktree that has the ticket's branch checked out, whichever folder the call came from, and the result names that folder (`dod.dir`). If that worktree's folder is gone, submit refuses and names it. If no worktree has the branch, the CLI uses the folder it was called from; MCP and the dashboard refuse, because their folder is only where the server was started. The event log records the result without the folder.

Actor kinds come from the actor prefix: `human:…`, `system:…`, and anything else (`claude:…`, `codex:…`) is an agent.

## Audit chain

Each event's hash is computed as follows:

```text
hash = sha256(prev_hash + canonical({seq, ts, actor, actor_kind, action, ticket_id, payload}))
```

The chain starts from a zero genesis hash. SQLite triggers reject `UPDATE` and `DELETE` on `events`. `agent-flow audit verify` re-hashes the whole chain and reports the first broken `seq`. Canonical JSON follows the same contract as synthet-agent-mailbox (`src/fabric/canonical.ts`).

## Security model

- **Dashboard and REST**
  - The server binds to loopback.
  - It rejects any non-loopback `Host` header with 421, which guards against DNS rebinding.
  - It sends a strict CSP (`script-src 'self'`, no inline script or style). Every value is rendered with `textContent`, because ticket text is written by agents and is untrusted.
  - Writes need `Authorization: Bearer <token>`: the hub token next to the workspace registry, or the target project's `.agent-flow/serve.json` (mode 0600). A project token cannot write to another project. Cross-origin writes are refused.
  - The hub opens each registered project at its exact root, so `AGENT_FLOW_HOME` and `AGENT_FLOW_DB` in the hub's environment cannot point every project at one database.
  - The GitHub webhook checks the `X-Hub-Signature-256` HMAC.
- **Hooks**
  - stdin is parsed with a permissive zod schema, and anything unexpected produces `{}`.
  - Hooks fail open on internal errors.
  - They never emit `permissionDecision: "allow"`; they only deny.
  - This follows the framework's `hook-loopback-safety` rules.
- **MCP**
  - Every tool input is validated with zod.
  - Tools carry read and write annotations.
  - Destructive and bulk tools (`flow_cancel`, `flow_reopen`, `flow_import_tasks`) need `confirmed: true`.
  - Errors are structured as `{code, message, details, retryable, next_steps}`.
- **Outbound data**
  - Mailbox messages carry ids, titles and reasons, never ticket bodies.
  - Swarm prompts and GitHub bodies go through secret redaction (ported from synthet-agent-swarm).
