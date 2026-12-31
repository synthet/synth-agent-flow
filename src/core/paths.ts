import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const FLOW_DIRNAME = ".agent-flow";

export interface FlowPaths {
  /** Project root (main worktree root, so every worktree shares one tracker). */
  root: string;
  dir: string;
  db: string;
  config: string;
  snapshot: string;
  stopFile: string;
  loopFile: string;
  serveFile: string;
}

export function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/**
 * True when `a` and `b` name the same directory: real paths where they exist (symlinks, `subst` drives, 8.3 short
 * names), case-insensitive on Windows, trailing separators ignored.
 */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let r = path.resolve(p);
    try {
      r = realpathSync.native(r);
    } catch {
      // A path that doesn't exist yet compares as written.
    }
    r = r.replace(/[\\/]+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/**
 * Resolve the tracker root:
 * 1. `AGENT_FLOW_HOME` (a project directory) wins.
 * 2. Inside git: the directory that owns the common `.git` dir, so linked worktrees share the DB.
 * 3. Otherwise walk up looking for `.agent-flow/`; fall back to cwd.
 *
 * The walk stops at the home folder without checking it: `~/.agent-flow` holds user-level state (the workspace
 * registry and the hub token), not a project tracker, and nothing above home is a project. Without this, any non-git folder under home, the OS temp dir included, resolved
 * to home, and `init` there turned the home folder into a tracker that every such folder then shared.
 */
export function resolveRoot(cwd: string = process.cwd(), opts: { home?: string } = {}): string {
  const explicit = process.env.AGENT_FLOW_HOME;
  if (explicit) return path.resolve(explicit);
  const userHome = opts.home ?? os.homedir();
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common) {
    if (path.basename(common) === ".git") return path.dirname(common);
    const top = git(cwd, ["rev-parse", "--show-toplevel"]);
    if (top) return top;
  }
  let dir = path.resolve(cwd);
  for (;;) {
    if (samePath(dir, userHome)) return path.resolve(cwd);
    if (existsSync(path.join(dir, FLOW_DIRNAME))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(cwd);
    dir = parent;
  }
}

/** `exact` ignores `AGENT_FLOW_DB`, for a process (the dashboard hub) that opens several projects. */
export function flowPaths(root: string, opts: { exact?: boolean } = {}): FlowPaths {
  const dir = path.join(root, FLOW_DIRNAME);
  return {
    root,
    dir,
    db: !opts.exact && process.env.AGENT_FLOW_DB ? path.resolve(process.env.AGENT_FLOW_DB) : path.join(dir, "flow.db"),
    config: path.join(dir, "config.json"),
    snapshot: path.join(dir, "tickets.jsonl"),
    stopFile: path.join(dir, "STOP"),
    loopFile: path.join(dir, "loop.json"),
    serveFile: path.join(dir, "serve.json"),
  };
}

/** Current branch of the worktree that contains `cwd` (not necessarily the root). */
export function currentBranch(cwd: string = process.cwd()): string | null {
  const b = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return b && b !== "HEAD" ? b : null;
}

/** Every worktree of the repository that contains `cwd`, the main one included. Git still lists one whose folder is gone. */
export function worktrees(cwd: string): Array<{ dir: string; branch: string | null; exists: boolean }> {
  const out = git(cwd, ["worktree", "list", "--porcelain"]);
  if (!out) return [];
  return out.split(/\r?\n\r?\n/).flatMap((entry) => {
    const dir = /^worktree (.+)$/m.exec(entry)?.[1];
    if (!dir) return [];
    // `.git`, not the folder alone: an unrelated folder can have taken the place of a removed worktree.
    return [{ dir, branch: /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1] ?? null, exists: existsSync(path.join(dir, ".git")) }];
  });
}

export function worktreeTop(cwd: string = process.cwd()): string | null {
  return git(cwd, ["rev-parse", "--show-toplevel"]);
}
