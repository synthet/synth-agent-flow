import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ElicitResultSchema } from "@modelcontextprotocol/sdk/types.js";
import path from "node:path";
import { z } from "zod";
import { LANES, PRIORITIES, STATUSES, TICKET_TYPES } from "../core/config.js";
import { primeContext } from "../core/context.js";
import { FlowError, toFlowError } from "../core/errors.js";
import { currentBranch } from "../core/paths.js";
import { applyAction, claimTicket } from "../core/service.js";
import { canTransition, type Action } from "../core/states.js";
import { actorKind, type HumanApproval } from "../core/store.js";
import { inline, invisibleIn, isActorId, token } from "../core/render.js";
import { localHuman, openWorkspace, resolveActor, type Workspace } from "../core/workspace.js";
import { registerQuietly } from "../core/registry.js";
import { applyPlan, buildPlan, type ImportFormat } from "../importers/index.js";
import { WORKFLOW_OVERVIEW } from "./overview.js";
import { attachNotifiers, flushOutbox } from "../integrations/notify.js";
import { mcpSteps } from "./steps.js";

export const TOOL_NAMES = [
  "flow_ready",
  "flow_list",
  "flow_get",
  "flow_board",
  "flow_events",
  "flow_context",
  "flow_stats",
  "flow_create",
  "flow_update",
  "flow_claim",
  "flow_heartbeat",
  "flow_release",
  "flow_transition",
  "flow_comment",
  "flow_ac",
  "flow_dep",
  "flow_cancel",
  "flow_reopen",
  "flow_import_tasks",
  "flow_review_jev",
  "flow_review_brief",
  "flow_human_action",
] as const;

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

const actor = z.string().min(3).max(120).optional().describe("Acting agent id, e.g. claude:<session>. Defaults to the server's actor.");
const id = z.string().min(3).max(40).describe("Ticket id, e.g. af-k3x9q");

function ok(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function fail(err: unknown) {
  const fe = toFlowError(err).toJSON();
  // The store words next steps for the CLI; an MCP client gets the flow_* call, so it doesn't shell out or ask the user to.
  const error = { ...fe, next_steps: mcpSteps(fe.next_steps) };
  return { content: [{ type: "text" as const, text: JSON.stringify({ error }, null, 2) }], isError: true };
}

function requireConfirmed(confirmed: boolean | undefined, what: string): void {
  if (!confirmed) {
    throw new FlowError("CONFIRMATION_REQUIRED", `${what} is destructive or bulk; repeat the call with confirmed: true after the user agrees`, {
      nextSteps: ["ask the user to confirm, then pass confirmed: true"],
    });
  }
}

export interface FlowMcpOptions {
  cwd?: string;
  actor?: string;
  /** Inject an already-open workspace (tests). */
  workspace?: Workspace;
}

/**
 * An MCP client is an agent, so it must not inherit the privileged `human:$USER` fallback. Only an explicit
 * --actor or AGENT_FLOW_ACTOR can make this server act as a human.
 */
function mcpActor(explicit?: string): string {
  const actor = resolveActor(explicit ?? null);
  const declared = Boolean(explicit || process.env.AGENT_FLOW_ACTOR);
  return !declared && actorKind(actor) === "human" ? "agent:mcp" : actor;
}

export function createFlowMcpServer(opts: FlowMcpOptions = {}): { server: McpServer; workspace: () => Workspace; close: () => void } {
  const cwd = opts.cwd ?? process.cwd();
  const defaultActor = mcpActor(opts.actor);
  let ws: Workspace | null = opts.workspace ?? null;
  const workspace = () => {
    if (!ws) {
      ws = openWorkspace(cwd);
      attachNotifiers(ws);
      // List the project in the user-level registry, so the one dashboard hub shows every project an agent works in.
      registerQuietly(ws.paths.root);
    }
    ws.store.assertCurrent();
    return ws;
  };
  const who = (a?: string) => {
    if (a && actorKind(a) !== "agent" && actorKind(defaultActor) === "agent") {
      throw new FlowError("UNAUTHORIZED", `an agent session cannot act as ${a}`, {
        nextSteps: ["to act with the user's authority, call flow_human_action: it asks the user in a dialog"],
      });
    }
    const actor = a ?? defaultActor;
    // The actor opens the approval dialog, so text in it could hide the real request. The server's own default is checked too.
    if (actorKind(actor) === "agent" && !isActorId(actor)) {
      throw new FlowError("INVALID_ARGUMENT", `bad actor ${token(actor.slice(0, 120))}: use <harness>:<session>, letters, digits and _ . @ : - only`);
    }
    return actor;
  };
  const server = new McpServer(
    { name: "agent-flow", version: "0.1.0" },
    {
      instructions:
        "agent-flow is the project's ticket tracker for agents. Read flow://workflow/overview first. Pick with flow_ready, claim with flow_claim, " +
        "verify acceptance criteria with evidence (flow_ac), write a handoff (flow_comment kind=handoff), then flow_transition action=submit.",
    },
  );

  const wrap =
    <A>(fn: (args: A) => unknown | Promise<unknown>) =>
    async (args: A) => {
      try {
        const w = workspace();
        w.store.reap();
        const result = ok(await fn(args));
        if (w.store.outboxStats().pending > 0) void flushOutbox(w, { budgetMs: 5000 }).catch(() => undefined);
        return result;
      } catch (err) {
        return fail(err);
      }
    };

  // ───────────── read tools ─────────────
  server.registerTool(
    "flow_ready",
    {
      title: "Ready queue",
      description: "Unblocked, unclaimed tickets in pull order (expedite lane, priority, age). Start here to pick work.",
      inputSchema: {
        label: z.string().optional().describe("Only tickets with this label (e.g. agent-ok)"),
        epic: z.string().optional(),
        lane: z.enum(LANES).optional(),
        skills: z.array(z.string()).max(20).optional().describe("Your skills; tickets labelled skill:<x> need x"),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: READ,
    },
    wrap((a) => workspace().store.ready(a)),
  );

  server.registerTool(
    "flow_list",
    {
      title: "List tickets",
      description: "Filter tickets by status, owner, label, epic or text. Closed (cancelled) tickets are hidden unless include_closed.",
      inputSchema: {
        status: z.array(z.enum(STATUSES)).optional(),
        owner: z.string().optional(),
        label: z.string().optional(),
        epic: z.string().optional(),
        type: z.enum(TICKET_TYPES).optional(),
        query: z.string().max(200).optional(),
        include_closed: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).default(100),
      },
      annotations: READ,
    },
    wrap((a) =>
      workspace().store.list({ status: a.status, owner: a.owner, label: a.label, epic: a.epic, type: a.type, query: a.query, includeClosed: a.include_closed, limit: a.limit }),
    ),
  );

  server.registerTool(
    "flow_get",
    {
      title: "Get ticket",
      description: "Full ticket: spec, acceptance criteria with verdicts, dependencies, children, notes/handoffs, sessions and recent events.",
      inputSchema: { id, events: z.number().int().min(0).max(200).default(20) },
      annotations: READ,
    },
    wrap((a) => workspace().store.detail(a.id, { events: a.events })),
  );

  server.registerTool(
    "flow_board",
    {
      title: "Board",
      description: "Kanban columns (backlog…done) with WIP limits.",
      inputSchema: { epic: z.string().optional(), label: z.string().optional() },
      annotations: READ,
    },
    wrap((a) => workspace().store.board(a)),
  );

  server.registerTool(
    "flow_events",
    {
      title: "Audit events",
      description: "Append-only, hash-chained activity log. Use since=<seq> to tail.",
      inputSchema: { since: z.number().int().min(0).optional(), ticket_id: z.string().optional(), limit: z.number().int().min(1).max(500).default(50) },
      annotations: READ,
    },
    wrap((a) => workspace().store.events({ since: a.since, ticketId: a.ticket_id, limit: a.limit, order: a.since === undefined ? "desc" : "asc" })),
  );

  server.registerTool(
    "flow_context",
    {
      title: "Agent context",
      description: "Markdown context: the ticket bound to a branch/actor (spec, AC, last handoff) plus the ready queue.",
      inputSchema: { branch: z.string().optional(), ticket_id: z.string().optional(), actor, label: z.string().optional() },
      annotations: READ,
    },
    wrap((a) => {
      const res = primeContext(workspace().store, {
        branch: a.branch ?? currentBranch(cwd),
        ticketId: a.ticket_id,
        actor: who(a.actor),
        label: a.label,
      });
      return { ticket: res.ticket?.id ?? null, text: res.text };
    }),
  );

  server.registerTool(
    "flow_stats",
    { title: "Stats", description: "Counts per status, throughput, cycle time, rework rate, outbox.", inputSchema: {}, annotations: READ },
    wrap(() => workspace().store.stats()),
  );

  // ───────────── write tools ─────────────
  server.registerTool(
    "flow_create",
    {
      title: "Create ticket",
      description:
        "Create a ticket written as an agent prompt: title, body (spec / pattern to follow), scope_paths, acceptance criteria ('Done when'). " +
        "Use discovered_from to file work found while on another ticket.",
      inputSchema: {
        title: z.string().min(3).max(200),
        body: z.string().max(20000).optional(),
        type: z.enum(TICKET_TYPES).optional(),
        priority: z.enum(PRIORITIES).optional(),
        lane: z.enum(LANES).optional(),
        labels: z.array(z.string().max(60)).max(20).optional(),
        scope_paths: z.array(z.string().max(300)).max(50).optional(),
        acceptance: z.array(z.string().max(1000)).max(30).optional(),
        parent: z.string().optional().describe("Epic id"),
        depends_on: z.array(z.string()).max(30).optional(),
        discovered_from: z.string().optional(),
        ready: z.boolean().default(false).describe("Put straight into the ready queue"),
        actor,
      },
      annotations: WRITE,
    },
    wrap((a) =>
      workspace().store.create(
        {
          title: a.title,
          body: a.body,
          type: a.type,
          priority: a.priority,
          lane: a.lane,
          labels: a.labels,
          scope_paths: a.scope_paths,
          acceptance: a.acceptance,
          parent: a.parent,
          depends_on: a.depends_on,
          discovered_from: a.discovered_from,
          status: a.ready ? "ready" : "backlog",
        },
        who(a.actor),
      ),
    ),
  );

  server.registerTool(
    "flow_update",
    {
      title: "Update ticket",
      description: "Edit ticket fields. Pass expected_version for optimistic concurrency.",
      inputSchema: {
        id,
        title: z.string().min(3).max(200).optional(),
        body: z.string().max(20000).optional(),
        type: z.enum(TICKET_TYPES).optional(),
        priority: z.enum(PRIORITIES).optional(),
        lane: z.enum(LANES).optional(),
        add_labels: z.array(z.string()).max(20).optional(),
        remove_labels: z.array(z.string()).max(20).optional(),
        scope_paths: z.array(z.string()).max(50).optional(),
        spec_ref: z.string().optional(),
        pr_url: z.string().url().optional(),
        expected_version: z.number().int().optional(),
        actor,
      },
      annotations: WRITE,
    },
    wrap((a) => {
      const { id: tid, actor: who_, expected_version, ...patch } = a;
      return workspace().store.update(tid, patch, who(who_), expected_version);
    }),
  );

  server.registerTool(
    "flow_claim",
    {
      title: "Claim ticket",
      description:
        "Atomically claim a ticket (id) or the head of the ready queue (next: true). Returns the ticket with its lease and branch name. " +
        "CLAIM_CONFLICT means someone else won — pick again. WIP_LIMIT means finish or release your current ticket first.",
      inputSchema: {
        id: id.optional(),
        next: z.boolean().optional(),
        label: z.string().optional(),
        epic: z.string().optional(),
        skills: z.array(z.string()).max(20).optional(),
        lease_minutes: z.number().int().min(1).max(480).optional(),
        actor,
      },
      annotations: WRITE,
    },
    wrap((a) => {
      if (!a.id && !a.next) throw new FlowError("INVALID_ARGUMENT", "pass id or next: true");
      return claimTicket(workspace(), a.id ?? null, who(a.actor), {
        filter: { label: a.label, epic: a.epic, skills: a.skills },
        leaseMinutes: a.lease_minutes,
      });
    }),
  );

  server.registerTool(
    "flow_heartbeat",
    {
      title: "Heartbeat",
      description: "Extend your lease on a claimed / in-progress ticket.",
      inputSchema: { id, lease_minutes: z.number().int().min(1).max(480).optional(), actor },
      annotations: { ...WRITE, idempotentHint: true },
    },
    wrap((a) => workspace().store.heartbeat(a.id, who(a.actor), a.lease_minutes)),
  );

  server.registerTool(
    "flow_release",
    {
      title: "Release claim",
      description: "Give the ticket back to the ready queue. A reason records a failed attempt.",
      inputSchema: { id, reason: z.string().max(2000).optional(), actor },
      annotations: WRITE,
    },
    wrap((a) => workspace().store.transition(a.id, "release", who(a.actor), { reason: a.reason })),
  );

  server.registerTool(
    "flow_transition",
    {
      title: "Lifecycle transition",
      description:
        "start | block (reason + unblock_condition) | unblock | submit (runs the DoD in the worktree that has the ticket's branch and returns it as dod.dir; needs a handoff note) | approve (needs all AC Verified; not by the owner) | " +
        "reject (reason) | close (only without review gate) | promote (backlog→ready) | demote.",
      inputSchema: {
        id,
        action: z.enum(["start", "block", "unblock", "submit", "approve", "reject", "close", "promote", "demote"]),
        reason: z.string().max(4000).optional(),
        unblock_condition: z.string().max(1000).optional(),
        skip_dod: z.boolean().optional().describe("Skip DoD commands on submit (recorded in the event)"),
        actor,
      },
      annotations: WRITE,
    },
    wrap(async (a) => {
      const { ticket, ...submitted } = await applyAction(workspace(), a.id, a.action as Action, who(a.actor), {
        reason: a.reason,
        unblockCondition: a.unblock_condition,
        skipDod: a.skip_dod,
        cwd,
        serverCwd: true,
      });
      return { ...ticket, ...submitted };
    }),
  );

  server.registerTool(
    "flow_comment",
    {
      title: "Comment / handoff",
      description:
        "Add a note, a review comment, or a handoff (kind=handoff): what changed, decisions and why, what's left, gotchas. Required before submit.",
      inputSchema: { id, body: z.string().min(1).max(20000), kind: z.enum(["note", "handoff", "review"]).default("note"), actor },
      annotations: WRITE,
    },
    wrap((a) => workspace().store.comment(a.id, a.kind, a.body, who(a.actor))),
  );

  server.registerTool(
    "flow_ac",
    {
      title: "Acceptance criteria",
      description:
        "op=add (text) or op=verify (ac_id, verdict Verified|Failed|Unknown, evidence — required for Verified). " +
        "Changing the criteria or waiving one on the user's say-so goes through flow_human_action (ac_add, ac_verdict), which asks them.",
      inputSchema: {
        id,
        op: z.enum(["add", "verify"]),
        ac_id: z.string().regex(/^AC-\d+$/).optional(),
        text: z.string().max(1000).optional(),
        verdict: z.enum(["Verified", "Failed", "Unknown"]).optional(),
        evidence: z.string().max(4000).optional(),
        actor,
      },
      annotations: WRITE,
    },
    wrap((a) => {
      const store = workspace().store;
      if (a.op === "add") {
        if (!a.text) throw new FlowError("INVALID_ARGUMENT", "text is required for op=add");
        return store.addAcceptance(a.id, a.text, who(a.actor), a.ac_id);
      }
      if (!a.ac_id || !a.verdict) throw new FlowError("INVALID_ARGUMENT", "ac_id and verdict are required for op=verify");
      return store.verifyAcceptance(a.id, a.ac_id, a.verdict, a.evidence ?? null, who(a.actor));
    }),
  );

  server.registerTool(
    "flow_dep",
    {
      title: "Dependency",
      description: "Add (or remove) an edge: id depends on depends_on. kind blocks (default) | parent (epic) | discovered-from. Cycles are rejected.",
      inputSchema: {
        id,
        depends_on: z.string(),
        kind: z.enum(["blocks", "parent", "discovered-from"]).default("blocks"),
        remove: z.boolean().optional(),
        actor,
      },
      annotations: WRITE,
    },
    wrap((a) => {
      const store = workspace().store;
      if (a.remove) store.removeDep(a.id, a.depends_on, a.kind, who(a.actor));
      else store.addDep(a.id, a.depends_on, a.kind, who(a.actor));
      return store.get(a.id);
    }),
  );

  server.registerTool(
    "flow_review_jev",
    {
      title: "Advisory Jev review",
      description:
        "Ask Jev (paid TypeSafe API, via the jev-mcp checkout in jev.path) whether a ticket in review has evidence for each acceptance criterion. " +
        "Records an advisory review comment; never approves, rejects or verifies. Use dry_run: true to see the request without calling Jev.",
      inputSchema: { id, dry_run: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const { jevReview } = await import("../integrations/jev.js");
      return jevReview(workspace(), a.id, { cwd, dryRun: !!a.dry_run });
    }),
  );

  server.registerTool(
    "flow_review_brief",
    {
      title: "Independent review brief",
      description:
        "You cannot approve a ticket you worked on. Call this for a ticket in review to get an independent reviewer: a fresh reviewer actor id " +
        "and a complete review prompt. Pass `prompt` to a subagent (Claude Code: the task:reviewer agent) or another harness; the reviewer " +
        "records its own verdict on every criterion and approves or rejects using that actor. Records review.requested.",
      inputSchema: {
        id,
        harness: z.string().max(40).optional().describe("Reviewer harness prefix, e.g. claude or codex. Defaults to the caller's harness."),
        actor,
      },
      annotations: WRITE,
    },
    wrap(async (a) => {
      const { reviewBrief } = await import("../core/review.js");
      return reviewBrief(workspace(), a.id, who(a.actor), { harness: a.harness });
    }),
  );

  // ───────────── the user's authority, asked for in a dialog ─────────────
  /**
   * Ask the user, through an MCP elicitation the client shows them and the model cannot answer, to approve one action.
   * Fails closed: no elicitation capability, no answer, decline, cancel, or an accept whose box is not Yes all refuse.
   */
  async function askUser(message: string): Promise<HumanApproval> {
    if (!server.server.getClientCapabilities()?.elicitation) {
      throw new FlowError("UNAUTHORIZED", "this MCP client cannot show the user a confirmation dialog (no elicitation support), so an agent cannot act with their authority here", {
        nextSteps: ["the user approves on the dashboard (agent-flow serve); don't send them to a terminal"],
      });
    }
    let res: { action: string; content?: Record<string, unknown> };
    try {
      res = await server.server.request(
        {
          method: "elicitation/create",
          params: {
            message,
            requestedSchema: {
              type: "object",
              properties: { confirm: { type: "boolean", title: "I approve this", description: "Accept to let the agent do this as you; Decline refuses", default: true } },
              required: ["confirm"],
            },
          },
        },
        ElicitResultSchema,
        { timeout: 15 * 60_000 },
      );
    } catch (err) {
      throw new FlowError("UNAUTHORIZED", `the user was not asked or did not answer: ${err instanceof Error ? err.message : String(err)}`, {
        nextSteps: ["the dialog shows only in this session: tell the user it is waiting here, then call flow_human_action again"],
      });
    }
    // The box defaults to Yes, so Accept as shown approves. An accept without confirm === true (empty, malformed) is not an approval;
    // a client that fills in the schema default sends Yes, which approves like a user accepting the default.
    if (res.action !== "accept" || res.content?.confirm !== true) {
      throw new FlowError("UNAUTHORIZED", `the user did not approve (${res.action === "accept" ? "the box was not Yes" : res.action})`);
    }
    return { by: localHuman(), via: "mcp-elicitation" };
  }

  /** Text the user is asked to approve must be all visible: an invisible character is hidden text. */
  function refuseInvisible(what: string, s: string): void {
    const found = invisibleIn(s);
    if (found.length) {
      throw new FlowError("INVALID_ARGUMENT", `${what} contains characters the dialog cannot show the user (${found.slice(0, 5).join(", ")}); remove them first`);
    }
  }

  server.registerTool(
    "flow_human_action",
    {
      title: "Act with the user's approval",
      description:
        "For what only the user may do: approve a ticket as them (also your own), close with force past the review gate, set a status directly, " +
        "unblock a ticket as them, which also answers a needs-human escalation, " +
        "add an acceptance criterion (ac_add, text), record a verdict on one including Waived to set it aside (ac_verdict, ac_id, verdict; the reason is the evidence), " +
        "or record their decision as a note (note, text). " +
        "The server shows the user a confirmation dialog and acts only if they accept it; you cannot answer it. The event keeps you as the actor and " +
        "records who approved. Use this instead of asking the user to run agent-flow in a terminal.",
      inputSchema: {
        id,
        action: z.enum(["approve", "close", "set_status", "unblock", "ac_add", "ac_verdict", "note"]),
        reason: z.string().min(3).max(2000).describe("Why, in one or two sentences; shown to the user in the dialog"),
        force: z.boolean().optional().describe("approve/close: skip the gates (unverified criteria, the review gate)"),
        status: z.enum(STATUSES).optional().describe("set_status: the status to set"),
        text: z.string().min(1).max(600).optional().describe("ac_add: the criterion; note: the user's decision, in their words (shown to them in full)"),
        ac_id: z.string().regex(/^AC-\d+$/).optional().describe("ac_verdict: the criterion"),
        verdict: z.enum(["Verified", "Failed", "Unknown", "Waived"]).optional().describe("ac_verdict: Waived sets the criterion aside"),
        actor,
      },
      annotations: DESTRUCTIVE,
    },
    wrap(async (a) => {
      const requester = who(a.actor);
      const store = workspace().store;
      if (a.action === "set_status" ? !a.status : a.status) throw new FlowError("INVALID_ARGUMENT", "status goes with action set_status, and only with it");
      if ((a.action === "set_status" || a.action === "unblock") && a.force) throw new FlowError("INVALID_ARGUMENT", "force is for approve and close");
      if (actorKind(requester) === "agent") {
        // What is recorded must be what the user saw, so nothing the dialog would cut short or could not show is accepted.
        if (a.reason.length > 600) throw new FlowError("INVALID_ARGUMENT", "keep the reason to 600 characters: the user sees it whole and it is recorded as they saw it");
        refuseInvisible("the reason", a.reason);
        if (a.text) refuseInvisible("the text", a.text);
      }
      // The title, reason and text are agent-written: keep them on one capped line each, so they can't bury the action line.
      const flat = (s: string, max: number) => { const one = s.replace(/\s+/g, " ").trim(); return one.length > max ? `${one.slice(0, max - 1)}…` : one; };
      const ask = (what: string, t: { id: string; title: string; status: string }, extra: string[] = []) =>
        actorKind(requester) === "agent"
          ? askUser(
              [
                `Agent ${token(requester)} asks to ${inline(what)} as you. Accept approves; Decline refuses.`,
                `Ticket: ${token(t.id)} "${flat(inline(t.title), 120)}", now ${t.status}.`,
                ...extra,
                // A verdict's reason is its evidence, and is already shown as that.
                ...(a.action === "ac_verdict" ? [] : [`Agent's reason: ${flat(a.reason, 600)}`]),
              ].join("\n"),
            )
          : Promise.resolve(undefined);
      if (a.action === "ac_add" || a.action === "ac_verdict" || a.action === "note") {
        if (a.force) throw new FlowError("INVALID_ARGUMENT", "force is for approve and close");
        if (a.action !== "ac_verdict" && (a.ac_id || a.verdict)) throw new FlowError("INVALID_ARGUMENT", "ac_id and verdict go with action ac_verdict");
        const t = store.get(a.id);
        if (a.action === "ac_add") {
          if (!a.text) throw new FlowError("INVALID_ARGUMENT", "text is required for ac_add");
          const humanApproval = await ask("add an acceptance criterion", t, [`New criterion: ${flat(a.text, 1000)}`]);
          return store.addAcceptance(t.id, a.text, requester, undefined, { humanApproval });
        }
        if (a.action === "note") {
          if (!a.text) throw new FlowError("INVALID_ARGUMENT", "text is required for note");
          const humanApproval = await ask("record your decision as a note", t, [`Note: ${flat(a.text, 1000)}`]);
          return store.comment(t.id, "note", a.text, requester, { humanApproval });
        }
        if (a.text) throw new FlowError("INVALID_ARGUMENT", "text goes with ac_add and note; the reason is the verdict's evidence");
        if (!a.ac_id || !a.verdict) throw new FlowError("INVALID_ARGUMENT", "ac_id and verdict are required for ac_verdict");
        // Don't ask the user about a criterion that does not exist.
        const ac = store.detail(t.id, { events: 0 }).acceptance.find((x) => x.ac_id === a.ac_id);
        if (!ac) throw new FlowError("NOT_FOUND", `${a.ac_id} not found on ${t.id}`);
        // The user must see the whole criterion they are deciding on; don't let a long one be cut short in the dialog.
        if (ac.text.replace(/\s+/g, " ").trim().length > 1000) {
          throw new FlowError("INVALID_ARGUMENT", `${ac.ac_id} is longer than the dialog can show (1000 characters); rewrite it shorter first (flow_ac op add with the same ac_id), then ask again`);
        }
        if (actorKind(requester) === "agent") refuseInvisible(ac.ac_id, ac.text);
        const humanApproval = await ask(`mark ${ac.ac_id} ${a.verdict}`, t, [`${ac.ac_id}: ${flat(ac.text, 1000)}`, `Reason, recorded as the evidence: ${flat(a.reason, 1000)}`]);
        // The verdict lands only on the text the user saw: the criterion may be rewritten while the dialog is open.
        return store.verifyAcceptance(t.id, ac.ac_id, a.verdict, a.reason, requester, { humanApproval, expectText: ac.text });
      }
      if (a.text || a.ac_id || a.verdict) throw new FlowError("INVALID_ARGUMENT", "text, ac_id and verdict go with ac_add, ac_verdict and note");
      const t = store.get(a.id);
      // Don't ask the user for something the store will refuse anyway; the store still checks it.
      if (a.action !== "set_status" && !canTransition(a.action, t.status)) {
        throw new FlowError("INVALID_TRANSITION", `cannot ${a.action} ${t.id}: it is ${t.status}`, {
          nextSteps: [`flow_human_action {"id":"${t.id}","action":"set_status","status":"done","reason":"…"} sets it directly`],
        });
      }
      const unverified = store.detail(t.id, { events: 0 }).acceptance.filter((x) => x.verdict !== "Verified" && !x.waived_by).map((x) => x.ac_id);
      if (a.action === "approve" && !a.force && unverified.length) {
        throw new FlowError("GATE_FAILED", `acceptance criteria not verified: ${unverified.join(", ")}`, {
          details: { unverified },
          nextSteps: ["verify them first (flow_ac), or pass force: true if the user accepts it as is"],
        });
      }
      const what =
        a.action === "set_status"
          ? `set ${t.id} to ${a.status}`
          : a.action === "unblock"
          ? `unblock ${t.id}${t.labels.includes("needs-human") ? ", answering its needs-human escalation" : ""}`
          : `${a.action} ${t.id}${a.force ? ` with force, skipping the gates${unverified.length ? ` (unverified: ${unverified.join(", ")})` : ""}` : ""}`;
      const humanApproval = await ask(what, t);
      if (a.action === "set_status") return store.setStatusAdmin(t.id, a.status!, requester, a.reason, { humanApproval });
      return store.transition(t.id, a.action, requester, { reason: a.reason, force: a.force, humanApproval });
    }),
  );

  // ───────────── destructive / bulk (confirmation required) ─────────────
  server.registerTool(
    "flow_cancel",
    {
      title: "Cancel ticket",
      description: "Cancel a ticket. Destructive: requires confirmed: true after the user agrees.",
      inputSchema: { id, reason: z.string().max(2000).optional(), confirmed: z.boolean().optional(), actor },
      annotations: DESTRUCTIVE,
    },
    wrap((a) => {
      requireConfirmed(a.confirmed, "cancel");
      return workspace().store.transition(a.id, "cancel", who(a.actor), { reason: a.reason });
    }),
  );

  server.registerTool(
    "flow_reopen",
    {
      title: "Reopen ticket",
      description: "Reopen a done ticket (back to ready). Requires a reason and confirmed: true.",
      inputSchema: { id, reason: z.string().min(3).max(2000), confirmed: z.boolean().optional(), actor },
      annotations: DESTRUCTIVE,
    },
    wrap((a) => {
      requireConfirmed(a.confirmed, "reopen");
      return workspace().store.transition(a.id, "reopen", who(a.actor), { reason: a.reason });
    }),
  );

  server.registerTool(
    "flow_import_tasks",
    {
      title: "Import SDD tasks",
      description:
        "Turn a spec-driven task list into an epic + tickets with dependencies: framework /tasks T-n table, Spec Kit tasks.md, or an OpenSpec change folder. " +
        "Run with dry_run: true first; the real import requires confirmed: true. Re-imports are idempotent.",
      inputSchema: {
        path: z.string().min(1).describe("Path relative to the project root"),
        format: z.enum(["auto", "framework", "speckit", "openspec", "checklist"]).default("auto"),
        spec: z.string().optional().describe("Spec file with AC-n lines (framework format)"),
        epic_title: z.string().optional(),
        no_epic: z.boolean().optional(),
        backlog: z.boolean().optional().describe("Import into backlog instead of ready"),
        dry_run: z.boolean().optional(),
        confirmed: z.boolean().optional(),
        actor,
      },
      annotations: DESTRUCTIVE,
    },
    wrap((a) => {
      const w = workspace();
      const file = path.resolve(w.paths.root, a.path);
      const plan = buildPlan(file, a.format as ImportFormat, { specFile: a.spec ? path.resolve(w.paths.root, a.spec) : undefined });
      if (a.dry_run) return { dry_run: true, format: plan.format, epic: plan.epic?.title, tasks: plan.tasks, warnings: plan.warnings };
      requireConfirmed(a.confirmed, "import");
      const res = applyPlan(w.store, plan, who(a.actor), { status: a.backlog ? "backlog" : "ready", epicTitle: a.epic_title, noEpic: a.no_epic, root: w.paths.root });
      return { epic: res.epic, created: res.created.map((t) => ({ id: t.id, title: t.title, blocked_by: t.blocked_by })), existing: res.existing.map((t) => t.id), warnings: res.warnings };
    }),
  );

  // ───────────── resources ─────────────
  server.registerResource(
    "workflow-overview",
    "flow://workflow/overview",
    { title: "agent-flow workflow", description: "Read first: states, the five-step loop, gates and conventions.", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: WORKFLOW_OVERVIEW }] }),
  );

  server.registerResource(
    "board",
    "flow://board",
    { title: "Board", description: "Current Kanban board as JSON", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(workspace().store.board()) }] }),
  );

  server.registerResource(
    "ticket",
    new ResourceTemplate("flow://ticket/{id}", {
      list: async () => ({
        resources: workspace()
          .store.list({ status: ["ready", "claimed", "in_progress", "review", "blocked"], limit: 100 })
          .map((t) => ({ uri: `flow://ticket/${t.id}`, name: `${t.id} ${t.title}`, mimeType: "text/markdown" })),
      }),
    }),
    { title: "Ticket", description: "A ticket rendered as markdown context", mimeType: "text/markdown" },
    async (uri, vars) => {
      const tid = String(vars.id);
      const res = primeContext(workspace().store, { ticketId: tid, maxChars: 20000 });
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: res.text }] };
    },
  );

  return { server, workspace, close: () => (ws as Workspace | null)?.close() };
}

export async function runStdioServer(opts: FlowMcpOptions = {}): Promise<void> {
  const { server, close } = createFlowMcpServer(opts);
  const transport = new StdioServerTransport();
  const shutdown = () => {
    close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await server.connect(transport);
}
