/**
 * Machine-path scrubbing for the committed snapshot.
 *
 * `tickets.jsonl` is committed, often to public repositories, but agents write absolute paths into
 * comments and acceptance evidence (`D:\Projects\…`, `C:/Users/<name>/…`, `/home/<name>/…`). The database
 * keeps the original text; only the exported copy is scrubbed. Repo-relative paths, `~/` paths and URLs
 * are left alone.
 *
 * Two passes:
 * 1. **Exact.** The exporting machine's own home folder (`os.homedir()`, `USERPROFILE`, `HOME`) is replaced in
 *    every form an agent writes it: back or forward slashes, JSON-escaped, Git Bash `/c/…` and WSL `/mnt/c/…`.
 *    Windows homes match case-insensitively, POSIX homes case-sensitively. The replacement also takes the rest
 *    of a longer folder or user name (`<home>2`, `<home>.old`, `<home> Last`) and the path after it, wherever
 *    it appears. That is the leak that matters most, and an exact match doesn't depend on how the name is
 *    spelled. Any character in the home is escaped safely (`jean-luc`, `a(b)`, `a+b`).
 * 2. **Heuristic** for every other path. Paths are free text here, so this is not a parser. Known limits:
 *    - A lower-case word after a space ends the path: `D:\Work\first last\x` keeps `last\x`.
 *    - A tab, a double space or an apostrophe (`O'Brien`) inside a path ends it too.
 *    - Outside a user folder, a trailing space before a closing quote ends the path early: `"D:\Program Files "`
 *      keeps `Files`. Closing on every space-then-quote would swallow too much of the prose that follows paths.
 *      User folders (`Users\<name>`, `home/<name>`) take every word after the name that starts with an upper-case
 *      letter or a digit (any script), including initials (`J. R. Smith`) and lower-case surname particles
 *      followed by a capitalised word (`Jan van der Berg`, `Maria de la Cruz`).
 *    - It errs toward hiding: capitalised words right before a closing quote, a line break, sentence punctuation or
 *      the end of the text are taken as part of the path (`see D:\x Then, we` → `see <path>, we`), and so are
 *      `Capitalised/Words` after a forward-slash path (`D:/x A/B testing` → `<path> testing`). Doubled-backslash
 *      regex text with a word after it (`\\bword\b`) can be taken for a UNC path.
 *    - Git Bash mounts with a lower-case folder are scrubbed only for `users` and `home` (`/d/projects` stays). A
 *      bare lower-case `/users/…` with no drive is left alone, because it is usually an API route.
 *    - A doubly-escaped UNC path (`\\\\server\\share` as text) is not recognised.
 */
import os from "node:os";

/** Characters that end a path run. */
const STOP = String.raw`\s"'\x60<>|()\[\]{},;`;
/** One path run without spaces. */
const SEG = String.raw`[^${STOP}]*`;
/** The first character of a word that may follow a space inside a path: an upper-case letter or a digit, any script. */
const CAP = String.raw`[\p{Lu}\p{N}]`;
/** A word that may follow a space inside a path (`Program`, `Last`, `2`, `Øster`), or the `(x86)` of `Program Files (x86)`. */
const WORD = String.raw`(?:${CAP}[^${STOP}\\/]*|\(x86\))`;
/**
 * What may close a path whose last folder has a space in it: a quote, backtick, `>`, closing bracket, a line
 * break, sentence punctuation followed by a space or the end (`First Last, then`), a table pipe (`First Last |`),
 * or the end of the text.
 */
const CLOSE = String.raw`(?=["'\x60>\])}\r\n]|[.,:;!?]+(?:\s|$)| \||$)`;
/**
 * A path body whose continuations use separator `sep`. A space continues the path only when the following words
 * start with an upper-case letter or a digit and the last one either ends in the same separator the path uses or
 * closes the path (see CLOSE). A space right after sentence punctuation ends the path, so `…\scf-3ilvi. Left`
 * keeps `Left`.
 */
const body = (sep: string) => String.raw`${SEG}(?:(?<![.,:;!?]) (?:${WORD} )*${WORD}(?:${sep}${SEG}|${CLOSE}))*`;
const BS = body(String.raw`\\`);
const FS = body("/");
const ANY = body(String.raw`[\\/]`);
/** A space inside a user name may follow sentence punctuation only after a one-letter initial (`J.`, `J.R.`). */
const NAME_SPACE = String.raw`(?:(?<![.,:;!?])|(?<=(?<!\p{L})\p{Lu}\.)) `;
/**
 * The folder right after `Users` or `home` is a user name. Every word after it that starts with an upper-case
 * letter or a digit belongs to it, whatever follows, so `C:\Users\First Last and then` keeps no part of the name.
 */
const PARTICLES = String.raw`(?:van|von|der|den|de|da|di|du|del|della|la|le|ter|ten|bin|ibn|al)`;
const NAME = String.raw`[^${STOP}\\/]+(?:${NAME_SPACE}(?:${PARTICLES} )*${CAP}[^${STOP}\\/]*)*`;

const re = (source: string, flags = "gu") => new RegExp(source, flags);
const HEURISTIC: RegExp[] = [
  // User folders first. C:\Users\<name>\…, including JSON-escaped `\\`.
  re(String.raw`(?<![\p{L}\p{N}])[A-Za-z]:\\+[Uu]sers\\+${NAME}(?:\\+${BS})?`),
  // C:/Users/<name>/….
  re(String.raw`(?<![\p{L}\p{N}])[A-Za-z]:/+[Uu]sers/+${NAME}(?:/${FS})?`),
  // /mnt/c/Users/<name>, /c/users/<name>, /C/home/<name>: behind a drive mount, `users` may be lower case.
  re(String.raw`(?<![\w.~:/-])(?:/mnt)?/[A-Za-z]/(?:home|[Uu]sers)/${NAME}(?:/${FS})?`),
  // /home/<name> and macOS /Users/<name>. A bare lower-case /users/… is an API route, not a path.
  re(String.raw`(?<![\w.~:/-])/(?:home|Users)/${NAME}(?:/${FS})?`),
  // Windows drive paths with backslashes, including JSON-escaped `\\`.
  re(String.raw`(?<![\p{L}\p{N}])[A-Za-z]:\\${BS}`),
  // Windows drive paths with forward slashes. `https://` is not a drive.
  re(String.raw`(?<![\p{L}\p{N}])[A-Za-z]:/${FS}`),
  // UNC shares: \\server\share\…. A 2+ character server name keeps regex text like `\\s\S` untouched.
  re(String.raw`(?<![\w.\\/:])\\\\[A-Za-z0-9._$-]{2,}\\${BS}`),
  // Root's home.
  re(String.raw`(?<![\w.~:/-])/root/${FS}`),
  // WSL drive mounts: /mnt/c/….
  re(String.raw`(?<![\w.~:/-])/mnt/[A-Za-z]/${FS}`),
  // Other Git Bash / MSYS drive mounts such as /d/Projects/… or /D/Projects/…. A capitalised folder of two or more
  // characters keeps `/a/b`, `/I/O` and `/A/B` in prose untouched.
  re(String.raw`(?<![\w.~:/-])/[A-Za-z]/[A-Z][\w.-]${FS}`),
];

interface HomeForm {
  text: string;
  /** Windows homes (and their Git Bash / WSL spellings) ignore case; POSIX homes don't. */
  noCase: boolean;
}

/** Every way an agent writes `home`: back or forward slashes, JSON-escaped, Git Bash and WSL mounts. */
function homeForms(home: string): HomeForm[] {
  let h = home.replace(/[\\/]+$/, "");
  const bash = /^\/([A-Za-z])\/(.*)$/.exec(h);
  if (bash && !/^\/(?:home|root|Users)\//.test(h)) h = `${bash[1]}:\\${bash[2].replace(/\//g, "\\")}`;
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(h);
  const texts = new Set<string>([h, h.replace(/\\/g, "/")]);
  if (drive) {
    texts.add(h.replace(/\//g, "\\"));
    texts.add(h.replace(/[\\/]/g, "\\\\"));
    const rest = drive[2].replace(/\\/g, "/");
    texts.add(`/${drive[1]}/${rest}`);
    texts.add(`/mnt/${drive[1]}/${rest}`);
  }
  // A home shorter than `/x/y` is too generic to replace exactly (`/`, `/root` is handled by the heuristics).
  return [...texts].filter((t) => t.length >= 6).map((text) => ({ text, noCase: Boolean(drive) }));
}

/** Regex syntax characters. Escaping anything else (such as `-`) is an error under the `u` flag. */
const SYNTAX = /[\^$\\.*+?()[\]{}|/]/;

/**
 * Escape `s` for a `u`-flag regex. With `noCase`, letters become `[aA]` classes: Windows paths ignore case, but
 * the `i` flag would also make `\p{Lu}` in the path tail match lower-case prose.
 */
export function literal(s: string, noCase: boolean): string {
  return [...s]
    .map((ch) => {
      const lo = ch.toLowerCase();
      const up = ch.toUpperCase();
      if (noCase && lo !== up) return `[${lo}${up}]`;
      return SYNTAX.test(ch) ? `\\${ch}` : ch;
    })
    .join("");
}

/**
 * What the exact pass takes after the home, so that anything starting with this machine's home is hidden whole:
 * the rest of a longer folder name (`<home>2`, `<home>-old`, `<home>.old`, `<home>é`; a dot only when a letter or
 * digit follows, so a full stop stays) and words after a space that start with an upper-case letter or a digit
 * (`<home> Last`, `<home> 2`), but not across sentence punctuation.
 */
const LONGER = String.raw`(?:[\p{L}\p{N}_-]|\.(?=[\p{L}\p{N}]))*(?:(?<![.,:;!?]) ${CAP}[^${STOP}\\/]*)*`;
const exactCache = new Map<string, RegExp[]>();

function exactPatterns(homes: string[]): RegExp[] {
  const key = homes.join("\0");
  let pats = exactCache.get(key);
  if (!pats) {
    const seen = new Set<string>();
    const forms = homes
      .flatMap(homeForms)
      .filter((f) => !seen.has(`${f.noCase}:${f.text}`) && seen.add(`${f.noCase}:${f.text}`))
      .sort((a, b) => b.text.length - a.text.length);
    // The home, the rest of any longer folder or user name, then whatever path follows it. No left boundary: this
    // machine's home is hidden wherever it appears, even glued to a preceding word (`backupC:\Users\…`).
    pats = forms.map((f) => re(String.raw`${literal(f.text, f.noCase)}${LONGER}(?:[\\/]+${ANY})?`));
    exactCache.set(key, pats);
  }
  return pats;
}

export function defaultHomes(): string[] {
  return [os.homedir(), process.env.USERPROFILE, process.env.HOME].filter((h): h is string => Boolean(h));
}

/**
 * Where `scrubMachinePaths` would replace something, as stretches of the original text. Each match is blanked to the same
 * length with characters that end a path, as those of `<path>` do, so the later patterns see what they would see there.
 */
export function machinePathRanges(text: string, homes: string[] = defaultHomes()): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let rest = text;
  for (const p of [...exactPatterns(homes), ...HEURISTIC]) {
    rest = rest.replace(p, (match: string, ...args: unknown[]) => {
      const start = args.find((a): a is number => typeof a === "number")!;
      const kept = trailing(match);
      const length = match.length - kept.length;
      ranges.push({ start, end: start + length });
      return "<".repeat(length - 1) + ">" + kept;
    });
  }
  return ranges.sort((a, b) => a.start - b.start);
}

export const PATH_PLACEHOLDER = "<path>";

/** Sentence punctuation at the end of a match stays in the text. */
const trailing = (match: string) => /[.,:;!?]+$/.exec(match)?.[0] ?? "";
const placeholder = (match: string) => PATH_PLACEHOLDER + trailing(match);

/**
 * Replace absolute machine paths in free text with `<path>`, keeping trailing sentence punctuation.
 * `homes` defaults to this machine's home folder; tests pass their own.
 */
export function scrubMachinePaths(text: string, opts: { homes?: string[] } = {}): string {
  let out = text;
  for (const p of [...exactPatterns(opts.homes ?? defaultHomes()), ...HEURISTIC]) out = out.replace(p, placeholder);
  return out;
}
