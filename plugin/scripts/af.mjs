#!/usr/bin/env node
// Launch the agent-flow CLI (used by the plugin's .claude-plugin/mcp.json and mcp_config.json for `agent-flow mcp`). Cross-platform.
// An installed CLI wins; otherwise the plugin runs its own copy in ../app. A CLI that is a Node script runs in this process,
// so a session holds one process for its MCP server.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveCli, spawnTarget } from "./resolve.mjs";

// Not part of resolveCli(): the hooks use that too, and they stay off until the user installs the CLI.
const OWN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "lib", "cli", "agent-flow.mjs");

const args = process.argv.slice(2);
const cli = resolveCli();
if (!cli) {
  if (!existsSync(OWN)) {
    process.stderr.write(`agent-flow: ${OWN} is missing. Reinstall the plugin, or set AGENT_FLOW_BIN.\n`);
    process.exit(1);
  }
  quietSqlite();
  process.argv[1] = OWN;
  const { main } = await import(pathToFileURL(OWN).href);
  const code = await main(args);
  process.exitCode = typeof code === "number" ? code : 0;
} else if (cli.via === "npm shim") {
  const entry = cli.argv[1];
  process.argv = [process.execPath, entry, ...args];
  await import(pathToFileURL(entry).href);
} else {
  const target = spawnTarget(cli, args);
  const child = spawn(target.cmd, target.args, { stdio: "inherit", shell: cli.shell, windowsHide: true });
  child.on("error", (err) => {
    process.stderr.write(`agent-flow: cannot start the CLI (${cli.via}): ${err.message}\nInstall it: npm i -g github:synthet/synthet-agent-flow, or set AGENT_FLOW_BIN.\n`);
    process.exit(1);
  });
  child.on("close", (code) => process.exit(code ?? 0));
}

/** node:sqlite warns when it is loaded, as in bin/agent-flow.js. */
function quietSqlite() {
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const text = typeof warning === "string" ? warning : warning?.message;
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    if (type === "ExperimentalWarning" && /SQLite/i.test(String(text))) return;
    return emit.call(process, warning, ...rest);
  };
}
