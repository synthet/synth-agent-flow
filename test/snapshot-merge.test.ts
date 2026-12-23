import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defaultConfig } from "../src/core/config.js";
import { FlowStore } from "../src/core/store.js";
import { samePath } from "../src/core/paths.js";
import { initWorkspace, openWorkspace } from "../src/core/workspace.js";
import { Clock, tempDir } from "./helpers.js";

// af-q4c6f: writing tickets.jsonl merges with what is on disk, so rows this database has not imported survive.
const H = "human:x";
const S = "system:test";
type Row = Record<string, unknown> & { id: string; version: number; status: string; title: string };

const parse = (text: string): Row[] => text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
const lines = (rows: Row[]) => rows.map((r) => JSON.stringify(r) + "\n").join("");

/** A store on a real database file, exporting to a real snapshot file. */
function tracker() {
  const dir = tempDir();
  const db = path.join(dir, "flow.db");
  const file = path.join(dir, "tickets.jsonl");
  const clock = new Clock();
  const open = () => FlowStore.open(db, { config: defaultConfig(), snapshotPath: file, now: clock.now });
  const store = open();
  const rows = () => parse(readFileSync(file, "utf8"));
  return { dir, file, clock, store, open, rows, row: (id: string) => rows().find((r) => r.id === id) };
}

/** An initialized project. Its own git repository, so the tracker root is this folder and never one above it. */
function project() {
  const dir = tempDir();
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  const { paths } = initWorkspace(dir);
  expect(samePath(paths.root, dir)).toBe(true);
  return { dir, file: paths.snapshot };
}

/** One row as another PC would have exported it. */
function peerRow(patch: Partial<Row> = {}): Row {
  const t = tracker();
  t.store.create({ title: "from the other PC" }, H);
  return { ...t.rows()[0], ...patch };
}

describe("writing the snapshot merges with the file on disk", () => {
  let stderr: string[];
  beforeEach(() => {
    stderr = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (stderr.push(String(s)), true));
  });
  afterEach(() => vi.restoreAllMocks());

  describe("rows this database has not imported", () => {
    it("init, a snapshot changed on disk, then create: the unknown ticket stays", () => {
      const { dir, file } = project();
      const theirs = peerRow();
      writeFileSync(file, lines([theirs]));
      const ws = openWorkspace(dir);
      const mine = ws.store.create({ title: "local ticket" }, H);
      ws.close();
      const after = parse(readFileSync(file, "utf8"));
      expect(after.map((r) => r.id)).toEqual([theirs.id, mine.id].sort());
      expect(after.find((r) => r.id === theirs.id)).toEqual(theirs);
      expect(stderr.join("")).toContain(theirs.id);
      expect(stderr.join("")).toContain("agent-flow import");
    });

    it("any write keeps it: edit, claim, note and an import of another file", () => {
      const t = tracker();
      const mine = t.store.create({ title: "mine", status: "ready" }, H);
      const theirs = peerRow();
      writeFileSync(t.file, readFileSync(t.file, "utf8") + lines([theirs]));
      t.store.update(mine.id, { title: "mine, edited" }, H);
      t.store.claim(mine.id, "claude:a", {});
      t.store.comment(mine.id, "note", "a note", "claude:a");
      t.store.importSnapshot(lines([peerRow()]), S);
      expect(t.rows()).toHaveLength(3);
      expect(t.row(theirs.id)).toEqual(theirs);
      expect(t.row(mine.id)).toMatchObject({ title: "mine, edited", status: "claimed" });
    });

    it("an explicit export and a second init keep it", () => {
      const { dir, file } = project();
      const theirs = peerRow();
      writeFileSync(file, lines([theirs]));
      const ws = openWorkspace(dir);
      ws.store.writeSnapshot(file);
      ws.close();
      expect(parse(readFileSync(file, "utf8"))).toEqual([theirs]);
      initWorkspace(dir);
      expect(parse(readFileSync(file, "utf8"))).toEqual([theirs]);
    });

    it("a newer row of a known ticket is not reverted, and importing it brings the two in line", () => {
      const t = tracker();
      const known = t.store.create({ title: "shared" }, H);
      const newer = { ...t.rows()[0], version: 6, title: "edited on the other PC" };
      writeFileSync(t.file, lines([newer]));
      t.store.create({ title: "unrelated" }, H);
      expect(t.row(known.id)).toEqual(newer);
      expect(t.store.get(known.id).title).toBe("shared"); // writing the file imports nothing
      t.store.importSnapshot(readFileSync(t.file, "utf8"), S);
      expect(t.store.get(known.id).title).toBe("edited on the other PC");
      expect(readFileSync(t.file, "utf8")).toBe(t.store.exportSnapshot());
    });

    it("duplicate rows from a union merge collapse to the one import would pick", () => {
      const t = tracker();
      const theirs = peerRow();
      const best = { ...theirs, version: 4, title: "v4" };
      writeFileSync(t.file, lines([{ ...theirs, version: 2, title: "v2" }, best, { ...theirs, version: 3, title: "v3" }]));
      t.store.create({ title: "mine" }, H);
      expect(t.rows().filter((r) => r.id === theirs.id)).toEqual([best]);
    });

    it("keeps rows sorted by id and the file stable when nothing changes", () => {
      const t = tracker();
      t.store.create({ title: "mine" }, H);
      writeFileSync(t.file, lines([peerRow({ id: "zz-1" }), peerRow({ id: "Zz-1" }), peerRow({ id: "a-1" }), ...t.rows()]));
      t.store.writeSnapshot(t.file);
      const ids = t.rows().map((r) => r.id);
      expect(ids).toEqual([...ids].sort());
      const once = readFileSync(t.file, "utf8");
      t.store.writeSnapshot(t.file);
      expect(readFileSync(t.file, "utf8")).toBe(once);
      // The same notice is not repeated on every write of a long-running process.
      expect(stderr.join("").match(/agent-flow import/g)).toHaveLength(1);
    });
  });

  describe("older rows do not undo local work", () => {
    it("a local edit beats the row from before it", () => {
      const t = tracker();
      const id = t.store.create({ title: "before" }, H).id;
      const old = readFileSync(t.file, "utf8");
      t.clock.advance(1);
      t.store.update(id, { title: "after" }, H);
      writeFileSync(t.file, old);
      t.store.create({ title: "other" }, H);
      expect(t.row(id)?.title).toBe("after");
    });

    it("a cancelled ticket stays cancelled, also against an open row with a higher version, which is reported", () => {
      const t = tracker();
      const id = t.store.create({ title: "dropped" }, H).id;
      const open = t.rows()[0];
      t.store.transition(id, "cancel", H, { reason: "not needed" });
      const version = t.store.get(id).version;
      writeFileSync(t.file, lines([open]));
      t.store.create({ title: "a" }, H);
      expect(t.row(id)?.status).toBe("cancelled");
      expect(stderr.join("")).toBe("");
      writeFileSync(t.file, lines([{ ...open, version: version + 5 }]));
      t.store.create({ title: "b" }, H);
      expect(t.row(id)).toMatchObject({ status: "cancelled", version });
      expect(stderr.join("")).toContain(id);
      expect(stderr.join("")).toContain(`v${version + 5}`);
    });

    it("a close in the file wins a version tie; a lower-version close loses to a local reopen and is reported", () => {
      const t = tracker();
      const id = t.store.create({ title: "x" }, H).id;
      const row = t.rows()[0];
      writeFileSync(t.file, lines([{ ...row, status: "done", updated_at: "2026-01-01T00:00:00.000Z" }]));
      t.store.create({ title: "a" }, H);
      expect(t.row(id)?.status).toBe("done");
      t.store.update(id, { title: "x2" }, H);
      stderr.length = 0;
      writeFileSync(t.file, lines([{ ...row, status: "done" }]));
      t.store.create({ title: "b" }, H);
      expect(t.row(id)).toMatchObject({ status: "backlog", title: "x2" });
      expect(stderr.join("")).toContain(id);
    });

    it("a link removed here does not come back from the older row", () => {
      const t = tracker();
      const dep = t.store.create({ title: "dep" }, H).id;
      const id = t.store.create({ title: "x", depends_on: [dep] }, H).id;
      const old = readFileSync(t.file, "utf8");
      t.store.removeDep(id, dep, "blocks", H);
      writeFileSync(t.file, old);
      t.store.create({ title: "other" }, H);
      expect(t.row(id)?.deps).toEqual([]);
    });
  });

  describe("a ticket an import removed (its external_key went to another ticket)", () => {
    /** `old` is in the database and the file; importing `next` from elsewhere removes it. */
    function takenOver() {
      const t = tracker();
      const old = peerRow({ external_key: "tasks.md#T-1", version: 3 });
      const next = peerRow({ external_key: "tasks.md#T-1" });
      t.store.importSnapshot(lines([old]), S);
      expect(t.store.importSnapshot(lines([next]), S).takeovers).toMatchObject([{ id: old.id, removed: true }]);
      return { ...t, old, next };
    }

    it("is gone from the file right after that import", () => {
      const t = takenOver();
      expect(t.rows().map((r) => r.id)).toEqual([t.next.id]);
    });

    it("does not come back when an old file does, also from a new process", () => {
      const t = takenOver();
      writeFileSync(t.file, lines([t.old]));
      const again = t.open();
      again.create({ title: "other" }, H);
      expect(t.row(t.old.id)).toBeUndefined();
      expect(t.row(t.next.id)).toBeDefined();
    });

    it("is kept when the file has a newer row than the one removed", () => {
      const t = takenOver();
      const newer = { ...t.old, version: 4 };
      writeFileSync(t.file, lines([newer]));
      t.store.create({ title: "other" }, H);
      expect(t.row(t.old.id)).toEqual(newer);
    });

    it("reads removals an earlier version recorded, which have no version: only a row changed after the import is kept", () => {
      const t = tracker();
      const old = peerRow({ version: 3 });
      t.store.create({ title: "x" }, H);
      t.clock.advance(60);
      t.store.record("snapshot.imported", S, null, { inserted: 1, updated: 0, skipped: 0, takeovers: [{ id: old.id, external_key: "k", by: "af-new", removed: true, links: [] }] });
      writeFileSync(t.file, lines([old]));
      t.store.create({ title: "y" }, H);
      expect(t.row(old.id)).toBeUndefined();
      const later = { ...old, updated_at: new Date(t.clock.t + 60_000).toISOString() };
      writeFileSync(t.file, lines([later]));
      t.store.create({ title: "z" }, H);
      expect(t.row(old.id)).toEqual(later);
    });
  });

  describe("a file that cannot be read as tickets", () => {
    const row = () => JSON.stringify(peerRow());
    const cases: Array<[string, () => string, string]> = [
      ["conflict markers", () => `<<<<<<< HEAD\n${row()}\n=======\n${row()}\n>>>>>>> theirs\n`, "line 1"],
      ["a torn line", () => `${row()}\n{"id":"t-1","title":"cut o\n`, "line 2"],
      ["a line without a ticket id", () => `${row()}\n{"title":"x"}\n`, "line 2"],
      ["a line that is not an object", () => `null\n${row()}\n`, "line 1"],
      ["a new ticket with a status import refuses", () => lines([peerRow({ status: "paused" })]), "paused"],
      ["a new ticket without a usable version", () => lines([peerRow({ version: "x" as never })]), "version"],
    ];
    it.each(cases)("%s: the write succeeds, the file is left as it is, and the message says where", (_name, text, where) => {
      const t = tracker();
      const broken = text();
      writeFileSync(t.file, broken);
      const id = t.store.create({ title: "committed" }, H).id;
      expect(t.store.get(id).title).toBe("committed");
      expect(readFileSync(t.file, "utf8")).toBe(broken);
      expect(readdirSync(t.dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
      expect(stderr.join("")).toContain(where);
      expect(() => t.store.writeSnapshot(t.file)).toThrow(where);
      expect(readFileSync(t.file, "utf8")).toBe(broken);
    });

    it("the next transaction after the repair writes everything", () => {
      const t = tracker();
      const theirs = peerRow();
      writeFileSync(t.file, `<<<<<<< HEAD\n${lines([theirs])}`);
      const id = t.store.create({ title: "waiting" }, H).id;
      writeFileSync(t.file, lines([theirs]));
      t.store.tx(() => undefined);
      expect(t.rows().map((r) => r.id)).toEqual([id, theirs.id].sort());
    });

    it("a fresh clone whose first import fails keeps its file", () => {
      const { dir, file } = project();
      const flow = path.dirname(file);
      for (const f of readdirSync(flow).filter((n) => n.startsWith("flow.db"))) rmSync(path.join(flow, f));
      const torn = `${row()}\n{"id":"t-1"\n`;
      writeFileSync(file, torn);
      expect(() => openWorkspace(dir)).toThrow();
      const ws = openWorkspace(dir);
      ws.store.create({ title: "local" }, H);
      ws.close();
      expect(readFileSync(file, "utf8")).toBe(torn);
    });

    it("an old invalid row of a known ticket does not block the write: the database row replaces it", () => {
      const t = tracker();
      const id = t.store.create({ title: "x" }, H).id;
      writeFileSync(t.file, lines([{ ...t.rows()[0], version: 0, branch: "not a branch name" }]));
      t.store.update(id, { title: "y" }, H);
      expect(t.row(id)?.title).toBe("y");
    });

    it("a missing or empty file is written from the database", () => {
      const t = tracker();
      const id = t.store.create({ title: "x" }, H).id;
      rmSync(t.file);
      t.store.update(id, { title: "y" }, H);
      expect(t.rows()).toHaveLength(1);
      writeFileSync(t.file, "\n");
      t.store.update(id, { title: "z" }, H);
      expect(t.row(id)?.title).toBe("z");
      expect(existsSync(t.file)).toBe(true);
    });
  });

  // af-a59u7: a union merge leaves both versions of a ticket in the file, and a new clone builds its database from it.
  describe("the import that builds a missing database", () => {
    /** A clone without a database, whose file has a done and a newer open row of one ticket. */
    function clone(opts: { autoExport: boolean; conflict?: boolean }) {
      const { dir, file } = project();
      const flow = path.dirname(file);
      for (const f of readdirSync(flow).filter((n) => n.startsWith("flow.db"))) rmSync(path.join(flow, f));
      const cfg = path.join(flow, "config.json");
      writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf8")), autoExport: opts.autoExport }));
      const done = peerRow({ status: "done", version: 5, updated_at: "2026-12-09T10:00:00.000Z" });
      const open = { ...done, status: "ready", version: 9, updated_at: "2026-12-09T11:00:00.000Z" };
      writeFileSync(file, lines(opts.conflict === false ? [done] : [done, open]));
      stderr.length = 0;
      return { dir, id: done.id };
    }

    it.each([true, false])("names a conflict once on stderr and records it in the event (autoExport %s)", (autoExport) => {
      const { dir, id } = clone({ autoExport });
      const ws = openWorkspace(dir);
      expect(ws.store.get(id).status).toBe("done");
      const said = stderr.join("");
      expect(said).toContain(`${id} done v5 over ready v9`);
      expect(said.split(id)).toHaveLength(2);
      const imported = ws.store.events({}).filter((e) => e.action === "snapshot.imported");
      expect(imported).toHaveLength(1);
      expect(imported[0].payload.conflicts).toEqual([{ id, kept: { status: "done", version: 5 }, incoming: { status: "ready", version: 9 } }]);
      ws.close();
      stderr.length = 0;
      openWorkspace(dir).close();
      expect(stderr).toEqual([]);
    });

    it.each([true, false])("says nothing without a conflict (autoExport %s)", (autoExport) => {
      const { dir } = clone({ autoExport, conflict: false });
      const ws = openWorkspace(dir);
      expect(stderr).toEqual([]);
      expect(ws.store.events({}).find((e) => e.action === "snapshot.imported")!.payload).not.toHaveProperty("conflicts");
      ws.close();
    });

    it("still names it when the export after the import fails", () => {
      const { dir, id } = clone({ autoExport: true });
      vi.spyOn(FlowStore.prototype, "writeSnapshot").mockImplementation(() => {
        throw new Error("disk full");
      });
      openWorkspace(dir).close();
      expect(stderr.join("")).toContain("disk full");
      expect(stderr.join("")).toContain(`${id} done v5 over ready v9`);
    });
  });

  describe("two processes", () => {
    it("no other process can commit between reading the database and replacing the file", () => {
      const t = tracker();
      const id = t.store.create({ title: "x" }, H).id;
      const other = t.open();
      other.db.exec("PRAGMA busy_timeout = 0");
      const attempts: string[] = [];
      const detail = t.store.detail.bind(t.store);
      vi.spyOn(t.store, "detail").mockImplementation((...args) => {
        try {
          other.create({ title: "in between" }, H);
          attempts.push("committed");
        } catch (e) {
          attempts.push(String((e as Error).message));
        }
        return detail(...args);
      });
      t.store.writeSnapshot(t.file);
      expect(attempts).toEqual([expect.stringContaining("locked")]);
      vi.mocked(t.store.detail).mockRestore();
      // The lock is released: the other process writes, and its file has both tickets.
      const second = other.create({ title: "after" }, H).id;
      expect(t.rows().map((r) => r.id)).toEqual([id, second].sort());
    });

    it("a lock held elsewhere fails the export, not the file, and a failed write releases the lock", () => {
      const t = tracker();
      t.store.create({ title: "x" }, H);
      const before = readFileSync(t.file, "utf8");
      const other = t.open();
      t.store.db.exec("PRAGMA busy_timeout = 0");
      other.db.exec("BEGIN IMMEDIATE");
      expect(() => t.store.writeSnapshot(t.file)).toThrow(/locked/);
      other.db.exec("ROLLBACK");
      expect(readFileSync(t.file, "utf8")).toBe(before);
      writeFileSync(t.file, "<<<<<<< HEAD\n");
      expect(() => t.store.writeSnapshot(t.file)).toThrow("line 1");
      other.db.exec("PRAGMA busy_timeout = 0");
      expect(() => other.db.exec("BEGIN IMMEDIATE")).not.toThrow();
      other.db.exec("ROLLBACK");
    });
  });
});
