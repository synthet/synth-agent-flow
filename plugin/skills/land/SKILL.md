---
name: land
description: Land the plane at the end of a session — sync the tracker, push branches, write handoff notes for every ticket you hold, release what you won't finish, export the snapshot. Use when the user says "wrap up the session", "land the plane", "I'm done for today", or before context runs out. Only in projects with an `.agent-flow/` folder.
capability: "end-of-session handoff"
side_effect_level: local_write
approval_required: false
requires_tools: "agent-flow CLI, git"
output_schema: "Per-ticket state summary."
risk_class: low
---

# task:land — leave a clean starting point

1. List what you hold: `agent-flow list --mine --status claimed,in_progress,review,blocked`.
2. For each ticket still `claimed` or `in_progress`:
   - Commit work in progress on its branch and push it (`git push origin <branch>`).
   - Write a handoff: `agent-flow note <id> --handoff "Changed … | Decisions … | Left … | Gotchas … | Next step …"`.
   - If you will not continue it, release it: `agent-flow release <id> --reason "<state it is in>"`. The handoff stays for the next agent.
3. File any discovered work you noted but did not file yet: `agent-flow create … --discovered-from <id>`.
4. Write the snapshot (`agent-flow export`) and commit `.agent-flow/tickets.jsonl` if the project tracks it.
   **In a public repository, never commit the export as it is.** It holds every local note, and what you push stays in the
   public history. Work on copies in a scratch folder:
   - Import the published list first (`git show origin/<default>:.agent-flow/tickets.jsonl` into a file, then
     `agent-flow import <file>`), then write the new one with `agent-flow export --out <file>`.
   - Compare the two ticket by ticket. When a ticket has the same `version` in both, keep the published line: it usually
     differs only in private names that were removed before publishing.
   - Search each new or newer ticket for PC and user names, addresses, local paths and private project names. On a hit,
     hold the ticket back: keep its published line, or leave a new ticket out.
   - Check that no published ticket id is missing, and run `agent-flow check-snapshot <file>`.
   - Commit the result in a worktree of `origin/<default>`. Search the added lines once more, and push only when nothing is found.
   - Name the tickets you held back in the report. The working copy still holds them, so nobody should commit it directly.
     Other PCs won't get them, and `agent-flow import` skips links to them.
5. Report a table of ticket → state → next step.
