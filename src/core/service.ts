import { runDod, type DodResult } from "./dod.js";
import { FlowError } from "./errors.js";
import { slugify } from "./ids.js";
import { currentBranch, worktrees, worktreeTop } from "./paths.js";
import type { ReadyFilter, Ticket } from "./types.js";
import type { Workspace } from "./workspace.js";
import type { Action } from "./states.js";
import type { McpOpener } from "../integrations/mcp-client.js";
import type { JevReview } from "../integrations/jev.js";

/**
 * Lifecycle operations shared by CLI, MCP and REST. The store enforces the rules; this layer adds the
 * side-effecting bits (running DoD commands, naming branches).
 */

export function branchFor(pattern: string, t: Pick<Ticket, "id" | "title" | "type">): string {
  return pattern
    .replace("{id}", t.id)
    .replace("{slug}", slugify(t.title, 32))
    .replace("{type}", t.type);
}

export function claimTicket(
  ws: Workspace,
  id: string | null,
  actor: string,
  opts: { filter?: ReadyFilter; leaseMinutes?: number } = {},
): Ticket {
  const t = ws.store.claim(id, actor, opts);
  if (!t.branch) return ws.store.update(t.id, { branch: branchFor(ws.config.branchPattern, t) }, actor);
  return t;
}

export async function checkDod(ws: Workspace, cwd: string): Promise<DodResult> {
  const dir = worktreeTop(cwd) ?? cwd;
  return runDod(ws.config.dod, dir, ws.config.dodTimeoutMs);
}

/** What a surface tells its caller about a DoD run: the result and the folder, without each command's output. */
export type DodReport = Pick<DodResult, "passed" | "summary" | "dir">;

export interface SubmitFolder {
  /** Where the caller stands. */
  cwd?: string;
  /** `cwd` is only where a long-lived server was started, so it says nothing about where the ticket's work is. */
  serverCwd?: boolean;
}

/**
 * The folder whose code a submit must test: the worktree that has the ticket's branch checked out. When none has it, a
 * folder the caller chose still counts (the work may be on a branch with another name); a server's own folder does not.
 */
function dodFolder(ws: Workspace, id: string, opts: SubmitFolder): string {
  const cwd = opts.cwd ?? process.cwd();
  const t = ws.store.get(id);
  const branch = t.branch ?? branchFor(ws.config.branchPattern, t);
  const here = worktreeTop(cwd);
  if (here && currentBranch(here) === branch) return here;
  // `cwd` first: AGENT_FLOW_HOME can keep the tracker outside the repository that holds the code.
  const all = [cwd, ws.paths.root].map(worktrees).find((list) => list.length) ?? [];
  if (!all.length) return cwd; // not a git repository: there is only one copy of the code
  const having = all.filter((w) => w.branch === branch);
  const live = having.find((w) => w.exists);
  if (live) return live.dir;
  if (having[0]) {
    const { dir } = having[0];
    throw new FlowError("GATE_FAILED", `the Definition of Done did not run: ${branch} is checked out in ${dir}, and that worktree no longer exists`, {
      details: { branch, dir },
      nextSteps: [`check the branch out again: git worktree prune, then git worktree add "${dir}" ${branch}`, `agent-flow submit ${id}`],
    });
  }
  if (!opts.serverCwd) return here ?? cwd;
  throw new FlowError("GATE_FAILED", `the Definition of Done did not run: no worktree has ${branch} checked out, so the server cannot tell which folder holds the work`, {
    details: { branch },
    nextSteps: [
      `check ${branch} out in a worktree, then submit again`,
      `or submit from the folder that holds the work: agent-flow -C <folder> submit ${id}`,
    ],
  });
}

export async function submitTicket(
  ws: Workspace,
  id: string,
  actor: string,
  opts: { skipDod?: boolean; force?: boolean; jevOpen?: McpOpener } & SubmitFolder = {},
): Promise<{ ticket: Ticket; dod: DodResult | null; jev?: JevReview | { error: string } }> {
  let dod: DodResult | null = null;
  if (!opts.skipDod && ws.config.dod.length) dod = await checkDod(ws, dodFolder(ws, id, opts));
  const ticket = ws.store.transition(id, "submit", actor, {
    force: opts.force,
    dod: dod ? { passed: dod.passed, summary: dod.summary, dir: dod.dir } : undefined,
  });
  if (!ws.config.jev.onSubmit) return { ticket, dod };
  // Opt-in advisory review. It runs after the submit has committed and fails open.
  const { jevAfterSubmit } = await import("../integrations/jev.js");
  return { ticket, dod, jev: await jevAfterSubmit(ws, id, opts.jevOpen) };
}

/** `dod` is set for a submit only, and null when no commands ran (none configured, or skipped). */
export async function applyAction(
  ws: Workspace,
  id: string,
  action: Action,
  actor: string,
  opts: { reason?: string; unblockCondition?: string; force?: boolean; skipDod?: boolean } & SubmitFolder = {},
): Promise<{ ticket: Ticket; dod?: DodReport | null }> {
  if (action === "claim") return { ticket: claimTicket(ws, id, actor) };
  if (action === "submit") {
    const { ticket, dod } = await submitTicket(ws, id, actor, opts);
    return { ticket, dod: dod && { passed: dod.passed, summary: dod.summary, dir: dod.dir } };
  }
  return { ticket: ws.store.transition(id, action, actor, opts) };
}
