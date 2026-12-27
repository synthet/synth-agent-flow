import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { claimTicket } from "../src/core/service.js";
import { initWorkspace, openWorkspace } from "../src/core/workspace.js";
import { readLoop, writeLoop } from "../src/hooks/index.js";
import { tempDir } from "./helpers.js";

const PLUGIN = path.join(__dirname, "..", "plugin");
const HOOK = path.join(PLUGIN, "scripts", "hook.mjs");
const CLI = path.join(__dirname, "..", "bin", "agent-flow.js");
const CONVERSATION = "ec33ebf9-0cba-4100-8142-c61503f6c587";
const ACTOR = "antigravity:ec33ebf9";

const read = (...p: string[]) => readFileSync(path.join(PLUGIN, ...p), "utf8").replace(/\r\n/g, "\n");
const readJson = (...p: string[]) => JSON.parse(read(...p));

/** Run the hook as Antigravity does: from the plugin folder, with camelCase JSON on stdin. */
function run(event: string, payload: unknown, cli: string[], env: Record<string, string> = {}) {
  const base = { ...process.env, ...env, AGENT_FLOW_BIN: JSON.stringify(cli) } as Record<string, string>;
  if (!("AGENT_FLOW_ACTOR" in env)) delete base.AGENT_FLOW_ACTOR;
  const r = spawnSync(process.execPath, ["./scripts/hook.mjs", "--antigravity", event], {
    cwd: PLUGIN,
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: base,
    encoding: "utf8",
  });
  return { status: r.status, out: JSON.parse(r.stdout) as Record<string, unknown> };
}

/** A stub CLI that records how it was called and answers with `reply`. */
function stub(reply: string, code = 0) {
  const dir = tempDir("af-agy-");
  const log = path.join(dir, "log.json");
  const file = path.join(dir, "cli.cjs");
  writeFileSync(
    file,
    `const fs = require("fs");
     const input = JSON.parse(fs.readFileSync(0, "utf8"));
     fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd(), actor: process.env.AGENT_FLOW_ACTOR, harness: process.env.AGENT_FLOW_HARNESS }));
     process.stdout.write(${JSON.stringify(reply)});
     process.exitCode = ${code};`,
  );
  return { cli: [process.execPath, file], call: () => (existsSync(log) ? JSON.parse(readFileSync(log, "utf8")) : null) };
}

const common = (cwd: string, extra: Record<string, unknown> = {}) => ({
  conversationId: CONVERSATION,
  rootConversationId: CONVERSATION,
  workspacePaths: [cwd],
  transcriptPath: "/t/transcript.jsonl",
  artifactDirectoryPath: "/t",
  modelName: "gemini",
  lastUserInput: "go",
  cwd,
  ...extra,
});
const command = (cwd: string, CommandLine: string, extra: Record<string, unknown> = {}) =>
  common(cwd, { toolCall: { id: "t1", name: "run_command", args: { CommandLine, WaitMsBeforeAsync: 5000 } }, stepIdx: 3, ...extra });
const stopped = (cwd: string, extra: Record<string, unknown> = {}) =>
  common(cwd, { executionNum: 0, terminationReason: "NO_TOOL_CALL", error: "", fullyIdle: true, continuationActive: false, ...extra });

describe("Antigravity hook input", () => {
  it("passes a command to the CLI in Claude Code's shape, in the project folder, as an antigravity actor", () => {
    const cwd = tempDir();
    const s = stub("{}");
    expect(run("pre-tool", command(cwd, "npm test"), s.cli)).toEqual({ status: 0, out: {} });
    const call = s.call();
    expect(call.args).toEqual(["hook", "pre-tool"]);
    expect(call.input).toEqual({
      session_id: CONVERSATION,
      cwd,
      transcript_path: "/t/transcript.jsonl",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    });
    expect(call).toMatchObject({ actor: ACTOR, harness: "antigravity" });
    expect(path.basename(call.cwd)).toBe(path.basename(cwd));
  });

  it.each([
    ["edit_file", "Edit"],
    ["write_file", "Write"],
  ])("maps %s to %s", (name, tool) => {
    const s = stub("{}");
    run("post-tool", common(tempDir(), { toolCall: { name, args: { Path: "/w/a.ts" } }, result: "ok", error: "" }), s.cli);
    expect(s.call().input).toMatchObject({ hook_event_name: "PostToolUse", tool_name: tool, tool_input: { file_path: "/w/a.ts" } });
  });

  it.each(["read_file", "constructor", ""])("does not run the CLI for the tool %j", (name) => {
    const s = stub("{}");
    expect(run("pre-tool", common(tempDir(), { toolCall: { name, args: {} } }), s.cli)).toEqual({ status: 0, out: {} });
    expect(s.call()).toBeNull();
  });

  it("does not report a failed tool call as a completed one", () => {
    const s = stub("{}");
    expect(run("post-tool", command(tempDir(), "git commit -m x", { error: "exit status 1" }), s.cli).out).toEqual({});
    expect(s.call()).toBeNull();
  });

  it("uses the first workspace folder when cwd is empty", () => {
    const dir = tempDir();
    const s = stub("{}");
    run("session-start", common("", { workspacePaths: [dir] }), s.cli);
    expect(s.call().input).toMatchObject({ cwd: dir, source: "startup" });
  });

  it("does nothing without an existing project folder, so the plugin folder is never taken for one", () => {
    for (const payload of [common("", { workspacePaths: [] }), common(path.join(tempDir(), "gone"))]) {
      const s = stub("{}");
      expect(run("session-start", payload, s.cli)).toEqual({ status: 0, out: {} });
      expect(s.call()).toBeNull();
    }
  });

  it("does not adopt an actor inherited from another program, and keeps an antigravity one", () => {
    const a = stub("{}");
    run("pre-tool", command(tempDir(), "ls"), a.cli, { AGENT_FLOW_ACTOR: "claude:abcd1234" });
    expect(a.call().actor).toBe(ACTOR);
    const b = stub("{}");
    run("pre-tool", command(tempDir(), "ls"), b.cli, { AGENT_FLOW_ACTOR: "antigravity:mine" });
    expect(b.call().actor).toBe("antigravity:mine");
  });

  it("treats a subagent's commands as the parent session's, and ignores its start and stop", () => {
    const cwd = tempDir();
    const sub = { conversationId: "11111111-sub" };
    const s = stub("{}");
    run("pre-tool", command(cwd, "ls", sub), s.cli);
    expect(s.call()).toMatchObject({ actor: ACTOR, input: { session_id: CONVERSATION } });
    for (const event of ["session-start", "stop"]) {
      const t = stub('{"decision":"block","reason":"x"}');
      expect(run(event, stopped(cwd, sub), t.cli).out).toEqual({});
      expect(t.call()).toBeNull();
    }
  });
});

describe("Antigravity hook output", () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ["session-start", '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"ctx"}}', { injectSteps: [{ systemMessage: { systemMessage: "ctx" } }] }],
    ["pre-tool", '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}', { decision: "deny", reason: "no" }],
    ["pre-tool", '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}', {}],
    ["post-tool", '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"note"}}', {}],
    ["stop", '{"decision":"block","reason":"more"}', { decision: "continue", reason: "more" }],
    ["stop", "{}", {}],
    ["stop", "not json", {}],
    ["stop", "", {}],
  ];
  it.each(cases)("%s: %s", (event, reply, expected) => {
    const cwd = tempDir();
    const payload = event === "stop" ? stopped(cwd) : command(cwd, "ls");
    expect(run(event, payload, stub(reply).cli)).toEqual({ status: 0, out: expected });
  });

  it("exits 0 with {} when the CLI fails, is missing, or gets a bad payload", () => {
    const cwd = tempDir();
    expect(run("stop", stopped(cwd), stub('{"decision":"block","reason":"x"}', 2).cli)).toEqual({ status: 0, out: {} });
    expect(run("stop", stopped(cwd), [path.join(cwd, "no-such-cli")])).toEqual({ status: 0, out: {} });
    for (const bad of ["not json", "[]", "null", ""]) expect(run("pre-tool", bad, stub("{}").cli)).toEqual({ status: 0, out: {} });
    expect(run("no-such-event", command(cwd, "ls"), stub("{}").cli)).toEqual({ status: 0, out: {} });
  });
});

describe("Antigravity Stop", () => {
  const BLOCK = '{"decision":"block","reason":"more"}';

  it.each([
    ["a cancelled turn", { terminationReason: "USER_CANCELED" }],
    ["a spent budget", { terminationReason: "MAX_TOKEN_BUDGET_EXCEEDED" }],
    ["background work still running", { fullyIdle: false }],
  ])("never continues %s", (_name, extra) => {
    const s = stub(BLOCK);
    expect(run("stop", stopped(tempDir(), extra), s.cli)).toEqual({ status: 0, out: {} });
    expect(s.call()).toBeNull();
  });

  it("reports an error as stop-failure and lets the agent stop", () => {
    const s = stub(BLOCK);
    expect(run("stop", stopped(tempDir(), { terminationReason: "ERROR", error: "quota" }), s.cli).out).toEqual({});
    expect(s.call()).toMatchObject({ args: ["hook", "stop-failure"], input: { hook_event_name: "StopFailure", error: "quota" } });
  });

  it("passes on that this turn is already a continuation", () => {
    const s = stub("{}");
    run("stop", stopped(tempDir(), { continuationActive: true, executionNum: 1 }), s.cli);
    expect(s.call().input.stop_hook_active).toBe(true);
  });
});

describe("Antigravity hooks against the real CLI", () => {
  const real = [process.execPath, CLI];
  function repo() {
    const dir = tempDir("af-agy-repo-");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    initWorkspace(dir);
    return { dir, git };
  }

  it("session start injects the queue and the actor for both the MCP tools and the CLI, and records the program", () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    ws.store.create({ title: "Seen from Antigravity", status: "ready" }, "human:x");
    const { status, out } = run("session-start", common(dir), real);
    expect(status).toBe(0);
    const message = (out.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0].systemMessage.systemMessage;
    expect(message).toContain("Seen from Antigravity");
    expect(message).toContain(`\`${ACTOR}\` (pass it as \`actor\``);
    expect(message).toContain(`--actor ${ACTOR}`);
    expect(message).not.toContain("picks it up from AGENT_FLOW_ACTOR");
    expect(ws.store.db.prepare("SELECT harness, actor FROM sessions").all()).toEqual([{ harness: "antigravity", actor: ACTOR }]);
    expect(ws.store.db.prepare("SELECT harness FROM agents WHERE id = ?").get(ACTOR)).toEqual({ harness: "antigravity" });
    ws.close();
  });

  it("denies a force-push and has no opinion on an ordinary command", () => {
    const { dir } = repo();
    const denied = run("pre-tool", command(dir, "git push --force"), real);
    expect(denied.status).toBe(0);
    expect(denied.out).toEqual({ decision: "deny", reason: expect.stringContaining("force-push") });
    expect(run("pre-tool", command(dir, "npm test"), real)).toEqual({ status: 0, out: {} });
  });

  it("starts the ticket on the first commit, then asks once for a handoff", () => {
    const { dir, git } = repo();
    const ws = openWorkspace(dir);
    const t = ws.store.create({ title: "T", status: "ready" }, "human:x");
    const c = claimTicket(ws, t.id, ACTOR);
    git("switch", "-q", "-c", c.branch!);
    run("pre-tool", command(dir, "git commit -m x"), real);
    git("commit", "-q", "--allow-empty", "-m", "x");
    expect(run("post-tool", command(dir, "git commit -m x", { result: "ok", error: "" }), real)).toEqual({ status: 0, out: {} });
    expect(ws.store.get(t.id).status).toBe("in_progress");
    expect(run("stop", stopped(dir), real).out).toEqual({ decision: "continue", reason: expect.stringContaining(t.id) });
    expect(run("stop", stopped(dir, { continuationActive: true }), real).out).toEqual({});
    ws.close();
  });

  it("an error halts an active loop", () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    writeLoop(ws, { active: true, started_at: new Date().toISOString(), max_tickets: 3, label: null, actor: ACTOR });
    run("stop", stopped(dir, { terminationReason: "ERROR", error: "quota" }), real);
    expect(readLoop(ws)).toMatchObject({ active: false, halted: "StopFailure: quota" });
    ws.close();
  });
});

describe("plugin packaging for both programs", () => {
  const claude = readJson(".claude-plugin", "plugin.json");
  const antigravity = readJson(".antigravity-plugin", "plugin.json");

  it("both manifests describe the same release", () => {
    for (const k of ["name", "version", "description", "license", "repository"]) expect(antigravity[k]).toBe(claude[k]);
  });

  it("Claude Code's manifest points at files that exist", () => {
    for (const p of [...claude.agents, claude.hooks, claude.mcpServers]) {
      expect(p).toMatch(/^\.\/\.claude-plugin\//);
      expect(existsSync(path.join(PLUGIN, p)), p).toBe(true);
    }
  });

  it("leaves nothing at the default paths that Antigravity would warn about", () => {
    for (const p of [".mcp.json", "mcp.json", "plugin.json", path.join("hooks", "hooks.json")]) expect(existsSync(path.join(PLUGIN, p)), p).toBe(false);
  });

  it("both manifests register one MCP server, under the name of the repository", () => {
    for (const servers of [readJson("mcp_config.json").mcpServers, readJson(".claude-plugin", "mcp.json").mcpServers]) expect(Object.keys(servers)).toEqual(["synth-agent-flow"]);
  });

  it("the MCP server starts from the plugin folder under an antigravity actor", () => {
    expect(readJson("mcp_config.json").mcpServers["synth-agent-flow"]).toEqual({
      command: "node",
      args: ["${PLUGIN_ROOT}/scripts/af.mjs", "mcp", "--actor", "antigravity:mcp"],
    });
  });

  it("hooks.json is a named map: groups with a matcher for tools, plain handlers for the rest", () => {
    const events = readJson("hooks.json")["agent-flow"];
    expect(Object.keys(events).sort()).toEqual(["PostToolUse", "PreToolUse", "SessionStart", "Stop"]);
    expect(events.PreToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(["run_command"]);
    expect(events.PostToolUse.map((g: { matcher: string }) => g.matcher)).toEqual(["run_command|edit_file|write_file"]);
    const handlers = [...events.SessionStart, ...events.Stop, ...events.PreToolUse[0].hooks, ...events.PostToolUse[0].hooks];
    for (const h of handlers) expect(h.command).toMatch(/^node \.\/scripts\/hook\.mjs --antigravity (session-start|pre-tool|post-tool|stop)$/);
  });

  it("no Antigravity file names a machine path", () => {
    const files = [[".antigravity-plugin", "plugin.json"], ["mcp_config.json"], ["hooks.json"], ["scripts", "antigravity.mjs"], ["agents", "planner.md"], ["agents", "reviewer.md"]];
    for (const f of files) expect(read(...f)).not.toMatch(/[A-Za-z]:[\\/]{1,2}(Users|Projects)|\/home\/|\/Users\//);
  });

  describe("agents", () => {
    const split = (s: string) => {
      const [, head, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(s)!;
      return { head, body };
    };
    const tools = (head: string) => [...head.matchAll(/^ {2}- (\S+)$/gm)].map((m) => m[1]);

    it("both programs ship the same agents with the same instructions", () => {
      const names = readdirSync(path.join(PLUGIN, "agents")).sort();
      expect(names).toEqual(readdirSync(path.join(PLUGIN, ".claude-plugin", "agents")).sort());
      expect(claude.agents.map((p: string) => path.basename(p)).sort()).toEqual(names);
      for (const n of names) {
        const a = split(read("agents", n));
        const c = split(read(".claude-plugin", "agents", n));
        expect(a.body).toBe(c.body);
        const line = (h: string, k: string) => new RegExp(`^${k}: .+$`, "m").exec(h)?.[0];
        for (const k of ["name", "description"]) expect(line(a.head, k)).toBe(line(c.head, k));
        expect(a.head).toMatch(/^subagent: true$/m);
        expect(a.head).toMatch(/^mainAgent: false$/m);
      }
    });

    it("the reviewer gets no file-writing tool in either program, and the planner only the one for writing files", () => {
      expect(tools(split(read("agents", "reviewer.md")).head)).toEqual(["read_file", "run_command", "manage_task", "send_message"]);
      expect(tools(split(read("agents", "planner.md")).head)).toEqual(["read_file", "write_file", "run_command", "manage_task", "send_message"]);
      expect(read(".claude-plugin", "agents", "reviewer.md")).toMatch(/^tools: Read, Grep, Glob, Bash$/m);
      expect(read(".claude-plugin", "agents", "planner.md")).toMatch(/^tools: Read, Grep, Glob, Bash, Write$/m);
    });
  });
});
