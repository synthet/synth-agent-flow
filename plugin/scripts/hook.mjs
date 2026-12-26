#!/usr/bin/env node
// Hook shim for Claude Code (`node hook.mjs <event>`) and Antigravity (`node hook.mjs --antigravity <event>`,
// translated by antigravity.mjs). Cross-platform (no sh/cmd). The rest of this header is about Claude Code.
// No CLI installed → print {} and exit 0 (fail open). The CLI's own exit code (e.g. 2 from a failing
// DoD gate) is passed through unchanged.
//
// pre-tool and post-tool run around every shell command, so for a CLI that is a Node script they stay in this process:
// first its quick check (dist/hooks/gate.js), which most commands end at, then its hook. Both come from the CLI, not from
// this plugin, so an older plugin never skips a check that a newer CLI added. Any other CLI, one without these files, and
// every other event start the CLI as a second process.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCli, spawnTarget } from "./resolve.mjs";

const antigravity = process.argv[2] === "--antigravity" ? await import("./antigravity.mjs") : null;
const event = process.argv[antigravity ? 3 : 2] ?? "";
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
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
  if ((event === "pre-tool" || event === "post-tool") && (await inProcess(cli, input.toString("utf8")))) return;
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

/** Answer the event without a second process. False when that is not possible; nothing is printed then. */
async function inProcess(cli, text) {
  const entry = cli.argv.length === 2 && cli.argv[0] === process.execPath ? cli.argv[1] : null;
  const dist = entry && path.join(path.dirname(entry), "..", "dist", "hooks");
  if (!dist || !existsSync(path.join(dist, "gate.js"))) return false;
  let res;
  try {
    const { certainlySilent } = await import(pathToFileURL(path.join(dist, "gate.js")).href);
    if (certainlySilent(event, parse(text))) res = { stdout: "{}", code: 0 };
    else {
      quietSqlite();
      const { runHook } = await import(pathToFileURL(path.join(dist, "index.js")).href);
      res = await runHook(event, text);
    }
  } catch {
    return false;
  }
  // No process.exit(): it can cut off output that is still being written, and a cut-off "deny" lets the command through.
  process.exitCode = res.code;
  if (res.stderr) process.stderr.write(`${res.stderr}\n`);
  process.stdout.write(`${res.stdout}\n`);
  return true;
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null; // the full hook decides
  }
}

/** node:sqlite warns when it is loaded, as in bin/agent-flow.js. */
function quietSqlite() {
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const message = typeof warning === "string" ? warning : warning?.message;
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    if (type === "ExperimentalWarning" && /SQLite/i.test(String(message))) return;
    return emit.call(process, warning, ...rest);
  };
}
