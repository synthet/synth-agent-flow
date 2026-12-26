import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { main } from "../src/cli/main.js";
import { SCHEMA_VERSION } from "../src/core/db.js";
import { FlowError } from "../src/core/errors.js";
import { initWorkspace, openWorkspace } from "../src/core/workspace.js";
import { runHook, statusLine } from "../src/hooks/index.js";
import { createFlowMcpServer } from "../src/mcp/server.js";
import { tempDir } from "./helpers.js";

const H = "human:t";
const NEWER = SCHEMA_VERSION + 1;

function project() {
  const dir = tempDir("af-newer-");
  initWorkspace(dir);
  const ws = openWorkspace(dir);
  ws.store.create({ title: "Made before" }, H);
  const file = ws.paths.db;
  ws.close();
  /** What a newer version does: its migration raises the number. */
  const migrate = () => {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${NEWER}`);
    db.close();
  };
  const titles = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare("SELECT title FROM tickets ORDER BY title").all() as Array<{ title: string }>;
    db.close();
    return rows.map((r) => r.title);
  };
  return { dir, file, migrate, titles };
}

async function mcp(dir: string) {
  const { server, close } = createFlowMcpServer({ cwd: dir, actor: "claude:newer1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: !!res.isError, text: res.content[0].text };
  };
  return { call, close };
}

describe("a database that a newer version has migrated", () => {
  it.each([["list"], ["create", "New"], ["ready"], ["export"]])("stops `%s` with the reason and the way to update", async (...args) => {
    const p = project();
    p.migrate();
    const before = readFileSync(p.file);
    let err = "";
    const code = await main([...args, "-C", p.dir, "--actor", H], { stdout: () => undefined, stderr: (s) => (err += s) });
    expect(code).not.toBe(0);
    expect(err).toContain("[OUTDATED]");
    expect(err).toContain(`it knows schema ${SCHEMA_VERSION}, the database has ${NEWER}`);
    expect(err).toContain("claude plugin update");
    expect(readFileSync(p.file).equals(before)).toBe(true);
  });

  it("stops the MCP server's tools", async () => {
    const p = project();
    p.migrate();
    const { call, close } = await mcp(p.dir);
    for (const [tool, args] of [["flow_list", {}], ["flow_create", { title: "New" }]] as const) {
      const res = await call(tool, args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("OUTDATED");
    }
    close();
    expect(p.titles()).toEqual(["Made before"]);
  });

  it("stops an MCP server that was already running, for reading and writing", async () => {
    const p = project();
    const { call, close } = await mcp(p.dir);
    expect((await call("flow_create", { title: "Still fine" })).isError).toBe(false);
    p.migrate();
    expect((await call("flow_list")).text).toContain("OUTDATED");
    expect((await call("flow_create", { title: "Too late" })).text).toContain("OUTDATED");
    close();
    expect(p.titles()).toEqual(["Made before", "Still fine"]);
  });

  it("stops every write of a store that is already open, and leaves the store usable", () => {
    const p = project();
    const { store } = openWorkspace(p.dir);
    p.migrate();
    const write = () => store.create({ title: "Too late" }, H);
    expect(write).toThrow(FlowError);
    expect(write).toThrow(/too old for the project's database/); // the first refusal left no open transaction
    store.close();
    expect(p.titles()).toEqual(["Made before"]);
  });

  it("does not stop an agent: hooks fail open and say why, the status line stays empty", async () => {
    const p = project();
    p.migrate();
    // pre-tool opens the database only for a command that it checks.
    for (const [event, command] of [["session-start", ""], ["pre-tool", "git commit -m x"], ["post-tool", "ls"], ["post-tool", "ls"], ["stop", ""]]) {
      const res = await runHook(event, JSON.stringify({ cwd: p.dir, session_id: "abcd1234", tool_name: "Bash", tool_input: { command } }));
      expect([event, res.stdout, res.code]).toEqual([event, "{}", 0]);
      expect(res.stderr).toContain("too old");
    }
    let out = "";
    expect(await main(["statusline"], { stdin: async () => JSON.stringify({ cwd: p.dir }), stdout: (s) => (out += s), stderr: () => undefined })).toBe(0);
    expect(out).toBe("");
    expect(() => statusLine(JSON.stringify({ cwd: p.dir }))).toThrow(FlowError);
  });
});
