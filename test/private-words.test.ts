import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../src/cli/main.js";
import { loadPrivateWords } from "../src/core/private-words.js";
import { machinePathRanges, scrubMachinePaths } from "../src/core/redact.js";
import { checkSnapshot } from "../src/core/snapshot-check.js";
import { initWorkspace, openWorkspace } from "../src/core/workspace.js";
import { applyPlan, buildPlan } from "../src/importers/index.js";
import { tempDir } from "./helpers.js";

// af-nqzj9: names from a word list kept outside the repository never reach the committed snapshot. All names here are made up.
const H = "human:x";
const LIST = ["# PCs", "pc-1 = HOLLOWPINE", "pc-2 = hollowpine-two", "client = Fern & Moss", "lan-1 = 10.99.7.5", "lan-1-web = 10.99.7.5:8080", ""].join("\n");
const ANY = /hollowpine|fern\s*&\s*moss|10\.99\.7\.5/i;

function useList(content: string | Buffer, file = path.join(tempDir("af-words-"), "words.txt")): string {
  writeFileSync(file, content);
  vi.stubEnv("AGENT_FLOW_PRIVATE_WORDS", file);
  return file;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

function project() {
  const dir = tempDir("af-private-");
  git(dir, "init", "-q", "-b", "main");
  const { paths } = initWorkspace(dir);
  return { dir, file: paths.snapshot, open: () => openWorkspace(dir).store };
}

async function cli(cwd: string, ...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await main([...args, "-C", cwd], { stdout: (s) => (stdout += `${s}\n`), stderr: (s) => (stderr += `${s}\n`) });
  return { code, stdout, stderr };
}

const rowsOf = (text: string) => text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);

let written: string[];
beforeEach(() => {
  written = [];
  vi.spyOn(process.stderr, "write").mockImplementation((s) => (written.push(String(s)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("export replaces listed words", () => {
  it("in every text field, ignoring case, while the database keeps the original (AC-1)", () => {
    const { open, file } = project();
    useList(LIST);
    const store = open();
    const t = store.create(
      {
        title: "Move HollowPine",
        body: "For Fern &\n  Moss at 10.99.7.5:8080 and 10.99.7.5",
        labels: ["host:hollowpine"],
        scope_paths: ["deploy/HOLLOWPINE/"],
        spec_ref: "specs/hollowpine.md",
        external_key: "specs/hollowpine.md#1",
        acceptance: ["runs on hollowpine-two"],
        status: "ready",
      },
      "human:hollowpine",
    );
    store.claim(t.id, "claude:hollowpine");
    store.update(t.id, { branch: "af/hollowpine-x", pr_url: "https://example.test/hollowpine/1" }, H);
    store.verifyAcceptance(t.id, "AC-1", "Verified", "seen on myHOLLOWPINEbox", H);
    store.comment(t.id, "note", "HOLLOWPINE_gpu is up", "claude:hollowpine");
    store.transition(t.id, "block", "claude:hollowpine", { reason: "hollowpine is off", unblockCondition: "hollowpine is on" });

    const text = readFileSync(file, "utf8");
    expect(text).not.toMatch(ANY);
    expect(text).toBe(store.exportSnapshot());
    const [row] = rowsOf(text);
    expect(row).toMatchObject({
      title: "Move redacted-pc-1",
      body: "For redacted-client at redacted-lan-1-web and redacted-lan-1",
      labels: ["host:redacted-pc-1"],
      scope_paths: ["deploy/redacted-pc-1/"],
      spec_ref: "specs/redacted-pc-1.md",
      external_key: "specs/redacted-pc-1.md#1",
      branch: "af/redacted-pc-1-x",
      pr_url: "https://example.test/redacted-pc-1/1",
      created_by: "human:redacted-pc-1",
      blocked_reason: "redacted-pc-1 is off",
      unblock_condition: "redacted-pc-1 is on",
    });
    expect(row.acceptance[0]).toMatchObject({ text: "runs on redacted-pc-2", evidence: "seen on myredacted-pc-1box" });
    expect(row.comments[0]).toMatchObject({ actor: "claude:redacted-pc-1", body: "redacted-pc-1_gpu is up" });

    const d = store.detail(t.id);
    expect(d).toMatchObject({ title: "Move HollowPine", branch: "af/hollowpine-x", external_key: "specs/hollowpine.md#1" });
    expect(d.comments[0].body).toBe("HOLLOWPINE_gpu is up");
    expect(store.verifyAudit().ok).toBe(true);
  });

  it("hides a path with a listed name whole, in every free-text field", () => {
    const { open, file } = project();
    useList(LIST);
    const store = open();
    const at = "see D:\\Clients\\Fern & Moss\\a.txt ok";
    const t = store.create({ title: at, body: at, acceptance: [at], status: "ready" }, H);
    store.claim(t.id, "claude:a");
    store.verifyAcceptance(t.id, "AC-1", "Verified", at, H);
    store.comment(t.id, "note", at, H);
    store.transition(t.id, "block", "claude:a", { reason: at, unblockCondition: at });
    const [row] = rowsOf(readFileSync(file, "utf8"));
    const texts = [row.title, row.body, row.blocked_reason, row.unblock_condition, row.acceptance[0].text, row.acceptance[0].evidence, row.comments[0].body];
    expect(texts).toEqual(texts.map(() => "see <path> ok"));
  });

  it("covers notes written before the list existed, on the next write", () => {
    const { open, file } = project();
    const store = open();
    const t = store.create({ title: "T" }, H);
    store.comment(t.id, "handoff", "left on HOLLOWPINE", H);
    expect(readFileSync(file, "utf8")).toMatch(ANY);
    useList(LIST); // the store is already open, as in a running server
    store.create({ title: "U" }, H);
    expect(readFileSync(file, "utf8")).not.toMatch(ANY);
  });

  it("covers a row from another PC that this database has not imported", () => {
    const { open, file } = project();
    const peer = project();
    const theirs = peer.open().create({ title: "from HOLLOWPINE", body: "Fern & Moss" }, H);
    writeFileSync(file, readFileSync(peer.file, "utf8"));
    useList(LIST);
    open().create({ title: "mine" }, H);
    const kept = rowsOf(readFileSync(file, "utf8")).find((r) => r.id === theirs.id);
    expect(kept).toMatchObject({ title: "from redacted-pc-1", body: "redacted-client" });
  });

  it("leaves the tracker's own words alone when one is listed", () => {
    const { open, file } = project();
    useList("a = ready\nb = feature");
    open().create({ title: "ready feature", status: "ready" }, H);
    expect(rowsOf(readFileSync(file, "utf8"))[0]).toMatchObject({ status: "ready", type: "feature", title: "redacted-a redacted-b" });
  });

  it("export, --out and --stdout all replace, and say how many words are in use", async () => {
    const { dir, open } = project();
    useList(LIST);
    open().create({ title: "HOLLOWPINE" }, H);
    const out = path.join(tempDir(), "out.jsonl");
    expect((await cli(dir, "export", "--out", out)).stderr).toBe("");
    expect(readFileSync(out, "utf8")).not.toMatch(ANY);
    expect((await cli(dir, "export", "--stdout")).stdout).toContain("redacted-pc-1");
    expect(JSON.parse((await cli(dir, "export", "--json")).stdout).private_words).toBe(5);
  });
});

describe("a listed word is never cut in half", () => {
  const scrubber = (...words: string[]) => {
    useList(words.map((w, i) => `w${i} = ${w}`).join("\n"));
    return loadPrivateWords(tempDir())!;
  };

  it.each([
    ["Fern & Moss", "Files in D:\\Clients\\Fern & Moss\\report.txt", "Files in <path>"],
    ["Fern & Moss", "see D:/Clients/Fern & Moss/a.txt ok", "see <path> ok"],
    ["acme gmbh", "at C:\\work\\acme gmbh\\x ok", "at <path> ok"],
    ["O'Hollow", "at /home/O'Hollow/x ok", "at <path> ok"],
    ["north,field", "at D:\\north,field\\x ok", "at <path> ok"],
    ["pine(oak)", "at \\\\pine(oak)\\share\\x ok", "at <path> ok"],
    ["Middle", "at C:\\Users\\First Middle Last\\x ok", "at <path> ok"],
    ["\\\\nas-7\\photos", "at \\\\nas-7\\photos\\more ok", "at <path> ok"],
    ["Users", "at /Users/Someone9 ok", "at <path> ok"],
    ["Fern (UK)", "Fern (UK)/root/more ok", "redacted-w0<path> ok"],
    ["D:\\Clients", "at D:\\Clients\\more ok", "at <path> ok"],
  ])("%s in a path", (word, text, expected) => {
    expect(scrubber(word).scrubWithPaths(text, [])).toBe(expected);
  });

  it("still hides this machine's home folder when a listed word is part of it", () => {
    const words = scrubber("fern");
    for (const home of ["C:\\Users\\fern", "/srv/people/fern", "/opt/Fern House"]) {
      expect(words.scrubWithPaths(`at ${home}${home.includes("\\") ? "\\" : "/"}x ok`, [home])).toBe("at <path> ok");
    }
  });

  it("words that overlap are both replaced", () => {
    expect(scrubber("fern-moss", "moss-oakfield").scrub("on fern-moss-oakfield now")).toBe("on redacted-w0-redacted-w1 now");
    expect(scrubber("abab").scrub("xababab")).toBe("xredacted-w0");
  });

  it("words that start with a character outside the basic plane", () => {
    const words = scrubber("\u{1F98A}fox", "\u{20BB7}\u{91CE}\u{5BB6}");
    expect(words.scrub("meet \u{1F98A}fox at \u{20BB7}\u{91CE}\u{5BB6}, \u{1F98A}\u{1F98A}fox")).toBe("meet redacted-w0 at redacted-w1, \u{1F98A}redacted-w0");
    expect(words.scrubWithPaths("D:\\x\\\u{1F98A}fox\\y ok", [])).toBe("<path> ok");
  });

  it("hides everything that is hidden without a list, on random text", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const listed = ["Fern & Moss", "Users", "home", "\\\\nas-7\\photos", "D:\\Clients", "fern/", "pine(oak)", "Acme!", "Fern Inc.", "O'Hollow", "\u{1F98A}fox", "10.99.7.5"];
    const bits = [...listed, "C:\\", "D:/", "/mnt/c/", "/d/", "/root/", "\\\\srv\\", "\\", "/", " ", " ", ". ", ", ", '"', "(", ")", "<", ">", ":", "Sekret", "sekret", "Van", "ok", "x", "9"];
    const homes = ["C:\\Users\\Fern Inc.", "/home/fern"];
    for (const word of listed) {
      const words = scrubber(word);
      for (let i = 0; i < 1500; i++) {
        const text = Array.from({ length: 2 + random(9) }, () => bits[random(bits.length)]).join("");
        const plain = scrubMachinePaths(text, { homes });
        const ranges = machinePathRanges(text, homes);
        // The ranges are what the scrubber replaces.
        expect(ranges.reduceRight((t, r) => t.slice(0, r.start) + "<path>" + t.slice(r.end), text)).toBe(plain);
        const out = words.scrubWithPaths(text, homes);
        expect(words.find(out), text).toEqual([]);
        expect(out, text).not.toContain("Zpw");
        const seen = (s: string) => s.split(/sekret/i).length;
        expect(seen(out), text).toBeLessThanOrEqual(seen(plain));
      }
    }
  });

  it("no piece of a name is left, whatever surrounds it", () => {
    // Made-up names whose parts are easy to find again, in every kind of path and sentence.
    const parts = ["qualver", "Brimsk", "TOLVEN", "hyxo"];
    const joins = [" ", "-", " & ", "'", ",", "(", ". ", "_", "\\", "/", ":", " | ", "+"];
    const frames = ["@", "at @.", "D:\\Work\\@\\x.txt", "D:/Work/@/x.txt", "C:\\Users\\@\\x", "C:\\Users\\Some @ Body\\x", "/home/@/x", "/mnt/c/Users/@", "\\\\@\\share\\f", "\\\\srv\\@", '"D:\\Program Files\\@"', "/d/@/x", "D:\\\\Work\\\\@\\\\x", "pre@post", "https://@/x", "see D:\\x @ then", "@@"];
    for (const join of joins) {
      const name = parts.slice(0, 2).join(join);
      const other = parts.slice(2).join(join);
      const words = scrubber(name, other);
      for (const frame of frames) {
        for (const n of [name, name.toUpperCase(), other]) {
          const out = words.scrubWithPaths(frame.replaceAll("@", n), ["C:\\Users\\qualver", "/home/hyxo"]);
          expect(out.toLowerCase(), `${frame} with ${n}`).not.toMatch(/qualver|brimsk|tolven|hyxo|zpw/);
        }
      }
    }
  });
});

describe("the same name written another way", () => {
  it.each([
    ["a non-breaking hyphen", "fern\u{2011}moss"],
    ["a zero-width space", "fe\u{200B}rn-moss"],
    ["a soft hyphen", "fern-mo\u{AD}ss"],
    ["capitals", "FERN-Moss"],
    ["a variation selector", "fern\u{FE0F}-moss"],
  ])("%s", (_what, text) => {
    useList("w = fern-moss");
    const words = loadPrivateWords(tempDir())!;
    expect(words.scrub(`on ${text}!`)).toBe("on redacted-w!");
    expect(words.find(text)).toEqual(["w"]);
  });

  it("a curly apostrophe, and a hidden character in the list itself", () => {
    useList("a = O'Hollow\nb = fern\u{200B}");
    expect(loadPrivateWords(tempDir())!.scrub("O\u{2019}Hollow, fern")).toBe("redacted-a, redacted-b");
  });

  it("spaces with hidden characters between them", () => {
    useList("w = Fern & Moss");
    expect(loadPrivateWords(tempDir())!.scrub("on Fern \u{200B} & \u{FEFF}Moss!")).toBe("on redacted-w!");
  });

  it("stays fast on long text", () => {
    useList("a = \\\\fern\\moss\nb = Fern & Moss");
    const words = loadPrivateWords(tempDir())!;
    const start = Date.now();
    for (const text of ["\\".repeat(50_000), "Fern ".repeat(10_000), "fern & ".repeat(10_000), " ".repeat(50_000), "Fern" + "\u{FEFF}".repeat(20_000), "Fern" + " \u{200B}".repeat(20_000)]) words.scrubWithPaths(text);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});

describe("placeholders are stable and reveal nothing (AC-2)", () => {
  it("keeps external keys apart that differ only in listed words, and links survive a fresh import", () => {
    const { open } = project();
    useList(LIST);
    const store = open();
    const a = store.create({ title: "a", external_key: "x/HOLLOWPINE.md#1" }, H);
    const b = store.create({ title: "b", external_key: "x/hollowpine-two.md#1", depends_on: [a.id] }, H);
    const fresh = project().open();
    expect(fresh.importSnapshot(store.exportSnapshot(), "system:test")).toMatchObject({ inserted: 2, takeovers: [] });
    expect(fresh.detail(b.id).depends_on.map((d) => d.id)).toEqual([a.id]);
  });

  it("does not depend on the order or number of lines", () => {
    const scrub = (list: string) => (useList(list), loadPrivateWords(tempDir())!.scrub("HOLLOWPINE"));
    expect(scrub("new = something\nother = else\npc-1 = hollowpine")).toBe(scrub("pc-1 = HOLLOWPINE"));
  });

  it("refuses to export two keys that become equal, instead of losing a ticket on the next PC", () => {
    const { open } = project();
    const store = open();
    store.create({ title: "a", external_key: "x/HOLLOWPINE#1" }, H);
    store.create({ title: "b", external_key: "x/hollowpine#1" }, H);
    useList(LIST);
    expect(() => store.exportSnapshot()).toThrow(/same external_key once private words are replaced/);
  });

  it.each([
    ["a label that repeats", "a = first-word\na = second-word", 2],
    ["a word that repeats in another case", "a = hollowpine\nb = HOLLOWPINE", 2],
    ["a label that contains a listed word", "hollowpine-1 = something\nb = hollowpine", 1],
    ["a word inside the placeholder prefix", "a = redact", 1],
    ["a word that is too short", "a = pc", 1],
    ["a line without a label", "HOLLOWPINE", 1],
    ["a word that is part of the path placeholder", "a = path", 1],
    ["a word in quotes", 'a = "hollowpine"', 1],
    ["a comment behind a word", "a = hollowpine # laptop", 1],
    ["a label that is not plain", "PC 1 = hollowpine", 1],
  ])("refuses %s, naming the line but not the word", (_what, list, line) => {
    useList(list);
    let message = "";
    try {
      loadPrivateWords(tempDir());
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(`line ${line}`);
    expect(message).not.toMatch(/hollowpine|first-word|second-word/i);
  });
});

describe("a snapshot with replaced words comes back in", () => {
  it("keeps the local branch, key and labels when a newer copy only has them replaced", () => {
    const here = project();
    const there = project();
    useList(LIST);
    const store = here.open();
    const t = store.create({ title: "t", external_key: "HOLLOWPINE#1", labels: ["on-hollowpine"], scope_paths: ["hollowpine/"], status: "ready" }, H);
    store.update(t.id, { branch: "af/hollowpine" }, H);
    const peer = there.open();
    peer.importSnapshot(store.exportSnapshot(), "system:test");
    expect(peer.get(t.id).branch).toBe("af/redacted-pc-1");
    peer.update(t.id, { title: "newer" }, H);
    expect(store.importSnapshot(peer.exportSnapshot(), "system:test")).toMatchObject({ updated: 1, takeovers: [] });
    expect(store.get(t.id)).toMatchObject({ title: "newer", branch: "af/hollowpine", external_key: "HOLLOWPINE#1", labels: ["on-hollowpine"], scope_paths: ["hollowpine/"] });
  });

  it("recognises the same key on another ticket, as it does without a list", () => {
    useList(LIST);
    const store = project().open();
    const peer = project().open();
    const mine = store.create({ title: "mine", external_key: "HOLLOWPINE#1" }, H);
    const theirs = peer.create({ title: "theirs", external_key: "HOLLOWPINE#1" }, H);
    const res = store.importSnapshot(peer.exportSnapshot(), "system:test");
    expect(res.takeovers).toMatchObject([{ id: mine.id, by: theirs.id, removed: true }]);
    expect(store.list({ includeClosed: true })).toHaveLength(1);
  });

  it("keeps both tickets when their keys differ only in the case of a listed word", () => {
    for (const swap of [false, true]) {
      vi.stubEnv("AGENT_FLOW_PRIVATE_WORDS", "off");
      const store = project().open();
      const peer = project().open();
      const [k1, k2] = swap ? ["x/hollowpine#1", "x/HOLLOWPINE#1"] : ["x/HOLLOWPINE#1", "x/hollowpine#1"];
      const a = peer.create({ title: "a", external_key: k1 }, H);
      store.importSnapshot(peer.exportSnapshot(), "system:test");
      const b = store.create({ title: "b", external_key: k2 }, H);
      peer.update(a.id, { title: "a, newer" }, H);
      useList(LIST);
      expect(store.importSnapshot(peer.exportSnapshot(), "system:test")).toMatchObject({ updated: 1, takeovers: [] });
      expect(store.get(a.id)).toMatchObject({ title: "a, newer", external_key: k1 });
      expect(store.get(b.id).external_key).toBe(k2);
    }
  });

  it("does not guess when an incoming key could be either of two local ones", () => {
    const store = project().open();
    const mine = [store.create({ title: "a", external_key: "x/HOLLOWPINE#1" }, H), store.create({ title: "b", external_key: "x/hollowpine#1" }, H)];
    useList(LIST);
    const peer = project().open();
    peer.create({ title: "c", external_key: "x/HollowPine#1" }, H);
    expect(store.importSnapshot(peer.exportSnapshot(), "system:test")).toMatchObject({ inserted: 1, takeovers: [] });
    expect(mine.map((t) => store.get(t.id).external_key)).toEqual(["x/HOLLOWPINE#1", "x/hollowpine#1"]);
  });

  it("imports nothing when the list can't be used and the snapshot has replaced words", () => {
    useList(LIST);
    const store = project().open();
    const peer = project().open();
    const t = store.create({ title: "t", external_key: "hollowpine#1", labels: ["hollowpine"] }, H);
    store.update(t.id, { branch: "af/hollowpine" }, H);
    peer.importSnapshot(store.exportSnapshot(), "system:test");
    peer.update(t.id, { title: "newer" }, H);
    const newer = peer.exportSnapshot();
    const clone = project().open();
    useList("a typo");
    expect(() => store.importSnapshot(newer, "system:test")).toThrow(/line 1 is not/);
    expect(store.get(t.id)).toMatchObject({ title: "t", branch: "af/hollowpine", external_key: "hollowpine#1", labels: ["hollowpine"] });
    store.create({ title: "other work goes on" }, H);
    expect(clone.importSnapshot(newer, "system:test").inserted).toBe(1); // a new clone has nothing to lose
  });

  it("importing the same task file again on a fresh clone creates nothing", () => {
    useList(LIST);
    const src = project();
    const plan = (dir: string) => {
      const file = path.join(dir, "hollowpine", "tasks.md");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "# Tasks: x\n\n## T-1: First\n\n- [ ] do it\n\n## T-2: Second\n\n- [ ] do it\n");
      return buildPlan(file, "auto");
    };
    const store = src.open();
    const first = applyPlan(store, plan(src.dir), H, { root: src.dir });
    expect(first.created.length).toBeGreaterThan(0);
    const clone = project();
    const fresh = clone.open();
    fresh.importSnapshot(store.exportSnapshot(), "system:test");
    const again = applyPlan(fresh, plan(clone.dir), H, { root: clone.dir });
    expect(again.created).toEqual([]);
    expect(again.existing).toHaveLength(first.created.length);
  });
});

describe("check-snapshot (AC-3)", () => {
  const line = (t: Record<string, unknown>) => JSON.stringify({ status: "ready", ...t });

  it("fails, names ticket and line, and never prints the word", async () => {
    const { dir, file } = project();
    writeFileSync(file, [line({ id: "a-1", title: "fine" }), line({ id: "a-2", title: "x", comments: [{ kind: "note", body: "on HollowPine" }] })].join("\n"));
    useList(LIST);
    for (const args of [[], ["--json"]]) {
      const res = await cli(dir, "check-snapshot", ...args);
      expect(res.code).toBe(1);
      expect(res.stdout + res.stderr).not.toMatch(ANY);
      expect(res.stdout).toContain("a-2");
    }
    expect((await cli(dir, "check-snapshot")).stdout).toContain("line 2 a-2: private_word (comments[0].body: pc-1)");
  });

  it("prints no word from a path either", async () => {
    const dir = path.join(tempDir(), "hollowpine");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    initWorkspace(dir);
    useList(LIST);
    for (const args of [["export"], ["export", "--json"], ["check-snapshot"], ["check-snapshot", "missing.jsonl"]]) {
      const res = await cli(dir, ...args);
      expect(res.stdout + res.stderr).toMatch(/redacted-pc-1/);
      expect(res.stdout + res.stderr).not.toMatch(ANY);
    }
  });

  it("passes after an export, which is the fix it names", async () => {
    const { dir, open } = project();
    const store = open();
    store.create({ title: "HOLLOWPINE" }, H);
    useList(LIST);
    const before = await cli(dir, "check-snapshot");
    expect(before.code).toBe(1);
    expect(before.stdout).toContain("fix: agent-flow export");
    expect((await cli(dir, "export")).code).toBe(0);
    expect((await cli(dir, "check-snapshot")).code).toBe(0);
  });

  it("also finds a word in an id, a torn line and a duplicate row, masking the id", () => {
    useList(LIST);
    const words = loadPrivateWords(tempDir());
    const text = [line({ id: "hollowpine-1" }), '{"id":"a-1","title":"HOLLOWPINE', line({ id: "a-2" }), line({ id: "a-2", title: "Fern & Moss" })].join("\n");
    const res = checkSnapshot(text, 0, words);
    expect(res.errors.filter((e) => e.kind.startsWith("private_")).map((e) => [e.line, e.kind])).toEqual([[1, "private_id"], [2, "private_word"], [4, "private_word"]]);
    expect(res.errors.some((e) => e.kind === "duplicate_id")).toBe(true);
    expect(JSON.stringify(res)).not.toMatch(ANY);
  });

  it("does not take a field name or a status for a listed word", () => {
    useList("a = title\nb = ready");
    expect(checkSnapshot(line({ id: "a-1", title: "x" }), 0, loadPrivateWords(tempDir())).errors).toEqual([]);
  });
});

describe("where the list may be (AC-4)", () => {
  async function refused(dir: string, file: string, why: RegExp) {
    const before = readFileSync(file, "utf8");
    openWorkspace(dir).store.create({ title: "new HOLLOWPINE" }, H); // the change itself is not lost
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(written.join("")).toMatch(why);
    for (const cmd of ["export", "check-snapshot"]) {
      const res = await cli(dir, cmd);
      expect(res.code).not.toBe(0);
      expect(res.stderr).toMatch(why);
      expect(res.stdout + res.stderr).not.toMatch(ANY);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  }

  it("refuses a list inside the repository, also when git ignores it", async () => {
    const { dir, file } = project();
    useList(LIST, path.join(dir, ".agent-flow", "words.tmp"));
    await refused(dir, file, /inside this repository/);
  });

  it("refuses a list in another worktree of the repository", async () => {
    const { dir, file } = project();
    git(dir, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "x");
    const other = path.join(tempDir(), "wt");
    git(dir, "worktree", "add", "-q", other, "-b", "other");
    useList(LIST, path.join(other, "words.txt"));
    await refused(dir, file, /inside this repository/);
  });

  it("refuses a link outside the repository to a list inside it", () => {
    const { dir } = project();
    mkdirSync(path.join(dir, "lists"));
    writeFileSync(path.join(dir, "lists", "words.txt"), LIST);
    const link = path.join(tempDir(), "link");
    symlinkSync(path.join(dir, "lists"), link, "junction"); // a junction needs no extra rights on Windows
    vi.stubEnv("AGENT_FLOW_PRIVATE_WORDS", path.join(link, "words.txt"));
    expect(() => loadPrivateWords(dir)).toThrow(/inside this repository/);
  });

  it("refuses a named list that does not exist, or a relative path", async () => {
    const { dir, file } = project();
    vi.stubEnv("AGENT_FLOW_PRIVATE_WORDS", path.join(tempDir(), "missing.txt"));
    await refused(dir, file, /does not exist/);
    vi.stubEnv("AGENT_FLOW_PRIVATE_WORDS", "words.txt");
    expect(() => loadPrivateWords(dir)).toThrow(/not an absolute path/);
  });

  it("reads the list from the home folder by default", () => {
    const home = tempDir("af-home-");
    vi.stubEnv("AGENT_FLOW_PRIVATE_WORDS", "");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    expect(loadPrivateWords(tempDir())).toBeNull();
    mkdirSync(path.join(home, ".agent-flow"));
    writeFileSync(path.join(home, ".agent-flow", "private-words.txt"), LIST);
    expect(loadPrivateWords(tempDir())?.size).toBe(5);
  });

  it("export and check-snapshot say so when there is no list, or an empty one", async () => {
    const { dir } = project();
    const home = tempDir("af-home-");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const say = async () => {
      for (const cmd of ["export", "check-snapshot"]) {
        const res = await cli(dir, cmd);
        expect(res.code).toBe(0);
        expect(res.stderr).toContain("no private word list is configured");
      }
    };
    vi.stubEnv("AGENT_FLOW_PRIVATE_WORDS", "");
    await say();
    useList("# nothing yet\n");
    await say();
    vi.stubEnv("AGENT_FLOW_PRIVATE_WORDS", "off");
    await say();
    expect(existsSync(path.join(home, ".agent-flow", "private-words.txt"))).toBe(false);
  });

  it.each([
    ["UTF-16 from PowerShell", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(LIST.replace(/\n/g, "\r\n"), "utf16le")])],
    ["UTF-8 with a byte order mark and CRLF", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(LIST.replace("# PCs\n", "").replace(/\n/g, "\r\n"))])],
  ])("reads %s", (_what, bytes) => {
    useList(bytes);
    expect(loadPrivateWords(tempDir())?.scrub("on hollowpine")).toBe("on redacted-pc-1");
  });

  it("refuses text it cannot read, which would match nothing", () => {
    useList(Buffer.from(LIST, "utf16le")); // no byte order mark
    expect(() => loadPrivateWords(tempDir())).toThrow(/not UTF-8/);
  });
});
