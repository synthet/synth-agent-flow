import { findInRow, type PrivateWords } from "./private-words.js";

/**
 * Read-only lint for a committed `tickets.jsonl` snapshot. No database is opened.
 *
 * `.gitattributes` merges the snapshot with `merge=union`, so when both sides of a merge changed the
 * same ticket, git keeps both lines and the file holds the ticket twice. `import` resolves that (higher
 * `version` wins, then the newer `updated_at`) but the committed file stays wrong until the next export, so CI should catch it.
 */

export type SnapshotIssueKind = "torn_line" | "duplicate_id" | "expired_lease" | "private_word" | "private_id";

export interface SnapshotIssue {
  line: number;
  id?: string;
  kind: SnapshotIssueKind;
  detail: string;
}

export interface SnapshotCheck {
  tickets: number;
  /** Duplicate ids and torn lines: the file is wrong. A private word: it must not be committed. */
  errors: SnapshotIssue[];
  /** Committed claims whose lease has run out: stale state worth a `reap`. */
  warnings: SnapshotIssue[];
}

const HELD = new Set(["claimed", "in_progress"]);

/** `words` is the private word list, when one is configured. No detail prints a word, only its label. */
export function checkSnapshot(text: string, now: number, words: PrivateWords | null = null): SnapshotCheck {
  const result: SnapshotCheck = { tickets: 0, errors: [], warnings: [] };
  const firstLine = new Map<string, number>();
  const checkRaw = (raw: string, line: number) => {
    const labels = words?.find(raw) ?? [];
    if (labels.length) result.errors.push({ line, kind: "private_word", detail: `holds ${labels.join(", ")}` });
  };
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    if (!raw.trim()) return;
    let ticket: { id?: unknown; status?: unknown; lease_until?: unknown };
    try {
      ticket = JSON.parse(raw) as typeof ticket;
    } catch {
      result.errors.push({ line, kind: "torn_line", detail: "not valid JSON" });
      checkRaw(raw, line);
      return;
    }
    if (typeof ticket?.id !== "string" || !ticket.id) {
      result.errors.push({ line, kind: "torn_line", detail: "no ticket id" });
      checkRaw(raw, line);
      return;
    }
    const id = words?.scrub(ticket.id) ?? ticket.id;
    const hits = words ? findInRow(ticket, words) : [];
    // Export replaces a word in text; an id it can only report, because other rows and commands refer to it.
    for (const kind of ["private_word", "private_id"] as const) {
      const found = hits.filter((h) => h.isId === (kind === "private_id")).map((h) => `${h.at}: ${h.labels.join(", ")}`);
      if (found.length) result.errors.push({ line, id, kind, detail: found.slice(0, 5).join("; ") + (found.length > 5 ? `; and ${found.length - 5} more` : "") });
    }
    const seen = firstLine.get(ticket.id);
    if (seen !== undefined) {
      result.errors.push({ line, id, kind: "duplicate_id", detail: `also on line ${seen}` });
      return;
    }
    firstLine.set(ticket.id, line);
    result.tickets += 1;
    const lease = typeof ticket.lease_until === "string" ? Date.parse(ticket.lease_until) : Number.NaN;
    if (HELD.has(String(ticket.status)) && lease < now) {
      result.warnings.push({ line, id, kind: "expired_lease", detail: `${ticket.status} with a lease that ended ${ticket.lease_until}` });
    }
  });
  return result;
}
