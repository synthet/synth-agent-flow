import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "../src/cli/main.js";
import { checkSnapshot } from "../src/core/snapshot-check.js";
import { tempDir } from "./helpers.js";

const NOW = Date.parse("2026-12-02T00:00:00Z");
const row = (t: Record<string, unknown>) => JSON.stringify({ status: "ready", lease_until: null, ...t });

describe("checkSnapshot", () => {
  it("passes a clean snapshot", () => {
    const res = checkSnapshot([row({ id: "a-1" }), row({ id: "a-2", status: "done" }), ""].join("\n"), NOW);
    expect(res).toEqual({ tickets: 2, errors: [], warnings: [] });
  });

  it("flags a ticket that a union merge kept twice", () => {
    // Both sides of a merge changed a-2, so merge=union kept both versions of its line.
    const text = [row({ id: "a-1" }), row({ id: "a-2", updated_at: "2026-11-20T00:00:00Z" }), row({ id: "a-2", updated_at: "2026-11-21T00:00:00Z" })].join("\n");
    const res = checkSnapshot(text, NOW);
    expect(res.tickets).toBe(2);
    expect(res.errors).toEqual([{ line: 3, id: "a-2", kind: "duplicate_id", detail: "also on line 2" }]);
  });

  it("flags torn lines and lines without an id", () => {
    const res = checkSnapshot(['{"id": "a-1"', row({ title: "no id" }), "\r"].join("\r\n"), NOW);
    expect(res.errors.map((e) => [e.line, e.kind, e.detail])).toEqual([
      [1, "torn_line", "not valid JSON"],
      [2, "torn_line", "no ticket id"],
    ]);
  });

  it("warns about a committed claim whose lease has run out, but not a live one or a closed ticket", () => {
    const text = [
      row({ id: "a-1", status: "claimed", lease_until: "2026-11-23T00:00:00.000Z" }),
      row({ id: "a-2", status: "in_progress", lease_until: "2026-12-03T00:00:00.000Z" }),
      row({ id: "a-3", status: "done", lease_until: "2026-11-01T00:00:00.000Z" }),
    ].join("\n");
    const res = checkSnapshot(text, NOW);
    expect(res.errors).toEqual([]);
    expect(res.warnings.map((w) => w.id)).toEqual(["a-1"]);
  });
});

describe("agent-flow check-snapshot", () => {
  async function run(cwd: string, args: string[] = []) {
    let stdout = "";
    let stderr = "";
    const code = await main(["check-snapshot", ...args, "-C", cwd], { stdout: (s) => (stdout += `${s}\n`), stderr: (s) => (stderr += `${s}\n`) });
    return { code, stdout, stderr };
  }
  function repoWith(lines: string[]): string {
    const dir = tempDir("af-check-");
    mkdirSync(path.join(dir, ".agent-flow"));
    writeFileSync(path.join(dir, ".agent-flow", "tickets.jsonl"), `${lines.join("\n")}\n`);
    return dir;
  }

  it("exits 0 for a clean snapshot without opening a database", async () => {
    const dir = repoWith([row({ id: "a-1" })]);
    const res = await run(dir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("OK, 1 ticket(s)");
  });

  it("exits 1 and names the fix for a duplicate id", async () => {
    const dir = repoWith([row({ id: "a-1" }), row({ id: "a-1" })]);
    const res = await run(dir);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("line 2 a-1: duplicate_id (also on line 1)");
    expect(res.stdout).toContain("agent-flow import && agent-flow export");
  });

  it("fails clearly when there is no snapshot", async () => {
    const res = await run(tempDir("af-check-"));
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("no snapshot at");
  });
});
