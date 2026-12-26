import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimTicket } from "../src/core/service.js";
import { initWorkspace, openWorkspace } from "../src/core/workspace.js";
import { certainlySilent } from "../src/hooks/gate.js";
import { runHook } from "../src/hooks/index.js";
import { tempDir } from "./helpers.js";

const SID = "abcd1234-ffff-0000";
const ACTOR = "claude:abcd1234";
const ROOT = path.join(__dirname, "..");
const SHIM = path.join(ROOT, "plugin", "scripts", "hook.mjs");
const HARMLESS = ["echo hi", "ls -la", "npm test", "git status -sb", "git log --oneline", "rm a.txt", "rm -f a.txt", "agent-flow show af-1", ""];
/** One command for every pattern that preTool looks at. */
const CHECKED = [
  "git push --force origin af/x",
  "git push -f",
  "git push origin +main",
  "git push",
  "git push origin main",
  "cd x && git  push origin main",
  "git branch -D main",
  "git reset --hard origin/main",
  "git clean -fdx",
  "git commit -m x",
  "rm -rf /",
  "rm -rf ~",
  "rm -r ../other",
  "echo $(rm -r /etc/x)",
  "docker exec c rm -r /tmp/x && rm -r /etc/x",
  "agent-flow claim af-1",
  "af claim --next",
];

function repo() {
  const dir = tempDir("af-gate-");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  initWorkspace(dir);
  return dir;
}

/** A tracker nobody can open. A hook that tries says so on stderr, while its stdout is {} either way. */
function brokenRepo() {
  const dir = repo();
  for (const f of readdirSync(path.join(dir, ".agent-flow"))) if (f.startsWith("flow.db")) writeFileSync(path.join(dir, ".agent-flow", f), "not a database, and long enough to be read as one".repeat(40));
  return dir;
}

const env = (extra: Record<string, string> = {}) =>
  ({ PATH: process.env.PATH, HOME: process.env.HOME, AGENT_FLOW_REGISTRY: path.join(tempDir("af-reg-"), "workspaces.json"), ...extra }) as NodeJS.ProcessEnv;
const payload = (cwd: string, command: string, extra: Record<string, unknown> = {}) => ({ cwd, session_id: SID, tool_name: "Bash", tool_input: { command }, ...extra });
const markerOf = (e: NodeJS.ProcessEnv) => path.join(path.dirname(e.AGENT_FLOW_REGISTRY!), "hook-quiet", SID);

describe("pre-tool quick check", () => {
  it.each(HARMLESS)("lets %j go without opening the tracker", async (command) => {
    const input = payload(brokenRepo(), command);
    expect(certainlySilent("pre-tool", input)).toBe(true);
    expect(await runHook("pre-tool", JSON.stringify(input), env())).toEqual({ stdout: "{}", code: 0 });
  });

  it("the broken tracker does show when the hook opens it", async () => {
    const res = await runHook("pre-tool", JSON.stringify(payload(brokenRepo(), "git commit -m x")), env());
    expect(res.stderr).toContain("agent-flow hook pre-tool");
  });

  it.each(CHECKED)("sends %j to the full check, every time it is asked", (command) => {
    // Twice: a /g pattern used with test() would answer differently the second time.
    for (let i = 0; i < 2; i++) expect(certainlySilent("pre-tool", payload("/x", command))).toBe(false);
  });

  it("does not judge input it does not recognise, or other events", () => {
    for (const input of [null, "x", {}, { tool_name: "Bash" }, { tool_name: "Bash", tool_input: { command: 7 } }, { tool_input: { command: "ls" } }]) {
      expect(certainlySilent("pre-tool", input)).toBe(false);
      expect(certainlySilent("post-tool", input)).toBe(false);
    }
    for (const event of ["session-start", "post-tool-failure", "stop", "stop-failure", "task-completed", "pre-compact", "session-end", ""]) {
      expect(certainlySilent(event, payload("/x", "ls"))).toBe(false);
    }
  });
});

describe("post-tool quick check", () => {
  afterEach(() => void vi.useRealTimers());
  const post = (dir: string, command: string, e: NodeJS.ProcessEnv, extra = {}) => runHook("post-tool", JSON.stringify(payload(dir, command, extra)), e);

  it("rests after a full run, but never for a commit, a pull request, another folder or another session", async () => {
    const dir = repo();
    const e = env();
    expect(certainlySilent("post-tool", payload(dir, "ls"), e)).toBe(false);
    await post(dir, "ls", e);
    expect(certainlySilent("post-tool", payload(dir, "ls"), e)).toBe(true);
    expect(certainlySilent("post-tool", payload(dir, "", { tool_name: "Edit", tool_input: { file_path: "a" } }), e)).toBe(true);
    expect(certainlySilent("post-tool", payload(dir, "git commit -m x"), e)).toBe(false);
    expect(certainlySilent("post-tool", payload(dir, "gh pr create --fill"), e)).toBe(false);
    expect(certainlySilent("post-tool", payload(tempDir(), "ls"), e)).toBe(false);
    expect(certainlySilent("post-tool", payload(dir, "ls", { session_id: "another-session" }), e)).toBe(false);
    expect(certainlySilent("post-tool", payload(dir, "ls"), { ...e, AGENT_FLOW_REGISTRY: "off" })).toBe(false);
  });

  it("rests in a folder without a tracker, too", async () => {
    const dir = tempDir();
    const e = env();
    await post(dir, "ls", e);
    expect(certainlySilent("post-tool", payload(dir, "ls"), e)).toBe(true);
  });

  it("ignores a marker that is broken, run out or too far ahead", async () => {
    const dir = repo();
    const e = env();
    await post(dir, "ls", e);
    for (const text of ["", "{", "{}", JSON.stringify({ cwd: dir, until: Date.now() - 1 }), JSON.stringify({ cwd: dir, until: Date.now() + 3_600_000 }), JSON.stringify({ cwd: dir, until: "x" })]) {
      writeFileSync(markerOf(e), text);
      expect(certainlySilent("post-tool", payload(dir, "ls"), e)).toBe(false);
    }
  });

  it("a session id cannot name a file elsewhere", async () => {
    const dir = repo();
    const e = env();
    await runHook("post-tool", JSON.stringify({ ...payload(dir, "ls"), session_id: "../../escaped-file" }), e);
    expect(existsSync(path.join(path.dirname(e.AGENT_FLOW_REGISTRY!), "hook-quiet"))).toBe(false);
  });

  it("a held ticket gets its heartbeats when they are due, and a new ticket within a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const dir = repo();
    const e = env();
    const beats = () => {
      const ws = openWorkspace(dir);
      const at = Number(ws.store.getKv(`hb:${id}`) ?? 0);
      ws.close();
      return at;
    };
    const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
    await post(dir, "ls", e); // no ticket yet
    const ws = openWorkspace(dir);
    const id = ws.store.create({ title: "Held", status: "ready" }, "human:x").id;
    claimTicket(ws, id, ACTOR);
    ws.close();
    later(61);
    await post(dir, "ls", e);
    const first = beats();
    expect(first).toBe(Date.now());
    // Every 20 s for just over five minutes, the default interval: exactly one more, at the first call after it is due.
    for (let s = 20; s <= 300; s += 20) {
      later(20);
      await post(dir, "ls", e);
      expect(beats()).toBe(first);
    }
    later(1);
    await post(dir, "ls", e);
    expect(beats()).toBe(first + 301_000);
  });

  it("session-end removes the marker, and markers left behind by other sessions", async () => {
    const dir = repo();
    const e = env();
    await post(dir, "ls", e);
    const [old, recent] = ["old-session-1", "new-session-1"].map((n) => path.join(path.dirname(markerOf(e)), n));
    for (const f of [old, recent]) writeFileSync(f, "{}");
    utimesSync(old, new Date(0), new Date(0));
    await runHook("session-end", JSON.stringify({ cwd: dir, session_id: SID }), e);
    expect([markerOf(e), old, recent].map((f) => existsSync(f))).toEqual([false, false, true]);
  });
});

describe("hook.mjs without a second process", () => {
  const run = (event: string, input: string, bin: string, extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [SHIM, event], { input, encoding: "utf8", env: env({ AGENT_FLOW_BIN: JSON.stringify([process.execPath, bin]), SystemRoot: process.env.SystemRoot ?? "", ...extra }) });
  const REAL = path.join(ROOT, "bin", "agent-flow.js");

  /** A CLI that leaves a file when it is started, with the real quick check beside it if `gate`. */
  function fakeCli(gate: boolean, index?: string) {
    const dir = tempDir("af-cli-");
    const started = path.join(dir, "started.txt");
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(path.join(dir, "bin", "agent-flow.js"), `import fs from "node:fs"; fs.readFileSync(0); fs.writeFileSync(${JSON.stringify(started)}, "x"); process.stdout.write('{"from":"cli"}');`);
    if (gate) {
      mkdirSync(path.join(dir, "dist", "hooks"), { recursive: true });
      copyFileSync(path.join(ROOT, "dist", "hooks", "gate.js"), path.join(dir, "dist", "hooks", "gate.js"));
      if (index) writeFileSync(path.join(dir, "dist", "hooks", "index.js"), index);
    }
    return { bin: path.join(dir, "bin", "agent-flow.js"), started };
  }

  it("answers a harmless command itself", () => {
    const cli = fakeCli(true);
    const r = run("pre-tool", JSON.stringify(payload(tempDir(), "echo hi")), cli.bin);
    expect([r.status, r.stdout.trim(), r.stderr, existsSync(cli.started)]).toEqual([0, "{}", "", false]);
  });

  it("runs the CLI's own hook in this process when there is something to check", () => {
    const cli = fakeCli(true, 'export const runHook = async (event, text) => ({ stdout: JSON.stringify({ event, text }), stderr: "note", code: 0 });');
    const input = JSON.stringify(payload(tempDir(), "git push"));
    const r = run("pre-tool", input, cli.bin);
    expect([r.status, JSON.parse(r.stdout), r.stderr.trim(), existsSync(cli.started)]).toEqual([0, { event: "pre-tool", text: input }, "note", false]);
  });

  it.each([
    ["an older CLI without the quick check", false, undefined, "pre-tool", "echo hi"],
    ["a CLI whose hook cannot be loaded", true, "syntax error", "pre-tool", "git push"],
    ["a hook that throws", true, 'export const runHook = async () => { throw new Error("x"); };', "pre-tool", "git push"],
    ["any other event", true, undefined, "stop", "echo hi"],
  ])("starts the CLI for %s", (_name, gate, index, event, command) => {
    const cli = fakeCli(gate, index);
    const r = run(event, JSON.stringify(payload(tempDir(), command)), cli.bin);
    expect([r.status, r.stdout, existsSync(cli.started)]).toEqual([0, '{"from":"cli"}', true]);
  });

  it("refuses dangerous commands through the real CLI, with whole and valid JSON", () => {
    const dir = repo();
    for (const command of ["git push --force origin af/x", "git push origin main", "git push", "rm -rf /", "rm -rf ../other", `echo ${"x".repeat(200_000)}; rm -rf ../other`]) {
      const r = run("pre-tool", JSON.stringify(payload(dir, command)), REAL);
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    }
    expect(JSON.parse(run("pre-tool", JSON.stringify(payload(dir, "rm -rf node_modules")), REAL).stdout)).toEqual({});
    expect(run("pre-tool", "not json", REAL).stdout.trim()).toBe("{}");
  });

  it("reads its patterns from the quick check only, so none can be added to one side alone", () => {
    const src = readFileSync(path.join(ROOT, "src", "hooks", "index.ts"), "utf8");
    const preTool = src.slice(src.indexOf("function preTool("), src.indexOf("const PLAIN_COMMAND_RE"));
    expect(preTool.length).toBeGreaterThan(500);
    const own = [...preTool.matchAll(/if \((\/.+?\/)\w*\.test\(command/g)].map((m) => m[1]);
    expect(own).toEqual([]);
  });
});
