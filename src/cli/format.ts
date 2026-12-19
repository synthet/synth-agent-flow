import type { AcceptanceCriterion, Ticket, TicketDetail, FlowEvent } from "../core/types.js";
import { bar, inline, jsonBlock, ownerApprovals, token } from "../core/render.js";

const useColor = () => process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string, s: string) => (useColor() ? `\x1b[${code}m${s}\x1b[0m` : s);
export const dim = (s: string) => c("2", s);
export const bold = (s: string) => c("1", s);

const STATUS_COLOR: Record<string, string> = {
  backlog: "90",
  ready: "36",
  claimed: "35",
  in_progress: "34",
  blocked: "31",
  review: "33",
  done: "32",
  cancelled: "90",
};

export const status = (s: string) => c(STATUS_COLOR[s] ?? "0", s);

export function leaseLeft(t: Ticket): string {
  if (!t.lease_until) return "";
  const m = Math.round((Date.parse(t.lease_until) - Date.now()) / 60000);
  return m >= 0 ? `${m}m` : "expired";
}

export function ticketRow(t: Ticket): string {
  const flags = [
    t.blocked_by.length ? `⛔${t.blocked_by.length}` : "",
    t.ac_total ? `AC ${t.ac_verified}/${t.ac_total}` : "",
    t.owner ? `@${inline(t.owner)}${t.lease_until ? ` ${leaseLeft(t)}` : ""}` : "",
    t.labels.length ? dim(`{${inline(t.labels.join(","))}}`) : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `${bold(token(t.id))}  ${status(token(t.status).padEnd(11))} ${token(t.priority)} ${token(t.lane).padEnd(11)} ${inline(t.title)}${flags ? `  ${flags}` : ""}`;
}

export function ticketTable(tickets: Ticket[]): string {
  return tickets.length ? tickets.map(ticketRow).join("\n") : dim("(none)");
}

/**
 * One criterion: the tracker's mark and note come first, then its text. `~` means the owner waived it; a Waived verdict the
 * event log does not back is marked like an unchecked one.
 */
export function criterionRow(a: AcceptanceCriterion): string {
  const mark = a.verdict === "Verified" ? "✔" : a.verdict === "Failed" ? "✘" : a.waived_by ? "~" : "·";
  const note = a.waived_by ? " [waived by the owner]" : a.verdict === "Waived" ? " [marked Waived, but no approval of it is on record here: it still needs a verdict]" : "";
  const [first, ...rest] = a.text.split(/\r\n|[\n\r]/);
  return [`  ${mark} ${token(a.ac_id)}${note}: ${inline(first)}`, ...(rest.length ? [bar(rest.join("\n"), "      ")] : [])].join("\n");
}

/**
 * Every ticket field goes through `inline`, `bar` or `token` (see core/render.ts), and every line starts with a word or mark
 * written here, or with a plain id: text that comes first on a line could imitate one of our own labels.
 */
export function ticketDetail(t: TicketDetail): string {
  const out: string[] = [
    `${bold(token(t.id))} ${inline(t.title)}`,
    `${status(token(t.status))} · ${token(t.type)} · ${token(t.priority)} · lane ${token(t.lane)} · v${t.version}`,
  ];
  if (t.owner) out.push(`owner ${inline(t.owner)}${t.lease_until ? ` · lease ${leaseLeft(t)} (${t.lease_until})` : ""}`);
  if (t.parent) out.push(`epic ${inline(t.parent)}`);
  if (t.labels.length) out.push(`labels ${inline(t.labels.join(", "))}`);
  if (t.scope_paths.length) out.push(`scope ${inline(t.scope_paths.join(", "))}`);
  if (t.spec_ref) out.push(`spec ${inline(t.spec_ref)}`);
  if (t.branch) out.push(`branch ${inline(t.branch)}`);
  if (t.pr_url || t.github_issue) out.push(`github ${t.github_issue ? `#${inline(t.github_issue)}` : ""} ${inline(t.pr_url)}`.trim());
  if (t.blocked_reason) out.push(`${status("blocked")}: ${inline(t.blocked_reason)}${t.unblock_condition ? ` — unblock when ${inline(t.unblock_condition)}` : ""}`);
  if (t.attempts || t.rework_count) out.push(`attempts ${t.attempts} · rework ${t.rework_count}`);
  if (t.body.trim()) out.push("", bar(t.body.trim()));
  if (t.acceptance.length) {
    out.push("", bold("Acceptance criteria"));
    for (const a of t.acceptance) out.push(`${criterionRow(a)}${a.evidence ? dim(` — ${inline(a.evidence)}`) : ""}`);
  }
  const ref = (arrow: string, d: TicketDetail["depends_on"][number]) => `  ${arrow} ${token(d.kind)} ${token(d.id)} (${token(d.status)}) ${inline(d.title)}`;
  const pending = t.pending_deps.map((d) => `  → ${token(d.kind)} ${token(d.id)} (not in this tracker yet)`);
  const deps = [...t.depends_on.map((d) => ref("→", d)), ...pending, ...t.dependents.map((d) => ref("←", d))];
  if (deps.length) out.push("", bold("Dependencies"), ...deps);
  if (t.children.length) out.push("", bold("Children"), ...t.children.map((d) => `  ${token(d.id)} (${token(d.status)}) ${inline(d.title)}`));
  if (t.comments.length) {
    out.push("", bold("Notes"));
    for (const cm of t.comments.slice(-10)) {
      // owner_decision comes from the event log, not the text, so a note can't promote itself.
      out.push(`  [${token(cm.kind)}${cm.owner_decision ? " · owner decision" : ""}] ${dim(`${token(cm.actor)} ${cm.created_at}`)}\n${bar(cm.body, "    ")}`);
    }
  }
  const approvals = ownerApprovals(t);
  if (approvals.waived.length || approvals.added.length || approvals.decisions.length) {
    out.push("", bold("Owner approvals (tracker record)"), jsonBlock(approvals));
  }
  if (t.sessions.length) {
    out.push("", bold("Sessions"));
    for (const s of t.sessions.slice(-5)) out.push(`  session ${token(s.session_id)}${s.harness ? ` ${token(s.harness)}` : ""}${s.transcript_path ? ` ${token(s.transcript_path)}` : ""}${s.ended_at ? " (ended)" : ""}`);
  }
  return out.join("\n");
}

export function eventRow(e: FlowEvent): string {
  const p = Object.entries(e.payload)
    .filter(([k]) => !["changed"].includes(k))
    .map(([k, v]) => `${token(k)}=${token(v)}`)
    .join(" ");
  return `${dim(`#${e.seq} ${e.ts}`)} ${token(e.actor)} ${bold(token(e.action))}${e.ticket_id ? ` ${token(e.ticket_id)}` : ""}${p ? dim(` ${p}`) : ""}`;
}
