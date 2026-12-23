import type { Status } from "./config.js";
import { FlowError } from "./errors.js";

/**
 * How two copies of a ticket compare, and how the snapshot file is merged when it is written.
 *
 * `tickets.jsonl` can hold rows this database has not imported: a `git pull` brought them, or a branch switch.
 * Writing the file from the database alone deletes them for everyone once it is committed. So a write keeps every row
 * that `import` would accept. It changes only the file: importing stays an explicit step, because it can remove local
 * tickets (`external_key` takeovers) and bring in other hosts' claims.
 */

const CLOSED: readonly Status[] = ["done", "cancelled"];

/** The fields that decide which copy of a ticket wins. `updated_at` is in ms, NaN when the row has no valid date. */
export interface CopyState {
  version: number;
  updated_at: number;
  status: Status;
}

/** A snapshot row that was not used because it disagrees with the kept copy on whether the ticket is closed. */
export interface ImportConflict {
  id: string;
  kept: { status: Status; version: number };
  incoming: { status: Status; version: number };
}

/** Higher `version`, then newer `updated_at`. */
function isNewer(incoming: Omit<CopyState, "status">, current: Omit<CopyState, "status">): boolean {
  return incoming.version !== current.version ? incoming.version > current.version : incoming.updated_at > current.updated_at;
}

/**
 * Does `incoming` replace `current`? The one precedence rule, for `import` and for writing the file.
 * `conflict`: `current` is kept, but the two disagree on whether the ticket is closed, so somebody should look.
 */
export function compareCopies(current: CopyState, incoming: CopyState): "replace" | "keep" | "conflict" {
  const [wasClosed, isClosed] = [CLOSED.includes(current.status), CLOSED.includes(incoming.status)];
  if (wasClosed && !isClosed) {
    // An open copy of a closed ticket is a stale row (a reaper release, an old claim), not a reopen: reopen is its own action.
    return incoming.version > current.version || incoming.updated_at > current.updated_at ? "conflict" : "keep";
  }
  if (isClosed && !wasClosed) {
    // A close beats an open row of the same version (diverged copies: the close is the decision). An open row with a
    // higher version may be a real reopen here, so it stays, but the close is reported rather than dropped silently.
    return incoming.version < current.version ? "conflict" : "replace";
  }
  return isNewer(incoming, current) ? "replace" : "keep";
}

/** The version and status of a snapshot record, with the defaults `import` uses. */
export function recordState(r: Record<string, unknown>): CopyState {
  return { version: Number(r.version ?? 1), updated_at: Date.parse(String(r.updated_at)), status: String(r.status ?? "backlog") as Status };
}

export interface SnapshotRow {
  id: string;
  /** The canonical JSON line. */
  line: string;
  state: CopyState;
}

/** A ticket an import removed from this database. `version` is null when an older agent-flow recorded the removal without it. */
export interface RemovedTicket {
  version: number | null;
  updated_at: number;
}

export interface SnapshotMerge {
  text: string;
  /** Tickets whose row in the file was kept because the database has none, or an older one. */
  kept: string[];
  conflicts: ImportConflict[];
}

/**
 * The new content of the snapshot file: the database's rows, with each row of the file that `import` would accept over
 * them. Rows are folded in file order, so duplicates left by a `merge=union` merge end as the row an import would pick.
 * Throws, so the caller leaves the file alone, when a line is not a ticket or `check` refuses a row that would be kept:
 * nobody can tell which tickets such a file still holds.
 */
export function mergeSnapshot(
  rows: SnapshotRow[],
  fileText: string,
  opts: {
    removed: (id: string) => RemovedTicket | undefined;
    check: (record: Record<string, unknown>) => void;
    /** The line to write for a kept row, when it is not the one in the file. */
    clean?: (record: Record<string, unknown>) => string | null;
  },
): SnapshotMerge {
  const merged = new Map(rows.map((r) => [r.id, r]));
  const kept = new Set<string>();
  const conflicts: ImportConflict[] = [];
  fileText.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const record = parseRow(line, index + 1);
    const id = record.id;
    const state = recordState(record);
    const current = merged.get(id);
    if (current) {
      const verdict = compareCopies(current.state, state);
      if (verdict === "conflict") {
        const side = (s: CopyState) => ({ status: s.status, version: s.version });
        conflicts.push({ id, kept: side(current.state), incoming: side(state) });
      }
      if (verdict !== "replace") return;
    } else {
      const removed = opts.removed(id);
      // Without a recorded version, only a row that changed after the removal is known to be newer.
      if (removed && !isNewer(state, { version: removed.version ?? state.version, updated_at: removed.updated_at })) return;
    }
    opts.check(record);
    if (!Number.isInteger(state.version)) throw new FlowError("INVALID_ARGUMENT", `snapshot ticket ${id}: version is not a whole number`);
    merged.set(id, { id, line: opts.clean?.(record) ?? line, state });
    kept.add(id);
  });
  // Plain code-unit order, which is how SQLite sorts the ids.
  const ids = [...merged.keys()].sort();
  return { text: ids.map((id) => `${merged.get(id)!.line}\n`).join(""), kept: [...kept].sort(), conflicts };
}

function parseRow(line: string, number: number): Record<string, unknown> & { id: string } {
  const bad = (why: string) => new FlowError("INVALID_ARGUMENT", `line ${number} ${why}`);
  if (/^(<{7}|={7}|>{7}|\|{7})/.test(line)) throw bad("is a merge conflict marker");
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    throw bad("is not valid JSON");
  }
  const id = (record as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || !id) throw bad("has no ticket id");
  return record as Record<string, unknown> & { id: string };
}
