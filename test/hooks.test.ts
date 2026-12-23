import { beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hookActor, loopTicketsDone, runHook, snapshot, statusLine, writeLoop, readLoop } from "../src/hooks/index.js";
import { initWorkspace, openWorkspace, resolveActor } from "../src/core/workspace.js";
import { claimTicket } from "../src/core/service.js";
import { resumeLoop, startLoop, stopLoop } from "../src/integrations/loop.js";
import { tempDir } from "./helpers.js";

const SID = "abcd1234-ffff-0000";
const ACTOR = "claude:abcd1234";
const env = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...extra }) as NodeJS.ProcessEnv;

function repo() {
  const dir = tempDir("af-hook-");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  initWorkspace(dir);
  return { dir, git };
}

const hook = (event: string, payload: Record<string, unknown>, e = env()) => runHook(event, JSON.stringify(payload), e);

describe("hooks", () => {
  it("fails open on garbage stdin and outside initialised repos", async () => {
    expect(await runHook("session-start", "not json")).toEqual({ stdout: "{}", code: 0 });
    const bare = tempDir();
    expect((await hook("pre-tool", { cwd: bare, tool_name: "Bash", tool_input: { command: "git push --force" } })).stdout).toBe("{}");
  });

  it("session-start injects the ready queue, actor id, and persists AGENT_FLOW_ACTOR", async () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    ws.store.create({ title: "Ready one", status: "ready" }, "human:x");
    ws.close();
    const envFile = path.join(tempDir(), "env.sh");
    writeFileSync(envFile, "");
    const res = await hook("session-start", { cwd: dir, session_id: SID, source: "startup", transcript_path: "/tmp/t.jsonl" }, env({ CLAUDE_ENV_FILE: envFile }));
    const out = JSON.parse(res.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(out.hookSpecificOutput.additionalContext).toContain("Ready one");
    expect(out.hookSpecificOutput.additionalContext).toContain(ACTOR);
    expect(readFileSync(envFile, "utf8")).toBe(`export AGENT_FLOW_ACTOR=${ACTOR}\n`);
  });

  it("the hooks and the CLI or MCP server name one session the same", () => {
    for (const session of ["36ea3dc7-964d-4c2c-9c2e-3d25df194d74", "ab_c/d:ef12345"]) {
      vi.stubEnv("AGENT_FLOW_ACTOR", "");
      vi.stubEnv("CLAUDE_SESSION_ID", "");
      vi.stubEnv("CLAUDE_CODE_SESSION_ID", session);
      expect(resolveActor()).toBe(hookActor({ session_id: session }, env()));
    }
    vi.unstubAllEnvs();
  });

  it("session-start with an empty queue says to file the user's request as a ticket, not to stop", async () => {
    const { dir } = repo();
    const out = JSON.parse((await hook("session-start", { cwd: dir, session_id: SID, source: "startup" })).stdout);
    const ctx = out.hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain("## Ready queue (0)");
    expect(ctx).toContain("Don't pick work on your own");
    expect(ctx).toContain("When the user asks for work, file it first");
    expect(ctx).toContain('agent-flow create "<title>" --ready --ac "<result>"');
    expect(ctx).toContain("task:plan");
    expect(ctx).not.toContain("do not invent work");
  });

  it("session-start binds the ticket from the branch and shows spec + AC + handoff", async () => {
    const { dir, git } = repo();
    const ws = openWorkspace(dir);
    const t = ws.store.create({ title: "Bound", status: "ready", body: "Do the thing", acceptance: ["thing done"] }, "human:x");
    const c = claimTicket(ws, t.id, ACTOR);
    ws.store.comment(t.id, "handoff", "halfway there", ACTOR);
    ws.close();
    git("switch", "-q", "-c", c.branch!);
    const out = JSON.parse((await hook("session-start", { cwd: dir, session_id: SID, source: "compact" })).stdout);
    const ctx = out.hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain(`Current ticket: ${t.id}`);
    expect(ctx).toContain("Do the thing");
    expect(ctx).toContain("AC-1: thing done");
    expect(ctx).toContain("halfway there");
  });

  it("pre-tool denies force-push, pushes to main, rm -rf outside the worktree; never allows", async () => {
    const { dir } = repo();
    const run = async (command: string) => JSON.parse((await hook("pre-tool", { cwd: dir, session_id: SID, tool_name: "Bash", tool_input: { command } })).stdout);
    expect((await run("git push --force origin af/x")).hookSpecificOutput.permissionDecision).toBe("deny");
    expect((await run("git push origin main")).hookSpecificOutput.permissionDecision).toBe("deny");
    expect((await run("git push")).hookSpecificOutput.permissionDecision).toBe("deny"); // on main
    expect((await run("rm -rf /")).hookSpecificOutput.permissionDecision).toBe("deny");
    expect((await run("rm -rf ../other")).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(await run("rm -rf node_modules")).toEqual({});
    expect(await run("git push -u origin af/af-12345-x")).toEqual({});
    expect(await run("git push --force-with-lease origin af/af-12345-x")).toEqual({});
    const other = await hook("pre-tool", { cwd: dir, tool_name: "Edit", tool_input: { file_path: "x" } });
    expect(other.stdout).toBe("{}");
  });

  // The commands below are only strings handed to the guard; nothing here runs them.
  describe("pre-tool rm -r guard and docker exec", () => {
    let dir: string;
    beforeAll(() => {
      dir = repo().dir;
    });
    const reason = async (command: string): Promise<string | null> => {
      const out = JSON.parse((await hook("pre-tool", { cwd: dir, session_id: SID, tool_name: "Bash", tool_input: { command } })).stdout);
      if (!out.hookSpecificOutput) return null;
      expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
      return out.hookSpecificOutput.permissionDecisionReason;
    };

    it.each([
      "docker exec c rm -r /tmp/x",
      "docker exec c rm -rf /tmp/x /var/y",
      "docker exec -it -u root -w /srv -e A=b my_app-1.web rm -rf /tmp/x",
      "docker exec --interactive --tty --detach --privileged --user=root --workdir /srv --env A=b c rm -r /tmp/x",
      "cd sub && docker exec c rm -r /tmp/x",
      "docker exec c rm -r /tmp/x && docker exec c ls /tmp",
      "docker exec c rm -r /tmp/x; docker exec d rm -r /var/y\ndocker exec e rm -r /srv/z",
    ])("leaves a path inside the container alone: %j", async (command) => {
      expect(await reason(command)).toBeNull();
    });

    it.each([
      // a host rm, alone or chained after a docker exec
      "rm -r /etc/x",
      "docker exec c true && rm -r /etc/x",
      "docker exec c true || rm -r /etc/x",
      "docker exec c true; rm -r /etc/x",
      "docker exec c true | rm -r /etc/x",
      "docker exec c true & rm -r /etc/x",
      "docker exec c true\nrm -r /etc/x",
      "docker exec c rm -r /tmp/x && rm -r /etc/x",
      "docker exec c rm -r /tmp/x || rm -r ../other",
      "docker exec c rm -r /tmp/x; rm -r /etc/x",
      "docker exec c rm -r /tmp/x | rm -r /etc/x",
      "docker exec c rm -r /tmp/x |& rm -r /etc/x",
      "docker exec c rm -r /tmp/x & rm -r /etc/x",
      "docker exec c rm -r /tmp/x\nrm -r /etc/x",
      "docker exec c rm -r /tmp/x\r\nrm -r /etc/x",
      "rm -r /etc/x && docker exec c rm -r /tmp/x",
      "docker exec c\nrm -r /etc/x",
      "docker exec -u\nrm -r /etc/x",
      // host forms the path check cannot read must not slip through behind a recognised docker exec
      "docker exec c rm -r /tmp/x && rm -r build /etc/x",
      "docker exec c rm -r /tmp/x && rm -r -f /etc/x",
      "docker exec c rm -r /tmp/x; rm --recursive /etc/x",
      "docker exec c rm -r /tmp/x && rm -Rf /etc/x",
      'docker exec c rm -r /tmp/x && rm -r "/etc/x"',
      "docker exec c rm -r /tmp/x && rm -rf node_modules",
      // substitution runs on the host
      "docker exec c rm -r $(rm -r /etc/x)",
      "docker exec c rm -r `rm -r /etc/x`",
      "docker exec c rm -r /tmp/$(rm -r /etc/x)",
      "docker exec c rm -r <(rm -r /etc/x)",
      "docker exec $(rm -r /etc/x) rm -r /tmp/x",
      "docker exec -e A=$(rm -r /etc/x) c rm -r /tmp/x",
      // not certainly "docker exec [known options] <container> rm"
      'docker exec c sh -c "rm -r /tmp/x"',
      "docker exec c rm -r /tmp/x > log",
      "docker exec c rm -r /tmp/x 2>&1",
      "docker exec c \\\nrm -r /tmp/x",
      "docker exec --unknown c rm -r /tmp/x",
      "docker exec -u rm -r /etc/x",
      "docker exec --user rm -r /etc/x",
      "docker -H h exec c rm -r /tmp/x",
      "docker compose exec c rm -r /tmp/x",
      "docker run c rm -r /tmp/x",
      "podman exec c rm -r /tmp/x",
      "sudo docker exec c rm -r /tmp/x",
      "X=1 docker exec c rm -r /tmp/x",
      "echo docker exec c rm -r /tmp/x",
      "ssh h rm -r /tmp/x",
      // every rm is checked, not only the first
      "rm -rf node_modules && rm -rf /etc/x",
      'rm -rf node_modules && docker exec c sh -c "rm -r /tmp/x"',
    ])("still refuses: %j", async (command) => {
      expect(await reason(command)).toContain("rm -r outside the worktree");
    });

    it("keeps refusing / and home, inside a container too, and allows paths in the worktree", async () => {
      expect(await reason("docker exec c rm -rf /")).toContain("recursive delete of / or home");
      expect(await reason("docker exec c true && rm -r /")).toContain("recursive delete of / or home");
      expect(await reason("rm -rf node_modules && rm -rf build/out")).toBeNull();
      expect(await reason("docker exec c true && rm -rf node_modules")).toBeNull();
    });
  });

  it("pre-tool resolves symlinks before the rm -r worktree check (macOS /var → /private/var)", async () => {
    const { dir } = repo();
    const link = path.join(tempDir("af-link-"), "repo-link");
    symlinkSync(dir, link, "junction"); // Windows only: junctions need no privilege. Other platforms ignore the type.
    const run = async (command: string) => JSON.parse((await hook("pre-tool", { cwd: link, session_id: SID, tool_name: "Bash", tool_input: { command } })).stdout);
    expect(await run("rm -rf node_modules")).toEqual({});
    expect(await run("rm -rf build/out")).toEqual({});
    expect((await run("rm -rf ../other")).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it.runIf(process.platform === "win32")("pre-tool expands 8.3 short paths before the rm -r worktree check", async () => {
    const { dir } = repo();
    const short = execFileSync("cmd", ["/d", "/s", "/c", `"for %I in ("${dir}") do @echo %~sI"`], { encoding: "utf8", windowsVerbatimArguments: true }).trim();
    expect(short).not.toBe(dir); // this volume must generate 8.3 names, or the test proves nothing
    const run = async (command: string) => JSON.parse((await hook("pre-tool", { cwd: short, session_id: SID, tool_name: "Bash", tool_input: { command } })).stdout);
    expect(await run("rm -rf node_modules")).toEqual({});
    expect((await run("rm -rf ../other")).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("init keeps tickets.jsonl LF when git checks it out with autocrlf", () => {
    const { dir, git } = repo();
    const ws = openWorkspace(dir);
    ws.store.create({ title: "Snapshot line", status: "ready" }, "human:x");
    ws.close();
    git("config", "core.autocrlf", "true");
    git("add", "-A");
    git("commit", "-q", "-m", "flow");
    const snapshot = path.join(dir, ".agent-flow", "tickets.jsonl");
    rmSync(snapshot);
    git("checkout", "--", ".agent-flow/tickets.jsonl");
    const text = readFileSync(snapshot, "utf8");
    expect(text).toContain("Snapshot line");
    expect(text).not.toContain("\r");
  });

  it("pre-tool enforces WIP before a second claim", async () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    ws.store.create({ title: "a", status: "ready" }, "human:x");
    ws.store.create({ title: "b", status: "ready" }, "human:x");
    claimTicket(ws, null, ACTOR);
    ws.close();
    const out = JSON.parse((await hook("pre-tool", { cwd: dir, session_id: SID, tool_name: "Bash", tool_input: { command: "agent-flow claim --next" } })).stdout);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("WIP");
  });

  it("post-tool moves claimed → in_progress on the first real commit", async () => {
    const { dir, git } = repo();
    const ws = openWorkspace(dir);
    const t = ws.store.create({ title: "Commit me", status: "ready" }, "human:x");
    const c = claimTicket(ws, t.id, ACTOR);
    ws.close();
    git("switch", "-q", "-c", c.branch!);
    writeFileSync(path.join(dir, "a.txt"), "x");
    git("add", "a.txt");
    git("commit", "-q", "-m", "feat: a");
    const res = JSON.parse((await hook("post-tool", { cwd: dir, session_id: SID, tool_name: "Bash", tool_input: { command: "git commit -m 'feat: a'" }, tool_response: { stdout: "", stderr: "", interrupted: false } })).stdout);
    expect(res.hookSpecificOutput.additionalContext).toContain("in_progress");
    const ws2 = openWorkspace(dir);
    expect(ws2.store.get(t.id).status).toBe("in_progress");
    expect(ws2.store.sessions(t.id)[0].commit_range).toMatch(/^[0-9a-f]{7,}$/);
    ws2.close();
    // A second post-tool without a new commit is a no-op.
    expect((await hook("post-tool", { cwd: dir, session_id: SID, tool_name: "Bash", tool_input: { command: "git commit -m again" } })).stdout).toBe("{}");
  });

  it("post-tool-failure points a refused agent-flow command at the in-session dialog, and nothing else", async () => {
    const { dir } = repo();
    const fail = async (command: string, error: unknown, tool_name = "Bash") =>
      (await hook("post-tool-failure", { cwd: dir, session_id: SID, tool_name, tool_input: { command }, error })).stdout;
    const refused = "Exit code 1\nerror [UNAUTHORIZED]: only human:/system: actors may --force";
    for (const command of ["agent-flow close vault-w0xm3 --force --reason x", "node bin/agent-flow.js set-status af-1 done", "cd /x && agent-flow approve af-1", 'node "C:/Projects/synthet-agent-flow/bin/agent-flow.js" close af-1 --force']) {
      const out = JSON.parse(await fail(command, refused));
      expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUseFailure");
      expect(out.hookSpecificOutput.additionalContext).toContain("flow_human_action");
      expect(out.hookSpecificOutput.additionalContext).toContain("Don't ask them to run the command in another shell");
      expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
    }
    // Other failures, other tools and other commands stay silent.
    expect(await fail("agent-flow claim af-1", "Exit code 1\nerror [WIP_LIMIT]: already holds 1")).toBe("{}");
    expect(await fail("npm test", refused)).toBe("{}");
    expect(await fail("my-agent-flow-wrapper close", refused)).toBe("{}");
    expect(await fail("agent-flow close af-1 --force", refused, "Edit")).toBe("{}");
  });

  it("post-tool reminds once per session when committing or opening a PR without a ticket", async () => {
    const { dir, git } = repo();
    const bash = (event: string, command: string, sid = SID) =>
      hook(event, { cwd: dir, session_id: sid, tool_name: "Bash", tool_input: { command }, tool_response: { interrupted: false } });
    const commit = async (file: string, sid = SID) => {
      await bash("pre-tool", `git commit -m ${file}`, sid);
      writeFileSync(path.join(dir, file), "x");
      git("add", file);
      git("commit", "-q", "-m", file);
      return JSON.parse((await bash("post-tool", `git commit -m ${file}`, sid)).stdout);
    };
    const first = await commit("a.txt");
    expect(first.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(first.hookSpecificOutput.additionalContext).toContain("you hold no ticket");
    expect(first.hookSpecificOutput.additionalContext).toContain("Refs <id>");
    // MCP first, CLI as the fallback.
    expect(first.hookSpecificOutput.additionalContext).toContain("MCP: `flow_create {title, acceptance, ready: true}`, then `flow_claim {id}`");
    expect(first.hookSpecificOutput.additionalContext).toContain('CLI: `agent-flow create "<title>" --ready --ac "<result>"`');
    expect(first.hookSpecificOutput.permissionDecision).toBeUndefined();
    // Once per session: a second untracked commit stays silent.
    expect(await commit("b.txt")).toEqual({});
    // A commit that didn't happen (HEAD unchanged) never nudges.
    await bash("pre-tool", "git commit -m nothing", "other-session-1");
    expect((await bash("post-tool", "git commit -m nothing", "other-session-1")).stdout).toBe("{}");
    // Opening a PR nudges in a new session; unrelated commands don't.
    expect((await bash("post-tool", "ls -la", "other-session-2")).stdout).toBe("{}");
    const pr = JSON.parse((await bash("post-tool", "gh pr create --fill", "other-session-2")).stdout);
    expect(pr.hookSpecificOutput.additionalContext).toContain("you hold no ticket");
  });

  it("post-tool stays silent about untracked work when the actor holds a ticket or the nudge is off", async () => {
    const held = repo();
    const ws = openWorkspace(held.dir);
    const t = ws.store.create({ title: "Held", status: "ready" }, "human:x");
    const c = claimTicket(ws, t.id, ACTOR);
    ws.close();
    held.git("switch", "-q", "-c", c.branch!);
    const pr = (await hook("post-tool", { cwd: held.dir, session_id: SID, tool_name: "Bash", tool_input: { command: "gh pr create --fill" } })).stdout;
    expect(pr).not.toContain("you hold no ticket");

    const dir = tempDir("af-hook-off-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    initWorkspace(dir, { hooks: { untrackedNudge: false } } as never);
    expect((await hook("post-tool", { cwd: dir, session_id: SID, tool_name: "Bash", tool_input: { command: "gh pr create --fill" } })).stdout).toBe("{}");
  });

  it("stop nudges once for a missing handoff and honours stop_hook_active", async () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    const t = ws.store.create({ title: "Held", status: "ready" }, "human:x");
    claimTicket(ws, t.id, ACTOR);
    ws.close();
    const first = JSON.parse((await hook("stop", { cwd: dir, session_id: SID, stop_hook_active: false })).stdout);
    expect(first.decision).toBe("block");
    expect(first.reason).toContain("handoff");
    expect((await hook("stop", { cwd: dir, session_id: SID, stop_hook_active: true })).stdout).toBe("{}");
  });

  it("loop mode: blocks while ready work remains, stops on STOP file, cap, or StopFailure", async () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    ws.store.create({ title: "loop 1", status: "ready", labels: ["agent-ok"] }, "human:x");
    ws.store.create({ title: "not for agents", status: "ready" }, "human:x");
    writeLoop(ws, { active: true, started_at: new Date(Date.now() - 1000).toISOString(), max_tickets: 2, label: "agent-ok", actor: ACTOR });
    ws.close();
    const go = JSON.parse((await hook("stop", { cwd: dir, session_id: SID, stop_hook_active: false })).stdout);
    expect(go.decision).toBe("block");
    expect(go.reason).toContain("loop 1");
    // No progress since the last continuation → let it stop and deactivate.
    expect((await hook("stop", { cwd: dir, session_id: SID, stop_hook_active: true })).stdout).toBe("{}");
    const ws2 = openWorkspace(dir);
    expect(readLoop(ws2)?.active).toBe(false);
    // Re-arm, then the STOP file halts it.
    writeLoop(ws2, { active: true, started_at: new Date().toISOString(), max_tickets: 2, label: "agent-ok", actor: ACTOR });
    writeFileSync(ws2.paths.stopFile, "");
    ws2.close();
    expect((await hook("stop", { cwd: dir, session_id: SID })).stdout).toBe("{}");
    const ws3 = openWorkspace(dir);
    expect(readLoop(ws3)?.halted).toBe("STOP file present");
    writeLoop(ws3, { active: true, started_at: new Date().toISOString(), max_tickets: 2, label: "agent-ok", actor: ACTOR });
    ws3.close();
    await hook("stop-failure", { cwd: dir, session_id: SID, error: "rate_limit" });
    const ws4 = openWorkspace(dir);
    expect(readLoop(ws4)?.halted).toBe("StopFailure: rate_limit");
    ws4.close();
  });

  describe("a loop armed again after an in-session unblock (af-zeikv)", () => {
    const stop = (dir: string) => hook("stop", { cwd: dir, session_id: SID, stop_hook_active: false });
    /** A loop with `max` tickets of budget and four ready tickets. `submit` claims one and submits it. */
    function armed(max: number) {
      const { dir, git } = repo();
      const ws = openWorkspace(dir);
      for (let i = 1; i <= 4; i++) ws.store.create({ title: `loop ${i}`, status: "ready", labels: ["agent-ok"] }, "human:x");
      startLoop(ws, { max, label: "agent-ok", actor: ACTOR });
      const submit = (id = ws.store.ready({ limit: 1 })[0].id) => {
        if (ws.store.get(id).status === "ready") claimTicket(ws, id, ACTOR);
        ws.store.comment(id, "handoff", "done", ACTOR);
        ws.store.transition(id, "submit", ACTOR);
        return id;
      };
      /** Claim the next ticket and switch to its branch, as the work skill does. */
      const take = () => {
        const t = claimTicket(ws, null, ACTOR, {});
        git("switch", "-q", "-c", t.branch!);
        return t.id;
      };
      return { dir, ws, submit, take };
    }

    it("names the ticket the session holds again, not a new one, while it is on another ticket's branch", async () => {
      const { dir, ws, submit, take } = armed(2);
      const a = submit();
      const b = take();
      ws.store.transition(a, "reject", "human:x", { reason: "again" });
      submit(b);
      const { reason } = JSON.parse((await stop(dir)).stdout);
      expect(reason).toContain(`${a} is still in_progress`);
      expect(reason).toContain("1/2");
      submit(a);
      expect((await stop(dir)).stdout).toBe("{}");
      expect(readLoop(ws)?.halted).toBe("completed 2/2 tickets");
      ws.close();
    });

    it("a resumed loop offers no ticket past --max, also on another ticket's branch", async () => {
      const { dir, ws, submit, take } = armed(2);
      const a = submit();
      for (let i = 0; i < 2; i++) {
        ws.store.transition(a, "reject", "human:x", { reason: "again" });
        submit(a);
      }
      const b = take();
      expect(ws.store.transition(a, "reject", "human:x", { reason: "again" }).status).toBe("blocked");
      submit(b);
      expect((await stop(dir)).stdout).toBe("{}");
      expect(readLoop(ws)?.halted).toBe("completed 2/2 tickets");
      ws.store.transition(a, "unblock", "human:x");
      resumeLoop(ws, ACTOR);
      expect(JSON.parse((await stop(dir)).stdout).reason).toContain(`${a} is still in_progress`);
      submit(a);
      expect((await stop(dir)).stdout).toBe("{}");
      expect(readLoop(ws)?.halted).toBe("completed 2/2 tickets");
      ws.close();
    });

    it("another session is told to stop, and that a new loop replaces the one it cannot resume (af-l5opp)", () => {
      const { ws } = armed(2);
      startLoop(ws, { max: 2, label: "agent-ok", actor: ACTOR });
      stopLoop(ws, ACTOR, "needs-human");
      let error: any;
      try {
        resumeLoop(ws, "claude:bbbbbbbb");
      } catch (e) {
        error = e;
      }
      expect(error).toMatchObject({ code: "NOT_OWNER" });
      expect(error.message).toContain(ACTOR);
      expect(error.nextSteps.join(" ")).toMatch(/^report which session armed the loop and stop; only the user .*replaces/);
      expect(readLoop(ws)).toMatchObject({ active: false, actor: ACTOR });
      ws.close();
    });

    describe("armed by a session, so it drives only that one (af-22am5)", () => {
      const OTHER_SID = "bbbbbbbb-1111-2222";
      const OTHER = "claude:bbbbbbbb";
      const stopOther = async (dir: string, more = {}) =>
        JSON.parse((await hook("stop", { cwd: dir, session_id: OTHER_SID, stop_hook_active: false, ...more })).stdout);

      it("another session is not told to continue it, and does not change it", async () => {
        const { dir, ws } = armed(2);
        const before = readFileSync(ws.paths.loopFile, "utf8");
        expect(await stopOther(dir)).toEqual({});
        expect(await stopOther(dir, { stop_hook_active: true })).toEqual({});
        writeFileSync(ws.paths.stopFile, "");
        expect(await stopOther(dir)).toEqual({});
        expect(readFileSync(ws.paths.loopFile, "utf8")).toBe(before);
        ws.close();
      });

      it("another session still gets the handoff nudge for the ticket it holds", async () => {
        const { dir, ws } = armed(2);
        const id = ws.store.create({ title: "Held by the other", status: "ready" }, "human:x").id;
        claimTicket(ws, id, OTHER);
        const { reason } = await stopOther(dir);
        expect(reason).toMatch(new RegExp(`^You still hold ${id} .*no handoff note`));
        expect(reason).not.toContain("Loop:");
        ws.close();
      });

      it("a StopFailure halts it only in the session that armed it", async () => {
        const { dir, ws } = armed(2);
        await hook("stop-failure", { cwd: dir, session_id: OTHER_SID, error: "rate_limit" });
        expect(readLoop(ws)).toMatchObject({ active: true });
        await hook("stop-failure", { cwd: dir, session_id: SID, error: "rate_limit" });
        expect(readLoop(ws)).toMatchObject({ active: false, halted: "StopFailure: rate_limit" });
        ws.close();
      });

      it("a session whose loop was replaced may stop, and the new one drives the session that armed it", async () => {
        const { dir, ws } = armed(2);
        startLoop(ws, { max: 1, label: "agent-ok", actor: OTHER });
        expect((await stop(dir)).stdout).toBe("{}");
        expect((await stopOther(dir)).reason).toContain("Loop: 0/1 tickets done");
        ws.close();
      });

      it("only the session that armed it hears at its start that the loop is active", async () => {
        const { dir, ws } = armed(2);
        const start = async (sid: string) => (await hook("session-start", { cwd: dir, session_id: sid, source: "compact" })).stdout;
        expect(await start(SID)).toContain("Autonomous loop is ACTIVE");
        expect(await start(OTHER_SID)).not.toContain("Autonomous loop is ACTIVE");
        ws.close();
      });

      it("one a human armed still drives every session", async () => {
        const { dir, ws } = armed(2);
        startLoop(ws, { max: 2, label: "agent-ok" });
        expect(JSON.parse((await stop(dir)).stdout).reason).toContain("Loop: 0/2");
        expect((await stopOther(dir)).reason).toContain("Loop: 0/2");
        await hook("stop-failure", { cwd: dir, session_id: OTHER_SID, error: "rate_limit" });
        expect(readLoop(ws)).toMatchObject({ active: false });
        ws.close();
      });
    });

    describe("armed by a human, so it names no session (af-l6fpw)", () => {
      const OTHER = "bbbbbbbb-1111-2222";
      const byHuman = (max: number) => {
        const a = armed(max);
        startLoop(a.ws, { max, label: "agent-ok" });
        expect(readLoop(a.ws)?.actor).toBeNull();
        return a;
      };

      it("a session that did no work is not taken for the loop's, and the working one can resume", async () => {
        const { dir, ws, submit } = byHuman(2);
        await hook("stop", { cwd: dir, session_id: OTHER, stop_hook_active: false });
        submit();
        await stop(dir);
        expect(readLoop(ws)).toMatchObject({ active: true, actor: null });
        stopLoop(ws, ACTOR, "needs-human");
        expect(resumeLoop(ws, ACTOR).active).toBe(true);
        expect(JSON.parse((await stop(dir)).stdout).reason).toContain("Loop: 1/2 tickets done");
        ws.close();
      });

      it("the budget is spent for every session, also after a StopFailure before any Stop hook ran", async () => {
        const { dir, ws, submit } = byHuman(1);
        submit();
        await hook("stop-failure", { cwd: dir, session_id: SID, error: "rate_limit" });
        expect(readLoop(ws)).toMatchObject({ active: false, actor: null });
        for (const actor of ["claude:bbbbbbbb", ACTOR, "human:x"]) expect(() => resumeLoop(ws, actor)).toThrow(/no budget left \(1\/1/);
        ws.close();
      });

      it("another session continues with what is left, not with a full budget", async () => {
        const { dir, ws, submit } = byHuman(2);
        submit();
        const go = JSON.parse((await hook("stop", { cwd: dir, session_id: OTHER, stop_hook_active: false })).stdout);
        expect(go.reason).toContain("Loop: 1/2 tickets done");
        ws.close();
      });

      it("a ticket that came back is unfinished for its holder and for a human, and taken for another session", () => {
        const { ws, submit } = byHuman(1);
        const id = submit();
        ws.store.transition(id, "reject", "human:x", { reason: "again" });
        const loop = readLoop(ws)!;
        expect(loopTicketsDone(ws, loop, ACTOR)).toBe(0);
        expect(loopTicketsDone(ws, loop, "human:x")).toBe(0);
        expect(loopTicketsDone(ws, loop, "claude:bbbbbbbb")).toBe(1);
        ws.close();
      });
    });

    it("counts the newest events in a tracker with more than 10,000", () => {
      const { ws, submit } = armed(2);
      ws.store.tx(() => {
        for (let i = 0; i < 10_000; i++) ws.store.record("test.filler", "system:test", null);
      });
      submit();
      expect(loopTicketsDone(ws, readLoop(ws)!, ACTOR)).toBe(1);
      ws.close();
    });

    it("resume keeps what was left of the budget; start is a new run", async () => {
      const { dir, ws, submit } = armed(2);
      submit();
      const before = readLoop(ws)!;
      stopLoop(ws, ACTOR, "needs-human");
      const st = resumeLoop(ws, ACTOR);
      expect(st).toMatchObject({ active: true, halted: null, started_at: before.started_at, max_tickets: 2, label: "agent-ok" });
      expect(existsSync(ws.paths.stopFile)).toBe(false);
      expect(ws.store.events({ limit: 1000 }).at(-1)).toMatchObject({ action: "loop.resumed", actor: ACTOR, payload: { max: 2, done: 1, label: "agent-ok" } });
      expect(JSON.parse((await stop(dir)).stdout).reason).toContain("Loop: 1/2 tickets done");
      submit();
      expect((await stop(dir)).stdout).toBe("{}");
      expect(readLoop(ws)).toMatchObject({ active: false, halted: "completed 2/2 tickets" });
      expect(() => resumeLoop(ws, ACTOR)).toThrow(/no budget left/);
      startLoop(ws, { max: 2, label: "agent-ok", actor: ACTOR });
      expect(JSON.parse((await stop(dir)).stdout).reason).toContain("Loop: 0/2 tickets done");
      ws.close();
    });

    it.each([1, 3])("an escalated ticket can be finished after the unblock, and counts once however often it was submitted (max %i)", async (max) => {
      const { dir, ws, submit } = armed(max);
      const id = submit();
      for (let i = 0; i < 2; i++) {
        ws.store.transition(id, "reject", "human:x", { reason: "again" });
        submit(id);
      }
      expect(ws.store.transition(id, "reject", "human:x", { reason: "again" }).status).toBe("blocked");
      stopLoop(ws, ACTOR, "needs-human");
      ws.store.transition(id, "unblock", "human:x");
      resumeLoop(ws, ACTOR);
      const next = JSON.parse((await stop(dir)).stdout);
      expect(next.reason).toContain(`${id} is still in_progress`);
      expect(next.reason).toContain(`0/${max}`);
      submit(id);
      const after = JSON.parse((await stop(dir)).stdout);
      if (max === 1) expect(readLoop(ws)?.halted).toBe("completed 1/1 tickets");
      else expect(after.reason).toContain("Loop: 1/3 tickets done");
      ws.close();
    });

    it("keeps the continuation count, and a stop right after resuming is not taken for no progress", async () => {
      const { dir, ws } = armed(2);
      await stop(dir);
      await stop(dir);
      expect(readLoop(ws)?.blocks).toBe(2);
      stopLoop(ws, ACTOR, "needs-human");
      expect(resumeLoop(ws, ACTOR).blocks).toBe(2);
      expect(JSON.parse((await hook("stop", { cwd: dir, session_id: SID, stop_hook_active: true })).stdout).decision).toBe("block");
      writeLoop(ws, { ...readLoop(ws)!, active: false, blocks: 12 });
      expect(() => resumeLoop(ws, ACTOR)).toThrow(/no budget left/);
      ws.close();
    });

    it("needs a loop to resume, and the session that armed it", () => {
      const { dir } = repo();
      const ws = openWorkspace(dir);
      expect(() => resumeLoop(ws, ACTOR)).toThrow(/no loop to resume/);
      startLoop(ws, { max: 2, label: null, actor: "claude:other" });
      stopLoop(ws, "claude:other");
      // The Stop hook drives only the session that armed the loop.
      expect(() => resumeLoop(ws, ACTOR)).toThrow(/claude:other/);
      expect(readLoop(ws)?.active).toBe(false);
      expect(existsSync(ws.paths.stopFile)).toBe(true);
      ws.close();
    });
  });

  it("session-end records the transcript pointer and flags a missing handoff", async () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    const t = ws.store.create({ title: "Ends", status: "ready" }, "human:x");
    claimTicket(ws, t.id, ACTOR);
    ws.close();
    await hook("session-end", { cwd: dir, session_id: SID, transcript_path: "/x/y.jsonl", reason: "prompt_input_exit" });
    const ws2 = openWorkspace(dir);
    const d = ws2.store.detail(t.id);
    expect(d.sessions[0]).toMatchObject({ transcript_path: "/x/y.jsonl", reason: "prompt_input_exit" });
    expect(d.sessions[0].ended_at).not.toBeNull();
    expect(d.comments.at(-1)?.body).toContain("without a handoff");
    ws2.close();
  });

  it("task-completed DoD gate exits 2 with the failure when enabled", async () => {
    const { dir } = repo();
    const cfgFile = path.join(dir, ".agent-flow", "config.json");
    const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
    cfg.dod = ["echo boom && exit 3"];
    cfg.hooks = { taskCompletedDod: true };
    writeFileSync(cfgFile, JSON.stringify(cfg));
    const res = await hook("task-completed", { cwd: dir, session_id: SID, task_id: "1", task_subject: "x" });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("boom");
  });

  it("statusline shows the bound ticket", async () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    const t = ws.store.create({ title: "Shown", status: "ready", acceptance: ["a"] }, "human:x");
    claimTicket(ws, t.id, ACTOR);
    ws.store.create({ title: "Other", status: "ready" }, "human:x");
    ws.close();
    const line = statusLine(JSON.stringify({ session_id: SID, workspace: { current_dir: dir } }), env());
    expect(line).toContain(`${t.id} · claimed`);
    expect(line).toContain("AC 0/1");
    expect(line).toContain("ready 1");
  });
});

describe("snapshot", () => {
  it("counts and names only open needs-human tickets", () => {
    const { dir } = repo();
    const ws = openWorkspace(dir);
    const open = ws.store.create({ title: "Escalated work", status: "ready", labels: ["needs-human"] }, "human:x");
    const decided = ws.store.create({ title: "Decided long ago", status: "ready" }, "human:x");
    ws.store.setStatusAdmin(decided.id, "done", "human:x", "decided");
    ws.store.update(decided.id, { add_labels: ["needs-human"] }, "human:x");
    ws.close();
    const s = snapshot(dir, SID, env()) as { counts: { needs_human: number }; needs_human: Array<{ id: string; title: string; status: string }> };
    expect(s.counts.needs_human).toBe(1);
    expect(s.needs_human).toEqual([{ id: open.id, title: "Escalated work", status: "ready", blocked_reason: null }]);
  });
});
