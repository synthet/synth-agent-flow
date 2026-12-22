#!/usr/bin/env node
// Hook shim for Claude Code (`node hook.mjs <event>`) and Antigravity (`node hook.mjs --antigravity <event>`,
// translated by antigravity.mjs). Cross-platform (no sh/cmd). The rest of this header is about Claude Code.
// No CLI installed → print {} and exit 0 (fail open). The CLI's own exit code (e.g. 2 from a failing
// DoD gate) is passed through unchanged.
import { spawn } from "node:child_process";
import { resolveCli, spawnTarget } from "./resolve.mjs";

const antigravity = process.argv[2] === "--antigravity" ? await import("./antigravity.mjs") : null;
const event = process.argv[antigravity ? 3 : 2] ?? "";
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const input = Buffer.concat(chunks);
  if (antigravity) {
    void antigravity.runHook(event, input.toString("utf8")).then((out) => process.stdout.write(JSON.stringify(out)));
    return;
  }
  let cli = null;
  try {
    cli = resolveCli();
  } catch {
    cli = null;
  }
  if (!cli) {
    process.stdout.write("{}");
    process.exit(0);
  }
  let target;
  try {
    target = spawnTarget(cli, ["hook", event]);
  } catch {
    process.stdout.write("{}");
    process.exit(0);
  }
  const { cmd, args } = target;
  const child = spawn(cmd, args, { stdio: ["pipe", "inherit", "inherit"], shell: cli.shell, windowsHide: true });
  child.on("error", () => {
    process.stdout.write("{}");
    process.exit(0);
  });
  child.on("close", (code) => process.exit(code ?? 0));
  child.stdin.end(input);
});
