import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "plugin", "skills");
const skills = readdirSync(ROOT).map((name) => {
  const text = readFileSync(path.join(ROOT, name, "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
  return { name, text, description: /^description: (.+)$/m.exec(text)?.[1] ?? "" };
});

describe("plugin skills at user level", () => {
  it.each(skills.map((s) => [s.name, s] as const))("%s only triggers in tracked projects", (_name, skill) => {
    expect(skill.description).toContain(".agent-flow");
  });

  it.each(skills.map((s) => [s.name, s] as const))("%s never pushes with -u", (_name, skill) => {
    expect(skill.text).not.toMatch(/git push\s+(-u|--set-upstream)/);
  });

  it.each(skills.map((s) => [s.name, s] as const))("%s does not assume hooks are installed", (_name, skill) => {
    for (const line of skill.text.split("\n").filter((l) => /\bhooks?\b/i.test(l))) {
      expect(line).toMatch(/if (the )?hooks? (is|are) installed|hooks? (is|are) optional|without (the )?hooks?|hooks refuse/i);
    }
  });
});

describe("the user's authority stays in the session", () => {
  it.each(skills.map((s) => [s.name, s] as const))("%s never sends the user to another shell for a tracker step", (_name, skill) => {
    for (const line of skill.text.split("\n").filter((l) => /terminal|another shell|own shell|separate shell|PowerShell window/i.test(l))) {
      expect(line).toMatch(/\b(never|don't|not|no one|nobody)\b/i);
    }
  });

  it("the agent-flow skill routes every human-only step through flow_human_action, unblock included", () => {
    const text = skills.find((s) => s.name === "agent-flow")!.text;
    expect(text).toContain('flow_human_action {id, action: "approve" | "close" | "set_status" | "unblock"');
    expect(text).toMatch(/UNAUTHORIZED.*switch to `flow_human_action`/);
  });

  it("needs-human is answered in-session, not a dead end", () => {
    for (const name of ["loop", "review", "request-review", "status"]) {
      expect(skills.find((s) => s.name === name)!.text).toContain('flow_human_action {id, action: "unblock", reason}');
    }
  });
});

it("the loop skill resumes the loop after an unblock, so the rest of the budget stays the limit", () => {
  const text = skills.find((s) => s.name === "loop")!.text;
  expect(text).toMatch(/if they accept, run `agent-flow loop resume`/);
  expect(text).not.toContain("arm the loop again");
  // The answer the agent may get, in one place; and an older CLI is no reason for a new full budget.
  expect(text).toMatch(/If they decline or don't answer, report the blocker and stop; if they accept, run/);
  expect(text).toMatch(/usage error.*don't fall back to `loop start`/);
  // The budget first: nobody should wait for a lease and then find nothing left to spend.
  // And the user hears about the wait before it starts, not after.
  expect(text).toMatch(/`loop run` has no resume.*leaves 0.*unfinished.*tell the user how long.*`lease_until`.*Then wait/);
  expect(text).toMatch(/`NOT_OWNER`.*another session.*Report which one and stop\..*Only the user.*replaces/);
});

describe("retro skill", () => {
  const retro = skills.find((s) => s.name === "retro");

  it("asks once before any tracker write", () => {
    expect(retro).toBeDefined();
    const ask = retro!.text.indexOf("## 4. Ask once");
    expect(ask).toBeGreaterThan(0);
    const before = retro!.text.slice(0, ask);
    const writes = /agent-flow\s+(create|edit|ac\s+(add|verify)|dep\s+(add|rm)|comment|note|block|unblock|cancel|claim|release|start|submit|approve|reject|close|reopen|promote|demote|import)\b/;
    expect(before).not.toMatch(writes);
  });
});