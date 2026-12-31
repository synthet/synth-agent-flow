import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig, type FlowConfig } from "../src/core/config.js";
import { FlowStore } from "../src/core/store.js";
import { initWorkspace } from "../src/core/workspace.js";

export function tempDir(prefix = "af-test-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

/** A real git project with one commit whose Definition of Done leaves a file behind, so a test sees which folder it ran in. */
export function projectWithDod(dod = ["echo ran> dod-ran.txt"]) {
  const main = path.join(tempDir("af-dod-"), "main");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", main, ...args], { encoding: "utf8", stdio: "pipe" });
  execFileSync("git", ["init", "-q", "-b", "main", main]);
  initWorkspace(main, { dod });
  git("commit", "-q", "--allow-empty", "-m", "init");
  return {
    main,
    git,
    /** Check `branch` out in a linked worktree next to the main checkout. */
    worktree(branch: string, name = "linked"): string {
      const dir = path.join(path.dirname(main), name);
      git("worktree", "add", "-q", "-b", branch, dir);
      return dir;
    },
  };
}

export const dodRanIn = (dir: string) => existsSync(path.join(dir, "dod-ran.txt"));

export class Clock {
  t = Date.parse("2026-11-06T12:00:00Z");
  now = () => this.t;
  advance(minutes: number) {
    this.t += minutes * 60_000;
  }
}

export function makeStore(over: Partial<FlowConfig> = {}, file?: string, clock = new Clock()) {
  const config = defaultConfig({ requireHandoff: true, ...over });
  const store = FlowStore.open(file ?? ":memory:", { config, now: clock.now });
  return { store, clock, config };
}
