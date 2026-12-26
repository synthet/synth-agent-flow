import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The quick check in front of the pre-tool and post-tool hooks, which run around every shell command. It answers only
 * "the hook has nothing to say or do here"; anything else goes the full way. It never denies.
 *
 * This file imports Node built-ins only: the plugin's hook.mjs loads it before the tracker, zod or SQLite.
 * Every command pattern of the two hooks lives here and is imported by index.ts. A new check on the command in preTool
 * or postTool needs its pattern in PRE_TOOL or POST_TOOL, or the hook never sees the command.
 */

export const DANGEROUS: Array<{ re: RegExp; why: string }> = [
  { re: /\bgit\s+push\b[^|;&]*\s(--force(?!-with-lease)|-f\b|\+\S+)/, why: "force-push rewrites shared history; use --force-with-lease on your own ticket branch if you must" },
  { re: /\bgit\s+branch\s+-D\s+(main|master|develop)\b/, why: "deleting a protected branch" },
  { re: /\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\$HOME)(\s|$|\/\s|\/\*)/, why: "recursive delete of / or home" },
  { re: /\bgit\s+(reset\s+--hard\s+origin\/(main|master)|clean\s+-[a-z]*x)/, why: "discards work irreversibly" },
];
export const GIT_PUSH_RE = /\bgit\s+push\b/;
export const GIT_COMMIT_RE = /\bgit\s+commit\b/;
export const GH_PR_CREATE_RE = /\bgh\s+pr\s+create\b/;
export const CLAIM_RE = /\b(agent-flow|af)\s+claim\b/;
/** Every "rm -r <path>" in a command. A lookahead, so that the outer match of "rm -r $(rm -r /x)" does not swallow the inner one. */
export const RM_R_RE = /(?=\brm\s+-[a-z]*r[a-z]*\s+([^\s;&|]+))/g;

const PRE_TOOL = [...DANGEROUS.map((d) => d.re), GIT_PUSH_RE, GIT_COMMIT_RE, CLAIM_RE, RM_R_RE];
const POST_TOOL = [GIT_COMMIT_RE, GH_PR_CREATE_RE];
/** search() ignores lastIndex, which test() would carry over between calls for a /g pattern. */
const matches = (command: string, patterns: RegExp[]) => patterns.some((re) => command.search(re) !== -1);

/** The full post-tool hook runs at least this often in a session, whatever the marker says. */
const QUIET_MS = 60_000;

/** One small file per session, next to the workspace registry. AGENT_FLOW_REGISTRY=off turns it off, too. */
function quietFile(sessionId: unknown, env: NodeJS.ProcessEnv): string | null {
  const reg = env.AGENT_FLOW_REGISTRY;
  if (reg?.toLowerCase() === "off" || typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{8,200}$/.test(sessionId)) return null;
  return path.join(reg ? path.dirname(path.resolve(reg)) : path.join(os.homedir(), ".agent-flow"), "hook-quiet", sessionId);
}

/** After a full post-tool run: nothing is due in this session and folder before `until`. */
export function markQuiet(sessionId: string | undefined, cwd: string, until: number, env: NodeJS.ProcessEnv): void {
  const file = quietFile(sessionId, env);
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ cwd, until: Math.min(until, Date.now() + QUIET_MS) }));
  } catch {
    /* without the marker the next call goes the full way */
  }
}

/** At the end of a session: drop its marker, and those of sessions that ended without this hook. */
export function clearQuiet(sessionId: string | undefined, env: NodeJS.ProcessEnv): void {
  const file = quietFile(sessionId, env);
  if (!file) return;
  try {
    rmSync(file, { force: true });
    const dir = path.dirname(file);
    for (const name of readdirSync(dir)) {
      if (Date.now() - statSync(path.join(dir, name)).mtimeMs > 86_400_000) rmSync(path.join(dir, name), { force: true });
    }
  } catch {
    /* nothing to clear */
  }
}

function isQuiet(sessionId: unknown, cwd: unknown, env: NodeJS.ProcessEnv): boolean {
  const file = quietFile(sessionId, env);
  if (!file) return false;
  try {
    const mark = JSON.parse(readFileSync(file, "utf8")) as { cwd?: unknown; until?: unknown };
    const left = typeof mark.until === "number" ? mark.until - Date.now() : 0;
    return left > 0 && left <= QUIET_MS && typeof cwd === "string" && mark.cwd === cwd;
  } catch {
    return false;
  }
}

/** True only when the hook would print {} and has nothing to record. Input it does not recognise is false. */
export function certainlySilent(event: string, input: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!input || typeof input !== "object") return false;
  const { tool_name, tool_input, session_id, cwd } = input as Record<string, unknown>;
  const command = tool_input && typeof tool_input === "object" ? (tool_input as Record<string, unknown>).command : undefined;
  if (event === "pre-tool") return tool_name === "Bash" && typeof command === "string" && !matches(command, PRE_TOOL);
  if (event !== "post-tool" || typeof tool_name !== "string") return false;
  if (tool_name === "Bash" && (typeof command !== "string" || matches(command, POST_TOOL))) return false;
  return isQuiet(session_id, cwd, env);
}
