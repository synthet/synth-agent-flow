// Antigravity side of hook.mjs: `node hook.mjs --antigravity <event>`.
// Translates Antigravity's camelCase hook payload into the Claude Code shape that `agent-flow hook` reads, runs the
// CLI, and translates its answer back. Antigravity ignores any hook that exits non-zero or prints unknown keys, so
// this always exits 0 and prints only documented keys. No opinion, or any failure, is `{}`: never "allow".
// Contract: https://antigravity.google/docs/hooks
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolveCli, spawnTarget } from "./resolve.mjs";

const TOOLS = { run_command: "Bash", edit_file: "Edit", write_file: "Write" };

const text = (v) => (typeof v === "string" ? v : "");
const parse = (raw) => {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** `antigravity:<conversation>`. An actor inherited from another program (claude:…) is not this session. */
export function actorFor(sessionId, env = process.env) {
  if (text(env.AGENT_FLOW_ACTOR).startsWith("antigravity:")) return env.AGENT_FLOW_ACTOR;
  return `antigravity:${sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "session"}`;
}

/**
 * @param {string} event the agent-flow event name
 * @param {string} raw Antigravity's stdin
 * @param {(p: string) => boolean} [exists]
 * @returns {{ event: string, input: Record<string, unknown> } | null} null when the CLI must not run
 */
export function toClaude(event, raw, exists = existsSync) {
  const p = parse(raw);
  if (!p) return null;
  // The hook process runs in the plugin folder. Without a real project folder the CLI would fall back to that one.
  const cwd = [p.cwd, ...(Array.isArray(p.workspacePaths) ? p.workspacePaths : [])].map(text).find((d) => d && exists(d));
  if (!cwd) return null;
  const conversation = text(p.conversationId);
  // One conversation and its subagents are one session, as in Claude Code.
  const session = text(p.rootConversationId) || conversation;
  const isSubagent = Boolean(conversation) && conversation !== session;
  const base = { session_id: session, cwd, transcript_path: text(p.transcriptPath) || undefined };

  if (event === "session-start") {
    return isSubagent ? null : { event, input: { ...base, hook_event_name: "SessionStart", source: "startup" } };
  }
  if (event === "pre-tool" || event === "post-tool") {
    const call = p.toolCall && typeof p.toolCall === "object" ? p.toolCall : {};
    const tool = Object.hasOwn(TOOLS, text(call.name)) ? TOOLS[call.name] : null;
    if (!tool || (event === "post-tool" && text(p.error))) return null;
    const args = call.args && typeof call.args === "object" ? call.args : {};
    const tool_input = tool === "Bash" ? { command: text(args.CommandLine) } : { file_path: text(args.Path) };
    return { event, input: { ...base, hook_event_name: event === "pre-tool" ? "PreToolUse" : "PostToolUse", tool_name: tool, tool_input } };
  }
  if (event === "stop") {
    if (isSubagent) return null;
    // Stop also fires for errors, cancellations and spent budgets. Only a normal finish may be continued.
    const why = text(p.terminationReason).toUpperCase();
    if (why === "ERROR") return { event: "stop-failure", input: { ...base, hook_event_name: "StopFailure", error: text(p.error) || "ERROR" } };
    if ((why && why !== "NO_TOOL_CALL") || p.fullyIdle === false) return null;
    return { event, input: { ...base, hook_event_name: "Stop", stop_hook_active: p.continuationActive === true } };
  }
  return null;
}

/** Translate the CLI's answer. PostToolUse has no field for extra context, so its notes are dropped. */
export function fromClaude(event, raw) {
  const out = parse(raw);
  if (!out) return {};
  const h = out.hookSpecificOutput && typeof out.hookSpecificOutput === "object" ? out.hookSpecificOutput : {};
  if (event === "session-start" && text(h.additionalContext)) {
    return { injectSteps: [{ systemMessage: { systemMessage: h.additionalContext } }] };
  }
  if (event === "pre-tool" && h.permissionDecision === "deny") return { decision: "deny", reason: text(h.permissionDecisionReason) };
  if (event === "stop" && out.decision === "block") return { decision: "continue", reason: text(out.reason) };
  return {};
}

/** Run one hook. Resolves to the object to print; never rejects. */
export function runHook(event, raw, env = process.env) {
  return new Promise((resolve) => {
    try {
      const req = toClaude(event, raw);
      const cli = req && resolveCli({ env });
      if (!cli) return resolve({});
      const { cmd, args } = spawnTarget(cli, ["hook", req.event]);
      const child = spawn(cmd, args, {
        cwd: req.input.cwd,
        env: { ...env, AGENT_FLOW_ACTOR: actorFor(req.input.session_id, env), AGENT_FLOW_HARNESS: "antigravity" },
        stdio: ["pipe", "pipe", "inherit"],
        shell: cli.shell,
        windowsHide: true,
      });
      const chunks = [];
      child.stdout.on("data", (c) => chunks.push(c));
      child.stdin.on("error", () => {}); // the CLI may exit before it reads stdin
      child.on("error", () => resolve({}));
      child.on("close", (code) => resolve(code === 0 ? fromClaude(req.event, Buffer.concat(chunks).toString("utf8")) : {}));
      child.stdin.end(JSON.stringify(req.input));
    } catch {
      resolve({});
    }
  });
}
