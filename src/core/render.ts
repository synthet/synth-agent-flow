/**
 * How ticket text is shown. Agents write almost every field of a ticket, and an import takes them from a file anyone can
 * edit, so none of it may look like a line the tracker wrote itself. Every view a person or a reviewer reads (the review
 * brief, `show`, `log`, `ac list`, ticket rows) puts ticket text through one of these and nothing else:
 *
 * - `inline`: one line, for text after a label the tracker writes
 * - `quote` / `bar`: every line marked, for text that keeps its line breaks
 * - `token`: a quoted value in a `key=value` row
 * - `jsonBlock`: what the owner approved. Text inside a JSON string cannot leave it
 */
import type { TicketDetail } from "./types.js";

/**
 * Characters a reader does not see, or that reorder or restart the text around them: zero-width, bidi, tags, control codes,
 * line separators. Tab, LF and CR are handled by the callers; a variation selector right after an emoji is ordinary text.
 */
const INVISIBLE =
  /(?<!\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?![\uFE0E\uFE0F\t\n\r])[\p{Cf}\p{Cc}\u2028\u2029\p{Default_Ignorable_Code_Point}]/gu;

const codePoint = (ch: string) => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/** The invisible characters in `s`, as `U+200B`, each once. */
export const invisibleIn = (s: string): string[] => [...new Set(s.match(INVISIBLE) ?? [])].map(codePoint);

const visible = (s: string) => s.replace(INVISIBLE, (ch) => `<${codePoint(ch)}>`);
const lines = (s: string) => visible(s).split(/\r\n|[\n\r]/);

export const inline = (s: unknown): string => visible(String(s ?? "")).replace(/[\t\n\r ]+/g, " ").trim();
export const quote = (s: string): string => lines(s).map((l) => `> ${l}`).join("\n");
export const bar = (s: string, indent = ""): string => lines(s).map((l) => `${indent}│ ${l}`).join("\n");

const escapeInvisible = (json: string) =>
  json.replace(INVISIBLE, (ch) => [...Array(ch.length).keys()].map((i) => `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));

/** A payload value as one token: free text is quoted and escaped, so it can't pass for another `key=value` pair or row. */
export function token(v: unknown): string {
  if (typeof v === "string" && /^[\w.:@/+-]+$/.test(v)) return v;
  return escapeInvisible(JSON.stringify(v) ?? "null");
}

export const jsonBlock = (v: unknown): string => escapeInvisible(JSON.stringify(v, null, 2));

/** A branch name that is safe inside a shell command shown to someone who will run it. */
export const isBranchName = (s: string): boolean => /^(?!-)[\p{L}\p{N}_./@+#=,%-]{1,250}$/u.test(s);

/** `claude:<session>`: one plain word, since the caller picks it and the approval dialog opens with it. */
export const isActorId = (s: string): boolean => /^[a-z][a-z0-9_-]*:[\w.@:-]{1,80}$/i.test(s);

export interface OwnerApprovals {
  waived: Array<{ ac_id: string; text: string; reason: string | null; by: string }>;
  added: Array<{ ac_id: string; text: string; by: string }>;
  decisions: string[];
}

/** What the owner approved on a ticket, from the marks `FlowStore.detail` sets from the event log. */
export function ownerApprovals(t: TicketDetail): OwnerApprovals {
  return {
    waived: t.acceptance.flatMap((a) => (a.waived_by ? [{ ac_id: a.ac_id, text: a.text, reason: a.evidence, by: a.waived_by }] : [])),
    added: t.acceptance.flatMap((a) => (a.added_by_owner ? [{ ac_id: a.ac_id, text: a.text, by: a.added_by_owner }] : [])),
    decisions: t.comments.filter((c) => c.owner_decision).map((c) => c.body),
  };
}
