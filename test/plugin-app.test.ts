import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { initWorkspace, openWorkspace } from "../src/core/workspace.js";
import { tempDir } from "./helpers.js";

const WIN = process.platform === "win32";
const ROOT = path.join(__dirname, "..");
const json = (...file: string[]) => JSON.parse(readFileSync(path.join(...file), "utf8")) as Record<string, any>;

/** No agent-flow and no npx: a fallback to either fails. */
const env = (): Record<string, string> => ({
  PATH: WIN ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32") : "/usr/bin-without-npx",
  HOME: process.env.HOME ?? "",
  USERPROFILE: process.env.USERPROFILE ?? "",
  AGENT_FLOW_REGISTRY: "off",
  AGENT_FLOW_ACTOR: "claude:apptest1",
  ...(WIN ? { SystemRoot: process.env.SystemRoot ?? "", ComSpec: process.env.ComSpec ?? "", TEMP: process.env.TEMP ?? "" } : {}),
});

function project(): string {
  const dir = tempDir("af app ");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  initWorkspace(dir);
  return dir;
}

/** Processes below `pid`. */
async function below(pid: number): Promise<string[]> {
  const run = promisify(execFile);
  if (WIN) {
    const script = `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}").Name`;
    const { stdout } = await run("powershell", ["-NoProfile", "-Command", script]);
    return stdout.split(/\s+/).filter((name) => name && name !== "conhost.exe");
  }
  const { stdout } = await run("ps", ["-A", "-o", "ppid=,comm="]);
  return stdout.split("\n").filter((line) => line.trim().startsWith(`${pid} `));
}

/** Start the MCP server of the plugin as a client does, and ask it one thing. */
async function firstCall(af: string, cwd: string) {
  const child: ChildProcess = spawn(process.execPath, [af, "mcp"], { cwd, env: env(), stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  const send = (message: object) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  child.stderr!.on("data", (c) => (err += c));
  const answer = (id: number) =>
    new Promise<any>((resolve, reject) => {
      const look = () => {
        const line = out.split("\n").find((l) => l.includes(`"id":${id}`) && l.trimEnd().endsWith("}"));
        if (line) resolve(JSON.parse(line));
      };
      child.stdout!.on("data", (c) => {
        out += c;
        look();
      });
      child.on("close", () => reject(new Error(`the server ended: ${err}`)));
      look();
    });
  try {
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    const hello = await answer(1);
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "flow_create", arguments: { title: "Made by the plugin's own server" } } });
    const created = await answer(2);
    return { hello, created, children: await below(child.pid!), err };
  } finally {
    child.stdin!.end();
    child.kill();
  }
}

describe("the plugin's own copy of the CLI", () => {
  // Outside the repository, or its node_modules, templates/ and assets/ would hide a missing file.
  const plugin = path.join(tempDir("af plugin "), "plugin");
  const af = path.join(plugin, "scripts", "af.mjs");
  const run = (args: string[], cwd: string) => spawnSync(process.execPath, [af, ...args], { cwd, env: env(), encoding: "utf8", input: "" });

  beforeAll(() => cpSync(path.join(ROOT, "plugin"), plugin, { recursive: true }));
  afterAll(() => rmSync(path.dirname(plugin), { recursive: true, force: true, maxRetries: 5 }));

  it("belongs to this plugin version (run npm run build:plugin after a version change)", () => {
    const version = json(ROOT, "plugin", ".claude-plugin", "plugin.json").version;
    expect(json(plugin, "app", "package.json").pluginVersion).toBe(version);
    expect(json(plugin, ".antigravity-plugin", "plugin.json").version).toBe(version);
  });

  it("answers over MCP in one process, without an installed CLI, npx or the network", async () => {
    const dir = project();
    const { hello, created, children, err } = await firstCall(af, dir);
    expect(hello.result.serverInfo.name).toBe("agent-flow");
    expect(created.result.isError).toBeFalsy();
    expect(children).toEqual([]);
    expect(err).toBe("");
    const ws = openWorkspace(dir);
    expect(ws.store.list({}).map((t) => t.title)).toEqual(["Made by the plugin's own server"]);
    ws.close();
  });

  it("knows its version, and passes on arguments with line breaks and the exit code", () => {
    const dir = project();
    expect(run(["--version"], dir).stdout.trim()).toContain(json(ROOT, "package.json").version);
    const body = 'first line\nsecond "line" & %PATH%\n\nlast';
    const made = run(["create", "With a longer text", "--body", body, "--json"], dir);
    expect(made.stderr).toBe("");
    expect(made.status).toBe(0);
    const ws = openWorkspace(dir);
    expect(ws.store.list({})[0]!.body).toBe(body);
    ws.close();
    expect(run(["show", "af-nosuch"], dir).status).not.toBe(0);
  });

  it("shows the dashboard with its files", async () => {
    const child = spawn(process.execPath, [af, "serve", "--port", "0", "--no-registry", "--exit-on-stdin-close"], { cwd: project(), env: env(), stdio: ["pipe", "pipe", "pipe"] });
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let text = "";
        const look = (c: Buffer) => {
          text += c;
          const found = /dashboard: (http:\/\/[^\s]+)/.exec(text);
          if (found) resolve(found[1]!);
        };
        child.stdout.on("data", look);
        child.stderr.on("data", look);
        child.on("close", () => reject(new Error(text)));
      });
      for (const file of ["/", "/app.js", "/app.css", "/favicon.svg", "/favicon.ico"]) {
        const res = await fetch(new URL(file, url));
        expect([file, res.status]).toEqual([file, 200]);
        expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(100);
      }
    } finally {
      child.stdin.end();
      child.kill();
    }
  });

  it("has the templates and the framework kit", () => {
    for (const dir of ["templates", "integrations"]) expect(existsSync(path.join(plugin, "app", dir)), dir).toBe(true);
    const dir = project();
    const plan = run(["install", "claude", "--scope", "project", "--dry-run"], dir);
    expect(`${plan.stdout}${plan.stderr}`).toContain("CLAUDE.md");
  });

  it("does not turn the hooks on", () => {
    const hook = path.join(plugin, "scripts", "hook.mjs");
    const r = spawnSync(process.execPath, [hook, "session-start"], { env: env(), encoding: "utf8", input: JSON.stringify({ cwd: project(), session_id: "abcd1234" }) });
    expect([r.status, r.stdout]).toEqual([0, "{}"]);
  });

  it("says what to do when the copy is missing", () => {
    const broken = path.join(tempDir("af-broken-"), "scripts");
    cpSync(path.join(plugin, "scripts"), broken, { recursive: true });
    const r = spawnSync(process.execPath, [path.join(broken, "af.mjs"), "mcp"], { env: env(), encoding: "utf8", input: "" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Reinstall the plugin");
  });

  it("can be built from the present source, and that copy answers too", async () => {
    const fresh = path.join(tempDir("af-fresh-"), "plugin");
    mkdirSync(fresh, { recursive: true });
    cpSync(path.join(plugin, "scripts"), path.join(fresh, "scripts"), { recursive: true });
    execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-plugin-app.mjs"), path.join(fresh, "app")], { cwd: ROOT });
    const { created } = await firstCall(path.join(fresh, "scripts", "af.mjs"), project());
    expect(created.result.isError).toBeFalsy();
  });
});

describe("an installed CLI", () => {
  it.runIf(WIN)("from npm runs in the launcher's process", async () => {
    const bin = tempDir("af-npm-");
    const entry = path.join(bin, "node_modules", "synthet-agent-flow", "bin", "agent-flow.js");
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(path.join(bin, "agent-flow.cmd"), "@exit /b 9\r\n");
    writeFileSync(entry, `console.log(JSON.stringify({ pid: process.pid, args: process.argv.slice(1) })); process.exitCode = 3;`);
    const r = spawnSync(process.execPath, [path.join(ROOT, "plugin", "scripts", "af.mjs"), "mcp", "x\ny"], { env: { ...env(), PATH: bin }, encoding: "utf8", input: "" });
    expect(JSON.parse(r.stdout)).toEqual({ pid: r.pid, args: [entry, "mcp", "x\ny"] });
    expect(r.status).toBe(3);
  });
});
