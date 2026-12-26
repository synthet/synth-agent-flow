#!/usr/bin/env node
// Builds plugin/app: the CLI and MCP server in one file with everything it reads, so the installed plugin runs its own
// version without node_modules, npx or the network. Run it when the plugin version changes and commit the result.
// usage: node scripts/build-plugin-app.mjs [target folder]
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.resolve(process.argv[2] ?? path.join(root, "plugin", "app"));
const json = (...file) => JSON.parse(readFileSync(path.join(root, ...file), "utf8"));
const pkg = json("package.json");

for (const part of ["lib", "assets", "templates", "integrations"]) rmSync(path.join(app, part), { recursive: true, force: true });

// Two folders deep, like dist/cli, so the CLI finds package.json, assets/ and templates/ with its usual relative paths.
const outfile = path.join(app, "lib", "cli", "agent-flow.mjs");
const { metafile } = await build({
  absWorkingDir: root,
  entryPoints: ["src/cli/main.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  charset: "utf8",
  legalComments: "none", // THIRD_PARTY_LICENSES.txt has them
  metafile: true,
  logLevel: "warning",
  // Some libraries inside are CommonJS and call require().
  banner: { js: 'import { createRequire as createRequire_ } from "node:module";\nconst require = createRequire_(import.meta.url);' },
});

// All that the CLI reads beside itself. test/plugin-app.test.ts opens the dashboard, so a file that is missing here shows up.
const read = [path.join("assets", "dashboard"), path.join("assets", "icons", "out", "favicon.ico"), "templates", "integrations"];
for (const item of read) cpSync(path.join(root, item), path.join(app, item), { recursive: true });
const about = { name: pkg.name, version: pkg.version, pluginVersion: json("plugin", ".claude-plugin", "plugin.json").version, license: pkg.license, type: "module", private: true };
writeFileSync(path.join(app, "package.json"), `${JSON.stringify(about, null, 2)}\n`);

const names = Object.keys(metafile.inputs).map((file) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1]);
const licenses = [...new Set(names.filter(Boolean))].sort().map((dir) => {
  const { name, version, license } = json(dir, "package.json");
  const file = readdirSync(path.join(root, dir)).find((f) => /^licen[cs]e/i.test(f));
  if (!file) throw new Error(`${name} has no license file`);
  return `${name} ${version} (${license})\n\n${readFileSync(path.join(root, dir, file), "utf8").trim()}\n`;
});
writeFileSync(path.join(app, "THIRD_PARTY_LICENSES.txt"), `Libraries inside lib/cli/agent-flow.mjs\n\n${licenses.join(`\n${"-".repeat(80)}\n\n`)}`);

// A checkout on Windows can have CRLF; the committed files do not.
const text = /\.(mjs|js|css|html|json|md|mdc|txt|svg|webmanifest|yml|yaml|py|ts)$/;
for (const f of readdirSync(app, { recursive: true, withFileTypes: true })) {
  if (!f.isFile() || !text.test(f.name)) continue;
  const file = path.join(f.parentPath, f.name);
  const before = readFileSync(file, "utf8");
  const after = before.replaceAll("\r\n", "\n");
  if (after !== before) writeFileSync(file, after);
}
console.log(`plugin ${about.pluginVersion}: ${Math.round(metafile.outputs[path.relative(root, outfile).replaceAll("\\", "/")].bytes / 1024)} KB, ${licenses.length} libraries, in ${path.relative(root, app) || app}`);
