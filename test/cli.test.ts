import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "../src/cli/main.js";
import { samePath } from "../src/core/paths.js";
import { dodRanIn, projectWithDod, tempDir } from "./helpers.js";

const BIN = path.join(__dirname, "..", "bin", "agent-flow.js");

function repo(): string {
  const dir = tempDir("af-cli-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir });
  return dir;
}

async function af(cwd: string, args: string[], actor = "human:test") {
  let stdout = "";
  let stderr = "";
  const code = await main([...args, "-C", cwd, "--actor", actor], { stdout: (s) => (stdout += `${s}\n`), stderr: (s) => (stderr += `${s}\n`) });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
}

describe("cli", () => {
  it("init → create → claim → handoff → submit → approve with JSON output and exit codes", async () => {
    const dir = repo();
    expect((await af(dir, ["init", "--dod", "true"])).code).toBe(0);
    const created = (await af(dir, ["create", "Ship it", "--ready", "--ac", "it ships", "--json"])).json();
    const id = created.id as string;
    const claim = (await af(dir, ["claim", "--next", "--json"], "claude:a")).json();
    expect(claim.id).toBe(id);
    expect(claim.branch).toMatch(new RegExp(`^af/${id}-ship-it$`));
    const gate = await af(dir, ["submit", id, "--json"], "claude:a");
    expect(gate.code).toBe(2);
    expect(gate.json().error.code).toBe("GATE_FAILED");
    await af(dir, ["note", id, "--handoff", "shipped"], "claude:a");
    const sub = (await af(dir, ["submit", id, "--json"], "claude:a")).json();
    expect(sub.ticket.status).toBe("review");
    expect(sub.dod.passed).toBe(true);
    await af(dir, ["ac", "verify", id, "AC-1", "--evidence", "ci green"], "codex:reviewer");
    expect((await af(dir, ["approve", id, "--json"], "codex:reviewer")).json().status).toBe("done");
    expect((await af(dir, ["audit", "verify", "--json"])).json().ok).toBe(true);
  });

  describe("submit picks the folder for the Definition of Done", () => {
    async function claimed() {
      const project = projectWithDod();
      const id = (await af(project.main, ["create", "In a worktree", "--ready", "--json"])).json().id as string;
      const branch = (await af(project.main, ["claim", id, "--json"], "claude:a")).json().branch as string;
      await af(project.main, ["note", id, "--handoff", "done"], "claude:a");
      return { ...project, id, branch };
    }

    it("called inside the ticket's worktree, also from a subfolder: runs in its top folder and says so", async () => {
      const t = await claimed();
      const linked = t.worktree(t.branch);
      const sub = path.join(linked, "src");
      mkdirSync(sub);
      const res = await af(sub, ["submit"], "claude:a");
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`ran in `);
      expect({ linked: dodRanIn(linked), sub: dodRanIn(sub), main: dodRanIn(t.main) }).toEqual({ linked: true, sub: false, main: false });
    });

    it("called from another checkout: runs in the ticket's worktree", async () => {
      const t = await claimed();
      const linked = t.worktree(t.branch);
      const res = (await af(t.main, ["submit", t.id, "--json"], "claude:a")).json();
      expect(res.ticket.status).toBe("review");
      expect(samePath(res.dod.dir, linked)).toBe(true);
      expect(dodRanIn(t.main)).toBe(false);
    });

    it("no worktree has the branch: the folder the caller chose still counts", async () => {
      const t = await claimed();
      const own = t.worktree("my-own-name");
      const res = (await af(own, ["submit", t.id, "--json"], "claude:a")).json();
      expect(samePath(res.dod.dir, own)).toBe(true);
      expect({ own: dodRanIn(own), main: dodRanIn(t.main) }).toEqual({ own: true, main: false });
    });

    it("the ticket's worktree is gone: refuses and names it", async () => {
      const t = await claimed();
      const linked = t.worktree(t.branch);
      const real = realpathSync.native(linked); // git names the real path, and a deleted folder can't be resolved any more
      rmSync(linked, { recursive: true, force: true });
      const res = await af(t.main, ["submit", t.id, "--json"], "claude:a");
      expect(res.code).toBe(2);
      expect(samePath(res.json().error.details.dir, real)).toBe(true);
      expect(dodRanIn(t.main)).toBe(false);
    });
  });

  it("import names a ticket that lost its external_key, and the links that went with it", async () => {
    const dir = repo();
    await af(dir, ["init"]);
    const snapshot = (id: string, title: string) => {
      const file = path.join(dir, `${id}.jsonl`);
      writeFileSync(file, JSON.stringify({ id, title, version: 1, external_key: "spec#T-1", updated_at: "2026-12-17T00:00:00.000Z" }) + "\n");
      return file;
    };
    await af(dir, ["import", snapshot("af-aaaaa", "Local copy")]);
    const child = (await af(dir, ["create", "Linked", "--dep", "af-aaaaa", "--json"])).json().id as string;
    const res = await af(dir, ["import", snapshot("af-bbbbb", "Peer copy")]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("removed af-aaaaa: af-bbbbb took over its external_key spec#T-1");
    expect(res.stdout).toContain(`lost link: ${child} → af-aaaaa (blocks)`);
  });

  it("import names a link to a ticket that is not here yet, show lists it, and the import that brings the ticket says it is restored", async () => {
    const dir = repo();
    await af(dir, ["init"]);
    const snapshot = (id: string, deps: unknown[]) => {
      const file = path.join(dir, `${id}.jsonl`);
      writeFileSync(file, JSON.stringify({ id, title: id, status: "ready", version: 1, deps, updated_at: "2026-12-17T00:00:00.000Z" }) + "\n");
      return file;
    };
    const first = await af(dir, ["import", snapshot("af-aaaaa", [{ id: "af-xxxxx", kind: "blocks" }])]);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("pending link: af-aaaaa → af-xxxxx (blocks): af-xxxxx is not in this tracker yet");
    expect((await af(dir, ["show", "af-aaaaa"])).stdout).toContain("→ blocks af-xxxxx (not in this tracker yet)");
    expect((await af(dir, ["claim", "af-aaaaa"], "claude:a")).code).toBe(2);
    const second = await af(dir, ["import", snapshot("af-xxxxx", [])]);
    expect(second.stdout).toContain("restored link: af-aaaaa → af-xxxxx (blocks)");
    expect(second.stdout).not.toContain("pending link");
    expect((await af(dir, ["show", "af-aaaaa"])).stdout).toContain("→ blocks af-xxxxx (ready)");
  });

  it("binds the ticket from the branch name", async () => {
    const dir = repo();
    await af(dir, ["init"]);
    const t = (await af(dir, ["create", "Branch bound", "--ready", "--json"])).json();
    const c = (await af(dir, ["claim", t.id, "--json"], "claude:a")).json();
    execFileSync("git", ["switch", "-q", "-c", c.branch], { cwd: dir });
    const prime = (await af(dir, ["prime", "--json"], "claude:other")).json();
    expect(prime.ticket).toBe(t.id);
    expect(prime.text).toContain("Current ticket");
    expect((await af(dir, ["show", "--json"], "claude:other")).json().id).toBe(t.id);
  });

  it("reports structured errors for unknown tickets and bad flags", async () => {
    const dir = repo();
    await af(dir, ["init"]);
    const r = await af(dir, ["show", "af-zzzzz", "--json"]);
    expect(r.code).toBe(1);
    expect(r.json().error.code).toBe("NOT_FOUND");
    const bad = await af(dir, ["list", "--nope"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("usage:");
  });

  describe("global options before the subcommand", () => {
    async function raw(args: string[]) {
      let stdout = "";
      let stderr = "";
      const code = await main(args, { stdout: (s) => (stdout += `${s}\n`), stderr: (s) => (stderr += `${s}\n`) });
      return { code, stdout, stderr };
    }

    it("approves with -C <dir> first, the same as with -C <dir> last", async () => {
      const dir = repo();
      await af(dir, ["init"]);
      const approve = async (args: (id: string) => string[]) => {
        const id = (await af(dir, ["create", "Same", "--ready", "--ac", "works", "--json"])).json().id as string;
        await af(dir, ["claim", id], "claude:a");
        await af(dir, ["note", id, "--handoff", "done"], "claude:a");
        await af(dir, ["submit", id, "--skip-dod"], "claude:a");
        await af(dir, ["ac", "verify", id, "AC-1", "--evidence", "ci"], "codex:r");
        const res = await raw(args(id));
        expect((await af(dir, ["show", id, "--json"])).json().status).toBe("done");
        return { ...res, stdout: res.stdout.replaceAll(id, "<id>") };
      };
      const last = await approve((id) => ["approve", id, "-C", dir, "--actor", "codex:r"]);
      const first = await approve((id) => ["-C", dir, "approve", id, "--actor", "codex:r"]);
      expect(last.code).toBe(0);
      expect(first).toEqual(last);
    });

    it("accepts every spelling, and --json and --actor too", async () => {
      const dir = repo();
      await af(dir, ["init"]);
      const id = (await af(dir, ["create", "Spelled", "--json"])).json().id as string;
      for (const lead of [["-C", dir], [`-C${dir}`], ["--cwd", dir], [`--cwd=${dir}`]]) {
        const res = await raw([...lead, "--json", "--actor", "human:lead", "show", id]);
        expect(res.code, lead.join(" ")).toBe(0);
        expect(JSON.parse(res.stdout).id).toBe(id);
      }
      const made = await raw(["--actor", "human:lead", "-C", dir, "create", "By lead", "--json"]);
      expect(JSON.parse(made.stdout).created_by).toBe("human:lead");
    });

    it("lets a value after the subcommand win", async () => {
      const dir = repo();
      await af(dir, ["init"]);
      const id = (await af(dir, ["create", "Here", "--json"])).json().id as string;
      const res = await raw(["-C", tempDir("af-other-"), "show", id, "--json", "-C", dir]);
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout).id).toBe(id);
    });

    it("still answers help and version, and names the problem when a value or the command is wrong", async () => {
      const dir = repo();
      expect((await raw(["-C", dir, "help", "approve"])).stdout).toContain("agent-flow approve");
      expect((await raw(["-C", dir, "--version"])).code).toBe(0);
      expect((await raw(["-C", dir])).stdout).toContain("usage: agent-flow");
      const noValue = await raw(["-C"]);
      expect(noValue.code).toBe(1);
      expect(noValue.stderr).toContain("-C needs a value");
      const unknown = await raw(["-C", dir, "nope"]);
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain("unknown command: nope");
    });
  });

  it("parallel processes racing claim --next never double-claim", async () => {
    const dir = repo();
    await af(dir, ["init"]);
    // per-agent WIP is 1 and column WIP 4 by default → raise column limit for the race.
    const cfgPath = path.join(dir, ".agent-flow", "config.json");
    const fs = await import("node:fs");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.wip.columns = {};
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    for (let i = 0; i < 5; i++) await af(dir, ["create", `task ${i}`, "--ready"]);
    const runs = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        new Promise<{ code: number; out: string }>((resolve) => {
          const p = spawn(process.execPath, [BIN, "claim", "--next", "--json", "-C", dir, "--actor", `claude:racer${i}`]);
          let out = "";
          p.stdout.on("data", (b) => (out += b));
          p.on("close", (code) => resolve({ code: code ?? 1, out }));
        }),
      ),
    );
    const won = runs.filter((r) => r.code === 0).map((r) => JSON.parse(r.out).id as string);
    expect(won).toHaveLength(5);
    expect(new Set(won).size).toBe(5);
    const lost = runs.filter((r) => r.code !== 0).map((r) => JSON.parse(r.out).error.code);
    expect(lost.every((c) => c === "NOT_FOUND")).toBe(true);
  }, 60000);

  it("imports framework tasks via the CLI", async () => {
    const dir = repo();
    await af(dir, ["init"]);
    const fx = path.join(__dirname, "fixtures", "framework");
    const r = (await af(dir, ["import-tasks", path.join(fx, "tasks.md"), "--spec", path.join(fx, "spec.md"), "--json"])).json();
    expect(r.created).toHaveLength(4);
    expect(r.epic.title).toBe("Orders pagination");
  });

  it("dep add and rm name the ticket that depends on the other one", async () => {
    const dir = repo();
    await af(dir, ["init"]);
    const make = async (title: string) => (await af(dir, ["create", title, "--json"])).json().id as string;
    const a = await make("A");
    const b = await make("B");
    for (const [kind, words] of [
      ["blocks", "is blocked by"],
      ["parent", "has parent"],
      ["discovered-from", "was discovered from"],
    ]) {
      expect((await af(dir, ["dep", "add", a, b, "--kind", kind])).stdout.trim()).toBe(`added: ${a} ${words} ${b}`);
      expect((await af(dir, ["dep", "rm", a, b, "--kind", kind])).stdout.trim()).toBe(`removed: ${a} ${words} ${b}`);
    }
    // The message agrees with the stored edge, and --json still prints the ticket itself.
    expect((await af(dir, ["dep", "add", a, b])).stdout.trim()).toBe(`added: ${a} is blocked by ${b}`);
    expect((await af(dir, ["show", a, "--json"])).json().blocked_by).toEqual([b]);
    const json = (await af(dir, ["dep", "rm", a, b, "--json"])).json();
    expect(json.id).toBe(a);
    expect(json.blocked_by).toEqual([]);
  });

  it("loop resume says which session goes on when someone else resumes the loop", async () => {
    const dir = repo();
    await af(dir, ["init"]);
    const resume = async (actor: string) => {
      await af(dir, ["loop", "stop"], actor);
      return (await af(dir, ["loop", "resume"], actor)).stdout;
    };
    await af(dir, ["loop", "start", "--max", "2"], "claude:aaaaaaaa");
    const byHuman = await resume("human:test");
    expect(byHuman).toContain("loop resumed: 0/2 ticket(s) done");
    expect(byHuman).toMatch(/Only claude:aaaaaaaa, the session that armed it, goes on\. If that session is gone.*agent-flow loop start --max <N>/);
    // No hint for the session itself, nor for a loop a human armed, which drives every session.
    expect(await resume("claude:aaaaaaaa")).not.toContain("the session that armed it");
    await af(dir, ["loop", "start", "--max", "2"], "human:test");
    for (const actor of ["human:test", "claude:aaaaaaaa"]) {
      const text = await resume(actor);
      expect(text).toContain("loop resumed: 0/2");
      expect(text).not.toContain("the session that armed it");
    }
  });

  it("wiki status and wiki export --done --no-ingest write a source per finished ticket", async () => {
    const dir = repo();
    expect((await af(dir, ["init"])).code).toBe(0);
    const id = (await af(dir, ["create", "Ship docs", "--ready", "--ac", "docs ship", "--json"])).json().id as string;
    await af(dir, ["claim", id], "claude:a");
    await af(dir, ["note", id, "--handoff", "wrote the docs"], "claude:a");
    expect((await af(dir, ["submit", id], "claude:a")).code).toBe(0);
    await af(dir, ["ac", "verify", id, "AC-1", "Verified", "--evidence", "docs/x.md exists"], "codex:b");
    expect((await af(dir, ["approve", id], "codex:b")).code).toBe(0);
    expect((await af(dir, ["wiki", "status", "--json"])).json().config.enabled).toBe(false);
    expect((await af(dir, ["wiki", "export", "--done"])).code).not.toBe(0); // no wiki.root
    const root = tempDir("af-cli-wiki-");
    const res = await af(dir, ["wiki", "export", "--done", "--root", root, "--no-ingest", "--json"]);
    expect(res.code).toBe(0);
    const [row] = res.json() as Array<{ id: string; file: string; ingested: boolean }>;
    expect(row).toMatchObject({ id, ingested: false });
    expect(row!.file.startsWith(root)).toBe(true);
  });
});
