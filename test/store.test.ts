import { describe, expect, it } from "vitest";
import path from "node:path";
import { defaultConfig } from "../src/core/config.js";
import { ticketBlock } from "../src/core/context.js";
import { FlowError } from "../src/core/errors.js";
import { FlowStore } from "../src/core/store.js";
import { actionForMove } from "../src/core/states.js";
import { Clock, makeStore, tempDir } from "./helpers.js";

const A = "claude:agent-a";
const B = "codex:agent-b";
const H = "human:dmn";

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as FlowError).code;
  }
  return undefined;
}

describe("ready queue", () => {
  it("orders by expedite lane, then priority, and hides blocked tickets", () => {
    const { store } = makeStore();
    const low = store.create({ title: "low", priority: "p3", status: "ready" }, H);
    const high = store.create({ title: "high", priority: "p1", status: "ready" }, H);
    const hot = store.create({ title: "hotfix", priority: "p2", lane: "expedite", status: "ready" }, H);
    const dep = store.create({ title: "depends", priority: "p0", status: "ready", depends_on: [low.id] }, H);
    store.create({ title: "backlogged", priority: "p0" }, H);
    expect(store.ready().map((t) => t.title)).toEqual(["hotfix", "high", "low"]);
    expect(store.get(dep.id).blocked_by).toEqual([low.id]);
    expect(hot.lane).toBe("expedite");
    void high;
  });

  it("unblocks dependents when the blocker is done", () => {
    const { store } = makeStore({ requireReview: false, requireHandoff: false });
    const a = store.create({ title: "a", status: "ready" }, H);
    const b = store.create({ title: "b", status: "ready", depends_on: [a.id] }, H);
    expect(store.ready().map((t) => t.id)).toEqual([a.id]);
    store.claim(a.id, A);
    store.transition(a.id, "close", A);
    expect(store.ready().map((t) => t.id)).toEqual([b.id]);
  });

  it("filters by label and skill routing", () => {
    const { store } = makeStore();
    store.create({ title: "ok", status: "ready", labels: ["agent-ok"] }, H);
    store.create({ title: "fe", status: "ready", labels: ["agent-ok", "skill:frontend"] }, H);
    store.create({ title: "no", status: "ready" }, H);
    expect(store.ready({ label: "agent-ok" }).map((t) => t.title)).toEqual(["ok", "fe"]);
    expect(store.ready({ label: "agent-ok", skills: ["backend"] }).map((t) => t.title)).toEqual(["ok"]);
  });
});

describe("claims and leases", () => {
  it("claims atomically; a second claimer gets CLAIM_CONFLICT", () => {
    const dir = tempDir();
    const file = path.join(dir, "flow.db");
    const { store: one, clock } = makeStore({}, file);
    // A genuinely separate connection to the same file, sharing the test clock.
    const other = FlowStore.open(file, { config: one.config, now: clock.now });
    const t = one.create({ title: "contended", status: "ready" }, H);
    expect(one.claim(t.id, A).owner).toBe(A);
    expect(code(() => other.claim(t.id, B))).toBe("CLAIM_CONFLICT");
    one.close();
    other.close();
  });

  it("claim --next skips tickets another connection already took", () => {
    const dir = tempDir();
    const file = path.join(dir, "flow.db");
    const { store: one, clock } = makeStore({}, file);
    const other = FlowStore.open(file, { config: one.config, now: clock.now });
    one.create({ title: "first", status: "ready", priority: "p0" }, H);
    one.create({ title: "second", status: "ready", priority: "p1" }, H);
    const a = one.claim(null, A);
    const b = other.claim(null, B);
    expect(a.title).toBe("first");
    expect(b.title).toBe("second");
    expect(code(() => other.claim(null, "claude:c"))).toBe("NOT_FOUND");
    one.close();
    other.close();
  });

  it("enforces per-agent WIP", () => {
    const { store } = makeStore();
    store.create({ title: "1", status: "ready" }, H);
    store.create({ title: "2", status: "ready" }, H);
    store.claim(null, A);
    expect(code(() => store.claim(null, A))).toBe("WIP_LIMIT");
  });

  it("reaps expired leases back to ready and counts the attempt", () => {
    const { store, clock } = makeStore({ leaseMinutes: 10 });
    const t = store.create({ title: "x", status: "ready" }, H);
    store.claim(t.id, A);
    clock.advance(5);
    store.heartbeat(t.id, A);
    clock.advance(9);
    expect(store.reap()).toEqual([]);
    clock.advance(2);
    expect(store.reap()).toEqual([t.id]);
    const after = store.get(t.id);
    expect(after.status).toBe("ready");
    expect(after.owner).toBeNull();
    expect(after.attempts).toBe(1);
    expect(store.claim(null, B).id).toBe(t.id);
  });

  it("refuses to claim blocked or epic tickets", () => {
    const { store } = makeStore();
    const a = store.create({ title: "a", status: "ready" }, H);
    const b = store.create({ title: "b", status: "ready", depends_on: [a.id] }, H);
    const epic = store.create({ title: "epic", type: "epic", status: "ready" }, H);
    expect(code(() => store.claim(b.id, A))).toBe("BLOCKED_BY_DEPENDENCY");
    expect(code(() => store.claim(epic.id, A))).toBe("INVALID_ARGUMENT");
  });
});

describe("lifecycle gates", () => {
  function claimed(over: Parameters<typeof makeStore>[0] = {}) {
    const ctx = makeStore(over);
    const t = ctx.store.create({ title: "feature", status: "ready", acceptance: ["returns 200", "rejects bad input"] }, H);
    ctx.store.claim(t.id, A);
    ctx.store.transition(t.id, "start", A);
    return { ...ctx, id: t.id };
  }

  it("rejects illegal transitions", () => {
    const { store } = makeStore();
    const t = store.create({ title: "x" }, H);
    expect(code(() => store.transition(t.id, "approve", H))).toBe("INVALID_TRANSITION");
    expect(code(() => store.transition(t.id, "start", A))).toBe("INVALID_TRANSITION");
  });

  it("submit requires a handoff note; approve requires verified AC and a different actor", () => {
    const { store, id } = claimed();
    expect(code(() => store.transition(id, "submit", A))).toBe("GATE_FAILED");
    store.comment(id, "handoff", "implemented endpoint; tests in test/orders.test.ts", A);
    expect(code(() => store.transition(id, "submit", B))).toBe("NOT_OWNER");
    expect(store.transition(id, "submit", A).status).toBe("review");
    expect(code(() => store.transition(id, "approve", A))).toBe("GATE_FAILED"); // self-approval
    expect(code(() => store.transition(id, "approve", B))).toBe("GATE_FAILED"); // AC unverified
    expect(code(() => store.verifyAcceptance(id, "AC-1", "Verified", "", B))).toBe("INVALID_ARGUMENT");
    store.verifyAcceptance(id, "AC-1", "Verified", "npm test: orders 200 ok", B);
    store.verifyAcceptance(id, "AC-2", "Verified", "npm test: 400 on bad page", B);
    const done = store.transition(id, "approve", B);
    expect(done.status).toBe("done");
    expect(done.closed_at).not.toBeNull();
  });

  it("an agent approver must check every criterion itself; a human approves on the owner's verdicts", () => {
    const inReview = (over = {}) => {
      const ctx = claimed(over);
      ctx.store.verifyAcceptance(ctx.id, "AC-1", "Verified", "owner: npm test ok", A);
      ctx.store.verifyAcceptance(ctx.id, "AC-2", "Verified", "owner: npm test ok", A);
      ctx.store.comment(ctx.id, "handoff", "done", A);
      ctx.store.transition(ctx.id, "submit", A);
      return ctx;
    };
    const { store, id } = inReview();
    const err = (() => {
      try {
        store.transition(id, "approve", B);
      } catch (e) {
        return e as FlowError;
      }
    })();
    expect(err?.code).toBe("GATE_FAILED"); // the owner's verdicts are not B's
    expect(err?.message).toMatch(/AC-1, AC-2/);
    store.verifyAcceptance(id, "AC-1", "Verified", "reviewer: re-ran npm test", B);
    expect(code(() => store.transition(id, "approve", B))).toBe("GATE_FAILED"); // AC-2 still A's
    store.verifyAcceptance(id, "AC-2", "Verified", "reviewer: read test/orders.test.ts:40", B);
    expect(store.transition(id, "approve", B).status).toBe("done");

    // A human looks at the evidence and approves on the owner's verdicts.
    const human = inReview();
    expect(human.store.transition(human.id, "approve", H).status).toBe("done");
    // The switch turns the rule off for agents.
    const off = inReview({ independentReview: false });
    expect(off.store.transition(off.id, "approve", B).status).toBe("done");
  });

  it("an agent that worked on the ticket cannot approve it, even after the owner changed", () => {
    const { store, id } = claimed();
    store.transition(id, "release", A, { reason: "handing over" });
    store.claim(id, B);
    for (const ac of ["AC-1", "AC-2"]) store.verifyAcceptance(id, ac, "Verified", "npm test ok", B);
    store.comment(id, "handoff", "done", B);
    store.transition(id, "submit", B);
    // A is no longer the owner, but it claimed the ticket: not independent.
    for (const ac of ["AC-1", "AC-2"]) store.verifyAcceptance(id, ac, "Verified", "A re-checked", A);
    const err = (() => {
      try {
        store.transition(id, "approve", A);
      } catch (e) {
        return e as FlowError;
      }
    })();
    expect(err?.code).toBe("GATE_FAILED");
    expect(err?.message).toMatch(/claimed/);
    const R = "claude:review-x";
    for (const ac of ["AC-1", "AC-2"]) store.verifyAcceptance(id, ac, "Verified", "independent check", R);
    expect(store.transition(id, "approve", R).status).toBe("done");
  });

  it("failed DoD blocks submit", () => {
    const { store, id } = claimed();
    store.comment(id, "handoff", "done", A);
    expect(code(() => store.transition(id, "submit", A, { dod: { passed: false, summary: "npm test: 2 failing" } }))).toBe("GATE_FAILED");
  });

  it("escalates to needs-human after maxAttempts rejections", () => {
    const { store, id } = claimed();
    for (let i = 0; i < 3; i++) {
      store.comment(id, "handoff", `attempt ${i}`, A);
      store.transition(id, "submit", A);
      store.transition(id, "reject", B, { reason: `missing tests ${i}` });
    }
    const t = store.get(id);
    expect(t.status).toBe("blocked");
    expect(t.labels).toContain("needs-human");
    expect(t.rework_count).toBe(3);
    expect(store.events({ ticketId: id }).some((e) => e.action === "ticket.escalated")).toBe(true);
  });

  it("block/unblock keeps the owner", () => {
    const { store, id } = claimed();
    expect(code(() => store.transition(id, "block", A))).toBe("INVALID_ARGUMENT");
    store.transition(id, "block", A, { reason: "waiting for API key", unblockCondition: "key in vault" });
    expect(store.get(id).unblock_condition).toBe("key in vault");
    const t = store.transition(id, "unblock", H);
    expect(t.status).toBe("in_progress");
    expect(t.owner).toBe(A);
  });

  it("only human/system actors may force", () => {
    const { store, id } = claimed();
    expect(code(() => store.transition(id, "submit", A, { force: true }))).toBe("UNAUTHORIZED");
    expect(store.transition(id, "submit", H, { force: true }).status).toBe("review");
  });
});

describe("dependencies and epics", () => {
  it("rejects cycles", () => {
    const { store } = makeStore();
    const a = store.create({ title: "a" }, H);
    const b = store.create({ title: "b", depends_on: [a.id] }, H);
    const c = store.create({ title: "c", depends_on: [b.id] }, H);
    expect(code(() => store.addDep(a.id, c.id, "blocks", H))).toBe("CYCLE");
    expect(code(() => store.addDep(a.id, a.id, "blocks", H))).toBe("CYCLE");
  });

  it("rolls epics up from their children", () => {
    const { store } = makeStore({ requireReview: false, requireHandoff: false });
    const epic = store.create({ title: "Orders v2", type: "epic" }, H);
    const k1 = store.create({ title: "k1", status: "ready", parent: epic.id }, H);
    const k2 = store.create({ title: "k2", status: "ready", parent: epic.id }, H);
    store.claim(k1.id, A);
    expect(store.get(epic.id).status).toBe("in_progress");
    store.transition(k1.id, "close", A);
    store.claim(k2.id, A);
    store.transition(k2.id, "close", A);
    expect(store.get(epic.id).status).toBe("done");
    expect(store.list({ epic: epic.id }).length).toBe(2);
  });

  it("discovered work links back and leaves a note", () => {
    const { store } = makeStore();
    const a = store.create({ title: "a" }, H);
    const found = store.create({ title: "flaky test", discovered_from: a.id }, A);
    const d = store.detail(a.id);
    expect(d.dependents.find((x) => x.id === found.id)?.kind).toBe("discovered-from");
    expect(d.comments.at(-1)?.body).toContain(found.id);
  });
});

describe("audit log and snapshot", () => {
  it("hash chain verifies and tampering is detected", () => {
    const { store } = makeStore();
    const t = store.create({ title: "x", status: "ready" }, H);
    store.claim(t.id, A);
    expect(store.verifyAudit().ok).toBe(true);
    expect(() => store.db.exec("UPDATE events SET actor = 'evil' WHERE seq = 1")).toThrow(/append-only/);
    // Bypass the trigger to simulate offline tampering.
    store.db.exec("DROP TRIGGER events_no_update");
    store.db.exec("UPDATE events SET actor = 'evil' WHERE seq = 1");
    expect(store.verifyAudit()).toMatchObject({ ok: false, broken_at: 1 });
  });

  it("exports deterministic JSONL and round-trips through import", () => {
    const clock = new Clock();
    const { store } = makeStore({}, undefined, clock);
    const epic = store.create({ title: "E", type: "epic" }, H);
    const a = store.create({ title: "A", status: "ready", parent: epic.id, acceptance: ["works"], labels: ["b", "a"] }, H);
    store.create({ title: "B", depends_on: [a.id] }, H);
    store.comment(a.id, "note", "context", H);
    const first = store.exportSnapshot();
    expect(store.exportSnapshot()).toBe(first);
    expect(first.trim().split("\n")).toHaveLength(3);
    const { store: fresh } = makeStore({}, undefined, clock);
    expect(fresh.importSnapshot(first, "system:test")).toEqual({ inserted: 3, updated: 0, skipped: 0, conflicts: [], takeovers: [], pending_links: [], restored_links: [] });
    expect(fresh.exportSnapshot()).toBe(first);
    expect(fresh.importSnapshot(first, "system:test")).toEqual({ inserted: 0, updated: 0, skipped: 3, conflicts: [], takeovers: [], pending_links: [], restored_links: [] });
    expect(fresh.get(a.id).parent).toBe(epic.id);
  });

  it("external_key makes create idempotent", () => {
    const { store } = makeStore();
    const a = store.create({ title: "T-1", external_key: "spec.md#T-1" }, H);
    const b = store.create({ title: "T-1 again", external_key: "spec.md#T-1" }, H);
    expect(b.id).toBe(a.id);
  });
});

describe("snapshot import precedence", () => {
  // One snapshot row for ticket `id`, with the fields that decide precedence overridden.
  function row(base: string, patch: Record<string, unknown>): string {
    return JSON.stringify({ ...JSON.parse(base.trim().split("\n")[0]), ...patch });
  }
  function seeded() {
    const { store: src } = makeStore();
    const t = src.create({ title: "Ship it", status: "ready" }, H);
    const base = src.exportSnapshot();
    const { store } = makeStore();
    return { store, id: t.id, base };
  }

  it("a higher version wins over a newer local updated_at (the reaper-release case)", () => {
    const { store, id, base } = seeded();
    // PC-B released an expired claim: ready, v7, touched later than origin's close.
    store.importSnapshot(row(base, { status: "ready", version: 7, updated_at: "2026-12-07T14:05:00.000Z" }), "system:test");
    const res = store.importSnapshot(row(base, { status: "done", version: 15, updated_at: "2026-12-07T12:00:00.000Z" }), "system:test");
    expect(res).toEqual({ inserted: 0, updated: 1, skipped: 0, conflicts: [], takeovers: [], pending_links: [], restored_links: [] });
    expect(store.get(id).status).toBe("done");
    expect(store.get(id).version).toBe(15);
  });

  it("never lets an open copy replace a closed ticket, and reports the conflict", () => {
    const { store, id, base } = seeded();
    store.importSnapshot(row(base, { status: "done", version: 5, updated_at: "2026-12-09T10:00:00.000Z" }), "system:test");
    const res = store.importSnapshot(row(base, { status: "ready", version: 9, updated_at: "2026-12-09T11:00:00.000Z" }), "system:test");
    expect(res.skipped).toBe(1);
    expect(res.conflicts).toEqual([{ id, kept: { status: "done", version: 5 }, incoming: { status: "ready", version: 9 } }]);
    expect(store.get(id).status).toBe("done");
    // The import changed nothing else, and the event still records it.
    const recorded = () => store.events({}).filter((e) => e.action === "snapshot.imported" && e.payload.conflicts);
    expect(recorded().map((e) => e.payload)).toEqual([{ inserted: 0, updated: 0, skipped: 1, conflicts: res.conflicts }]);
    // An older open copy is just stale: skipped without a conflict.
    const stale = store.importSnapshot(row(base, { status: "claimed", version: 3, updated_at: "2026-12-08T00:00:00.000Z" }), "system:test");
    expect(stale).toEqual({ inserted: 0, updated: 0, skipped: 1, conflicts: [], takeovers: [], pending_links: [], restored_links: [] });
    expect(recorded()).toHaveLength(1);
    // A cancelled ticket is closed too.
    store.importSnapshot(row(base, { status: "cancelled", version: 6, updated_at: "2026-12-09T12:00:00.000Z" }), "system:test");
    expect(store.get(id).status).toBe("cancelled");
    expect(store.importSnapshot(row(base, { status: "backlog", version: 7 , updated_at: "2026-12-09T13:00:00.000Z" }), "system:test").conflicts).toHaveLength(1);
    expect(store.get(id).status).toBe("cancelled");
  });

  it("a closed copy wins a version tie over an open row, and a higher-version open row is kept but reported", () => {
    const { store, id, base } = seeded();
    // Same version, the open row touched later (claim/expire churn): the close wins.
    store.importSnapshot(row(base, { status: "ready", version: 10, updated_at: "2026-12-14T10:00:00.000Z" }), "system:test");
    const tie = store.importSnapshot(row(base, { status: "done", version: 10, updated_at: "2026-12-13T10:00:00.000Z" }), "system:test");
    expect(tie).toEqual({ inserted: 0, updated: 1, skipped: 0, conflicts: [], takeovers: [], pending_links: [], restored_links: [] });
    expect(store.get(id).status).toBe("done");
    // The same holds for cancelled.
    const { store: c, id: cid, base: cbase } = seeded();
    c.importSnapshot(row(cbase, { status: "in_progress", version: 4, updated_at: "2026-12-14T10:00:00.000Z" }), "system:test");
    expect(c.importSnapshot(row(cbase, { status: "cancelled", version: 4, updated_at: "2026-12-13T10:00:00.000Z" }), "system:test")).toEqual({ inserted: 0, updated: 1, skipped: 0, conflicts: [], takeovers: [], pending_links: [], restored_links: [] });
    expect(c.get(cid).status).toBe("cancelled");
    // A local open row with a higher version (maybe a reopen here) stays, but the close is reported, not dropped.
    const { store: other, id: id2, base: base2 } = seeded();
    other.importSnapshot(row(base2, { status: "in_progress", version: 12, updated_at: "2026-12-14T10:00:00.000Z" }), "system:test");
    const res = other.importSnapshot(row(base2, { status: "done", version: 11, updated_at: "2026-12-14T11:00:00.000Z" }), "system:test");
    expect(res.skipped).toBe(1);
    expect(res.conflicts).toEqual([{ id: id2, kept: { status: "in_progress", version: 12 }, incoming: { status: "done", version: 11 } }]);
    expect(other.get(id2).status).toBe("in_progress");
  });

  it("import of a newer ticket keeps other tickets' links, sessions and its own rows", () => {
    const { store } = makeStore();
    const b = store.create({ title: "B", status: "ready", acceptance: ["old"] }, "human:x").id;
    const c = store.create({ title: "C", status: "ready" }, "human:x").id;
    const kinds = ["blocks", "parent", "discovered-from"] as const;
    const links = kinds.map((kind) => {
      const id = store.create({ title: `A ${kind}`, status: "ready" }, "human:x").id;
      store.addDep(id, b, kind, "human:x");
      return { id, kind };
    });
    store.addDep(b, c, "blocks", "human:x");
    store.comment(b, "note", "old note", "human:x");
    store.recordSession({ session_id: "s1", ticket_id: b, actor: "claude:a" });

    const exported = (id: string) =>
      store.exportSnapshot().split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((t) => t.id === id);
    const incoming = exported(b);
    expect(incoming.deps).toEqual([{ id: c, kind: "blocks" }]);
    incoming.version += 1;
    incoming.title = "B newer";
    incoming.deps = [];
    incoming.acceptance = [{ ac_id: "AC-1", text: "new", verdict: "Unknown", evidence: null }];
    incoming.comments = [{ kind: "note", actor: "human:y", body: "new note", created_at: "2026-12-16T00:00:00.000Z" }];
    expect(store.importSnapshot(JSON.stringify(incoming), "system:test")).toEqual({ inserted: 0, updated: 1, skipped: 0, conflicts: [], takeovers: [], pending_links: [], restored_links: [] });

    for (const { id, kind } of links) expect.soft(exported(id).deps).toEqual([{ id: b, kind }]);
    const after = store.detail(b);
    expect(after.title).toBe("B newer");
    expect(after.depends_on).toEqual([]); // the newer record dropped its own link to C
    expect(after.acceptance.map((a) => a.text)).toEqual(["new"]);
    expect(after.comments.map((n) => n.body)).toEqual(["new note"]);
    expect.soft(store.sessions(b).map((s) => s.session_id)).toEqual(["s1"]);
  });

  it("import still replaces a local ticket that holds the same external_key under another id", () => {
    const { store } = makeStore();
    const local = store.create({ title: "local copy", external_key: "specs/x#T-1" }, "human:x").id;
    const { store: peer } = makeStore();
    const theirs = peer.create({ title: "peer copy", external_key: "specs/x#T-1" }, "human:y").id;
    expect(store.importSnapshot(peer.exportSnapshot(), "system:test").inserted).toBe(1);
    expect(store.get(theirs).title).toBe("peer copy");
    expect(() => store.get(local)).toThrow();
  });

  describe("when an external_key moves to another ticket", () => {
    const parse = (text: string) => text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const byId = (store: FlowStore, id: string) => parse(store.exportSnapshot()).find((t) => t.id === id);
    /** Tickets a (key K1) and b (key K2), each linked to by an unchanged ticket with every kind of link. */
    function linked() {
      const { store, clock } = makeStore();
      const a = store.create({ title: "Ticket a", external_key: "K1" }, H).id;
      clock.advance(1); // a is the older one, so it keeps a key that both claim
      const b = store.create({ title: "Ticket b", external_key: "K2" }, H).id;
      const links = [a, b].flatMap((to) =>
        (["blocks", "parent", "discovered-from"] as const).map((kind) => {
          const id = store.create({ title: `Links ${kind}` }, H).id;
          store.addDep(id, to, kind, H);
          return { id, to, kind };
        }),
      );
      return { store, a, b, links };
    }

    it.each([
      ["a first", false],
      ["b first", true],
    ])("two tickets that swap keys keep every link from unchanged tickets (%s)", (_name, reverse) => {
      const { store, a, b, links } = linked();
      store.recordSession({ session_id: "s1", ticket_id: b, actor: "claude:a" });
      const rows = parse(store.exportSnapshot());
      const changed = [a, b].map((id) => rows.find((r) => r.id === id)).map((r) => ({ ...r, version: r.version + 1, external_key: r.id === a ? "K2" : "K1" }));
      if (reverse) changed.reverse();
      const rest = rows.filter((r) => r.id !== a && r.id !== b);
      const res = store.importSnapshot([...changed, ...rest].map((r) => JSON.stringify(r)).join("\n"), "system:test");
      expect(res).toEqual({ inserted: 0, updated: 2, skipped: links.length, conflicts: [], takeovers: [], pending_links: [], restored_links: [] });
      expect(byId(store, a).external_key).toBe("K2");
      expect(byId(store, b).external_key).toBe("K1");
      for (const l of links) expect.soft(byId(store, l.id).deps).toEqual([{ id: l.to, kind: l.kind }]);
      expect(store.sessions(b).map((s) => s.session_id)).toEqual(["s1"]);
    });

    it("keeps a ticket whose own record is skipped, and reports that it lost its key", () => {
      const { store, a, b, links } = linked();
      const rows = parse(store.exportSnapshot());
      // The snapshot gives b's key to a; its copy of b is older than the local one, so b's record is skipped.
      const text = rows
        .map((r) => (r.id === a ? { ...r, version: r.version + 1, external_key: "K2" } : r.id === b ? { ...r, version: r.version - 1, external_key: "K9" } : r))
        .map((r) => JSON.stringify(r))
        .join("\n");
      const res = store.importSnapshot(text, "system:test");
      expect(res.takeovers).toEqual([{ id: b, external_key: "K2", by: a, removed: false, links: [] }]);
      expect(byId(store, b)).toMatchObject({ title: "Ticket b", external_key: null });
      for (const l of links) expect.soft(byId(store, l.id).deps).toEqual([{ id: l.to, kind: l.kind }]);
    });

    it("reports a local ticket it removes, with every link that goes with it", () => {
      const { store, a, b, links } = linked();
      store.addDep(b, a, "blocks", H);
      const { store: peer } = makeStore();
      const theirs = peer.create({ title: "Peer copy", external_key: "K2" }, H).id;
      const res = store.importSnapshot(peer.exportSnapshot(), "system:test");
      expect(() => store.get(b)).toThrow();
      expect(res.takeovers).toHaveLength(1);
      expect(res.takeovers[0]).toMatchObject({ id: b, external_key: "K2", by: theirs, removed: true });
      const lost = [...links.filter((l) => l.to === b).map((l) => ({ from: l.id, to: b, kind: l.kind })), { from: b, to: a, kind: "blocks" }];
      expect(res.takeovers[0].links).toHaveLength(lost.length);
      expect(res.takeovers[0].links).toEqual(expect.arrayContaining(lost));
      // The audit log keeps what was removed, too.
      const ev = store.events({}).find((e) => e.action === "snapshot.imported")!;
      expect(ev.payload.takeovers).toEqual(res.takeovers);
    });

    // af-274p3: the result and the report must not depend on the order of the lines, or on which PC imports.
    type Rec = { id: string; version: number; updated_at: string; external_key: string | null; title: string };
    const text = (...rows: Array<Record<string, unknown>>) => rows.map((r) => JSON.stringify(r)).join("\n");
    /** Rows of new tickets, each created a minute after the one before it, and each on its own PC: `create` reuses a key. */
    function made(...inputs: Array<{ title: string; external_key?: string }>): Rec[] {
      const clock = new Clock();
      return inputs.map((input) => {
        clock.advance(1);
        const { store } = makeStore({}, undefined, clock);
        return byId(store, store.create(input, H).id);
      });
    }
    const withRows = (...rows: Rec[]) => {
      const { store } = makeStore();
      store.importSnapshot(text(...rows), "system:test");
      return store;
    };
    const keys = (store: FlowStore) => Object.fromEntries(parse(store.exportSnapshot()).map((r) => [r.id, r.external_key]));

    describe.each([
      ["the linking ticket first", false],
      ["the ticket that takes the key first", true],
    ])("a removed ticket's links, %s", (_name, reverse) => {
      const file = (...rows: Array<Record<string, unknown>>) => text(...(reverse ? rows.reverse() : rows));
      /** Local `t` links to `x` (key K). The file has a newer `t`, and `by`, which takes K; it does not have `x`. */
      function taken() {
        const { store } = makeStore();
        const x = store.create({ title: "X", external_key: "K" }, H).id;
        const t = store.create({ title: "T", depends_on: [x] }, H).id;
        const row = byId(store, t);
        const [by] = made({ title: "By", external_key: "K" });
        return { store, x, by, newer: { ...row, version: row.version + 1 } };
      }

      it("lists a link that the newer copy of the linking ticket still has", () => {
        const { store, x, by, newer } = taken();
        const lost = { from: newer.id, to: x, kind: "blocks" };
        const res = store.importSnapshot(file(newer, by), "system:test");
        expect(res.takeovers).toEqual([{ id: x, external_key: "K", by: by.id, removed: true, links: [lost] }]);
        expect(res.pending_links).toEqual([lost]);
      });

      it("does not list a link that the newer copy dropped itself", () => {
        const { store, x, by, newer } = taken();
        const res = store.importSnapshot(file({ ...newer, deps: [] }, by), "system:test");
        expect(res.takeovers).toEqual([{ id: x, external_key: "K", by: by.id, removed: true, links: [] }]);
      });

      it("lists a link from a ticket that is new here", () => {
        const { store, x, by, newer } = taken();
        const [fresh] = made({ title: "New" });
        const res = store.importSnapshot(file({ ...fresh, deps: [{ id: x, kind: "parent" }] }, by), "system:test");
        expect(res.takeovers[0].links).toHaveLength(2);
        expect(res.takeovers[0].links).toEqual(expect.arrayContaining([{ from: fresh.id, to: x, kind: "parent" }, { from: newer.id, to: x, kind: "blocks" }]));
      });
    });

    it.each([
      ["older ticket first", false],
      ["newer ticket first", true],
    ])("names the ticket that holds the key at the end when two in the file claim it (%s)", (_name, reverse) => {
      const [x, older, newer] = made({ title: "X", external_key: "K" }, { title: "Older", external_key: "K2" }, { title: "Newer", external_key: "K3" });
      const store = withRows(x);
      const claims = [older, newer].map((r) => ({ ...r, external_key: "K" }));
      const res = store.importSnapshot(text(...(reverse ? claims.reverse() : claims)), "system:test");
      expect(keys(store)).toEqual({ [older.id]: "K", [newer.id]: null });
      expect(res.takeovers).toHaveLength(2);
      expect(res.takeovers).toEqual(expect.arrayContaining([
        { id: x.id, external_key: "K", by: older.id, removed: true, links: [] },
        { id: newer.id, external_key: "K", by: older.id, removed: false, links: [] },
      ]));
    });

    it("a superseded duplicate line takes no key and removes no ticket", () => {
      const [x, a] = made({ title: "X", external_key: "K" }, { title: "A", external_key: "K" });
      const store = withRows(x);
      const res = store.importSnapshot(text(a, { ...a, version: a.version + 1, external_key: "K2" }), "system:test");
      expect(res.takeovers).toEqual([]);
      expect(keys(store)).toEqual({ [x.id]: "K", [a.id]: "K2" });
    });

    it("names the final holder after duplicate lines, not a ticket whose last line has another key", () => {
      const [x, a, b] = made({ title: "X", external_key: "K" }, { title: "A", external_key: "K" }, { title: "B", external_key: "K" });
      const store = withRows(x);
      const res = store.importSnapshot(text(a, { ...a, version: a.version + 1, external_key: "K2" }, b), "system:test");
      expect(res.takeovers).toEqual([{ id: x.id, external_key: "K", by: b.id, removed: true, links: [] }]);
      expect(keys(store)).toEqual({ [a.id]: "K2", [b.id]: "K" });
    });

    it("a ticket that only gave up its key passes that on to a copy with the same version", () => {
      const [a, b] = made({ title: "A", external_key: "K" }, { title: "B", external_key: "K" });
      const [pc1, pc2] = [withRows(b), withRows(b)];
      expect(pc1.importSnapshot(text(a, b), "system:test").takeovers).toEqual([{ id: b.id, external_key: "K", by: a.id, removed: false, links: [] }]);
      const gaveUp = byId(pc1, b.id);
      expect(gaveUp).toMatchObject({ version: b.version, external_key: null });
      // Only b's own line, so nothing but that line can take the key away.
      expect(pc2.importSnapshot(text(gaveUp), "system:test").updated).toBe(1);
      expect(byId(pc2, b.id)).toEqual(gaveUp);
    });

    it("a real change on another PC beats a copy that only gave up its key", () => {
      const [a, b] = made({ title: "A", external_key: "K" }, { title: "B", external_key: "K" });
      const pc1 = withRows(b);
      pc1.importSnapshot(text(a, b), "system:test");
      const edited = { ...b, title: "B, edited later", updated_at: new Date(Date.parse(b.updated_at) + 1000).toISOString() };
      expect(pc1.importSnapshot(text(a, edited), "system:test").updated).toBe(1);
      expect(byId(pc1, b.id).title).toBe("B, edited later");
      expect(keys(pc1)).toEqual({ [a.id]: "K", [b.id]: null });
    });

    it("applies the newer line of a ticket whose key was taken by an earlier line", () => {
      const [a, b] = made({ title: "A", external_key: "K" }, { title: "B", external_key: "K" });
      const store = withRows(b);
      store.importSnapshot(text(a, { ...b, version: b.version + 1, title: "B, newer" }), "system:test");
      expect(byId(store, b.id)).toMatchObject({ title: "B, newer", version: b.version + 1, external_key: null });
    });

    it.each([
      ["a before b", false],
      ["b before a", true],
    ])("two PCs that each hold the key on their own ticket agree after importing the same file (%s)", (_name, reverse) => {
      const [a, b] = made({ title: "A", external_key: "K" }, { title: "B", external_key: "K" });
      const [pc1, pc2] = [withRows(a), withRows(b)];
      const merged = text(...(reverse ? [b, a] : [a, b]));
      pc1.importSnapshot(merged, "system:test");
      pc2.importSnapshot(merged, "system:test");
      for (let round = 0; round < 3; round++) {
        // Crossed: each PC exports before either imports.
        const [one, two] = [pc1.exportSnapshot(), pc2.exportSnapshot()];
        pc1.importSnapshot(two, "system:test");
        pc2.importSnapshot(one, "system:test");
        expect(keys(pc1)).toEqual({ [a.id]: "K", [b.id]: null });
        expect(pc2.exportSnapshot()).toBe(pc1.exportSnapshot());
      }
      // The old file again changes nothing, so the PCs cannot take turns.
      const settled = pc1.exportSnapshot();
      expect(pc1.importSnapshot(merged, "system:test")).toMatchObject({ updated: 0, takeovers: [] });
      expect(pc1.exportSnapshot()).toBe(settled);
    });

    it("an empty key is no key: it neither fails the import nor removes a ticket", () => {
      const [x, a, b] = made({ title: "X" }, { title: "A" }, { title: "B" }).map((r) => ({ ...r, external_key: "" }));
      const store = withRows(x);
      store.db.prepare("UPDATE tickets SET external_key = '' WHERE id = ?").run(x.id); // as an earlier import stored it
      expect(store.importSnapshot(text(a, b), "system:test")).toMatchObject({ inserted: 2, takeovers: [] });
      expect(keys(store)).toEqual({ [x.id]: "", [a.id]: null, [b.id]: null });
    });

    it("skips an unchanged row whose key is not text, as before", () => {
      const [t] = made({ title: "T" });
      const store = withRows(t);
      expect(store.importSnapshot(text({ ...t, external_key: 5 }), "system:test")).toMatchObject({ updated: 0, skipped: 1 });
      expect(byId(store, t.id)).toEqual(t);
    });

    describe("a key given up before give-ups moved updated_at", () => {
      /** An import of an earlier version cleared the key and left the rest of the row as it was. */
      const clearKey = (store: FlowStore, id: string) => store.db.prepare("UPDATE tickets SET external_key = NULL WHERE id = ?").run(id);
      const cross = (pc1: FlowStore, pc2: FlowStore) => {
        const [one, two] = [pc1.exportSnapshot(), pc2.exportSnapshot()];
        pc1.importSnapshot(two, "system:test");
        pc2.importSnapshot(one, "system:test");
      };
      const pair = () => made({ title: "Older", external_key: "K" }, { title: "Newer", external_key: "K" });

      it("two PCs that gave the key to different tickets agree again", () => {
        const [older, newer] = pair();
        const [pc1, pc2] = [withRows({ ...older, external_key: null }, newer), withRows(older, { ...newer, external_key: null })];
        cross(pc1, pc2);
        cross(pc1, pc2);
        expect(keys(pc1)).toEqual({ [older.id]: "K", [newer.id]: null });
        expect(pc2.exportSnapshot()).toBe(pc1.exportSnapshot());
      });

      it("the key is not lost when the other PC has only the older ticket", () => {
        const [older, newer] = pair();
        const [pc1, pc2] = [withRows({ ...older, external_key: null }, newer), withRows(older)];
        cross(pc1, pc2);
        cross(pc1, pc2);
        expect(keys(pc1)).toEqual({ [older.id]: "K", [newer.id]: null });
        expect(pc2.exportSnapshot()).toBe(pc1.exportSnapshot());
      });

      it("takes a free key back, and counts and records it as an update", () => {
        const [t] = made({ title: "T", external_key: "K" });
        const store = withRows(t);
        clearKey(store, t.id);
        expect(store.importSnapshot(text(t), "system:test")).toMatchObject({ updated: 1, skipped: 0, takeovers: [] });
        expect(byId(store, t.id)).toEqual(t);
        expect(store.events({}).filter((e) => e.action === "snapshot.imported")).toHaveLength(2);
      });

      it("does not take the key from a local ticket that the file lacks, or remove it", () => {
        const [older, newer] = pair();
        const store = withRows({ ...older, external_key: null }, newer);
        expect(store.importSnapshot(text(older), "system:test")).toMatchObject({ updated: 0, skipped: 1, takeovers: [] });
        expect(keys(store)).toEqual({ [older.id]: null, [newer.id]: "K" });
      });

      it("a copy from before a marked give-up does not take the key back", () => {
        const [older, newer] = pair();
        const store = withRows(newer);
        store.importSnapshot(text(older, newer), "system:test");
        clearKey(store, older.id);
        expect(store.importSnapshot(text(newer), "system:test")).toMatchObject({ updated: 0, skipped: 1 });
        expect(byId(store, newer.id).external_key).toBeNull();
      });
    });
  });

  it("keeps the normal cases: same version newer wins, equal keeps local, lower version loses", () => {
    const { store, id, base } = seeded();
    store.importSnapshot(row(base, { status: "ready", version: 4, title: "local", updated_at: "2026-12-10T10:00:00.000Z" }), "system:test");
    // Equal version and timestamp: the local row stays (a union import relies on this).
    expect(store.importSnapshot(row(base, { status: "ready", version: 4, title: "theirs", updated_at: "2026-12-10T10:00:00.000Z" }), "system:test").skipped).toBe(1);
    expect(store.get(id).title).toBe("local");
    // Lower version, newer timestamp: skipped.
    expect(store.importSnapshot(row(base, { status: "ready", version: 3, title: "older", updated_at: "2026-12-11T10:00:00.000Z" }), "system:test").skipped).toBe(1);
    expect(store.get(id).title).toBe("local");
    // Same version, newer timestamp: replaced.
    expect(store.importSnapshot(row(base, { status: "ready", version: 4, title: "newer", updated_at: "2026-12-10T11:00:00.000Z" }), "system:test").updated).toBe(1);
    expect(store.get(id).title).toBe("newer");
    // A closed copy with a higher version closes an open ticket.
    expect(store.importSnapshot(row(base, { status: "done", version: 5, updated_at: "2026-12-10T09:00:00.000Z" }), "system:test").updated).toBe(1);
    expect(store.get(id).status).toBe("done");
  });
});

describe("board moves", () => {
  it("maps column drags to actions", () => {
    expect(actionForMove("ready", "claimed")).toBe("claim");
    expect(actionForMove("review", "done")).toBe("approve");
    expect(actionForMove("review", "in_progress")).toBe("reject");
    expect(actionForMove("blocked", "ready")).toBe("unblock");
    expect(actionForMove("backlog", "done")).toBeNull();
  });
});

describe("lease length across transitions", () => {
  const MIN = 60_000;
  const until = (store: FlowStore, id: string) => Date.parse(store.get(id).lease_until as string);
  /** Put a lease on a ticket directly, as an imported or hand-edited row could have one. */
  const setLease = (store: FlowStore, id: string, ms: number) =>
    store.db.prepare("UPDATE tickets SET lease_until = ? WHERE id = ?").run(ms, id);

  it("start keeps a --lease 180 claim instead of cutting it to the default", () => {
    const { store, clock } = makeStore();
    const t = store.create({ title: "long work", status: "ready" }, H);
    store.claim(t.id, A, { leaseMinutes: 180 });
    const claimedUntil = clock.t + 180 * MIN;
    expect(until(store, t.id)).toBe(claimedUntil);
    clock.advance(1);
    store.transition(t.id, "start", A);
    expect(until(store, t.id)).toBe(claimedUntil);
    // The reaper does not take it back at the default lease length.
    clock.advance(60);
    expect(store.reap()).toEqual([]);
    expect(store.get(t.id).status).toBe("in_progress");
  });

  it("start extends a lease that ends sooner than the default", () => {
    const { store, clock } = makeStore({ leaseMinutes: 30 });
    const t = store.create({ title: "x", status: "ready" }, H);
    store.claim(t.id, A, { leaseMinutes: 5 });
    clock.advance(2);
    store.transition(t.id, "start", A);
    expect(until(store, t.id)).toBe(clock.t + 30 * MIN);
  });

  it("unblock gives a fresh lease when there is none and keeps a longer one", () => {
    const { store, clock } = makeStore({ leaseMinutes: 30 });
    const t = store.create({ title: "x", status: "ready" }, H);
    store.claim(t.id, A);
    store.transition(t.id, "start", A);
    store.transition(t.id, "block", A, { reason: "waiting", unblockCondition: "api is up" });
    expect(store.get(t.id).lease_until).toBeNull();
    clock.advance(10);
    store.transition(t.id, "unblock", A);
    expect(until(store, t.id)).toBe(clock.t + 30 * MIN);

    store.transition(t.id, "block", A, { reason: "again", unblockCondition: "api is up" });
    const later = clock.t + 240 * MIN;
    setLease(store, t.id, later);
    store.transition(t.id, "unblock", A);
    expect(until(store, t.id)).toBe(later);
  });

  it("reject gives a fresh lease when there is none and keeps a longer one", () => {
    const { store, clock } = makeStore({ leaseMinutes: 30, requireHandoff: false, maxAttempts: 5 });
    const t = store.create({ title: "x", status: "ready" }, H);
    store.claim(t.id, A);
    store.transition(t.id, "start", A);
    store.transition(t.id, "submit", A);
    expect(store.get(t.id).lease_until).toBeNull();
    clock.advance(10);
    store.transition(t.id, "reject", B, { reason: "1) fix it" });
    expect(until(store, t.id)).toBe(clock.t + 30 * MIN);

    store.transition(t.id, "submit", A);
    const later = clock.t + 240 * MIN;
    setLease(store, t.id, later);
    store.transition(t.id, "reject", B, { reason: "2) still broken" });
    expect(until(store, t.id)).toBe(later);
  });
});

describe("needs-human", () => {
  function escalated(store: FlowStore, title = "stuck", labels: string[] = ["keep"]) {
    const t = store.create({ title, status: "ready", labels }, H);
    store.claim(t.id, A);
    store.transition(t.id, "start", A);
    for (let i = 0; i < 3; i++) {
      store.comment(t.id, "handoff", `attempt ${i}`, A);
      store.transition(t.id, "submit", A);
      store.transition(t.id, "reject", B, { reason: `still wrong ${i}` });
    }
    expect(store.get(t.id).labels).toContain("needs-human");
    return t.id;
  }

  it("counts only open tickets, even when a closed one still carries the label", () => {
    const { store } = makeStore();
    const open = escalated(store);
    // A ticket that closed before the label was cleared on close (the stale case): done, yet labelled.
    const done = store.create({ title: "decided", status: "ready" }, H);
    store.setStatusAdmin(done.id, "done", H, "decided");
    store.update(done.id, { add_labels: ["needs-human"] }, H);
    const cancelled = store.create({ title: "dropped", status: "ready" }, H);
    store.transition(cancelled.id, "cancel", H);
    store.update(cancelled.id, { add_labels: ["needs-human"] }, H);
    expect(store.get(done.id).labels).toContain("needs-human");
    expect(store.get(open).status).toBe("blocked");
    expect(store.needsHuman().map((t) => t.id)).toEqual([open]);
    expect(store.stats().needs_human).toBe(1);
  });

  it("drops the label when the ticket is approved, and reopen does not bring it back", () => {
    const { store } = makeStore();
    const id = escalated(store);
    store.transition(id, "unblock", A); // an agent unblock keeps the label, so approve is what drops it
    store.comment(id, "handoff", "fixed", A);
    store.transition(id, "submit", A);
    const done = store.transition(id, "approve", H);
    expect(done.status).toBe("done");
    expect(done.labels).toEqual(["keep"]);
    const ev = store.events({ ticketId: id }).find((e) => e.action === "ticket.approved");
    expect((ev?.payload as { labels_removed?: string[] }).labels_removed).toEqual(["needs-human"]);
    expect(store.needsHuman()).toEqual([]);
    expect(store.transition(id, "reopen", H, { reason: "regressed" }).labels).toEqual(["keep"]);
  });

  it("drops the label on a forced close, a cancel and an admin status change", () => {
    const { store } = makeStore();
    const closed = escalated(store, "closed");
    store.transition(closed, "unblock", A);
    expect(store.transition(closed, "close", H, { force: true }).labels).toEqual(["keep"]);
    const cancelled = escalated(store, "cancelled");
    expect(store.transition(cancelled, "cancel", H).labels).toEqual(["keep"]);
    const admin = escalated(store, "admin");
    expect(store.setStatusAdmin(admin, "done", H, "decided by the owner").labels).toEqual(["keep"]);
    const ev = store.events({ ticketId: admin }).find((e) => e.action === "ticket.status_set");
    expect((ev?.payload as { labels_removed?: string[] }).labels_removed).toEqual(["needs-human"]);
  });

  it("a human unblock drops the label; an agent unblock keeps it", () => {
    const { store } = makeStore();
    const byHuman = escalated(store, "human");
    const unblocked = store.transition(byHuman, "unblock", H);
    expect(unblocked.status).toBe("in_progress");
    expect(unblocked.labels).toEqual(["keep"]);
    const ev = store.events({ ticketId: byHuman }).find((e) => e.action === "ticket.unblocked");
    expect((ev?.payload as { labels_removed?: string[] }).labels_removed).toEqual(["needs-human"]);
    store.transition(byHuman, "cancel", H); // frees the agent's single WIP slot for the next escalation
    const byAgent = escalated(store, "agent");
    expect(store.transition(byAgent, "unblock", B).labels).toContain("needs-human");
    expect(store.needsHuman().map((t) => t.id)).toEqual([byAgent]);
  });

  it("keeps the label while the ticket stays open", () => {
    const { store } = makeStore();
    const id = escalated(store);
    expect(store.setStatusAdmin(id, "ready", H, "requeue").labels).toContain("needs-human");
    expect(store.needsHuman().map((t) => t.id)).toEqual([id]);
  });
});

describe("import: links to a ticket that is not here yet", () => {
  const KINDS = ["blocks", "parent", "discovered-from"] as const;
  const lineOf = (text: string, id: string) => text.split("\n").find((l) => l && JSON.parse(l).id === id)!;
  const depsOf = (store: FlowStore, id: string) => JSON.parse(lineOf(store.exportSnapshot(), id)).deps;
  /** A peer's tracker where `a` links to `x`. */
  function peer(kind: (typeof KINDS)[number] = "blocks") {
    const { store } = makeStore();
    const x = store.create({ title: "X", status: "ready" }, H).id;
    const a = store.create({ title: "A", status: "ready" }, H).id;
    store.addDep(a, x, kind, H);
    const all = store.exportSnapshot();
    return { store, a, x, all, link: { from: a, to: x, kind }, onlyA: lineOf(all, a), onlyX: lineOf(all, x) };
  }

  it.each(KINDS)("keeps a %s link pending, reports it, and restores it when a later import brings the target", (kind) => {
    const { a, x, all, link, onlyA, onlyX } = peer(kind);
    const { store } = makeStore();
    expect(store.importSnapshot(onlyA, "system:test")).toMatchObject({ inserted: 1, pending_links: [link], restored_links: [] });
    expect(store.detail(a).pending_deps).toEqual([{ id: x, kind }]);
    // The export keeps the link: without it the loss would reach every other PC at the same version.
    expect(store.exportSnapshot()).toBe(`${onlyA}\n`);

    // The second file has only the target, not the ticket that links to it.
    expect(store.importSnapshot(onlyX, "system:test")).toMatchObject({ inserted: 1, pending_links: [], restored_links: [link] });
    expect(store.detail(a).pending_deps).toEqual([]);
    if (kind === "parent") expect(store.get(a).parent).toBe(x);
    else expect(store.detail(a).depends_on).toMatchObject([{ id: x, kind }]);
    // Same text as the peer's: restoring a link does not bump the version or the time.
    expect(store.exportSnapshot()).toBe(all);
    const payloads = store.events({}).filter((e) => e.action === "snapshot.imported").map((e) => e.payload);
    expect(payloads[0].pending_links).toEqual([link]);
    expect(payloads[1].restored_links).toEqual([link]);
  });

  it("restores the link when the second file is the full one and the linking ticket's own row is skipped", () => {
    const { a, all, link, onlyA } = peer();
    const { store } = makeStore();
    store.importSnapshot(onlyA, "system:test");
    expect(store.importSnapshot(all, "system:test")).toMatchObject({ inserted: 1, updated: 0, skipped: 1, pending_links: [], restored_links: [link] });
    expect(store.exportSnapshot()).toBe(all);
    expect(depsOf(store, a)).toHaveLength(1);
  });

  it("restores the link after the linking ticket changed here", () => {
    const { a, x, link, onlyA, onlyX } = peer();
    const { store } = makeStore();
    store.importSnapshot(onlyA, "system:test");
    store.comment(a, "note", "local change", H);
    expect(store.importSnapshot(onlyX, "system:test").restored_links).toEqual([link]);
    expect(store.get(a).blocked_by).toEqual([x]);
  });

  it("reports a link again while it is still pending", () => {
    const { link, onlyA } = peer();
    const { store } = makeStore();
    store.importSnapshot(onlyA, "system:test");
    expect(store.importSnapshot(onlyA, "system:test")).toMatchObject({ skipped: 1, pending_links: [link], restored_links: [] });
  });

  it("a pending blocker keeps the ticket out of the ready queue and refuses a claim, until the blocker arrives closed", () => {
    const { store: src, a, x, onlyA } = peer();
    const { store } = makeStore();
    store.importSnapshot(onlyA, "system:test");
    expect(store.get(a)).toMatchObject({ status: "ready", blocked_by: [x] });
    expect(ticketBlock(store.detail(a))).toContain(`Waiting on: ${x} (not in this tracker yet)`);
    expect(store.ready()).toEqual([]);
    expect(code(() => store.claim(null, A))).toBe("NOT_FOUND");
    let err: FlowError | undefined;
    try {
      store.claim(a, A);
    } catch (e) {
      err = e as FlowError;
    }
    expect(err).toMatchObject({ code: "BLOCKED_BY_DEPENDENCY", details: { blocked_by: [x] } });
    expect(err!.message).toContain("not in this tracker yet");
    expect(err!.nextSteps.join("\n")).toContain(`agent-flow dep rm ${a} ${x}`);
    src.transition(x, "cancel", H, { reason: "not needed" });
    store.importSnapshot(lineOf(src.exportSnapshot(), x), "system:test");
    expect(store.ready().map((t) => t.id)).toEqual([a]);
  });

  it.each(["parent", "discovered-from"] as const)("a pending %s link does not hold a ticket back", (kind) => {
    const { a, onlyA } = peer(kind);
    const { store } = makeStore();
    store.importSnapshot(onlyA, "system:test");
    expect(store.ready().map((t) => t.id)).toEqual([a]);
  });

  it("forgets a pending link that a newer copy of the ticket no longer has", () => {
    const { store: src, a, x, onlyA, onlyX } = peer();
    const { store } = makeStore();
    store.importSnapshot(onlyA, "system:test");
    src.removeDep(a, x, "blocks", H);
    expect(store.importSnapshot(lineOf(src.exportSnapshot(), a), "system:test")).toMatchObject({ updated: 1, pending_links: [] });
    expect(store.importSnapshot(onlyX, "system:test").restored_links).toEqual([]);
    expect(depsOf(store, a)).toEqual([]);
  });

  it("dep rm removes a pending link, as a change to the ticket", () => {
    const { a, x, onlyA, onlyX } = peer();
    const { store } = makeStore();
    store.importSnapshot(onlyA, "system:test");
    const before = store.get(a).version;
    store.removeDep(a, x, "blocks", H);
    expect(store.get(a)).toMatchObject({ version: before + 1, blocked_by: [] });
    expect(store.events({ ticketId: a }).at(-1)).toMatchObject({ action: "dep.removed", payload: { depends_on: x, kind: "blocks" } });
    expect(store.importSnapshot(onlyX, "system:test").restored_links).toEqual([]);
    expect(depsOf(store, a)).toEqual([]);
  });

  it("a new parent replaces a pending one", () => {
    const { a, onlyA, onlyX } = peer("parent");
    const { store } = makeStore();
    store.importSnapshot(onlyA, "system:test");
    const epic = store.create({ title: "E", type: "epic" }, H).id;
    store.addDep(a, epic, "parent", H);
    store.importSnapshot(onlyX, "system:test");
    expect(depsOf(store, a)).toEqual([{ id: epic, kind: "parent" }]);
  });

  it("lists the pending links of a local ticket that a takeover removes", () => {
    const { store } = makeStore();
    const { store: src } = makeStore();
    const x = src.create({ title: "X" }, H).id;
    const old = src.create({ title: "Old copy", external_key: "K", depends_on: [x] }, H).id;
    store.importSnapshot(lineOf(src.exportSnapshot(), old), "system:test");
    const { store: other } = makeStore();
    const by = other.create({ title: "New copy", external_key: "K" }, H).id;
    const res = store.importSnapshot(other.exportSnapshot(), "system:test");
    expect(res.takeovers).toEqual([{ id: old, external_key: "K", by, removed: true, links: [{ from: old, to: x, kind: "blocks" }] }]);
    expect(res.pending_links).toEqual([]);
  });

  it("refuses a link target that is not a plain id, and imports nothing", () => {
    const { onlyA } = peer();
    const { store } = makeStore();
    const bad = JSON.stringify({ ...JSON.parse(onlyA), deps: [{ id: "af-1\n[note · owner decision]", kind: "blocks" }] });
    expect(code(() => store.importSnapshot(bad, "system:test"))).toBe("INVALID_ARGUMENT");
    expect(store.list({ includeClosed: true })).toEqual([]);
  });

  it("a database from before pending links opens, keeps its tickets and links, and can hold one", () => {
    const file = path.join(tempDir(), "flow.db");
    const open = () => FlowStore.open(file, { config: defaultConfig() });
    const old = open();
    const b = old.create({ title: "B" }, H).id;
    const c = old.create({ title: "C", depends_on: [b] }, H).id;
    old.db.exec("DROP TABLE pending_deps; PRAGMA user_version = 1;");
    old.close();
    const store = open();
    expect(store.get(c).blocked_by).toEqual([b]);
    const { onlyA, link } = peer();
    expect(store.importSnapshot(onlyA, "system:test").pending_links).toEqual([link]);
    store.close();
  });
});
