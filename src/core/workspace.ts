import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig, loadConfig, saveConfig, type FlowConfig } from "./config.js";
import { FlowError } from "./errors.js";
import { flowPaths, git, resolveRoot, samePath, type FlowPaths } from "./paths.js";
import { loadPrivateWords } from "./private-words.js";
import { FlowStore } from "./store.js";

export interface Workspace {
  paths: FlowPaths;
  config: FlowConfig;
  store: FlowStore;
  close(): void;
}

export function isInitialized(root: string): boolean {
  return existsSync(flowPaths(root).config);
}

/**
 * Open the tracker for `cwd`. If the DB is missing but a committed `tickets.jsonl` exists
 * (fresh clone), the DB is rebuilt from the snapshot.
 */
export function openWorkspace(cwd: string = process.cwd(), opts: { requireInit?: boolean } = {}): Workspace {
  return openPaths(flowPaths(resolveRoot(cwd)), opts.requireInit !== false);
}

/**
 * Open the tracker at exactly `root`, ignoring `AGENT_FLOW_HOME` and `AGENT_FLOW_DB`. The dashboard hub uses this for
 * every registered project, so one process's overrides cannot point all of them at the same database.
 */
export function openWorkspaceAt(root: string): Workspace {
  return openPaths(flowPaths(path.resolve(root), { exact: true }), true);
}

function openPaths(paths: FlowPaths, requireInit: boolean): Workspace {
  const root = paths.root;
  if (requireInit && !existsSync(paths.config)) {
    throw new FlowError("NOT_INITIALIZED", `no .agent-flow/ in ${root}`, { nextSteps: ["agent-flow init"] });
  }
  const config = loadConfig(paths.config);
  const fresh = !existsSync(paths.db);
  const store = FlowStore.open(paths.db, { config, snapshotPath: paths.snapshot, privateWords: () => loadPrivateWords(root) });
  if (fresh && existsSync(paths.snapshot)) {
    const { conflicts } = store.importSnapshot(readFileSync(paths.snapshot, "utf8"), "system:bootstrap");
    store.reportConflicts(path.basename(paths.snapshot), conflicts);
  }
  return { paths, config, store, close: () => store.close() };
}

/**
 * The repo's default branch: `origin/HEAD` when the remote set it, else an existing local `main` or `master`, else `main`.
 * The pre-tool push guard, worktree bases and PR bases all read it, so a wrong guess leaves `master` unguarded.
 */
export function detectDefaultBranch(root: string): string {
  const remote = git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (remote) return remote.replace(/^origin\//, "");
  for (const b of ["main", "master"]) if (git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`])) return b;
  return "main";
}

export function initWorkspace(
  cwd: string,
  overrides: Partial<FlowConfig> = {},
  opts: { home?: string; allowHome?: boolean } = {},
): { paths: FlowPaths; created: boolean } {
  const home = opts.home ?? os.homedir();
  const root = resolveRoot(cwd, { home });
  // Naming the root explicitly (AGENT_FLOW_HOME, or --allow-home) is a choice; landing on home from a cwd is an accident.
  const explicit = Boolean(process.env.AGENT_FLOW_HOME) || opts.allowHome === true;
  if (samePath(root, home) && !explicit) {
    throw new FlowError("INVALID_ARGUMENT", `refusing to initialise the home folder ${root}: its .agent-flow/ holds the user-level workspace registry`, {
      nextSteps: [
        "run agent-flow init inside a project (a git repository)",
        "to put a tracker in your home folder anyway, name it explicitly: --allow-home, or AGENT_FLOW_HOME=<home>",
      ],
    });
  }
  const paths = flowPaths(root);
  const created = !existsSync(paths.config);
  mkdirSync(paths.dir, { recursive: true });
  if (created) saveConfig(paths.config, defaultConfig({ defaultBranch: detectDefaultBranch(root), ...overrides }));
  const gi = path.join(paths.dir, ".gitignore");
  if (!existsSync(gi)) {
    writeFileSync(
      gi,
      [
        "# agent-flow local state (the committed record is tickets.jsonl + config.json)",
        "flow.db",
        "flow.db-*",
        "serve.json",
        "loop.json",
        "STOP",
        "*.tmp",
        "# Keep the committed record visible even when a root .gitignore ignores config.json or *.jsonl.",
        "!config.json",
        "!tickets.jsonl",
        "",
      ].join("\n"),
    );
  }
  // Union merges keep the line-per-ticket snapshot readable, and eol=lf matches what the snapshot writer emits, so autocrlf checkouts stay clean.
  const ga = path.join(root, ".gitattributes");
  const rule = ".agent-flow/tickets.jsonl text eol=lf merge=union\n";
  if (!existsSync(ga) || !readFileSync(ga, "utf8").includes(".agent-flow/tickets.jsonl")) appendFileSync(ga, rule);
  const ws = openWorkspace(root);
  ws.store.writeSnapshot(paths.snapshot);
  ws.close();
  return { paths, created };
}

/** The actor id of a Claude Code session. The hooks, the CLI and the MCP server share it, or one session holds tickets under two ids. */
export function claudeActor(sessionId: string): string {
  return `claude:${sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "session"}`;
}

/** Resolve the actor id: explicit → env → harness:session → `human:$USER`. */
export function resolveActor(explicit?: string | null): string {
  if (explicit) return explicit;
  const env = process.env.AGENT_FLOW_ACTOR;
  if (env) return env;
  const session = process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID;
  if (session) return claudeActor(session);
  if (process.env.CODEX_SESSION_ID) return `codex:${process.env.CODEX_SESSION_ID.slice(0, 12)}`;
  return localHuman();
}

/** The local user as a human actor: `human:$USER`. */
export function localHuman(): string {
  return `human:${process.env.USER || process.env.USERNAME || "local"}`;
}
