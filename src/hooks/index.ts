import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { primeContext } from "../core/context.js";
import { runDod } from "../core/dod.js";
import { ticketIdFromBranch } from "../core/ids.js";
import { actorKind } from "../core/store.js";
import { currentBranch, resolveRoot, worktreeTop, flowPaths } from "../core/paths.js";
import type { Ticket } from "../core/types.js";
import { claudeActor, isInitialized, openWorkspace, type Workspace } from "../core/workspace.js";
import { execFileSync } from "node:child_process";
import { attachNotifiers, flushOutbox } from "../integrations/notify.js";
import { maybeReconcile } from "../integrations/github.js";

/**
 * Claude Code hook handlers (`agent-flow hook <event>`).
 *
 * Safety rules (synthet-code-framework `hook-loopback-safety`):
 * - stdin is untrusted: parsed with a permissive zod schema; anything unexpected → `{}`.
 * - internal errors fail OPEN for advisory hooks (emit `{}`, exit 0) — a broken tracker must never wedge the agent.
 * - hooks never return `permissionDecision: "allow"`; they only deny/ask or stay silent.
 */

export const HOOK_EVENTS = [
  "session-start",
  "pre-tool",
  "post-tool",
  "post-tool-failure",
  "stop",
  "stop-failure",
  "task-completed",
  "pre-compact",
  "session-end",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookResult {
  stdout: string;
  stderr?: string;
  code: number;
}

const inputSchema = z
  .object({
    session_id: z.string().max(200).optional(),
    transcript_path: z.string().max(4096).optional(),
    cwd: z.string().max(4096).optional(),
    hook_event_name: z.string().max(100).optional(),
    source: z.string().max(50).optional(),
    reason: z.string().max(200).optional(),
    trigger: z.string().max(50).optional(),
    tool_name: z.string().max(200).optional(),
    tool_input: z.record(z.string(), z.unknown()).optional(),
    tool_response: z.unknown().optional(),
    stop_hook_active: z.boolean().optional(),
    error: z.unknown().optional(),
    error_type: z.string().max(200).optional(),
  })
  .passthrough();
export type HookInput = z.infer<typeof inputSchema>;

export interface LoopState {
  active: boolean;
  started_at: string;
  max_tickets: number;
  label: string | null;
  actor: string | null;
  halted?: string | null;
  blocks?: number;
  last_seq?: number;
  contract?: Record<string, unknown>;
}

const SILENT: HookResult = { stdout: "{}", code: 0 };
const json = (v: unknown): HookResult => ({ stdout: JSON.stringify(v), code: 0 });

export function hookActor(input: HookInput, env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_FLOW_ACTOR) return env.AGENT_FLOW_ACTOR;
  return claudeActor(input.session_id ?? "");
}

/** The program whose hooks are running. Claude Code sets nothing; the plugin's Antigravity adapter names itself. */
function hookHarness(env: NodeJS.ProcessEnv): string {
  return env.AGENT_FLOW_HARNESS === "antigravity" ? "antigravity" : "claude";
}

export function readLoop(ws: Workspace): LoopState | null {
  if (!existsSync(ws.paths.loopFile)) return null;
  try {
    return JSON.parse(readFileSync(ws.paths.loopFile, "utf8")) as LoopState;
  } catch {
    return null;
  }
}

/**
 * The loop that drives `actor`. One that a session armed drives only that session: any other in the project is neither told
 * to continue it nor able to halt it. One that a human armed names no session and drives them all.
 */
function loopFor(ws: Workspace, actor: string): LoopState | null {
  const loop = readLoop(ws);
  return loop?.actor && loop.actor !== actor ? null : loop;
}

export function writeLoop(ws: Workspace, state: LoopState): void {
  writeFileSync(ws.paths.loopFile, `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * How many tickets of the loop's budget are spent, seen from `actor`: tickets it submitted or closed since the loop was
 * armed, each counted once however often it was rejected and submitted again. One it holds again (a rejection, an answered
 * escalation) is not finished. A loop a human armed names no session, so the tickets of every agent session count there:
 * whichever session goes on gets only what is left. This is no hard limit: a ticket that another session has claimed but not
 * submitted yet is not counted, so sessions that work in parallel can go past `max_tickets`.
 */
export function loopTicketsDone(ws: Workspace, loop: LoopState, actor: string): number {
  const started = Date.parse(loop.started_at);
  const done = new Set(
    ws.store
      .events({ limit: 10_000, order: "desc" })
      .filter((e) => (loop.actor ? e.actor === actor : e.actor_kind === "agent") && Date.parse(e.ts) >= started && ["ticket.submitted", "ticket.closed"].includes(e.action))
      .map((e) => e.ticket_id),
  );
  // A human holds no tickets: for them, one that any session holds is unfinished.
  const owner = actorKind(actor) === "agent" ? actor : undefined;
  for (const t of ws.store.list({ owner, status: ["claimed", "in_progress"] })) done.delete(t.id);
  return done.size;
}

/** The Stop hook continues a loop at most this often, whatever it finishes. */
export function loopMaxBlocks(loop: LoopState): number {
  return loop.max_tickets * 6;
}

function boundTicket(ws: Workspace, cwd: string, actor: string): Ticket | null {
  const branch = currentBranch(cwd);
  const id = branch ? ticketIdFromBranch(branch, ws.config.prefix) : null;
  if (id && ws.store.exists(id)) return ws.store.get(id);
  const mine = ws.store.list({ owner: actor, status: ["claimed", "in_progress"] });
  return mine[0] ?? null;
}

function hasHandoffSinceClaim(ws: Workspace, t: Ticket): boolean {
  const since = t.claimed_at ? Date.parse(t.claimed_at) : 0;
  return !!ws.store.db
    .prepare("SELECT 1 FROM comments WHERE ticket_id = ? AND kind = 'handoff' AND created_at >= ? LIMIT 1")
    .get(t.id, since);
}

// ───────────────────────────── handlers ─────────────────────────────

function sessionStart(ws: Workspace, input: HookInput, env: NodeJS.ProcessEnv): HookResult {
  const cwd = input.cwd ?? process.cwd();
  const actor = hookActor(input, env);
  ws.store.reap();
  const harness = hookHarness(env);
  ws.store.seenAgent(actor, harness);
  // Persist the actor for later Bash calls so CLI writes match hook/MCP identity.
  if (env.CLAUDE_ENV_FILE && !env.AGENT_FLOW_ACTOR) {
    try {
      appendFileSync(env.CLAUDE_ENV_FILE, `export AGENT_FLOW_ACTOR=${actor}\n`);
    } catch {
      /* not fatal */
    }
  }
  const branch = currentBranch(cwd);
  const bound = boundTicket(ws, cwd, actor);
  if (input.session_id) {
    ws.store.recordSession({
      session_id: input.session_id,
      ticket_id: bound?.id ?? null,
      harness,
      actor,
      transcript_path: input.transcript_path ?? null,
      branch,
      reason: input.source ?? "startup",
    });
  }
  const loop = loopFor(ws, actor);
  const res = primeContext(ws.store, { branch, actor, ticketId: bound?.id, label: loop?.active ? loop.label : null, maxChars: 7000 });
  // Only Claude Code gives later shell commands the actor (CLAUDE_ENV_FILE). Elsewhere the CLI would act as the user.
  const cliActor =
    harness === "claude"
      ? "the CLI picks it up from AGENT_FLOW_ACTOR"
      : `and add \`--actor ${actor}\` to every agent-flow command, because without it the CLI acts as the user`;
  const lines = [res.text, "", `Your agent-flow actor id is \`${actor}\` (pass it as \`actor\` to flow_* MCP tools; ${cliActor}).`];
  if (loop?.active) {
    lines.push(
      `Autonomous loop is ACTIVE (max ${loop.max_tickets} tickets${loop.label ? `, label ${loop.label}` : ""}). Follow the task:loop skill; ` +
        "create .agent-flow/STOP to halt.",
    );
  }
  return json({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: lines.join("\n") } });
}

const DANGEROUS: Array<{ re: RegExp; why: string }> = [
  { re: /\bgit\s+push\b[^|;&]*\s(--force(?!-with-lease)|-f\b|\+\S+)/, why: "force-push rewrites shared history; use --force-with-lease on your own ticket branch if you must" },
  { re: /\bgit\s+branch\s+-D\s+(main|master|develop)\b/, why: "deleting a protected branch" },
  { re: /\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\$HOME)(\s|$|\/\s|\/\*)/, why: "recursive delete of / or home" },
  { re: /\bgit\s+(reset\s+--hard\s+origin\/(main|master)|clean\s+-[a-z]*x)/, why: "discards work irreversibly" },
];

function preTool(ws: Workspace, input: HookInput, env: NodeJS.ProcessEnv): HookResult {
  if (input.tool_name !== "Bash") return SILENT;
  const command = String((input.tool_input as { command?: unknown } | undefined)?.command ?? "");
  if (!command) return SILENT;
  const deny = (reason: string) =>
    json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `agent-flow: ${reason}` } });
  for (const d of DANGEROUS) if (d.re.test(command)) return deny(d.why);
  const def = ws.config.defaultBranch;
  const cwd = input.cwd ?? process.cwd();
  // Remember HEAD before a commit, so post-tool can tell a real commit from a failed one.
  if (GIT_COMMIT_RE.test(command)) ws.store.setKv(preHeadKey(input), gitHead(cwd) ?? "");
  if (/\bgit\s+push\b/.test(command)) {
    const explicit = new RegExp(`\\bgit\\s+push\\b[^|;&]*\\s(\\S+:)?(refs/heads/)?${def}(\\s|$)`).test(command);
    const onDefault = currentBranch(cwd) === def && !/\s[\w/.-]+:[\w/.-]+/.test(command) && !/--set-upstream|-u\s/.test(command);
    if (explicit || (onDefault && /\bgit\s+push\s*($|origin\s*$)/.test(command.trim()))) {
      return deny(`direct pushes to ${def} are not allowed; push your ticket branch and open a PR (Refs <ticket-id>)`);
    }
  }
  if (/\b(agent-flow|af)\s+claim\b/.test(command)) {
    const actor = hookActor(input, env);
    const mine = ws.store.list({ owner: actor, status: ["claimed", "in_progress"] });
    if (mine.length >= ws.config.wip.perAgent) {
      return deny(`WIP limit: you already hold ${mine.map((t) => t.id).join(", ")}. Submit or release it before claiming more.`);
    }
  }
  if (onlyRemovesInContainers(command)) return SILENT;
  for (const rm of command.matchAll(RM_R_RE)) {
    // Compare canonical paths: git reports the worktree top as a realpath (macOS /var → /private/var,
    // or any symlinked checkout), so the target must be resolved the same way before the prefix check.
    const top = canonicalPath(worktreeTop(cwd) ?? cwd);
    const target = canonicalPath(path.resolve(cwd, rm[1].replace(/^~(?=\/|$)/, env.HOME ?? "~")));
    if (!target.startsWith(top + path.sep) && target !== top) return deny(`rm -r outside the worktree (${target})`);
  }
  return SILENT;
}

/** Every "rm -r <path>" in a command. A lookahead, so that the outer match of "rm -r $(rm -r /x)" does not swallow the inner one. */
const RM_R_RE = /(?=\brm\s+-[a-z]*r[a-z]*\s+([^\s;&|]+))/g;

/** Plain words and the separators && || ; | and newline. Quotes, $, backticks, redirects, globs, backslashes and the like are not parsed here. */
const PLAIN_COMMAND_RE = /^[\w .\/:=@%+,\-\t\n;&|]*$/;
const DOCKER_EXEC_FLAG_RE = /^(-[itd]+|--interactive|--tty|--detach|--privileged|--(user|workdir|env)=.+)$/;
const DOCKER_EXEC_VALUE_OPTIONS = new Set(["-u", "--user", "-w", "--workdir", "-e", "--env"]);

/**
 * True only when every rm in the command certainly runs inside a container ("docker exec [options] <container> rm …"),
 * where its paths are not host paths. Anything not recognised is false, and the host check then reads the whole command:
 * it cannot read every form of rm, so an rm left outside docker exec must not profit from the one that was recognised.
 */
function onlyRemovesInContainers(command: string): boolean {
  if (!PLAIN_COMMAND_RE.test(command)) return false;
  const segments = command.split(/&&|\|\||[;|\n]/);
  if (segments.some((s) => s.includes("&"))) return false; // a background "&" or "|&"
  const rest = segments.filter((s) => !isDockerExecRm(s));
  return rest.length < segments.length && !rest.some((s) => /\brm\b/i.test(s));
}

function isDockerExecRm(segment: string): boolean {
  const words = segment.trim().split(/[ \t]+/);
  if (words[0] !== "docker" || words[1] !== "exec") return false;
  let i = 2;
  for (; words[i]?.startsWith("-"); i++) {
    if (DOCKER_EXEC_FLAG_RE.test(words[i])) continue;
    if (!DOCKER_EXEC_VALUE_OPTIONS.has(words[i]) || !words[i + 1] || words[i + 1].startsWith("-")) return false;
    i++;
  }
  return /^[A-Za-z0-9][\w.-]*$/.test(words[i] ?? "") && words[i + 1] === "rm";
}

/** realpath of the nearest existing ancestor, with the not-yet-existing remainder re-appended. */
function canonicalPath(p: string): string {
  const abs = path.resolve(p);
  let head = abs;
  const rest: string[] = [];
  while (!existsSync(head)) {
    const parent = path.dirname(head);
    if (parent === head) return abs;
    rest.unshift(path.basename(head));
    head = parent;
  }
  try {
    return path.join(realpathSync.native(head), ...rest); // .native: the JS version keeps Windows 8.3 names (RUNNER~1), and git reports long ones
  } catch {
    return abs;
  }
}

const GIT_COMMIT_RE = /\bgit\s+commit\b/;
const GH_PR_CREATE_RE = /\bgh\s+pr\s+create\b/;

const preHeadKey = (input: HookInput) => `prehead:${input.session_id ?? "session"}`;

function gitHead(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/** Advisory reminder (never a decision) when an agent commits or opens a PR in a tracked repo while holding no ticket. */
function untrackedNudge(ws: Workspace, input: HookInput, cwd: string, actor: string, command: string): HookResult {
  if (!ws.config.hooks.untrackedNudge || input.tool_name !== "Bash") return SILENT;
  const held = ws.store.list({ owner: actor, status: ["claimed", "in_progress"] });
  if (held.length) return SILENT;
  let trigger = GH_PR_CREATE_RE.test(command);
  if (!trigger && GIT_COMMIT_RE.test(command) && !isInterrupted(input.tool_response)) {
    // Bash tool_response has no exit code: a real commit is one where HEAD moved since pre-tool recorded it.
    const before = ws.store.getKv(preHeadKey(input));
    const head = gitHead(cwd);
    trigger = before !== null && !!head && head !== before;
  }
  if (!trigger) return SILENT;
  const once = `nudge:untracked:${input.session_id ?? actor}`;
  if (ws.store.getKv(once)) return SILENT;
  ws.store.setKv(once, new Date().toISOString());
  return json({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext:
        "agent-flow: this repo is tracked but you hold no ticket. Create or claim one " +
        "(MCP: `flow_create {title, acceptance, ready: true}`, then `flow_claim {id}`; " +
        'CLI: `agent-flow create "<title>" --ready --ac "<result>"`, then `agent-flow claim <id>`), and put `Refs <id>` in the PR body.',
    },
  });
}

function postTool(ws: Workspace, input: HookInput, env: NodeJS.ProcessEnv): HookResult {
  const cwd = input.cwd ?? process.cwd();
  const actor = hookActor(input, env);
  const command = String((input.tool_input as { command?: unknown } | undefined)?.command ?? "");
  const t = boundTicket(ws, cwd, actor);
  if (!t || t.owner !== actor) return untrackedNudge(ws, input, cwd, actor, command);
  const notes: string[] = [];
  if (input.tool_name === "Bash" && GIT_COMMIT_RE.test(command)) {
    // Bash tool_response has no exit code, so detect a real commit by HEAD moving.
    const head = gitHead(cwd);
    const headKey = `head:${t.id}`;
    const before = ws.store.getKv(headKey);
    if (head && head !== before && !isInterrupted(input.tool_response)) {
      ws.store.setKv(headKey, head);
      // Framework backlog contract step 3: move to In Progress on the first commit.
      if (t.status === "claimed") {
        ws.store.transition(t.id, "start", actor);
        notes.push(`agent-flow: ${t.id} moved to in_progress (first commit ${head}).`);
      }
      if (input.session_id) ws.store.recordSession({ session_id: input.session_id, ticket_id: t.id, commit_range: head });
    }
  }
  // Heartbeat at most every `hooks.heartbeatMinutes` while the owner is active.
  const key = `hb:${t.id}`;
  const last = Number(ws.store.getKv(key) ?? 0);
  if (["claimed", "in_progress"].includes(ws.store.get(t.id).status) && Date.now() - last > ws.config.hooks.heartbeatMinutes * 60_000) {
    ws.store.heartbeat(t.id, actor);
    ws.store.setKv(key, String(Date.now()));
  }
  if (!notes.length) return SILENT;
  return json({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notes.join("\n") } });
}

const AGENT_FLOW_CLI_RE = /(^|[\s;&|("'])(agent-flow|[\w./\\: -]*bin[/\\]agent-flow\.js)(["']?)(\s|$)/;

/**
 * An agent-flow command the agent ran was refused as UNAUTHORIZED (a --force, a status set, a human actor).
 * Point it at the in-session approval dialog, so it doesn't hand the user a command for another shell.
 */
function postToolFailure(input: HookInput): HookResult {
  const command = String((input.tool_input as { command?: unknown } | undefined)?.command ?? "");
  const error = typeof input.error === "string" ? input.error : JSON.stringify(input.error ?? "");
  if (input.tool_name !== "Bash" || !AGENT_FLOW_CLI_RE.test(command) || !error.includes("UNAUTHORIZED")) return SILENT;
  return json({
    hookSpecificOutput: {
      hookEventName: "PostToolUseFailure",
      additionalContext:
        "agent-flow: only the user can do this, and they can do it from this session. Call the MCP tool " +
        '`flow_human_action {id, action: "approve" | "close" | "set_status" | "unblock", reason, force?, status?}`: ' +
        "it shows them an approval dialog you cannot answer, and acts if they accept. Don't ask them to run the command " +
        "in another shell or with `!`; that runs as your actor and is refused the same way.",
    },
  });
}

function isInterrupted(resp: unknown): boolean {
  return !!resp && typeof resp === "object" && (resp as Record<string, unknown>).interrupted === true;
}

/** Stop: loop controller + "land the plane" nudge. Always honours stop_hook_active to avoid infinite loops. */
function stop(ws: Workspace, input: HookInput, env: NodeJS.ProcessEnv): HookResult {
  const cwd = input.cwd ?? process.cwd();
  const actor = hookActor(input, env);
  const loop = loopFor(ws, actor);
  const block = (reason: string) => json({ decision: "block", reason });
  const mine = ws.store.list({ owner: actor, status: ["claimed", "in_progress"] });
  const current = boundTicket(ws, cwd, actor) ?? mine[0] ?? null;

  if (!loop?.active) {
    // Outside the loop: one nudge if the agent is leaving an owned ticket without a handoff.
    if (input.stop_hook_active || !ws.config.hooks.handoffOnStop) return SILENT;
    if (current && current.owner === actor && ["claimed", "in_progress"].includes(current.status) && !hasHandoffSinceClaim(ws, current)) {
      return block(
        `You still hold ${current.id} (${current.status}) with no handoff note. Before stopping: write one with ` +
          `\`agent-flow note ${current.id} --handoff "<what changed, decisions, what's left, gotchas>"\`, then either submit it or ` +
          `\`agent-flow release ${current.id}\`. If you are mid-task and the user is steering, just say so.`,
      );
    }
    return SILENT;
  }

  const finish = (why: string) => {
    writeLoop(ws, { ...loop, active: false, halted: why });
    return SILENT;
  };
  if (existsSync(ws.paths.stopFile)) return finish("STOP file present");
  if (loop.halted) return finish(loop.halted);
  const submitted = loopTicketsDone(ws, loop, actor);
  if (submitted >= loop.max_tickets) return finish(`completed ${submitted}/${loop.max_tickets} tickets`);
  // Stuck detection: blocked last time and nothing this actor did since → let it stop.
  const lastSeq = ws.store.lastSeq();
  const progressed = ws.store.events({ since: loop.last_seq ?? 0, limit: 10_000 }).some((e) => e.actor === actor);
  if (input.stop_hook_active && loop.last_seq !== undefined && !progressed) return finish("no progress since last continuation");
  const blocks = (loop.blocks ?? 0) + 1;
  if (blocks > loopMaxBlocks(loop)) return finish("continuation budget exhausted");
  writeLoop(ws, { ...loop, blocks, last_seq: lastSeq });

  // Finish what this session holds before new work. The branch's ticket can be in review already while a rejected or
  // unblocked one came back, and loopTicketsDone leaves that one out of the count.
  const held = mine.find((t) => t.id === current?.id) ?? mine[0];
  if (held) {
    return block(
      `Loop: ${held.id} is still ${held.status}. Finish it with the task:complete skill (verify every AC with evidence, ` +
        `run DoD, handoff note, submit), or block it with a reason if you cannot proceed. Tickets done this loop: ${submitted}/${loop.max_tickets}.`,
    );
  }
  const ready = ws.store.ready({ label: loop.label ?? undefined, limit: 5 });
  if (ready.length === 0) return finish("ready queue empty");
  return block(
    `Loop: ${submitted}/${loop.max_tickets} tickets done. Next: run the task:next skill (claim ${ready[0].id} "${ready[0].title}" or the queue head` +
      `${loop.label ? ` with --label ${loop.label}` : ""}), then task:work and task:complete. Create .agent-flow/STOP to halt.`,
  );
}

function stopFailure(ws: Workspace, input: HookInput, env: NodeJS.ProcessEnv): HookResult {
  const loop = loopFor(ws, hookActor(input, env));
  if (loop?.active) {
    const why = typeof input.error === "string" ? input.error : (input.error_type ?? "api failure");
    writeLoop(ws, { ...loop, active: false, halted: `StopFailure: ${why}` });
  }
  return SILENT;
}

async function taskCompleted(ws: Workspace, input: HookInput): Promise<HookResult> {
  if (!ws.config.hooks.taskCompletedDod || ws.config.dod.length === 0) return SILENT;
  const cwd = input.cwd ?? process.cwd();
  const res = await runDod(ws.config.dod, worktreeTop(cwd) ?? cwd, ws.config.dodTimeoutMs);
  if (res.passed) return SILENT;
  return { stdout: "", stderr: `agent-flow Definition of Done is failing; fix before marking this task complete:\n${res.summary}`, code: 2 };
}

function preCompactOrEnd(ws: Workspace, input: HookInput, env: NodeJS.ProcessEnv, end: boolean): HookResult {
  if (!input.session_id) return SILENT;
  const cwd = input.cwd ?? process.cwd();
  const actor = hookActor(input, env);
  const t = boundTicket(ws, cwd, actor);
  ws.store.recordSession({
    session_id: input.session_id,
    ticket_id: t?.id ?? null,
    harness: "claude",
    actor,
    transcript_path: input.transcript_path ?? null,
    branch: currentBranch(cwd),
    reason: end ? (input.reason ?? "end") : `compact:${input.trigger ?? "auto"}`,
    end,
  });
  if (end && t && t.owner === actor && ["claimed", "in_progress"].includes(t.status) && !hasHandoffSinceClaim(ws, t)) {
    ws.store.comment(
      t.id,
      "system",
      `Session ${input.session_id} ended (${input.reason ?? "end"}) without a handoff note. Transcript: ${input.transcript_path ?? "n/a"}`,
      "system:hook",
    );
  }
  return SILENT;
}

// ───────────────────────────── dispatcher ─────────────────────────────

export async function runHook(event: string, stdin: string, env: NodeJS.ProcessEnv = process.env): Promise<HookResult> {
  let input: HookInput;
  try {
    input = inputSchema.parse(stdin.trim() ? JSON.parse(stdin) : {});
  } catch {
    return SILENT;
  }
  const cwd = input.cwd && existsSync(input.cwd) ? input.cwd : process.cwd();
  input.cwd = cwd;
  const root = resolveRoot(cwd);
  if (!isInitialized(root)) return SILENT;
  let ws: Workspace | null = null;
  try {
    ws = openWorkspace(cwd);
    attachNotifiers(ws);
    switch (event as HookEvent) {
      case "session-start":
        await maybeReconcile(ws);
        return sessionStart(ws, input, env);
      case "pre-tool":
        return preTool(ws, input, env);
      case "post-tool":
        return postTool(ws, input, env);
      case "post-tool-failure":
        return postToolFailure(input);
      case "stop":
        return stop(ws, input, env);
      case "stop-failure":
        return stopFailure(ws, input, env);
      case "task-completed":
        return await taskCompleted(ws, input);
      case "pre-compact":
        return preCompactOrEnd(ws, input, env, false);
      case "session-end":
        return preCompactOrEnd(ws, input, env, true);
      default:
        return SILENT;
    }
  } catch (err) {
    // Fail open, but leave a trace for debugging.
    return { stdout: "{}", stderr: `agent-flow hook ${event}: ${err instanceof Error ? err.message : String(err)}`, code: 0 };
  } finally {
    if (ws) {
      if (ws.store.outboxStats().pending > 0) await flushOutbox(ws, { budgetMs: 3000 }).catch(() => undefined);
      ws.close();
    }
  }
}

/** One-line status for Claude Code's statusLine: `af-k3x9q · in_progress · lease 12m · ready 4`. */
export function statusLine(stdin: string, env: NodeJS.ProcessEnv = process.env): string {
  let cwd = process.cwd();
  let sessionId: string | undefined;
  try {
    const j = JSON.parse(stdin || "{}") as { cwd?: string; session_id?: string; workspace?: { current_dir?: string } };
    cwd = j.workspace?.current_dir ?? j.cwd ?? cwd;
    sessionId = j.session_id;
  } catch {
    /* ignore */
  }
  const root = resolveRoot(cwd);
  if (!existsSync(flowPaths(root).config)) return "";
  const ws = openWorkspace(cwd);
  try {
    const actor = hookActor({ session_id: sessionId }, env);
    const t = boundTicket(ws, cwd, actor);
    const ready = ws.store.ready({ limit: 100 }).length;
    const review = ws.store.list({ status: "review" }).length;
    const loop = readLoop(ws);
    const parts: string[] = [];
    if (t) {
      const lease = t.lease_until ? Math.round((Date.parse(t.lease_until) - Date.now()) / 60000) : null;
      parts.push(`${t.id} · ${t.status}${lease !== null ? ` · lease ${lease}m` : ""}${t.ac_total ? ` · AC ${t.ac_verified}/${t.ac_total}` : ""}`);
    } else parts.push("no ticket");
    parts.push(`ready ${ready}`);
    if (review) parts.push(`review ${review}`);
    if (loop?.active) parts.push(`loop ${loop.max_tickets}`);
    return `⚑ ${parts.join(" · ")}`;
  } finally {
    ws.close();
  }
}


/** Compact JSON snapshot for UIs (the Claude Code mod, status bars). */
export function snapshot(cwd: string, sessionId?: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const root = resolveRoot(cwd);
  if (!existsSync(flowPaths(root).config)) return { initialized: false };
  const ws = openWorkspace(cwd);
  try {
    ws.store.reap();
    const actor = hookActor({ session_id: sessionId }, env);
    const t = boundTicket(ws, cwd, actor);
    const d = t ? ws.store.detail(t.id, { events: 0 }) : null;
    const handoff = d ? [...d.comments].reverse().find((c) => c.kind === "handoff") : undefined;
    const needsHuman = ws.store.needsHuman();
    return {
      initialized: true,
      root,
      actor,
      ticket: d
        ? {
            id: d.id,
            title: d.title,
            status: d.status,
            owner: d.owner,
            priority: d.priority,
            lease_until: d.lease_until,
            branch: d.branch,
            blocked_reason: d.blocked_reason,
            rework_count: d.rework_count,
            acceptance: d.acceptance.map((a) => ({ ac_id: a.ac_id, text: a.text, verdict: a.verdict })),
            last_handoff: handoff ? handoff.body.slice(0, 400) : null,
          }
        : null,
      ready: ws.store.ready({ limit: 5 }).map((r) => ({ id: r.id, title: r.title, priority: r.priority, lane: r.lane })),
      // Open escalated tickets, so a UI can say which ticket waits on a human and not just how many.
      needs_human: needsHuman.slice(0, 5).map((n) => ({ id: n.id, title: n.title, status: n.status, blocked_reason: n.blocked_reason })),
      counts: {
        ready: ws.store.ready({ limit: 1000 }).length,
        review: ws.store.list({ status: "review" }).length,
        blocked: ws.store.list({ status: "blocked" }).length,
        needs_human: needsHuman.length,
      },
      loop: readLoop(ws),
    };
  } finally {
    ws.close();
  }
}
