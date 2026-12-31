import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { canonical } from "./canonical.js";
import { currentHost, LANES, PRIORITIES, sameHost, STATUSES, TICKET_TYPES, type FlowConfig, type Status } from "./config.js";
import { assertNotNewer, openDatabase } from "./db.js";
import { FlowError } from "./errors.js";
import { renameWithRetry } from "./fsutil.js";
import { newTicketId } from "./ids.js";
import { PLACEHOLDER_PREFIX, scrubRow, type PrivateWords } from "./private-words.js";
import { scrubMachinePaths } from "./redact.js";
import { isBranchName, token } from "./render.js";
import { compareCopies, mergeSnapshot, recordState, type CopyState, type ImportConflict, type RemovedTicket, type SnapshotMerge, type SnapshotRow } from "./snapshot-merge.js";
import { RULES, canTransition, type Action } from "./states.js";
import type {
  AcceptanceCriterion,
  ActorKind,
  AgentRecord,
  Comment,
  CommentKind,
  CreateTicketInput,
  DepKind,
  DepRef,
  FlowEvent,
  ListFilter,
  ReadyFilter,
  SessionRecord,
  Ticket,
  TicketDetail,
  UpdateTicketInput,
  Verdict,
} from "./types.js";

type Row = Record<string, SQLInputValue>;

export const GENESIS_HASH = "0".repeat(64);
const ACTIVE: Status[] = ["claimed", "in_progress"];
const CLOSED: Status[] = ["done", "cancelled"];

export type { ImportConflict };
/** A ticket that lost its `external_key` to another ticket in an import: a local one, or one in the snapshot. */
export interface ImportTakeover {
  id: string;
  external_key: string;
  /** The ticket that holds the key when the import ends. */
  by: string;
  /** True: the local ticket is not in the snapshot and was replaced. False: it was kept, without the key. */
  removed: boolean;
  /** Links from and to a removed ticket. One that an imported ticket still has is also in `pending_links`. */
  links: ImportLink[];
}
/** `from` depends on `to`. */
export interface ImportLink {
  from: string;
  to: string;
  kind: DepKind;
}
export interface ImportResult {
  inserted: number;
  updated: number;
  skipped: number;
  conflicts: ImportConflict[];
  takeovers: ImportTakeover[];
  /** Every link still waiting for a ticket this tracker does not have, from this import or an earlier one. */
  pending_links: ImportLink[];
  /** Links an earlier import left pending, whose ticket is here now. */
  restored_links: ImportLink[];
}

/**
 * The next step for a refusal only the user can lift: ask them in this session, through the MCP approval dialog.
 * Never a second shell: a `!` command inherits the agent's actor and is refused the same way.
 */
function askUserStep(args: string): string {
  return `ask the user in this session: flow_human_action ${args} shows them an approval dialog (Accept approves); don't send them to another shell`;
}
/** The first five of `items`, and how many more there are. */
function some(items: string[]): string {
  return items.length > 5 ? `${items.slice(0, 5).join(", ")} and ${items.length - 5} more` : items.join(", ");
}
function conflictNotice(name: string, conflicts: ImportConflict[]): string {
  const rows = conflicts.map((c) => `${c.id} ${c.kept.status} v${c.kept.version} over ${c.incoming.status} v${c.incoming.version}`);
  return rows.length ? `agent-flow: ${name}: kept ${some(rows)}; check which is right\n` : "";
}
/** Label set when a ticket escalates after maxAttempts rejections; dropped when the ticket closes. */
export const NEEDS_HUMAN = "needs-human";
const OPEN_STATUSES: Status[] = STATUSES.filter((s) => !CLOSED.includes(s));

export interface StoreOptions {
  config: FlowConfig;
  /** Where `tickets.jsonl` is written when `config.autoExport` is on. */
  snapshotPath?: string | null;
  /** The private word list, read at each use (see `private-words.ts`). It throws when a configured list can't be used. */
  privateWords?: () => PrivateWords | null;
  now?: () => number;
  /** This host's identity for the `claims.home` guard. Read at claim time; defaults to `currentHost()`. */
  host?: () => string;
}

export interface TransitionOptions {
  reason?: string;
  unblockCondition?: string;
  /** Bypass owner / handoff / AC gates (humans and `system:` actors only). */
  force?: boolean;
  /**
   * Evidence that DoD passed (filled in by the caller that ran the commands). `dir` is named in a refusal and never
   * recorded: events can leave this PC (Jev), a machine path must not.
   */
  dod?: { passed: boolean; summary: string; dir?: string };
  /** The user approved this action for an agent (see HumanApproval). */
  humanApproval?: HumanApproval;
}

/**
 * A human's approval of one action an agent asked to take with their authority, collected by a surface the model cannot
 * answer for (an MCP elicitation dialog). The agent stays the event's actor; the approval is recorded beside it.
 */
export interface HumanApproval {
  by: string;
  via: string;
}

/** Event payload fields that record a human's approval beside the agent actor. */
function approvedBy(a: HumanApproval | null): { approved_by?: string; via?: string } {
  return a ? { approved_by: a.by, via: a.via } : {};
}

/** Prefix of a note an agent recorded with the user's approval: the owner's own decision, visible wherever notes are shown. */
export const OWNER_DECISION_PREFIX = "[owner decision, approved by ";

/** Does the text contain the owner-decision marker anywhere, ignoring case, whitespace and invisible format characters? */
function mentionsOwnerDecision(body: string): boolean {
  const squash = (s: string) => s.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase();
  return squash(body).includes(squash("[owner decision"));
}

/** A humanApproval counts only when a human gave it. */
function checkedApproval(a: HumanApproval | undefined): HumanApproval | null {
  if (!a) return null;
  if (actorKind(a.by) !== "human") throw new FlowError("UNAUTHORIZED", `only a human can approve on a human's behalf, not ${a.by}`);
  return a;
}

const VERDICTS: Verdict[] = ["Verified", "Failed", "Unknown", "Waived"];
const COMMENT_KINDS: CommentKind[] = ["note", "handoff", "review", "system"];

/** Ids are printed beside the tracker's own words and in commands, so they are plain tokens. */
function checkId(what: string, value: string): string {
  if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(value)) throw new FlowError("INVALID_ARGUMENT", `${what} ${token(value.slice(0, 80))} is not valid: use letters, digits, "-", "_" and "."`);
  return value;
}

function checkBranch(value: string | null | undefined): void {
  if (value && !isBranchName(value)) throw new FlowError("INVALID_ARGUMENT", `branch ${token(value.slice(0, 80))} is not a plain branch name`);
}

/** A snapshot is a file anyone can edit: refuse values the tracker itself would never write, naming the ticket. Nothing is imported then. */
function checkRecord(r: Record<string, unknown>): void {
  const id = checkId("ticket id", String(r.id));
  const oneOf = (what: string, v: unknown, allowed: readonly string[]) => {
    if (!allowed.includes(String(v))) throw new FlowError("INVALID_ARGUMENT", `snapshot ticket ${id}: ${what} ${token(String(v).slice(0, 80))} is not one of ${allowed.join(", ")}`);
  };
  oneOf("status", r.status ?? "backlog", STATUSES);
  checkBranch(r.branch as string | null);
  for (const a of (r.acceptance as Array<Record<string, unknown>>) ?? []) {
    checkId(`${id}: criterion id`, String(a.ac_id));
    oneOf("verdict", a.verdict ?? "Unknown", VERDICTS);
  }
  for (const d of (r.deps as Array<Record<string, unknown>>) ?? []) {
    checkId(`${id}: dependency id`, String(d.id));
    oneOf("dependency kind", d.kind, ["blocks", "parent", "discovered-from"]);
  }
  for (const c of (r.comments as Array<Record<string, unknown>>) ?? []) oneOf("note kind", c.kind, COMMENT_KINDS);
}

export type EventListener = (event: FlowEvent) => void;

export function actorKind(actor: string): ActorKind {
  if (actor.startsWith("human:")) return "human";
  if (actor.startsWith("system:")) return "system";
  return "agent";
}

const iso = (ms: unknown): string | null => (typeof ms === "number" ? new Date(ms).toISOString() : null);
const json = <T>(text: unknown, fallback: T): T => {
  if (typeof text !== "string") return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

/**
 * The tracker. All mutations run inside `BEGIN IMMEDIATE` transactions, so concurrent agents
 * (separate processes on one SQLite file) serialise on the write lock: a claim is atomic.
 */
export class FlowStore {
  readonly db: DatabaseSync;
  readonly config: FlowConfig;
  private readonly snapshotPath: string | null;
  /** For what gets written: throws when a configured list can't be used, so no private name goes out. */
  readonly privateWords: () => PrivateWords | null;
  private readonly now: () => number;
  private readonly host: () => string;
  private readonly listeners = new Set<EventListener>();
  private pending: FlowEvent[] = [];
  private depth = 0;
  private dirty = false;
  private exportPending = false;
  private lastNotice = "";
  /** The conflicts the last snapshot write named on stderr. */
  private lastConflicts = "";

  constructor(db: DatabaseSync, opts: StoreOptions) {
    this.db = db;
    this.config = opts.config;
    this.snapshotPath = opts.snapshotPath ?? null;
    this.privateWords = opts.privateWords ?? (() => null);
    this.now = opts.now ?? Date.now;
    this.host = opts.host ?? (() => currentHost());
  }

  static open(file: string, opts: StoreOptions): FlowStore {
    return new FlowStore(openDatabase(file), opts);
  }

  close(): void {
    this.db.close();
  }

  /** For a long-running process: throws when a newer version has migrated the database since it was opened. */
  assertCurrent(): void {
    assertNotNewer(this.db);
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ───────────────────────────── transactions & events ─────────────────────────────

  /** Run `fn` in one write transaction. Nested calls join the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.depth = 1;
    let result: T;
    try {
      assertNotNewer(this.db);
      result = fn();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      this.pending = [];
      this.dirty = false;
      throw err;
    } finally {
      this.depth = 0;
    }
    const events = this.pending;
    this.pending = [];
    const dirty = this.dirty;
    this.dirty = false;
    if ((dirty || this.exportPending) && this.config.autoExport && this.snapshotPath) this.exportAfterCommit(this.snapshotPath);
    for (const event of events) for (const l of this.listeners) safeCall(l, event);
    return result;
  }

  private emit(action: string, actor: string, ticketId: string | null, payload: Record<string, unknown> = {}): FlowEvent {
    const last = this.db.prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get() as
      | { seq: number; hash: string }
      | undefined;
    const prev = last?.hash ?? GENESIS_HASH;
    const seq = (last?.seq ?? 0) + 1;
    const ts = this.now();
    const kind = actorKind(actor);
    const hash = eventHash(prev, { seq, ts, actor, actor_kind: kind, action, ticket_id: ticketId, payload });
    this.db
      .prepare(
        "INSERT INTO events (seq, ts, actor, actor_kind, action, ticket_id, payload, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(seq, ts, actor, kind, action, ticketId, JSON.stringify(payload), prev, hash);
    const event: FlowEvent = {
      seq,
      ts: new Date(ts).toISOString(),
      actor,
      actor_kind: kind,
      action,
      ticket_id: ticketId,
      payload,
      prev_hash: prev,
      hash,
    };
    this.pending.push(event);
    this.dirty = true;
    return event;
  }

  /** Append an audited event from an integration (loop iterations, mirror syncs, swarm reviews). */
  record(action: string, actor: string, ticketId: string | null, payload: Record<string, unknown> = {}): FlowEvent {
    if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*$/.test(action)) throw new FlowError("INVALID_ARGUMENT", `bad event action ${action}`);
    return this.tx(() => this.emit(action, actor, ticketId && this.exists(ticketId) ? ticketId : null, payload));
  }

  // ───────────────────────────────── reads ─────────────────────────────────

  private row(id: string): Row {
    const row = this.db.prepare("SELECT * FROM tickets WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new FlowError("NOT_FOUND", `ticket ${id} not found`, { nextSteps: ["agent-flow list"] });
    return row;
  }

  exists(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM tickets WHERE id = ?").get(id);
  }

  private hydrate(rows: Row[]): Ticket[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    const marks = ids.map(() => "?").join(",");
    const deps = this.db
      .prepare(
        `SELECT d.ticket_id, d.depends_on, d.kind, t.status FROM deps d JOIN tickets t ON t.id = d.depends_on
         WHERE d.ticket_id IN (${marks})`,
      )
      .all(...ids) as Array<{ ticket_id: string; depends_on: string; kind: string; status: string }>;
    const pending = this.db
      .prepare(`SELECT ticket_id, depends_on FROM pending_deps WHERE ticket_id IN (${marks}) AND kind = 'blocks' ORDER BY depends_on`)
      .all(...ids) as Array<{ ticket_id: string; depends_on: string }>;
    const acs = this.db
      .prepare(
        `SELECT ticket_id, COUNT(*) AS total, SUM(verdict = 'Verified') AS verified, SUM(verdict = 'Waived') AS waived FROM acceptance_criteria
         WHERE ticket_id IN (${marks}) GROUP BY ticket_id`,
      )
      .all(...ids) as Array<{ ticket_id: string; total: number; verified: number; waived: number }>;
    for (const a of acs) if (a.waived) a.verified += this.acceptance(a.ticket_id).filter((x) => x.waived_by).length;
    const acMap = new Map(acs.map((a) => [a.ticket_id, a]));
    return rows.map((r) => {
      const id = String(r.id);
      const mine = deps.filter((d) => d.ticket_id === id);
      const ac = acMap.get(id);
      return {
        id,
        type: String(r.type),
        title: String(r.title),
        body: String(r.body ?? ""),
        status: r.status as Status,
        priority: String(r.priority),
        lane: String(r.lane),
        labels: json<string[]>(r.labels, []),
        scope_paths: json<string[]>(r.scope_paths, []),
        owner: (r.owner as string | null) ?? null,
        lease_until: iso(r.lease_until),
        claimed_at: iso(r.claimed_at),
        attempts: Number(r.attempts ?? 0),
        rework_count: Number(r.rework_count ?? 0),
        blocked_reason: (r.blocked_reason as string | null) ?? null,
        unblock_condition: (r.unblock_condition as string | null) ?? null,
        spec_ref: (r.spec_ref as string | null) ?? null,
        branch: (r.branch as string | null) ?? null,
        github_issue: (r.github_issue as number | null) ?? null,
        pr_url: (r.pr_url as string | null) ?? null,
        external_key: (r.external_key as string | null) ?? null,
        created_by: String(r.created_by),
        created_at: iso(r.created_at) ?? "",
        updated_at: iso(r.updated_at) ?? "",
        closed_at: iso(r.closed_at),
        version: Number(r.version ?? 1),
        parent: mine.find((d) => d.kind === "parent")?.depends_on ?? null,
        // A blocker that is not here yet counts as open: its status is unknown.
        blocked_by: [...mine.filter((d) => d.kind === "blocks" && !CLOSED.includes(d.status as Status)), ...pending.filter((d) => d.ticket_id === id)].map(
          (d) => d.depends_on,
        ),
        ac_total: Number(ac?.total ?? 0),
        ac_verified: Number(ac?.verified ?? 0),
      };
    });
  }

  get(id: string): Ticket {
    return this.hydrate([this.row(id)])[0];
  }

  /**
   * A ticket's criteria, with the owner's say on each one read from the event log. The row alone proves nothing: an import
   * writes rows from a file anyone can edit. So a waiver or an addition counts as the owner's only while the latest event on
   * that criterion records it for the text (and, for a waiver, the reason) the row still has.
   */
  private acceptance(id: string): AcceptanceCriterion[] {
    const latest = new Map<string, { verdict?: string; text?: string; reason?: string; by: string | null }>();
    const added = new Map<string, { text?: string; by: string | null }>();
    const events = this.db
      .prepare("SELECT actor, action, payload FROM events WHERE ticket_id = ? AND action IN ('ac.added','ac.verified') ORDER BY seq")
      .all(id) as Array<{ actor: string; action: string; payload: string }>;
    for (const e of events) {
      const p = json<{ ac_id?: string; verdict?: string; text?: string; reason?: string; approved_by?: string }>(e.payload, {});
      if (!p.ac_id) continue;
      const by = [p.approved_by, e.actor].find((a) => a && actorKind(a) === "human") ?? null;
      if (e.action === "ac.added") added.set(p.ac_id, { text: p.text, by });
      latest.set(p.ac_id, { verdict: e.action === "ac.verified" ? p.verdict : undefined, text: p.text, reason: p.reason, by });
    }
    return (
      this.db
        .prepare("SELECT ac_id, text, verdict, evidence, updated_at FROM acceptance_criteria WHERE ticket_id = ? ORDER BY rowid")
        .all(id) as Row[]
    ).map((r) => {
      const ac: AcceptanceCriterion = {
        ac_id: String(r.ac_id),
        text: String(r.text),
        verdict: r.verdict as Verdict,
        evidence: (r.evidence as string | null) ?? null,
        updated_at: iso(r.updated_at) ?? "",
      };
      const w = latest.get(ac.ac_id);
      if (ac.verdict === "Waived" && w?.verdict === "Waived" && w.by && w.text === ac.text && w.reason === ac.evidence) ac.waived_by = w.by;
      const a = added.get(ac.ac_id);
      if (a?.by && a.text === ac.text) ac.added_by_owner = a.by;
      return ac;
    });
  }

  detail(id: string, opts: { events?: number } = {}): TicketDetail {
    const ticket = this.get(id);
    const acceptance = this.acceptance(id);
    const ref = (sql: string): DepRef[] =>
      (this.db.prepare(sql).all(id) as Row[]).map((r) => ({
        id: String(r.id),
        kind: r.kind as DepKind,
        title: String(r.title),
        status: r.status as Status,
      }));
    const depends_on = ref(
      "SELECT t.id, d.kind, t.title, t.status FROM deps d JOIN tickets t ON t.id = d.depends_on WHERE d.ticket_id = ? AND d.kind != 'parent'",
    );
    const pending_deps = (
      this.db.prepare("SELECT depends_on, kind FROM pending_deps WHERE ticket_id = ? ORDER BY depends_on, kind").all(id) as Array<{ depends_on: string; kind: DepKind }>
    ).map((r) => ({ id: r.depends_on, kind: r.kind }));
    const dependents = ref(
      "SELECT t.id, d.kind, t.title, t.status FROM deps d JOIN tickets t ON t.id = d.ticket_id WHERE d.depends_on = ? AND d.kind != 'parent'",
    );
    const children = ref(
      "SELECT t.id, d.kind, t.title, t.status FROM deps d JOIN tickets t ON t.id = d.ticket_id WHERE d.depends_on = ? AND d.kind = 'parent'",
    );
    // The owner-decision flag comes from the event log's record of a human approval, never from the note's text.
    const decided = this.ownerDecisionIds(id);
    const comments = this.comments(id).map((c) => (decided.has(c.id) ? { ...c, owner_decision: true } : c));
    const sessions = this.sessions(id);
    const events = this.events({ ticketId: id, limit: opts.events ?? 100, order: "desc" }).reverse();
    return { ...ticket, acceptance, depends_on, pending_deps, dependents, children, comments, sessions, events };
  }

  comments(id: string): Comment[] {
    return (this.db.prepare("SELECT * FROM comments WHERE ticket_id = ? ORDER BY id").all(id) as Row[]).map((r) => ({
      id: Number(r.id),
      kind: r.kind as CommentKind,
      actor: String(r.actor),
      body: String(r.body),
      created_at: iso(r.created_at) ?? "",
    }));
  }

  sessions(id?: string): SessionRecord[] {
    const rows = (
      id
        ? this.db.prepare("SELECT * FROM sessions WHERE ticket_id = ? ORDER BY id").all(id)
        : this.db.prepare("SELECT * FROM sessions ORDER BY id DESC LIMIT 200").all()
    ) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      ticket_id: (r.ticket_id as string | null) ?? null,
      session_id: String(r.session_id),
      harness: (r.harness as string | null) ?? null,
      actor: (r.actor as string | null) ?? null,
      transcript_path: (r.transcript_path as string | null) ?? null,
      branch: (r.branch as string | null) ?? null,
      commit_range: (r.commit_range as string | null) ?? null,
      reason: (r.reason as string | null) ?? null,
      started_at: iso(r.started_at) ?? "",
      ended_at: iso(r.ended_at),
    }));
  }

  list(filter: ListFilter = {}): Ticket[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.status) {
      const list = Array.isArray(filter.status) ? filter.status : [filter.status];
      where.push(`status IN (${list.map(() => "?").join(",")})`);
      args.push(...list);
    } else if (!filter.includeClosed) {
      where.push("status != 'cancelled'");
    }
    if (filter.owner) {
      where.push("owner = ?");
      args.push(filter.owner);
    }
    if (filter.lane) {
      where.push("lane = ?");
      args.push(filter.lane);
    }
    if (filter.type) {
      where.push("type = ?");
      args.push(filter.type);
    }
    if (filter.label) {
      where.push("EXISTS (SELECT 1 FROM json_each(tickets.labels) WHERE value = ?)");
      args.push(filter.label);
    }
    if (filter.epic) {
      where.push("EXISTS (SELECT 1 FROM deps WHERE deps.ticket_id = tickets.id AND deps.kind = 'parent' AND deps.depends_on = ?)");
      args.push(filter.epic);
    }
    if (filter.query) {
      where.push("(title LIKE ? OR body LIKE ? OR id = ?)");
      args.push(`%${filter.query}%`, `%${filter.query}%`, filter.query);
    }
    const sql = `SELECT * FROM tickets ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY CASE lane WHEN 'expedite' THEN 0 ELSE 1 END, priority, created_at LIMIT ?`;
    args.push(filter.limit ?? 1000);
    return this.hydrate(this.db.prepare(sql).all(...args) as Row[]);
  }

  /** The ready queue: `ready`, not an epic, every `blocks` dependency here and closed, no live lease. */
  ready(filter: ReadyFilter = {}): Ticket[] {
    const now = this.now();
    const where = [
      "t.status = 'ready'",
      "t.type != 'epic'",
      "(t.owner IS NULL OR t.lease_until IS NULL OR t.lease_until < ?)",
      `NOT EXISTS (SELECT 1 FROM deps d JOIN tickets b ON b.id = d.depends_on
        WHERE d.ticket_id = t.id AND d.kind = 'blocks' AND b.status NOT IN ('done','cancelled'))`,
      "NOT EXISTS (SELECT 1 FROM pending_deps p WHERE p.ticket_id = t.id AND p.kind = 'blocks')",
    ];
    const args: SQLInputValue[] = [now];
    if (filter.label) {
      where.push("EXISTS (SELECT 1 FROM json_each(t.labels) WHERE value = ?)");
      args.push(filter.label);
    }
    if (filter.lane) {
      where.push("t.lane = ?");
      args.push(filter.lane);
    }
    if (filter.epic) {
      where.push("EXISTS (SELECT 1 FROM deps p WHERE p.ticket_id = t.id AND p.kind = 'parent' AND p.depends_on = ?)");
      args.push(filter.epic);
    }
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tickets t WHERE ${where.join(" AND ")}
         ORDER BY CASE t.lane WHEN 'expedite' THEN 0 ELSE 1 END, t.priority, t.created_at LIMIT ?`,
      )
      .all(...args, filter.limit ?? 100) as Row[];
    let tickets = this.hydrate(rows);
    if (filter.skills && filter.skills.length > 0) {
      // Skill routing: a ticket labelled `skill:<x>` only goes to agents that advertise <x>.
      const skills = new Set(filter.skills);
      tickets = tickets.filter((t) => {
        const needed = t.labels.filter((l) => l.startsWith("skill:")).map((l) => l.slice(6));
        return needed.every((s) => skills.has(s));
      });
    }
    return tickets;
  }

  events(opts: { since?: number; ticketId?: string; limit?: number; order?: "asc" | "desc" } = {}): FlowEvent[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (opts.since !== undefined) {
      where.push("seq > ?");
      args.push(opts.since);
    }
    if (opts.ticketId) {
      where.push("ticket_id = ?");
      args.push(opts.ticketId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY seq ${opts.order === "desc" ? "DESC" : "ASC"} LIMIT ?`,
      )
      .all(...args, opts.limit ?? 200) as Row[];
    return rows.map(eventFromRow);
  }

  lastSeq(): number {
    const row = this.db.prepare("SELECT MAX(seq) AS seq FROM events").get() as { seq: number | null };
    return row.seq ?? 0;
  }

  // ───────────────────────────────── writes ─────────────────────────────────

  /**
   * The ticket with this `external_key`. An import may have brought the key with its private words replaced. Then the list
   * is needed to recognise it, and a list that can't be used throws: guessing would create the ticket a second time.
   */
  idByExternalKey(key: string): string | null {
    const find = (k: string) => (this.db.prepare("SELECT id FROM tickets WHERE external_key = ?").get(k) as { id: string } | undefined)?.id ?? null;
    const replaced = () => this.db.prepare("SELECT 1 FROM tickets WHERE instr(external_key, ?) > 0 LIMIT 1").get(PLACEHOLDER_PREFIX);
    return find(key) ?? (replaced() ? find(this.privateWords()?.scrub(key) ?? key) : null);
  }

  create(input: CreateTicketInput, actor: string): Ticket {
    const title = input.title?.trim();
    if (!title) throw new FlowError("INVALID_ARGUMENT", "title is required");
    checkEnum("type", input.type, TICKET_TYPES);
    checkEnum("priority", input.priority, PRIORITIES);
    checkEnum("lane", input.lane, LANES);
    return this.tx(() => {
      if (input.external_key) {
        const existing = this.idByExternalKey(input.external_key);
        if (existing) return this.get(existing);
      }
      let id = input.id !== undefined ? checkId("ticket id", input.id) : newTicketId(this.config.prefix);
      if (input.id && this.exists(input.id)) throw new FlowError("INVALID_ARGUMENT", `ticket ${input.id} already exists`);
      while (this.exists(id)) id = newTicketId(this.config.prefix);
      const now = this.now();
      const type = input.type ?? "feature";
      const lane = input.lane ?? (type === "bug" ? "bug" : type === "chore" ? "maintenance" : "feature");
      this.db
        .prepare(
          `INSERT INTO tickets (id, type, title, body, status, priority, lane, labels, scope_paths, spec_ref, external_key,
             created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          type,
          title,
          input.body ?? "",
          input.status ?? "backlog",
          input.priority ?? "p2",
          lane,
          JSON.stringify(uniq(input.labels ?? [])),
          JSON.stringify(uniq(input.scope_paths ?? [])),
          input.spec_ref ?? null,
          input.external_key ?? null,
          actor,
          now,
          now,
        );
      (input.acceptance ?? []).forEach((ac, i) => {
        const text = typeof ac === "string" ? ac : ac.text;
        const acId = checkId("criterion id", (typeof ac === "string" ? undefined : ac.ac_id) ?? `AC-${i + 1}`);
        this.db
          .prepare("INSERT INTO acceptance_criteria (ticket_id, ac_id, text, updated_at) VALUES (?,?,?,?)")
          .run(id, acId, text, now);
      });
      this.emit("ticket.created", actor, id, { title, type, status: input.status ?? "backlog" });
      if (input.parent) this.addDep(id, input.parent, "parent", actor);
      for (const dep of input.depends_on ?? []) this.addDep(id, dep, "blocks", actor);
      if (input.discovered_from) {
        this.addDep(id, input.discovered_from, "discovered-from", actor);
        this.insertComment(input.discovered_from, "system", actor, `Discovered follow-up work: ${id} — ${title}`);
      }
      return this.get(id);
    });
  }

  update(id: string, patch: UpdateTicketInput, actor: string, expectedVersion?: number): Ticket {
    checkEnum("type", patch.type, TICKET_TYPES);
    checkEnum("priority", patch.priority, PRIORITIES);
    checkEnum("lane", patch.lane, LANES);
    checkBranch(patch.branch);
    return this.tx(() => {
      const row = this.row(id);
      if (expectedVersion !== undefined && Number(row.version) !== expectedVersion) {
        throw new FlowError("VERSION_CONFLICT", `ticket ${id} is at version ${row.version}, expected ${expectedVersion}`, {
          retryable: true,
          nextSteps: [`agent-flow show ${id}`],
        });
      }
      const sets: string[] = [];
      const args: SQLInputValue[] = [];
      const changed: Record<string, unknown> = {};
      const set = (col: string, value: SQLInputValue, display: unknown = value) => {
        sets.push(`${col} = ?`);
        args.push(value);
        changed[col] = display;
      };
      for (const col of ["title", "body", "type", "priority", "lane", "spec_ref", "branch", "github_issue", "pr_url"] as const) {
        const v = patch[col];
        if (v !== undefined) set(col, v as SQLInputValue, col === "body" ? `${String(v).length} chars` : v);
      }
      if (patch.scope_paths) set("scope_paths", JSON.stringify(uniq(patch.scope_paths)), patch.scope_paths);
      if (patch.labels || patch.add_labels || patch.remove_labels) {
        let labels = patch.labels ?? json<string[]>(row.labels, []);
        labels = uniq([...labels, ...(patch.add_labels ?? [])]).filter((l) => !(patch.remove_labels ?? []).includes(l));
        set("labels", JSON.stringify(labels), labels);
      }
      if (sets.length === 0) return this.get(id);
      sets.push("updated_at = ?", "version = version + 1");
      args.push(this.now());
      this.db.prepare(`UPDATE tickets SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
      this.emit("ticket.updated", actor, id, { changed });
      return this.get(id);
    });
  }

  addAcceptance(id: string, text: string, actor: string, acId?: string, opts: { humanApproval?: HumanApproval } = {}): AcceptanceCriterion {
    const approval = checkedApproval(opts.humanApproval);
    if (acId !== undefined) checkId("criterion id", acId);
    return this.tx(() => {
      this.row(id);
      // One past the highest number, not the count: after a gap the count names a criterion that exists, and REPLACE would drop it.
      const ids = this.db.prepare("SELECT ac_id FROM acceptance_criteria WHERE ticket_id = ?").all(id) as Array<{ ac_id: string }>;
      const ac = acId ?? `AC-${Math.max(0, ...ids.map((r) => Number(/^AC-(\d+)/.exec(r.ac_id)?.[1] ?? 0))) + 1}`;
      this.db
        .prepare("INSERT OR REPLACE INTO acceptance_criteria (ticket_id, ac_id, text, updated_at) VALUES (?,?,?,?)")
        .run(id, ac, text, this.now());
      this.touch(id);
      this.emit("ac.added", actor, id, { ac_id: ac, text, ...approvedBy(approval) });
      return this.detail(id).acceptance.find((a) => a.ac_id === ac)!;
    });
  }

  /**
   * Record a verdict. `Verified` requires evidence (framework validate-implementation rule). `Waived` is the owner's call: only a
   * human, or an agent carrying their approval, may set it, and the evidence is the reason.
   */
  verifyAcceptance(
    id: string,
    acId: string,
    verdict: Verdict,
    evidence: string | null,
    actor: string,
    /** `expectText`: the criterion's text the approver saw; the verdict lands only if it is still that text. */
    opts: { humanApproval?: HumanApproval; expectText?: string } = {},
  ): AcceptanceCriterion {
    if (!VERDICTS.includes(verdict)) throw new FlowError("INVALID_ARGUMENT", `bad verdict ${verdict}`);
    if (verdict === "Verified" && !evidence?.trim()) {
      throw new FlowError("INVALID_ARGUMENT", "Verified needs evidence (test output, command, file:line)");
    }
    const approval = checkedApproval(opts.humanApproval);
    if (verdict === "Waived") {
      if (actorKind(actor) !== "human" && !approval) {
        throw new FlowError("UNAUTHORIZED", "only the owner can waive a criterion", {
          nextSteps: ["ask the user: flow_human_action {action: \"ac_verdict\", verdict: \"Waived\"} shows them a dialog"],
        });
      }
      if (!evidence?.trim()) throw new FlowError("INVALID_ARGUMENT", "Waived needs a reason (--evidence)");
    }
    return this.tx(() => {
      if (opts.expectText !== undefined) {
        const cur = this.db.prepare("SELECT text FROM acceptance_criteria WHERE ticket_id = ? AND ac_id = ?").get(id, acId) as { text: string } | undefined;
        if (!cur) throw new FlowError("NOT_FOUND", `${acId} not found on ${id}`);
        if (cur.text !== opts.expectText) {
          throw new FlowError("VERSION_CONFLICT", `${acId} on ${id} changed after it was shown for approval; nothing recorded`, {
            nextSteps: ["show the user the current criterion and ask again"],
          });
        }
      }
      const res = this.db
        .prepare("UPDATE acceptance_criteria SET verdict = ?, evidence = ?, updated_at = ? WHERE ticket_id = ? AND ac_id = ?")
        .run(verdict, evidence, this.now(), id, acId);
      if (res.changes !== 1) throw new FlowError("NOT_FOUND", `${acId} not found on ${id}`);
      this.touch(id);
      const after = this.acceptance(id).find((a) => a.ac_id === acId)!;
      // A waiver covers this text for this reason only, so the event says which.
      const waiver = verdict === "Waived" ? { text: after.text, reason: evidence } : {};
      this.emit("ac.verified", actor, id, { ac_id: acId, verdict, ...waiver, ...approvedBy(approval) });
      return this.acceptance(id).find((a) => a.ac_id === acId)!;
    });
  }

  addDep(id: string, dependsOn: string, kind: DepKind, actor: string): void {
    if (id === dependsOn) throw new FlowError("CYCLE", "a ticket cannot depend on itself");
    if (!["blocks", "parent", "discovered-from"].includes(kind)) throw new FlowError("INVALID_ARGUMENT", `bad dep kind ${kind}`);
    this.tx(() => {
      this.row(id);
      this.row(dependsOn);
      if (kind !== "discovered-from" && this.reaches(dependsOn, id, kind)) {
        throw new FlowError("CYCLE", `${id} → ${dependsOn} would create a ${kind} cycle`);
      }
      if (kind === "parent") {
        for (const table of ["deps", "pending_deps"]) this.db.prepare(`DELETE FROM ${table} WHERE ticket_id = ? AND kind = 'parent'`).run(id);
      }
      const res = this.db
        .prepare("INSERT OR IGNORE INTO deps (ticket_id, depends_on, kind, created_at) VALUES (?,?,?,?)")
        .run(id, dependsOn, kind, this.now());
      if (res.changes === 1) {
        this.touch(id);
        this.emit("dep.added", actor, id, { depends_on: dependsOn, kind });
      }
    });
  }

  removeDep(id: string, dependsOn: string, kind: DepKind, actor: string): void {
    this.tx(() => {
      let removed = 0;
      for (const table of ["deps", "pending_deps"]) {
        removed += Number(this.db.prepare(`DELETE FROM ${table} WHERE ticket_id = ? AND depends_on = ? AND kind = ?`).run(id, dependsOn, kind).changes);
      }
      if (removed) {
        this.touch(id);
        this.emit("dep.removed", actor, id, { depends_on: dependsOn, kind });
      }
    });
  }

  /** Does `from` reach `to` following edges of `kind`? */
  private reaches(from: string, to: string, kind: DepKind): boolean {
    const seen = new Set<string>();
    const stack = [from];
    const next = this.db.prepare("SELECT depends_on FROM deps WHERE ticket_id = ? AND kind = ?");
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === to) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const r of next.all(cur, kind) as Array<{ depends_on: string }>) stack.push(r.depends_on);
    }
    return false;
  }

  comment(id: string, kind: CommentKind, body: string, actor: string, opts: { humanApproval?: HumanApproval } = {}): Comment {
    if (!body.trim()) throw new FlowError("INVALID_ARGUMENT", "comment body is empty");
    if (!COMMENT_KINDS.includes(kind)) throw new FlowError("INVALID_ARGUMENT", `bad comment kind ${kind}`);
    const approval = checkedApproval(opts.humanApproval);
    if (approval && kind !== "note") throw new FlowError("INVALID_ARGUMENT", "an owner decision is a note");
    // Only the store writes the marker: an agent typing it would pass its own words off as the owner's.
    if (!approval && actorKind(actor) !== "human" && mentionsOwnerDecision(body)) {
      throw new FlowError("UNAUTHORIZED", "only a note the user approved can be marked as an owner decision", {
        nextSteps: ["ask the user: flow_human_action {action: \"note\"} shows them a dialog"],
      });
    }
    // The agent stays the comment's actor; the prefix carries the owner's approval into show, the brief and exports.
    const text = approval ? `${OWNER_DECISION_PREFIX}${approval.by} via ${approval.via}] ${body}` : body;
    return this.tx(() => {
      this.row(id);
      const c = this.insertComment(id, kind, actor, text);
      this.touch(id);
      this.emit(kind === "handoff" ? "handoff.written" : "comment.added", actor, id, {
        kind,
        comment_id: c.id,
        length: text.length,
        ...(approval ? { owner_decision: true, ...approvedBy(approval) } : {}),
      });
      return c;
    });
  }

  /**
   * Ids of the notes a human approved as their own decision. Read from the append-only event log, which only
   * `comment()` with a checked approval writes, never from the note's text.
   */
  ownerDecisionIds(id: string): Set<number> {
    const rows = this.db
      .prepare("SELECT actor, payload FROM events WHERE ticket_id = ? AND action = 'comment.added' ORDER BY seq")
      .all(id) as Array<{ actor: string; payload: string }>;
    const ids = new Set<number>();
    for (const r of rows) {
      const p = json<{ comment_id?: number; owner_decision?: boolean; approved_by?: string }>(r.payload, {});
      if (p.owner_decision === true && typeof p.comment_id === "number" && p.approved_by && actorKind(p.approved_by) === "human") ids.add(p.comment_id);
    }
    return ids;
  }

  private insertComment(id: string, kind: CommentKind, actor: string, body: string): Comment {
    const now = this.now();
    const res = this.db
      .prepare("INSERT INTO comments (ticket_id, kind, actor, body, created_at) VALUES (?,?,?,?,?)")
      .run(id, kind, actor, body, now);
    return { id: Number(res.lastInsertRowid), kind, actor, body, created_at: new Date(now).toISOString() };
  }

  private touch(id: string): void {
    this.db.prepare("UPDATE tickets SET updated_at = ?, version = version + 1 WHERE id = ?").run(this.now(), id);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  private activeCount(owner: string): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM tickets WHERE owner = ? AND status IN ('claimed','in_progress')`)
        .get(owner) as { n: number }
    ).n;
  }

  private columnCount(status: Status): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE status = ? AND type != 'epic'").get(status) as { n: number }).n;
  }

  /**
   * Atomically claim `id`, or (when `id` is null) the head of the ready queue.
   * Fails with CLAIM_CONFLICT if another agent won, WIP_LIMIT if the agent is at its limit.
   */
  claim(id: string | null, actor: string, opts: { filter?: ReadyFilter; leaseMinutes?: number } = {}): Ticket {
    this.assertClaimHome();
    return this.tx(() => {
      this.reapInTx();
      const perAgent = this.config.wip.perAgent;
      if (actorKind(actor) === "agent" && this.activeCount(actor) >= perAgent) {
        const mine = this.list({ owner: actor, status: ACTIVE }).map((t) => t.id);
        throw new FlowError("WIP_LIMIT", `${actor} already holds ${mine.length} active ticket(s) (limit ${perAgent})`, {
          details: { active: mine },
          nextSteps: mine.map((t) => `agent-flow submit ${t}  # or: agent-flow release ${t}`),
        });
      }
      const claimedLimit = this.config.wip.columns.in_progress;
      if (claimedLimit !== undefined && this.columnCount("claimed") + this.columnCount("in_progress") >= claimedLimit) {
        throw new FlowError("WIP_LIMIT", `in-progress column is at its WIP limit (${claimedLimit})`, {
          retryable: true,
          nextSteps: ["review or finish in-flight work first"],
        });
      }
      let target = id;
      if (!target) {
        const head = this.ready({ ...opts.filter, limit: 1 })[0];
        if (!head) throw new FlowError("NOT_FOUND", "ready queue is empty", { nextSteps: ["agent-flow list --status backlog", "agent-flow promote <id>"] });
        target = head.id;
      } else {
        const t = this.get(target);
        if (t.status !== "ready") {
          throw new FlowError(t.status === "claimed" || t.status === "in_progress" ? "CLAIM_CONFLICT" : "INVALID_TRANSITION",
            `${target} is ${t.status}${t.owner ? ` (owner ${t.owner})` : ""}, not ready`, { details: { owner: t.owner } });
        }
        if (t.blocked_by.length) {
          const missing = t.blocked_by.filter((b) => !this.exists(b));
          const why = missing.length ? ` (not in this tracker yet: ${missing.join(", ")})` : "";
          throw new FlowError("BLOCKED_BY_DEPENDENCY", `${target} is blocked by ${t.blocked_by.join(", ")}${why}`, {
            details: { blocked_by: t.blocked_by },
            nextSteps: missing.length
              ? [
                  `agent-flow import <file>  # a tickets.jsonl that has ${missing.join(", ")}`,
                  ...missing.map((b) => `agent-flow dep rm ${target} ${b}  # only if ${target} does not need it`),
                ]
              : [],
          });
        }
        if (t.type === "epic") throw new FlowError("INVALID_ARGUMENT", "epics are not claimable; claim a child ticket");
      }
      const now = this.now();
      const lease = now + (opts.leaseMinutes ?? this.config.leaseMinutes) * 60_000;
      // Compare-and-set: only one writer can flip ready → claimed.
      const res = this.db
        .prepare(
          `UPDATE tickets SET status = 'claimed', owner = ?, lease_until = ?, claimed_at = ?, updated_at = ?, version = version + 1
           WHERE id = ? AND status = 'ready' AND (owner IS NULL OR lease_until IS NULL OR lease_until < ?)`,
        )
        .run(actor, lease, now, now, target, now);
      if (res.changes !== 1) throw new FlowError("CLAIM_CONFLICT", `${target} was claimed by someone else`, { retryable: true });
      this.seenAgent(actor);
      this.emit("ticket.claimed", actor, target, { lease_until: new Date(lease).toISOString() });
      this.recomputeParent(target, actor);
      return this.get(target);
    });
  }

  /**
   * With `claims.home` set, only that host may claim (ADR 0002, rollout step 1): each PC has its own flow.db, so two
   * hosts claiming the same ticket would race and the snapshot merge would silently keep one. Only new claims are
   * refused; heartbeat, release and the rest of the lifecycle of a held ticket are not.
   */
  private assertClaimHome(): void {
    const home = this.config.claims.home;
    if (!home) return;
    const host = this.host();
    if (sameHost(home, host)) return;
    throw new FlowError("NOT_CLAIM_HOME", `claims for this project are made on its claim home ${home}; this host is ${host}`, {
      details: { home, host },
      nextSteps: [
        `claim on ${home}`,
        `if this host is ${home} under another name: set AGENT_FLOW_HOST=${home}`,
        "to move the claim home: agent-flow config set claims.home <host>",
      ],
    });
  }

  heartbeat(id: string, actor: string, leaseMinutes?: number): Ticket {
    return this.tx(() => {
      const t = this.get(id);
      if (!ACTIVE.includes(t.status)) throw new FlowError("INVALID_TRANSITION", `${id} is ${t.status}; nothing to heartbeat`);
      if (t.owner !== actor) throw new FlowError("NOT_OWNER", `${id} is owned by ${t.owner}`);
      const lease = this.now() + (leaseMinutes ?? this.config.leaseMinutes) * 60_000;
      this.db.prepare("UPDATE tickets SET lease_until = ? WHERE id = ?").run(lease, id);
      this.seenAgent(actor);
      // Heartbeats are not audit-worthy individually; no event (keeps the log readable).
      return this.get(id);
    });
  }

  /**
   * The lease a transition hands out: now + leaseMinutes, unless the ticket already holds a lease that ends later
   * (`claim --lease 180`, a long heartbeat). Never shorten it, or the reaper expires long work early.
   */
  private keepLongerLease(t: Ticket, now: number): number {
    const fresh = now + this.config.leaseMinutes * 60_000;
    const current = t.lease_until ? Date.parse(t.lease_until) : Number.NaN;
    return Number.isFinite(current) && current > fresh ? current : fresh;
  }

  /** Apply a lifecycle action. See `states.ts` for the transition table. */
  transition(id: string, action: Action, actor: string, opts: TransitionOptions = {}): Ticket {
    if (action === "claim") return this.claim(id, actor);
    const rule = RULES[action];
    if (!rule) throw new FlowError("INVALID_ARGUMENT", `unknown action ${action}`);
    return this.tx(() => {
      const t = this.get(id);
      const approval = checkedApproval(opts.humanApproval);
      const privileged = actorKind(actor) !== "agent" || !!approval;
      const force = !!opts.force && privileged;
      if (opts.force && !privileged) {
        throw new FlowError("UNAUTHORIZED", "only human:/system: actors may --force", {
          nextSteps:
            action === "approve" || action === "close"
              ? [askUserStep(`{"id":"${id}","action":"${action}","force":true,"reason":"…"}`)]
              : action === "unblock" // A status set directly would leave the needs-human escalation standing.
                ? [askUserStep(`{"id":"${id}","action":"unblock","reason":"…"}`)]
                : [askUserStep(`{"id":"${id}","action":"set_status","status":"<status>","reason":"…"}`)],
        });
      }
      if (!canTransition(action, t.status)) {
        throw new FlowError("INVALID_TRANSITION", `cannot ${action} ${id}: it is ${t.status}`, {
          details: { from: t.status, allowed_from: rule.from },
        });
      }
      if (rule.ownerOnly && t.owner && t.owner !== actor && !privileged) {
        throw new FlowError("NOT_OWNER", `${id} is owned by ${t.owner}; ${actor} cannot ${action} it`);
      }
      if (rule.needsReason && !opts.reason?.trim()) throw new FlowError("INVALID_ARGUMENT", `${action} requires a reason`);
      if (t.type === "epic" && ["submit", "close", "start", "release"].includes(action)) {
        throw new FlowError("INVALID_ARGUMENT", `epics move automatically from their children; cannot ${action}`);
      }
      const now = this.now();
      const sets: Record<string, SQLInputValue> = { updated_at: now };
      let to: Status = rule.to === "dynamic" ? (t.owner ? "in_progress" : "ready") : rule.to;
      let event = `ticket.${pastTense(action)}`;
      const payload: Record<string, unknown> = { from: t.status };
      if (opts.reason) payload.reason = opts.reason;
      if (approval) Object.assign(payload, { approved_by: approval.by, via: approval.via, ...(opts.force ? { force: true } : {}) });

      switch (action) {
        case "start":
          sets.lease_until = this.keepLongerLease(t, now);
          break;
        case "release":
          Object.assign(sets, { owner: null, lease_until: null, claimed_at: null });
          if (opts.reason) sets.attempts = t.attempts + 1;
          break;
        case "block":
          Object.assign(sets, { blocked_reason: opts.reason ?? null, unblock_condition: opts.unblockCondition ?? null, lease_until: null });
          if (opts.unblockCondition) payload.unblock_condition = opts.unblockCondition;
          break;
        case "unblock":
          Object.assign(sets, { blocked_reason: null, unblock_condition: null });
          // A human unblocking an escalated ticket (or an agent with their approval) has answered the escalation; a plain agent unblock leaves it standing.
          if ((actorKind(actor) === "human" || approval) && t.labels.includes(NEEDS_HUMAN)) {
            sets.labels = JSON.stringify(t.labels.filter((l) => l !== NEEDS_HUMAN));
            payload.labels_removed = [NEEDS_HUMAN];
          }
          if (t.owner) sets.lease_until = this.keepLongerLease(t, now);
          break;
        case "submit":
        case "close": {
          if (action === "close" && this.config.requireReview && !force) {
            throw new FlowError("GATE_FAILED", "this project requires review: use `submit`, then a reviewer approves", {
              nextSteps: [`agent-flow submit ${id}`],
            });
          }
          if (!force) this.checkSubmitGates(t, opts);
          if (opts.dod) payload.dod = { passed: opts.dod.passed, summary: opts.dod.summary };
          sets.lease_until = null;
          if (action === "close") sets.closed_at = now;
          break;
        }
        case "approve": {
          if (!this.config.allowSelfApprove && t.owner === actor && !force && !approval) {
            throw new FlowError("GATE_FAILED", "self-approval is disabled; another agent or a human must approve", {
              nextSteps: [
                `get an independent review: the task:request-review skill (task-request-review outside Claude Code) spawns the task:reviewer subagent with \`agent-flow review ${id} --brief\` (MCP flow_review_brief)`,
                `or a multi-harness vote: agent-flow review ${id} --swarm`,
                "or a human approves on the dashboard",
              ],
            });
          }
          // A human approves on the owner's evidence, also when an agent asked them to.
          if (this.config.independentReview && actorKind(actor) !== "human" && !approval && !force) this.checkIndependentReview(t, actor);
          const unverified = this.detail(id).acceptance.filter((a) => a.verdict !== "Verified" && !a.waived_by);
          if (unverified.length && !force) {
            throw new FlowError("GATE_FAILED", `acceptance criteria not verified: ${unverified.map((a) => a.ac_id).join(", ")}`, {
              details: { unverified: unverified.map((a) => a.ac_id) },
              nextSteps: unverified.map((a) => `agent-flow ac verify ${id} ${a.ac_id} --verdict Verified --evidence "..."`),
            });
          }
          Object.assign(sets, { closed_at: now, lease_until: null });
          break;
        }
        case "reject": {
          const rework = t.rework_count + 1;
          sets.rework_count = rework;
          sets.lease_until = this.keepLongerLease(t, now);
          if (rework >= this.config.maxAttempts) {
            to = "blocked";
            event = "ticket.escalated";
            const labels = uniq([...t.labels, NEEDS_HUMAN]);
            Object.assign(sets, {
              labels: JSON.stringify(labels),
              blocked_reason: `rejected ${rework} times: ${opts.reason}`,
              unblock_condition: "a human reviews the approach and unblocks",
              lease_until: null,
            });
            payload.rework_count = rework;
          }
          this.insertComment(id, "review", actor, `Rejected: ${opts.reason}`);
          break;
        }
        case "reopen":
          Object.assign(sets, { owner: null, lease_until: null, claimed_at: null, closed_at: null });
          this.insertComment(id, "system", actor, `Reopened: ${opts.reason}`);
          break;
        case "cancel":
          Object.assign(sets, { owner: null, lease_until: null, closed_at: now });
          break;
        case "promote":
        case "demote":
          break;
      }
      sets.status = to;
      const cols = Object.keys(sets);
      this.db
        .prepare(`UPDATE tickets SET ${cols.map((c) => `${c} = ?`).join(", ")}, version = version + 1 WHERE id = ?`)
        .run(...cols.map((c) => sets[c]), id);
      if (CLOSED.includes(to) && this.clearNeedsHuman(id)) payload.labels_removed = [NEEDS_HUMAN];
      payload.to = to;
      this.emit(event, actor, id, payload);
      this.recomputeParent(id, actor);
      return this.get(id);
    });
  }

  /**
   * An agent (or system) approver must be independent of the work and must have checked it itself: it never claimed,
   * started or submitted the ticket, and the latest verdict on every criterion is its own Verified. Read from the
   * append-only event log, so a past owner or a borrowed verdict cannot pass.
   */
  private checkIndependentReview(t: Ticket, actor: string): void {
    const rows = this.db
      .prepare(
        "SELECT action, actor, payload FROM events WHERE ticket_id = ? AND action IN ('ticket.claimed','ticket.started','ticket.submitted','ac.verified') ORDER BY seq",
      )
      .all(t.id) as Array<{ action: string; actor: string; payload: string }>;
    const worked = [...new Set(rows.filter((r) => r.actor === actor && r.action !== "ac.verified").map((r) => r.action.replace("ticket.", "")))];
    if (worked.length) {
      throw new FlowError("GATE_FAILED", `${actor} ${worked.join(", ")} ${t.id}, so it cannot be its reviewer; an independent reviewer must approve`, {
        details: { worked },
        nextSteps: [`agent-flow review ${t.id} --brief  (hands a fresh reviewer identity to a subagent; skill task:request-review)`],
      });
    }
    const last = new Map<string, { actor: string; verdict: string }>();
    for (const r of rows) {
      if (r.action !== "ac.verified") continue;
      const p = json<{ ac_id?: string; verdict?: string }>(r.payload, {});
      if (p.ac_id) last.set(p.ac_id, { actor: r.actor, verdict: p.verdict ?? "" });
    }
    const notOwn = this.detail(t.id, { events: 0 }).acceptance.filter((a) => {
      const l = last.get(a.ac_id);
      // The owner set a waived criterion aside; there is nothing for the reviewer to check.
      if (a.waived_by) return false;
      return !l || l.actor !== actor || l.verdict !== "Verified";
    });
    if (notOwn.length) {
      throw new FlowError(
        "GATE_FAILED",
        `an agent approver must check each criterion itself; ${actor} has not recorded its own Verified verdict on ${notOwn.map((a) => a.ac_id).join(", ")}`,
        {
          details: { not_own: notOwn.map((a) => a.ac_id) },
          nextSteps: notOwn.map((a) => `agent-flow ac verify ${t.id} ${a.ac_id} --verdict Verified --evidence "<what you ran or read>" --actor ${actor}`),
        },
      );
    }
  }

  private checkSubmitGates(t: Ticket, opts: TransitionOptions): void {
    if (opts.dod && !opts.dod.passed) {
      const { dir, summary } = opts.dod;
      throw new FlowError("GATE_FAILED", `Definition of Done failed${dir ? ` in ${dir}` : ""}:\n${summary}`, {
        ...(dir ? { details: { dir } } : {}),
        nextSteps: ["fix the failures, then submit again"],
      });
    }
    const failed = this.detail(t.id).acceptance.filter((a) => a.verdict === "Failed");
    if (failed.length) {
      throw new FlowError("GATE_FAILED", `acceptance criteria marked Failed: ${failed.map((a) => a.ac_id).join(", ")}`);
    }
    if (this.config.requireHandoff) {
      const since = t.claimed_at ? Date.parse(t.claimed_at) : 0;
      const handoff = this.db
        .prepare("SELECT 1 FROM comments WHERE ticket_id = ? AND kind = 'handoff' AND created_at >= ? LIMIT 1")
        .get(t.id, since);
      if (!handoff) {
        throw new FlowError("GATE_FAILED", "write a handoff note first (what changed, decisions, what's left, gotchas)", {
          nextSteps: [`agent-flow note ${t.id} --handoff "..."`],
        });
      }
    }
  }

  /** A closed ticket no longer waits on a human: drop the escalation label, keep the others. Call inside a tx. */
  private clearNeedsHuman(id: string): boolean {
    const labels = this.get(id).labels;
    if (!labels.includes(NEEDS_HUMAN)) return false;
    this.db.prepare("UPDATE tickets SET labels = ? WHERE id = ?").run(JSON.stringify(labels.filter((l) => l !== NEEDS_HUMAN)), id);
    return true;
  }

  /** Open tickets escalated to a human. Closed tickets never count, even when they still carry the label. */
  needsHuman(): Ticket[] {
    return this.list({ label: NEEDS_HUMAN, status: OPEN_STATUSES });
  }

  /** Epics follow their children: all closed → done; any active → in_progress; else ready. */
  private recomputeParent(childId: string, actor: string): void {
    const parent = this.db.prepare("SELECT depends_on FROM deps WHERE ticket_id = ? AND kind = 'parent'").get(childId) as
      | { depends_on: string }
      | undefined;
    if (!parent) return;
    const epic = this.get(parent.depends_on);
    if (epic.type !== "epic" || epic.status === "cancelled") return;
    const kids = this.db
      .prepare("SELECT t.status FROM deps d JOIN tickets t ON t.id = d.ticket_id WHERE d.depends_on = ? AND d.kind = 'parent'")
      .all(epic.id) as Array<{ status: Status }>;
    if (kids.length === 0) return;
    let next: Status;
    if (kids.every((k) => CLOSED.includes(k.status))) next = "done";
    else if (kids.some((k) => !["backlog", "ready"].includes(k.status))) next = "in_progress";
    else next = kids.some((k) => k.status === "ready") ? "ready" : "backlog";
    if (next === epic.status) return;
    this.db
      .prepare("UPDATE tickets SET status = ?, closed_at = ?, updated_at = ?, version = version + 1 WHERE id = ?")
      .run(next, next === "done" ? this.now() : null, this.now(), epic.id);
    const cleared = next === "done" && this.clearNeedsHuman(epic.id);
    this.emit("epic.rollup", "system:flow", epic.id, { from: epic.status, to: next, child: childId, by: actor, ...(cleared ? { labels_removed: [NEEDS_HUMAN] } : {}) });
  }

  /**
   * Administrative status override for migrations/imports (human: or system: actors only).
   * Bypasses the lifecycle table but is still fully audited.
   */
  setStatusAdmin(id: string, status: Status, actor: string, reason: string, opts: { humanApproval?: HumanApproval } = {}): Ticket {
    const approval = checkedApproval(opts.humanApproval);
    if (actorKind(actor) === "agent" && !approval) {
      throw new FlowError("UNAUTHORIZED", "only human:/system: actors may set status directly", {
        nextSteps: [askUserStep(`{"id":"${id}","action":"set_status","status":"${status}","reason":"…"}`)],
      });
    }
    if (!STATUSES.includes(status)) throw new FlowError("INVALID_ARGUMENT", `bad status ${status}`);
    return this.tx(() => {
      const t = this.get(id);
      const now = this.now();
      const clearOwner = !ACTIVE.includes(status) && status !== "review" && status !== "blocked";
      this.db
        .prepare(
          `UPDATE tickets SET status = ?, closed_at = ?, owner = CASE WHEN ? THEN NULL ELSE owner END,
           lease_until = NULL, updated_at = ?, version = version + 1 WHERE id = ?`,
        )
        .run(status, CLOSED.includes(status) ? now : null, clearOwner ? 1 : 0, now, id);
      const cleared = CLOSED.includes(status) && this.clearNeedsHuman(id);
      this.emit("ticket.status_set", actor, id, {
        from: t.status,
        to: status,
        reason,
        ...(approval ? { approved_by: approval.by, via: approval.via } : {}),
        ...(cleared ? { labels_removed: [NEEDS_HUMAN] } : {}),
      });
      this.recomputeParent(id, actor);
      return this.get(id);
    });
  }

  /** Return expired leases to the ready queue. */
  reap(): string[] {
    return this.tx(() => this.reapInTx());
  }

  private reapInTx(): string[] {
    const now = this.now();
    const rows = this.db
      .prepare("SELECT id, owner, status FROM tickets WHERE status IN ('claimed','in_progress') AND lease_until IS NOT NULL AND lease_until < ?")
      .all(now) as Array<{ id: string; owner: string; status: string }>;
    for (const r of rows) {
      this.db
        .prepare(
          `UPDATE tickets SET status = 'ready', owner = NULL, lease_until = NULL, claimed_at = NULL, attempts = attempts + 1,
           updated_at = ?, version = version + 1 WHERE id = ?`,
        )
        .run(now, r.id);
      this.emit("lease.expired", "system:reaper", r.id, { owner: r.owner, from: r.status });
    }
    return rows.map((r) => r.id);
  }

  /** Record (or close) a harness session linked to a ticket. Stores a pointer, never the transcript. */
  recordSession(input: {
    session_id: string;
    ticket_id?: string | null;
    harness?: string | null;
    actor?: string | null;
    transcript_path?: string | null;
    branch?: string | null;
    commit_range?: string | null;
    reason?: string | null;
    end?: boolean;
  }): SessionRecord {
    return this.tx(() => {
      const now = this.now();
      const existing = this.db
        .prepare("SELECT id FROM sessions WHERE session_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1")
        .get(input.session_id) as { id: number } | undefined;
      let rowId: number;
      if (existing) {
        this.db
          .prepare(
            `UPDATE sessions SET ticket_id = COALESCE(?, ticket_id), transcript_path = COALESCE(?, transcript_path),
             branch = COALESCE(?, branch), commit_range = COALESCE(?, commit_range), reason = COALESCE(?, reason),
             ended_at = ? WHERE id = ?`,
          )
          .run(
            input.ticket_id ?? null,
            input.transcript_path ?? null,
            input.branch ?? null,
            input.commit_range ?? null,
            input.reason ?? null,
            input.end ? now : null,
            existing.id,
          );
        rowId = existing.id;
      } else {
        const res = this.db
          .prepare(
            `INSERT INTO sessions (ticket_id, session_id, harness, actor, transcript_path, branch, commit_range, reason, started_at, ended_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            input.ticket_id && this.exists(input.ticket_id) ? input.ticket_id : null,
            input.session_id,
            input.harness ?? null,
            input.actor ?? null,
            input.transcript_path ?? null,
            input.branch ?? null,
            input.commit_range ?? null,
            input.reason ?? null,
            now,
            input.end ? now : null,
          );
        rowId = Number(res.lastInsertRowid);
      }
      if (input.ticket_id && this.exists(input.ticket_id)) {
        this.emit(input.end ? "session.ended" : "session.linked", input.actor ?? "system:hook", input.ticket_id, {
          session_id: input.session_id,
          reason: input.reason ?? undefined,
        });
      }
      return this.sessions().find((s) => s.id === rowId)!;
    });
  }

  seenAgent(actor: string, harness?: string | null, skills?: string[]): void {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO agents (id, harness, skills, last_seen) VALUES (?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen,
           harness = COALESCE(excluded.harness, agents.harness),
           skills = CASE WHEN excluded.skills = '[]' THEN agents.skills ELSE excluded.skills END`,
      )
      .run(actor, harness ?? (actor.includes(":") ? actor.split(":")[0] : null), JSON.stringify(skills ?? []), now);
  }

  registerAgent(actor: string, harness: string | null, skills: string[]): AgentRecord {
    this.tx(() => {
      this.seenAgent(actor, harness, skills);
      this.emit("agent.registered", actor, null, { harness, skills });
    });
    return this.agents().find((a) => a.id === actor)!;
  }

  agents(): AgentRecord[] {
    const rows = this.db.prepare("SELECT * FROM agents ORDER BY last_seen DESC").all() as Row[];
    const active = this.list({ status: ACTIVE });
    return rows.map((r) => ({
      id: String(r.id),
      harness: (r.harness as string | null) ?? null,
      skills: json<string[]>(r.skills, []),
      last_seen: iso(r.last_seen) ?? "",
      active: active
        .filter((t) => t.owner === r.id)
        .map((t) => ({ id: t.id, title: t.title, status: t.status, lease_until: t.lease_until })),
    }));
  }

  // ─────────────────────────────── locks & kv ───────────────────────────────

  /** Named advisory lock with TTL (used to serialise `git worktree add`). */
  acquireLock(name: string, owner: string, ttlMs = 60_000): boolean {
    return this.tx(() => {
      const now = this.now();
      this.db.prepare("DELETE FROM locks WHERE expires_at < ?").run(now);
      const res = this.db.prepare("INSERT OR IGNORE INTO locks (name, owner, expires_at) VALUES (?,?,?)").run(name, owner, now + ttlMs);
      return res.changes === 1;
    });
  }

  releaseLock(name: string, owner: string): void {
    this.db.prepare("DELETE FROM locks WHERE name = ? AND owner = ?").run(name, owner);
  }

  getKv(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setKv(key: string, value: string): void {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ─────────────────────────────── outbox ───────────────────────────────

  enqueue(target: string, payload: Record<string, unknown>): number {
    const now = this.now();
    const res = this.db
      .prepare("INSERT INTO outbox (target, payload, next_try, created_at) VALUES (?,?,?,?)")
      .run(target, JSON.stringify(payload), now, now);
    return Number(res.lastInsertRowid);
  }

  dueOutbox(target?: string, limit = 50): Array<{ id: number; target: string; payload: Record<string, unknown>; attempts: number }> {
    const rows = (
      target
        ? this.db.prepare("SELECT * FROM outbox WHERE done_at IS NULL AND next_try <= ? AND target = ? ORDER BY id LIMIT ?").all(this.now(), target, limit)
        : this.db.prepare("SELECT * FROM outbox WHERE done_at IS NULL AND next_try <= ? ORDER BY id LIMIT ?").all(this.now(), limit)
    ) as Row[];
    return rows.map((r) => ({ id: Number(r.id), target: String(r.target), payload: json(r.payload, {}), attempts: Number(r.attempts) }));
  }

  outboxResult(id: number, ok: boolean, error?: string): void {
    if (ok) {
      this.db.prepare("UPDATE outbox SET done_at = ?, last_error = NULL WHERE id = ?").run(this.now(), id);
    } else {
      const row = this.db.prepare("SELECT attempts FROM outbox WHERE id = ?").get(id) as { attempts: number } | undefined;
      const attempts = (row?.attempts ?? 0) + 1;
      // Exponential backoff capped at one hour; give up after 10 attempts.
      const delay = Math.min(60 * 60_000, 2 ** attempts * 5_000);
      this.db
        .prepare("UPDATE outbox SET attempts = ?, next_try = ?, last_error = ?, done_at = ? WHERE id = ?")
        .run(attempts, this.now() + delay, error ?? "failed", attempts >= 10 ? this.now() : null, id);
    }
  }

  outboxStats(): { pending: number; failed: number } {
    const p = this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE done_at IS NULL").get() as { n: number };
    const f = this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE done_at IS NOT NULL AND last_error IS NOT NULL").get() as { n: number };
    return { pending: p.n, failed: f.n };
  }

  // ─────────────────────────────── audit ───────────────────────────────

  /** Re-hash the whole chain. Returns the first broken seq, if any. */
  verifyAudit(): { ok: boolean; events: number; broken_at?: number; head: string } {
    const rows = this.db.prepare("SELECT * FROM events ORDER BY seq").all() as Row[];
    let prev = GENESIS_HASH;
    for (const r of rows) {
      const e = eventFromRow(r);
      const expect = eventHash(prev, {
        seq: e.seq,
        ts: Number(r.ts),
        actor: e.actor,
        actor_kind: e.actor_kind,
        action: e.action,
        ticket_id: e.ticket_id,
        payload: e.payload,
      });
      if (e.prev_hash !== prev || e.hash !== expect) return { ok: false, events: rows.length, broken_at: e.seq, head: prev };
      prev = e.hash;
    }
    return { ok: true, events: rows.length, head: prev };
  }

  // ─────────────────────────────── stats ───────────────────────────────

  stats(): Record<string, unknown> {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
    for (const r of this.db.prepare("SELECT status, COUNT(*) AS n FROM tickets GROUP BY status").all() as Array<{ status: Status; n: number }>) {
      counts[r.status] = r.n;
    }
    const week = this.now() - 7 * 86_400_000;
    const done = this.db
      .prepare("SELECT claimed_at, closed_at, rework_count FROM tickets WHERE status = 'done' AND closed_at >= ?")
      .all(week) as Array<{ claimed_at: number | null; closed_at: number; rework_count: number }>;
    const cycle = done.filter((d) => d.claimed_at).map((d) => d.closed_at - (d.claimed_at as number));
    const median = cycle.length ? cycle.sort((a, b) => a - b)[Math.floor(cycle.length / 2)] : null;
    return {
      counts,
      ready: this.ready({ limit: 1000 }).length,
      done_last_7d: done.length,
      median_cycle_minutes: median === null ? null : Math.round(median / 60_000),
      rework_rate: done.length ? done.filter((d) => d.rework_count > 0).length / done.length : 0,
      needs_human: this.needsHuman().length,
      wip_limits: this.config.wip,
      outbox: this.outboxStats(),
      last_seq: this.lastSeq(),
    };
  }

  // ─────────────────────────── snapshot (JSONL) ───────────────────────────

  /**
   * Deterministic JSONL: one ticket per line, sorted by id, canonical key order.
   * Free text (title, body, block reasons, AC text and evidence, comments) is scrubbed of machine paths,
   * because the file is committed; the database keeps the original. Structured fields such as
   * `external_key` and `spec_ref` keep their paths so re-imports stay idempotent. Words on the private list are
   * replaced in every text field, those included; `idByExternalKey` and `importSnapshot` match the replaced form.
   */
  exportSnapshot(): string {
    return this.snapshotRows(this.privateWords()).map((r) => `${r.line}\n`).join("");
  }

  private snapshotRows(words: PrivateWords | null): SnapshotRow[] {
    const keys = new Map<string, string>();
    const scrubText = (text: string) => words?.scrubWithPaths(text) ?? scrubMachinePaths(text);
    const scrubNullable = (text: string | null) => (text === null ? null : scrubText(text));
    const ids = (this.db.prepare("SELECT id FROM tickets ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
    return ids.map((id) => {
      const d = this.detail(id, { events: 0 });
      // Pending links too: an export without them would spread the loss to every other PC at the same version.
      const deps = (this.db
        .prepare("SELECT depends_on, kind FROM deps WHERE ticket_id = ? UNION SELECT depends_on, kind FROM pending_deps WHERE ticket_id = ? ORDER BY depends_on, kind")
        .all(id, id) as Array<{ depends_on: string; kind: string }>).map((r) => ({ id: r.depends_on, kind: r.kind }));
      const { events: _e, sessions: _s, depends_on: _d, pending_deps: _pd, dependents: _x, children: _c, blocked_by: _b, ac_total: _t, ac_verified: _v, parent: _p, ...rest } = d;
      const row = scrubRow({
        ...rest,
        title: scrubText(rest.title),
        body: scrubText(rest.body),
        blocked_reason: scrubNullable(rest.blocked_reason),
        unblock_condition: scrubNullable(rest.unblock_condition),
        deps,
        acceptance: d.acceptance.map(({ updated_at: _u, waived_by: _w, added_by_owner: _o, ...a }) => ({ ...a, text: scrubText(a.text), evidence: scrubNullable(a.evidence) })),
        comments: d.comments.map(({ id: _i, ...c }) => ({ ...c, body: scrubText(c.body) })),
      }, words);
      if (row.external_key) {
        // An import gives a key to one ticket only, so two equal keys would remove a ticket on the next PC.
        const twin = keys.get(row.external_key);
        if (twin) throw new FlowError("INVALID_ARGUMENT", `${words?.scrub(`${twin} and ${id}`)} have the same external_key once private words are replaced`, {
          nextSteps: ["compare the two tickets: their keys differ only in how a listed word is written"],
        });
        keys.set(row.external_key, id);
      }
      return { id, line: canonical(row), state: recordState({ ...rest }) };
    });
  }

  /**
   * Write the snapshot file. Rows in it that this database has not imported are kept (see `mergeSnapshot`), and stderr
   * names them. A file that does not read as tickets is left as it is, and this throws.
   *
   * It all happens under the database's write lock, so two processes cannot interleave: the later one reads what the
   * earlier one committed and wrote. Git does not take that lock.
   */
  writeSnapshot(file: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const merged = this.withWriteLock(() => {
      const m = this.mergeWithFile(file);
      try {
        writeFileSync(tmp, m.text);
        renameWithRetry(tmp, file);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      return m;
    });
    this.reportMerge(path.basename(file), merged);
  }

  private mergeWithFile(file: string): SnapshotMerge {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    let removed: Map<string, RemovedTicket> | undefined;
    // Outside the `try`: its message is about the file, and these two fail for other reasons.
    const words = this.privateWords();
    const rows = this.snapshotRows(words);
    try {
      return mergeSnapshot(rows, text, {
        removed: (id) => (removed ??= this.removedTickets()).get(id),
        check: checkRecord,
        // A row from another PC may hold a word that is only on this PC's list.
        clean: (record) => (words?.size ? canonical(scrubRow(record, words)) : null),
      });
    } catch (err) {
      if (!(err instanceof FlowError)) throw err;
      throw new FlowError(err.code, `${path.basename(file)} was left as it is: ${words?.scrub(err.message) ?? err.message}`, {
        nextSteps: ["repair the file: remove conflict markers, keep every ticket line", "agent-flow import", "agent-flow export"],
      });
    }
  }

  /** Tickets an import removed from this database, from the event log. An old row of one must not bring it back. */
  private removedTickets(): Map<string, RemovedTicket> {
    const out = new Map<string, RemovedTicket>();
    for (const r of this.db.prepare("SELECT ts, payload FROM events WHERE action = 'snapshot.imported' ORDER BY seq").all() as Array<{ ts: number; payload: string }>) {
      const p = json<{ takeovers?: ImportTakeover[]; removed_copies?: Array<{ id: string; version: number; updated_at: number }> }>(r.payload, {});
      for (const t of p.takeovers ?? []) if (t.removed) out.set(t.id, { version: null, updated_at: Number(r.ts) });
      for (const c of p.removed_copies ?? []) out.set(c.id, { version: c.version, updated_at: c.updated_at });
    }
    return out;
  }

  /** Run `fn` while no other process can write to the database. Joins an open transaction. */
  private withWriteLock<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      return fn();
    } finally {
      this.db.exec("ROLLBACK"); // `fn` only reads the database
    }
  }

  /**
   * Say on stderr what the file holds that the database does not. Kept rows stay until an import, so a long-running
   * process names them once, not on every write. A conflict is always named: the row that lost is gone from the file.
   */
  private reportMerge(name: string, { kept, conflicts }: SnapshotMerge): void {
    const notice = kept.length
      ? `agent-flow: ${name} has ${kept.length} ticket(s) that this database lacks or has an older copy of; kept in the file: ${some(kept)}. Run agent-flow import\n`
      : "";
    if (notice && notice !== this.lastNotice) process.stderr.write(notice);
    this.lastNotice = notice;
    this.lastConflicts = conflictNotice(name, conflicts);
    if (this.lastConflicts) process.stderr.write(this.lastConflicts);
  }

  /**
   * Say on stderr which rows of `name` an import did not apply, for an import whose caller has nobody to show the result
   * to. With `autoExport` the write after the import has usually said the same already; then this is silent.
   */
  reportConflicts(name: string, conflicts: ImportConflict[]): void {
    const notice = conflictNotice(name, conflicts);
    if (notice && notice !== this.lastConflicts) process.stderr.write(notice);
  }

  /**
   * The snapshot is derived from the database, and the transaction has already committed. Failing here would
   * tell the caller a change was lost when it was not: a claim would stay leased to an agent that thinks it lost.
   * That includes a file with conflict markers or a torn line, which is left for somebody to repair.
   * The next write, or `agent-flow export`, brings the file up to date.
   */
  private exportAfterCommit(file: string): void {
    try {
      this.writeSnapshot(file);
      this.exportPending = false;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.exportPending = true; // separate from dirty, which a rollback clears
      process.stderr.write(`agent-flow: could not update ${path.basename(file)}: ${reason}\n`);
    }
  }

  /**
   * Merge a snapshot into the DB (fresh clone, or teammate's export). New tickets are inserted. An existing
   * ticket is replaced when the snapshot copy has a higher `version`, or the same version and a newer
   * `updated_at`. A done or cancelled ticket is never replaced by an open copy: that would undo a close
   * without a reopen, so it is kept and listed in `conflicts`. A closed copy replaces an open row of the same or a
   * lower version; an open row with a higher version (maybe a reopen here) is kept and the close is listed in
   * `conflicts`. When the snapshot has several lines for a ticket, only the one that wins is applied.
   * An `external_key` belongs to one ticket: a local ticket that is not in the snapshot is removed with its links when an
   * imported ticket has its key. Of two tickets in the snapshot that claim a key, the one created first keeps it on every
   * PC, and the other only gives it up. Both are listed in `takeovers`; two tickets that swap keys lose none.
   * Giving up a key moves `updated_at` by 1 ms and leaves `version` alone: enough to replace the same copy with the old
   * key on another PC, and never enough to replace a real change there. Earlier versions did not mark it: a local row without
   * a key that otherwise equals its snapshot row claims the key again, by the same rule.
   * A link to a ticket that is neither here nor in the snapshot is kept in `pending_deps` and listed in `pending_links`; the
   * import that brings that ticket restores it, also when the linking ticket's own row is skipped or missing then.
   * Keys, branches and the like that differ from the local copy only by replaced private words keep the local text. When
   * the snapshot has such words and the list can't be used, nothing is imported: the local text would be overwritten.
   * Returns counts and those lists; the `snapshot.imported` event records them too.
   */
  importSnapshot(text: string, actor: string): ImportResult {
    const records = text
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    const conflicts: ImportConflict[] = [];
    records.forEach(checkRecord);
    const localKeys = new Map(
      (this.db.prepare("SELECT id, external_key FROM tickets WHERE external_key IS NOT NULL").all() as Array<{ id: string; external_key: string }>).map((t) => [t.id, t.external_key]),
    );
    // Only a snapshot with replaced words needs the list, and a new clone has no local text to lose.
    const words = text.includes(PLACEHOLDER_PREFIX) && this.db.prepare("SELECT 1 FROM tickets LIMIT 1").get() ? this.privateWords() : null;
    /** `incoming`, unless it is `local` with its private words replaced. */
    const keepLocal = <T>(local: T, incoming: T): T => (words?.size && JSON.stringify(scrubRow(local, words)) === JSON.stringify(incoming) ? local : incoming);
    /** The local form of an incoming key: the ticket's own key first, else the one local key it can stand for. */
    const localKey = (id: string, incoming: string | null): string | null => {
      if (!incoming?.includes(PLACEHOLDER_PREFIX)) return incoming;
      const own = localKeys.get(id);
      if (own !== undefined && keepLocal(own, incoming) === own) return own;
      const same = [...localKeys.values()].filter((k) => keepLocal(k, incoming) === k);
      return same.length === 1 ? same[0] : incoming;
    };
    const inSnapshot = new Set(records.map((r) => String(r.id)));
    const takeovers = new Map<string, ImportTakeover>();
    const removedCopies = new Map<string, { id: string; version: number; updated_at: number }>();
    return this.tx(() => {
      // Decide before writing: a line that a later one supersedes must not take a key or remove a ticket.
      const states = new Map<string, CopyState>();
      const winners = new Map<string, Record<string, unknown>>();
      const unmarked = new Map<string, string>();
      for (const r of records) {
        const id = String(r.id);
        const incoming = recordState(r);
        const current = states.get(id) ?? (this.db.prepare("SELECT updated_at, version, status FROM tickets WHERE id = ?").get(id) as CopyState | undefined);
        if (current) {
          const verdict = compareCopies(current, incoming);
          const side = (c: CopyState) => ({ status: c.status, version: c.version });
          if (verdict === "conflict") conflicts.push({ id, kept: side(current), incoming: side(incoming) });
          if (verdict !== "replace") {
            skipped++;
            const same = incoming.version === current.version && incoming.updated_at === current.updated_at;
            if (same && !localKeys.has(id) && r.external_key && typeof r.external_key === "string") unmarked.set(id, localKey(id, r.external_key)!);
            continue;
          }
          updated++;
        } else inserted++;
        states.set(id, { ...incoming, updated_at: incoming.updated_at || this.now() });
        winners.set(id, r);
      }
      const written = new Set<string>();
      type Holder = { id: string; version: number; created_at: number; updated_at: number };
      const holderOf = (key: string | null, id: string) =>
        this.db.prepare("SELECT id, version, created_at, updated_at FROM tickets WHERE external_key = ? AND id <> ?").get(key, id) as Holder | undefined;
      const clearKey = (id: string) => this.db.prepare("UPDATE tickets SET external_key = NULL WHERE id = ?").run(id);
      const giveUp = (id: string, key: string) => takeovers.set(id, { id, external_key: key, by: "", removed: false, links: [] });
      /** Which of two tickets keeps a key: the same answer on every PC, whatever changed since. */
      const keepsKey = (a: { id: string; created_at: number }, b: { id: string; created_at: number }) =>
        a.created_at !== b.created_at ? a.created_at < b.created_at : a.id < b.id;
      for (const [id, r] of winners) {
        const updatedAt = Date.parse(String(r.updated_at));
        const current = this.db.prepare("SELECT owner, branch, spec_ref, pr_url, labels, scope_paths FROM tickets WHERE id = ?").get(id) as
          | ({ labels: string; scope_paths: string } & Record<"owner" | "branch" | "spec_ref" | "pr_url", string | null>)
          | undefined;
        const text = (field: "owner" | "branch" | "spec_ref" | "pr_url") => {
          const incoming = (r[field] as string | null) ?? null;
          return current ? keepLocal(current[field], incoming) : incoming;
        };
        const texts = (field: "labels" | "scope_paths") => {
          const incoming = r[field] ?? [];
          return JSON.stringify(current ? keepLocal(json<unknown>(current[field], []), incoming) : incoming);
        };
        const ms = (v: unknown) => (typeof v === "string" ? Date.parse(v) || null : null);
        const values: Record<string, SQLInputValue> = {
          id,
          type: String(r.type ?? "feature"),
          title: String(r.title),
          body: String(r.body ?? ""),
          status: String(r.status ?? "backlog"),
          priority: String(r.priority ?? "p2"),
          lane: String(r.lane ?? "feature"),
          labels: texts("labels"),
          scope_paths: texts("scope_paths"),
          owner: text("owner"),
          lease_until: ms(r.lease_until),
          claimed_at: ms(r.claimed_at),
          attempts: Number(r.attempts ?? 0),
          rework_count: Number(r.rework_count ?? 0),
          blocked_reason: (r.blocked_reason as string | null) ?? null,
          unblock_condition: (r.unblock_condition as string | null) ?? null,
          spec_ref: text("spec_ref"),
          branch: text("branch"),
          github_issue: (r.github_issue as number | null) ?? null,
          pr_url: text("pr_url"),
          external_key: localKey(id, (r.external_key as string | null) || null), // an empty key is no key
          created_by: String(r.created_by ?? actor),
          created_at: ms(r.created_at) ?? this.now(),
          updated_at: updatedAt || this.now(),
          closed_at: ms(r.closed_at),
          version: Number(r.version ?? 1),
        };
        const cols = Object.keys(values);
        const key = values.external_key as string | null;
        const holder = holderOf(key, id);
        if (key && holder) {
          if (!inSnapshot.has(holder.id)) {
            // A local copy of this ticket under another id.
            const links = (this.db
              .prepare(
                `SELECT ticket_id AS "from", depends_on AS "to", kind FROM deps WHERE ticket_id = ? OR depends_on = ?
                 UNION SELECT ticket_id, depends_on, kind FROM pending_deps WHERE ticket_id = ?`,
              )
              .all(holder.id, holder.id, holder.id) as unknown as ImportLink[]).map((l) => ({ ...l }));
            this.db.prepare("DELETE FROM tickets WHERE id = ?").run(holder.id);
            removedCopies.set(holder.id, { id: holder.id, version: holder.version, updated_at: holder.updated_at });
            takeovers.set(holder.id, { id: holder.id, external_key: key, by: "", removed: true, links });
          } else if (winners.has(holder.id) && !written.has(holder.id)) {
            // Its own line is still to come and says which key it has.
            clearKey(holder.id);
          } else if (keepsKey(holder, { id, created_at: Number(values.created_at) })) {
            values.external_key = null;
            giveUp(id, key);
          } else {
            clearKey(holder.id);
            giveUp(holder.id, key);
          }
        }
        // Update in place: REPLACE deletes the row first, and the cascade drops every other ticket's link to it.
        this.db
          .prepare(
            `INSERT INTO tickets (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})
             ON CONFLICT(id) DO UPDATE SET ${cols.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ")}`,
          )
          .run(...cols.map((c) => values[c]));
        this.db.prepare("DELETE FROM acceptance_criteria WHERE ticket_id = ?").run(id);
        for (const a of (r.acceptance as Array<Record<string, unknown>>) ?? []) {
          this.db
            .prepare("INSERT INTO acceptance_criteria (ticket_id, ac_id, text, verdict, evidence, updated_at) VALUES (?,?,?,?,?,?)")
            .run(id, String(a.ac_id), String(a.text), String(a.verdict ?? "Unknown"), (a.evidence as string | null) ?? null, this.now());
        }
        this.db.prepare("DELETE FROM comments WHERE ticket_id = ?").run(id);
        for (const c of (r.comments as Array<Record<string, unknown>>) ?? []) {
          this.db
            .prepare("INSERT INTO comments (ticket_id, kind, actor, body, created_at) VALUES (?,?,?,?,?)")
            .run(id, String(c.kind), String(c.actor), String(c.body), Date.parse(String(c.created_at)) || this.now());
        }
        // Every link starts as pending; the ones whose ticket is here move to `deps` once all rows are in.
        for (const table of ["deps", "pending_deps"]) this.db.prepare(`DELETE FROM ${table} WHERE ticket_id = ?`).run(id);
        for (const d of (r.deps as Array<{ id: string; kind: string }>) ?? []) {
          this.db.prepare("INSERT OR IGNORE INTO pending_deps (ticket_id, depends_on, kind, created_at) VALUES (?,?,?,?)").run(id, d.id, d.kind, this.now());
        }
        written.add(id);
      }
      for (const [id, key] of unmarked) {
        if (written.has(id)) continue;
        const holder = holderOf(key, id);
        const own = this.db.prepare("SELECT id, created_at FROM tickets WHERE id = ?").get(id) as { id: string; created_at: number };
        // A holder the snapshot lacks stays: this old row is no reason to remove it.
        if (holder && (!inSnapshot.has(holder.id) || keepsKey(holder, own))) continue;
        if (holder) {
          clearKey(holder.id);
          giveUp(holder.id, key);
        }
        this.db.prepare("UPDATE tickets SET external_key = ? WHERE id = ?").run(key, id);
        skipped--;
        updated++;
      }
      for (const t of takeovers.values()) {
        t.by = (this.db.prepare("SELECT id FROM tickets WHERE external_key = ?").get(t.external_key) as { id: string }).id;
        if (!t.removed) {
          this.db.prepare("UPDATE tickets SET updated_at = updated_at + 1 WHERE id = ?").run(t.id);
          continue;
        }
        // Links to it from an applied line are pending now, whichever came first; a link that line dropped is not lost.
        const still = this.db.prepare('SELECT ticket_id AS "from", depends_on AS "to", kind FROM pending_deps WHERE depends_on = ?').all(t.id) as unknown as ImportLink[];
        const order = (l: ImportLink) => `${l.from} ${l.to} ${l.kind}`;
        t.links = [...t.links.filter((l) => l.from === t.id || !written.has(l.from)), ...still.map((l) => ({ ...l }))].sort((a, b) => (order(a) < order(b) ? -1 : 1));
      }
      const { pending_links, resolved } = this.resolvePendingDeps();
      // A link that came with its own ticket in this import was never lost, so only older ones count as restored.
      const restored_links = resolved.filter((l) => !written.has(l.from));
      const taken = [...takeovers.values()];
      if (inserted || updated || conflicts.length || restored_links.length) {
        this.emit("snapshot.imported", actor, null, {
          inserted,
          updated,
          skipped,
          ...(conflicts.length ? { conflicts } : {}),
          ...(taken.length ? { takeovers: taken } : {}),
          // Which copy was removed, so that an older row in a file does not bring the ticket back.
          ...(removedCopies.size ? { removed_copies: [...removedCopies.values()] } : {}),
          ...(pending_links.length ? { pending_links } : {}),
          ...(restored_links.length ? { restored_links } : {}),
        });
      }
      return { inserted, updated, skipped, conflicts, takeovers: taken, pending_links, restored_links };
    });
  }

  /**
   * Move each pending link whose ticket is here now to `deps`. The linking ticket is not touched: its row already had the
   * link, so a version bump would make this copy look newer than the one it came from.
   */
  private resolvePendingDeps(): { pending_links: ImportLink[]; resolved: ImportLink[] } {
    const links = (
      this.db.prepare('SELECT ticket_id AS "from", depends_on AS "to", kind FROM pending_deps ORDER BY ticket_id, depends_on, kind').all() as unknown as ImportLink[]
    ).map((l) => ({ ...l }));
    const resolved = links.filter((l) => this.exists(l.to));
    for (const l of resolved) {
      this.db.prepare("INSERT OR IGNORE INTO deps (ticket_id, depends_on, kind, created_at) VALUES (?,?,?,?)").run(l.from, l.to, l.kind, this.now());
      this.db.prepare("DELETE FROM pending_deps WHERE ticket_id = ? AND depends_on = ? AND kind = ?").run(l.from, l.to, l.kind);
    }
    return { pending_links: links.filter((l) => !resolved.includes(l)), resolved };
  }

  /** Board grouped by status (cancelled omitted). */
  board(filter: ListFilter = {}): { columns: Array<{ status: Status; wip_limit: number | null; tickets: Ticket[] }> } {
    const tickets = this.list({ ...filter, includeClosed: false });
    const cols = STATUSES.filter((s) => s !== "cancelled");
    return {
      columns: cols.map((status) => ({
        status,
        wip_limit: this.config.wip.columns[status] ?? null,
        tickets: tickets.filter((t) => t.status === status),
      })),
    };
  }
}

// ─────────────────────────────── helpers ───────────────────────────────

function eventHash(prev: string, body: Record<string, unknown>): string {
  return createHash("sha256").update(prev).update(canonical(body)).digest("hex");
}

function eventFromRow(r: Row): FlowEvent {
  return {
    seq: Number(r.seq),
    ts: iso(r.ts) ?? "",
    actor: String(r.actor),
    actor_kind: r.actor_kind as ActorKind,
    action: String(r.action),
    ticket_id: (r.ticket_id as string | null) ?? null,
    payload: json<Record<string, unknown>>(r.payload, {}),
    prev_hash: String(r.prev_hash),
    hash: String(r.hash),
  };
}

function uniq(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

function checkEnum(name: string, value: string | undefined, allowed: readonly string[]): void {
  if (value !== undefined && !allowed.includes(value)) {
    throw new FlowError("INVALID_ARGUMENT", `${name} must be one of ${allowed.join(", ")} (got ${value})`);
  }
}

function pastTense(action: Action): string {
  const map: Record<string, string> = {
    promote: "promoted",
    demote: "demoted",
    start: "started",
    release: "released",
    block: "blocked",
    unblock: "unblocked",
    submit: "submitted",
    approve: "approved",
    reject: "rejected",
    close: "closed",
    reopen: "reopened",
    cancel: "cancelled",
  };
  return map[action] ?? action;
}

function safeCall(fn: EventListener, event: FlowEvent): void {
  try {
    fn(event);
  } catch {
    // listeners (SSE, notifiers) must never break a committed write
  }
}

export function snapshotExists(file: string): boolean {
  return existsSync(file);
}

export function readSnapshot(file: string): string {
  return readFileSync(file, "utf8");
}
