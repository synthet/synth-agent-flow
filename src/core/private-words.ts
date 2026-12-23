/**
 * Private names in the committed snapshot: a word list kept outside the repository.
 *
 * `redact.ts` removes machine paths by their shape. A PC name, a private repository or a client name has no shape, so the
 * owner lists them. Export replaces each one, the database keeps the original, and `check-snapshot` fails while one is left.
 *
 * Location: `AGENT_FLOW_PRIVATE_WORDS` (an absolute file path), else `~/.agent-flow/private-words.txt`. `off` turns it off.
 * Each line is `label = word`; blank lines and lines starting with `#` are skipped. The word becomes `redacted-<label>`.
 * The owner picks the label because the other ways fail: a number changes when a line is added, and a hash of a short
 * name can be guessed. Copy the same file to every PC that exports, or their snapshots differ.
 *
 * A word matches anywhere, also inside a longer word, and ignores case, hidden characters and the kind of hyphen or
 * apostrophe. That hides too much rather than too little.
 * No message may print a word: errors name the line of the list.
 */
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LANES, PRIORITIES, STATUSES, TICKET_TYPES } from "./config.js";
import { FlowError } from "./errors.js";
import { FLOW_DIRNAME, git, samePath } from "./paths.js";
import { defaultHomes, literal, scrubMachinePaths } from "./redact.js";

export interface PrivateWords {
  size: number;
  scrub(text: string): string;
  /** `scrub` and `scrubMachinePaths` together. One after the other, either one could cut the other's match in half. */
  scrubWithPaths(text: string, homes?: string[]): string;
  /** Labels of the words found in `text`. */
  find(text: string): string[];
}

export const PLACEHOLDER_PREFIX = "redacted-";
const MIN_LENGTH = 3;

interface Entry {
  label: string;
  word: string;
  line: number;
}

/** Where the list is expected, and how to name that place without printing a path. Null: turned off. */
function listLocation(): { file: string; shown: string; explicit: boolean } | null {
  const env = process.env.AGENT_FLOW_PRIVATE_WORDS?.trim();
  if (env?.toLowerCase() === "off") return null;
  if (env) return { file: env, shown: "the file AGENT_FLOW_PRIVATE_WORDS names", explicit: true };
  return { file: path.join(os.homedir(), FLOW_DIRNAME, "private-words.txt"), shown: "~/.agent-flow/private-words.txt", explicit: false };
}

const refuse = (why: string, shown: string) =>
  new FlowError("INVALID_ARGUMENT", `the private word list can't be used: ${why}`, { nextSteps: [`correct ${shown}, one "label = word" per line`] });

const commonDir = (dir: string) => git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
/** Asking git costs two processes and a list does not move between repositories, so each answer is kept. */
const insideCache = new Map<string, boolean>();

/** Is `file` in the repository that owns `root`, in any of its worktrees, by its own path or through a link? */
function insideRepository(file: string, root: string): boolean {
  const real = realpathSync.native(file);
  const key = [root, file, real].join("|");
  let inside = insideCache.get(key);
  if (inside === undefined) {
    const under = (dir: string) => {
      for (let d = path.resolve(dir); ; d = path.dirname(d)) {
        if (samePath(d, root)) return true;
        if (path.dirname(d) === d) return false;
      }
    };
    const own = commonDir(root);
    inside = [path.dirname(file), path.dirname(real)].some((dir) => {
      const theirs = own && commonDir(dir);
      return under(dir) || Boolean(own && theirs && samePath(own, theirs));
    });
    insideCache.set(key, inside);
  }
  return inside;
}

/**
 * The word list for the tracker at `root`, read again on each call because servers run for days. Null when none is configured.
 * A list that is named but missing, not readable, malformed or inside the repository throws, so nothing is written.
 */
export function loadPrivateWords(root: string): PrivateWords | null {
  const at = listLocation();
  if (!at) return null;
  if (!path.isAbsolute(at.file)) throw refuse("AGENT_FLOW_PRIVATE_WORDS is not an absolute path", at.shown);
  let bytes: Buffer;
  let inside: boolean;
  try {
    bytes = readFileSync(at.file);
    inside = insideRepository(at.file, root);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !at.explicit) return null;
    throw refuse(code === "ENOENT" ? "the file does not exist" : `the file cannot be read (${code ?? "error"})`, at.shown);
  }
  if (inside) throw refuse("the file is inside this repository, where it could be committed; keep it outside", at.shown);
  return compile(parse(decode(bytes, at.shown), at.shown));
}

/** What to tell the user about the list, for `export` and `check-snapshot`. Null when words are in use. */
export function privateWordsNotice(words: PrivateWords | null): string | null {
  if (words?.size) return null;
  const at = listLocation();
  const why = !at ? "AGENT_FLOW_PRIVATE_WORDS is off" : words ? `${at.shown} has no words` : `there is no ${at.shown}`;
  return `agent-flow: no private word list is configured (${why}), so private names are neither replaced nor checked`;
}

/** Windows editors and PowerShell also write UTF-16. Read as UTF-8 it would match nothing, and every name would leak. */
function decode(bytes: Buffer, shown: string): string {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  const text = bytes.toString(utf16 ? "utf16le" : "utf8").replace(/^\u{FEFF}/u, "");
  if (/[\0\u{FFFD}]/u.test(text)) throw refuse("the file is not UTF-8 text", shown);
  return text;
}

function parse(text: string, shown: string): Entry[] {
  const entries: Entry[] = [];
  text.split(/\r\n|\n|\r/).forEach((raw, index) => {
    const line = index + 1;
    const s = raw.trim();
    if (!s || s.startsWith("#")) return;
    const eq = s.indexOf("=");
    const label = s.slice(0, Math.max(eq, 0)).trim();
    const word = s.slice(eq + 1).replace(/\p{Cf}/gu, "").trim();
    if (eq < 0) throw refuse(`line ${line} is not "label = word"`, shown);
    if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(label)) throw refuse(`line ${line}: a label is 1 to 24 lower-case letters, digits or "-"`, shown);
    if (/^(["'`]).*\1$/u.test(word)) throw refuse(`line ${line}: write the word without quotes`, shown);
    if (/\s#/.test(word)) throw refuse(`line ${line}: a comment needs its own line`, shown);
    if ([...word.replace(/\s/g, "")].length < MIN_LENGTH) throw refuse(`line ${line}: a word needs at least ${MIN_LENGTH} characters`, shown);
    entries.push({ label, word, line });
  });
  for (const e of entries) {
    const only = new RegExp(`^(?:${source(e.word)})$`, "iu");
    const twin = entries.find((o) => o.line < e.line && (o.label === e.label || only.test(o.word)));
    if (twin) throw refuse(`line ${e.line} repeats the label or the word of line ${twin.line}`, shown);
    const any = new RegExp(source(e.word), "iu");
    const telling = entries.find((o) => any.test(PLACEHOLDER_PREFIX + o.label));
    if (telling) throw refuse(`line ${telling.line}: "${PLACEHOLDER_PREFIX}<label>" would contain the word of line ${e.line}; pick another label`, shown);
  }
  return entries;
}

/** Characters that look alike in a name. An editor or a chat window swaps them without anybody noticing. */
const ALIKE = [String.raw`[\-\u{2010}-\u{2015}\u{2212}\u{FE63}\u{FF0D}]`, String.raw`['\u{2018}\u{2019}\u{02BC}\u{FF07}]`];

/** A word as a regex: any run of spaces, single or repeated backslashes, look-alikes, hidden characters between letters. */
function source(word: string): string {
  const char = (ch: string) => ALIKE.find((set) => new RegExp(set, "u").test(ch)) ?? literal(ch, false);
  const one = (w: string) =>
    w
      .split(/(\s+|\\+)/)
      .filter(Boolean)
      .map((part) => (/^\s+$/.test(part) ? String.raw`\s+` : /^\\+$/.test(part) ? String.raw`\\{1,8}` : [...part].map(char).join(String.raw`\p{Cf}*`)))
      .join(String.raw`\p{Cf}*`);
  return [...new Set([word, word.normalize("NFC"), word.normalize("NFD")])].map(one).join("|");
}

function compile(entries: Entry[]): PrivateWords {
  const patterns = entries.map((e) => new RegExp(source(e.word), "giu"));

  /** Every stretch of `text` that a word covers. Words that overlap make one stretch; a word within another is left out. */
  const stretches = (text: string) => {
    const found: Array<{ start: number; end: number; words: number[] }> = [];
    patterns.forEach((re, i) => {
      re.lastIndex = 0;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        found.push({ start: m.index, end: m.index + m[0].length, words: [i] });
        re.lastIndex = m.index + 1; // the same word may overlap itself
      }
    });
    found.sort((a, b) => a.start - b.start || b.end - a.end);
    const out: typeof found = [];
    for (const f of found) {
      const last = out.at(-1);
      if (!last || f.start >= last.end) out.push(f);
      else if (f.end > last.end) {
        last.end = f.end;
        if (last.words.at(-1) !== f.words[0]) last.words.push(f.words[0]);
      }
    }
    return out;
  };
  const replace = (text: string, by: (words: number[]) => string) => {
    let out = "";
    let at = 0;
    for (const s of stretches(text)) {
      out += text.slice(at, s.start) + by(s.words);
      at = s.end;
    }
    return out + text.slice(at);
  };
  const placeholder = (words: number[]) => words.map((i) => PLACEHOLDER_PREFIX + entries[i].label).join("-");

  return {
    size: entries.length,
    scrub: (text) => replace(text, placeholder),
    scrubWithPaths: (text, homes = defaultHomes()) => {
      if (!stretches(text).length) return scrubMachinePaths(text, { homes });
      // Stand-ins that the path patterns read as a capitalised name, so a path with a listed word in it is hidden whole.
      let tag = "Zpw";
      while (text.includes(tag)) tag += "q";
      const mark = (s: string) => replace(s, (words) => `${tag}${words.map((i) => `n${i}`).join("")}x`);
      const marked = scrubMachinePaths(mark(text), { homes: [...homes, ...homes.map(mark)] });
      return marked.replace(new RegExp(`${tag}((?:n\\d+)+)x`, "g"), (_m, ids: string) => placeholder(ids.slice(1).split("n").map(Number)));
    },
    find: (text) => [...new Set(stretches(text).flatMap((s) => s.words.map((i) => entries[i].label)))],
  };
}

/** Fields that hold the tracker's own words. A listed "review" must not break a status. Any other value there is text. */
const VOCABULARY_FIELDS = new Set(["type", "status", "priority", "lane", "verdict", "kind", "created_at", "updated_at", "claimed_at", "closed_at", "lease_until"]);
const VOCABULARY = new Set<string>([
  ...[...STATUSES, ...TICKET_TYPES, ...PRIORITIES, ...LANES],
  ...["Verified", "Failed", "Unknown", "Waived", "note", "handoff", "review", "system", "blocks", "parent", "discovered-from"],
]);
const isVocabulary = (key: string, value: string) => VOCABULARY_FIELDS.has(key) && (VOCABULARY.has(value) || /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value));
/** Other rows and commands refer to these, so export can't replace them; `check-snapshot` still reports a word in one. */
const IDS = new Set(["id", "ac_id"]);

/** Visit every text value of a snapshot row, whatever its field, so a field added later is covered too. */
function mapText(value: unknown, visit: (text: string, at: string, isId: boolean) => string, at = "", key = ""): unknown {
  if (typeof value === "string") return isVocabulary(key, value) ? value : visit(value, at, IDS.has(key));
  if (Array.isArray(value)) return value.map((v, i) => mapText(v, visit, `${at}[${i}]`, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapText(v, visit, at ? `${at}.${k}` : k, k)]));
  }
  return value;
}

export function scrubRow<T>(row: T, words: PrivateWords | null): T {
  return words?.size ? (mapText(row, (text, _at, isId) => (isId ? text : words.scrub(text))) as T) : row;
}

export interface WordHit {
  at: string;
  labels: string[];
  isId: boolean;
}

export function findInRow(row: unknown, words: PrivateWords): WordHit[] {
  const hits: WordHit[] = [];
  mapText(row, (text, at, isId) => {
    const labels = words.find(text);
    if (labels.length) hits.push({ at: words.scrub(at), labels, isId });
    return text;
  });
  return hits;
}
