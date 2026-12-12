import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createFlowMcpServer, TOOL_NAMES } from "../src/mcp/server.js";
import { mcpStep } from "../src/mcp/steps.js";
import { primeContext } from "../src/core/context.js";
import { defaultConfig } from "../src/core/config.js";
import { FlowStore } from "../src/core/store.js";
import { flowPaths } from "../src/core/paths.js";
import { initWorkspace } from "../src/core/workspace.js";
import { tempDir } from "./helpers.js";

async function connect(actor: string | null = "claude:mcp-test") {
  const store = FlowStore.open(":memory:", { config: defaultConfig() });
  const ws = { paths: flowPaths(tempDir()), config: store.config, store, close: () => store.close() };
  const { server } = createFlowMcpServer({ workspace: ws, actor: actor ?? undefined });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: !!res.isError, data: JSON.parse(res.content[0].text) };
  };
  return { client, call, store };
}

describe("mcp actor identity", () => {
  const noSession = () => {
    for (const name of ["AGENT_FLOW_ACTOR", "CLAUDE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_SESSION_ID"]) vi.stubEnv(name, "");
  };
  afterEach(() => vi.unstubAllEnvs());

  it("never defaults to a human: an MCP client is an agent", async () => {
    noSession();
    const { call } = await connect(null);
    expect((await call("flow_create", { title: "default actor" })).data.created_by).toBe("agent:mcp");
  });

  it("still uses a harness session id when one is set", async () => {
    noSession();
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "abcdef123456789");
    const { call } = await connect(null);
    expect((await call("flow_create", { title: "session actor" })).data.created_by).toBe("claude:abcdef123456");
  });

  it("lets an explicit --actor or AGENT_FLOW_ACTOR decide, including a human", async () => {
    noSession();
    expect((await (await connect("gemini:mcp")).call("flow_create", { title: "flag" })).data.created_by).toBe("gemini:mcp");
    vi.stubEnv("AGENT_FLOW_ACTOR", "human:me");
    expect((await (await connect(null)).call("flow_create", { title: "env" })).data.created_by).toBe("human:me");
  });

  it.each(["human:me", "system:import"])("rejects %s as a tool argument from an agent session", async (actor) => {
    const { call, store } = await connect("gemini:mcp");
    const res = await call("flow_create", { title: "escalate", actor });
    expect(res.isError).toBe(true);
    expect(res.data.error.code).toBe("UNAUTHORIZED");
    expect(store.list({})).toHaveLength(0);
  });

  it("allows naming another agent, and lets a human session name anyone", async () => {
    expect((await (await connect("gemini:mcp")).call("flow_create", { title: "peer", actor: "claude:other" })).data.created_by).toBe("claude:other");
    expect((await (await connect("human:me")).call("flow_create", { title: "human", actor: "system:import" })).data.created_by).toBe("system:import");
  });
});

describe("mcp server", () => {
  it("lists every tool with annotations and the overview resource", async () => {
    const { client } = await connect();
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    const ready = tools.tools.find((t) => t.name === "flow_ready")!;
    expect(ready.annotations?.readOnlyHint).toBe(true);
    expect(tools.tools.find((t) => t.name === "flow_cancel")!.annotations?.destructiveHint).toBe(true);
    expect(tools.tools.find((t) => t.name === "flow_review_jev")!.annotations?.openWorldHint).toBe(true);
    const res = await client.readResource({ uri: "flow://workflow/overview" });
    const overview = (res.contents[0] as { text: string }).text;
    expect(overview).toContain("Five-step loop");
    expect(overview).toContain("When the user asks for work, file it first");
    expect(overview).not.toContain("do not invent work");
  });

  it("flow_review_jev explains how to configure Jev, and dry-runs without starting it", async () => {
    const { call, store } = await connect();
    const t = (await call("flow_create", { title: "Judge", acceptance: ["ok"] })).data;
    const unset = await call("flow_review_jev", { id: t.id, dry_run: true });
    expect(unset.isError).toBe(true);
    expect(unset.data.error.code).toBe("INVALID_ARGUMENT");
    const checkout = tempDir("af-jev-mcp-");
    mkdirSync(path.join(checkout, "scripts"), { recursive: true });
    writeFileSync(path.join(checkout, "scripts", "run_jev_mcp.py"), "");
    store.config.jev.path = checkout;
    const dry = await call("flow_review_jev", { id: t.id, dry_run: true });
    expect(dry.isError).toBe(false);
    expect(dry.data.dry_run.tool).toBe("jev_system_one");
    expect(Object.keys(dry.data.dry_run.arguments.questions)).toContain("ac_1");
  });

  it("drives the lifecycle end to end", async () => {
    const { call } = await connect();
    const t = (await call("flow_create", { title: "Add pagination", ready: true, acceptance: ["20 per page"] })).data;
    expect((await call("flow_ready")).data.map((x: { id: string }) => x.id)).toEqual([t.id]);
    const claimed = (await call("flow_claim", { next: true })).data;
    expect(claimed.owner).toBe("claude:mcp-test");
    const second = await call("flow_claim", { id: t.id, actor: "claude:other" });
    expect(second.isError).toBe(true);
    expect(second.data.error.code).toBe("CLAIM_CONFLICT");
    expect((await call("flow_transition", { id: t.id, action: "start" })).data.status).toBe("in_progress");
    const gate = await call("flow_transition", { id: t.id, action: "submit" });
    expect(gate.data.error.code).toBe("GATE_FAILED");
    await call("flow_comment", { id: t.id, kind: "handoff", body: "done; see tests" });
    expect((await call("flow_transition", { id: t.id, action: "submit" })).data.status).toBe("review");
    await call("flow_ac", { id: t.id, op: "verify", ac_id: "AC-1", verdict: "Verified", evidence: "vitest ok", actor: "claude:reviewer" });
    expect((await call("flow_transition", { id: t.id, action: "approve", actor: "claude:reviewer" })).data.status).toBe("done");
    const events = (await call("flow_events", { ticket_id: t.id })).data;
    expect(events.length).toBeGreaterThan(5);
  });

  it("requires confirmation for destructive tools", async () => {
    const { call } = await connect();
    const t = (await call("flow_create", { title: "Throwaway" })).data;
    const denied = await call("flow_cancel", { id: t.id });
    expect(denied.data.error.code).toBe("CONFIRMATION_REQUIRED");
    expect((await call("flow_cancel", { id: t.id, confirmed: true })).data.status).toBe("cancelled");
  });

  it("validates input with zod", async () => {
    const { client } = await connect();
    const res = (await client.callTool({ name: "flow_create", arguments: { title: "x" } })) as { isError?: boolean };
    expect(res.isError).toBe(true);
  });

  it("serves over stdio through the real binary", async () => {
    const dir = tempDir("af-mcp-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    initWorkspace(dir);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "bin", "agent-flow.js"), "mcp", "-C", dir, "--actor", "claude:stdio"],
      // The SDK passes only a whitelisted env to the child, so hand it the test registry or it registers in ~/.agent-flow.
      env: { ...getDefaultEnvironment(), AGENT_FLOW_REGISTRY: process.env.AGENT_FLOW_REGISTRY as string },
    });
    const client = new Client({ name: "stdio-test", version: "1" });
    await client.connect(transport);
    const created = (await client.callTool({ name: "flow_create", arguments: { title: "Over stdio", ready: true } })) as { content: Array<{ text: string }> };
    const id = JSON.parse(created.content[0].text).id;
    const claim = (await client.callTool({ name: "flow_claim", arguments: { next: true } })) as { content: Array<{ text: string }> };
    expect(JSON.parse(claim.content[0].text)).toMatchObject({ id, owner: "claude:stdio", status: "claimed" });
    await client.close();
  }, 30000);
});

describe("mcp next steps name flow_* calls, not CLI commands", () => {
  it.each([
    ["agent-flow submit af-1  # or: agent-flow release af-1", 'flow_transition {"id":"af-1","action":"submit"}  # or: flow_release {"id":"af-1"}'],
    ['agent-flow note af-1 --handoff "..."', 'flow_comment {"id":"af-1","kind":"handoff","body":"..."}'],
    [
      'agent-flow ac verify af-1 AC-2 --verdict Verified --evidence "<what you ran or read>" --actor claude:r',
      'flow_ac {"id":"af-1","op":"verify","ac_id":"AC-2","verdict":"Verified","evidence":"<what you ran or read>","actor":"claude:r"}',
    ],
    ['agent-flow ac verify af-1 AC-1 --verdict Verified --evidence "..."', 'flow_ac {"id":"af-1","op":"verify","ac_id":"AC-1","verdict":"Verified","evidence":"..."}'],
    ["agent-flow review af-1 --brief  (hands a fresh reviewer identity)", 'flow_review_brief {"id":"af-1"}  (hands a fresh reviewer identity)'],
    ["agent-flow show af-1", 'flow_get {"id":"af-1"}'],
    ["agent-flow promote <id>", 'flow_transition {"id":"<id>","action":"promote"}'],
    ["agent-flow list --status backlog", 'flow_list {"status":["backlog"]}'],
    ["agent-flow list", "flow_list {}"],
    ["agent-flow claim --next", 'flow_claim {"next":true}'],
  ])("%s", (cli, mcp) => {
    expect(mcpStep(cli)).toBe(mcp);
  });

  it("leaves steps with no MCP equivalent alone", () => {
    for (const s of [
      "or a multi-harness vote: agent-flow review af-1 --swarm",
      "fix the failures, then submit again",
      "agent-flow config set claims.home <host>",
      "agent-flow list --mine",
      "agent-flow ready --label agent-ok",
      "agent-flow claim --next --label agent-ok",
      "agent-flow list --status claimed,in_progress",
    ]) {
      expect(mcpStep(s)).toBe(s);
    }
  });

  it("a gate error over MCP names the flow_* call, while the store keeps the CLI step", async () => {
    const { call, store } = await connect();
    const t = (await call("flow_create", { title: "Needs a handoff", ready: true, acceptance: ["ok"] })).data;
    await call("flow_claim", { id: t.id });
    const gate = await call("flow_transition", { id: t.id, action: "submit" });
    expect(gate.data.error.code).toBe("GATE_FAILED");
    expect(gate.data.error.next_steps).toEqual([`flow_comment {"id":"${t.id}","kind":"handoff","body":"..."}`]);
    expect(gate.data.error.next_steps.join(" ")).not.toContain("agent-flow ");
    // The CLI surface reads the same FlowError, unchanged.
    expect(() => store.transition(t.id, "submit", "claude:mcp-test")).toThrow(expect.objectContaining({ nextSteps: [`agent-flow note ${t.id} --handoff "..."`] }));
  });

  it("the session context names the flow_* tools first, with the CLI as the fallback", () => {
    const store = FlowStore.open(":memory:", { config: defaultConfig() });
    const text = primeContext(store, {}).text;
    expect(text).toContain("`flow_claim {next: true}` (`agent-flow claim --next`)");
    expect(text).toContain("`flow_transition {action: \"submit\"}` (`agent-flow submit <id>`)");
    expect(text).toContain("`flow_create {title, acceptance, ready: true}`");
    expect(text.indexOf("flow_comment")).toBeLessThan(text.indexOf("agent-flow note"));
    store.close();
  });
});
