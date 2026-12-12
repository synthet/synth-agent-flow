/**
 * FlowError next steps are written for the CLI (`agent-flow submit <id>`), because the store is surface-agnostic. An MCP client
 * that reads them shells out or hands the user a command to run in another terminal, so the MCP surface rewrites the ones that
 * have a flow_* equivalent into that call. Steps with no MCP equivalent (swarm review, config, worktrees) pass through unchanged.
 */

const call = (tool: string, args: Record<string, unknown>) => `${tool} ${JSON.stringify(args)}`;

/** Each rule matches one CLI command anywhere in a step; `[^\\s\`]+` stops an id at a space or a closing backtick. */
const ID = "([^\\s`]+)";
const RULES: Array<[RegExp, (...m: string[]) => string]> = [
  [
    new RegExp(`agent-flow ac verify ${ID} (AC-\\d+) --verdict (\\w+) --evidence "([^"]*)"(?: --actor ${ID})?`, "g"),
    (_, id, ac_id, verdict, evidence, actor) =>
      call("flow_ac", { id, op: "verify", ac_id, verdict, evidence, ...(actor ? { actor } : {}) }),
  ],
  [new RegExp(`agent-flow note ${ID} --handoff "([^"]*)"`, "g"), (_, id, body) => call("flow_comment", { id, kind: "handoff", body })],
  [new RegExp(`agent-flow review ${ID} --brief`, "g"), (_, id) => call("flow_review_brief", { id })],
  [new RegExp(`agent-flow submit ${ID}`, "g"), (_, id) => call("flow_transition", { id, action: "submit" })],
  [new RegExp(`agent-flow promote ${ID}`, "g"), (_, id) => call("flow_transition", { id, action: "promote" })],
  [new RegExp(`agent-flow release ${ID}`, "g"), (_, id) => call("flow_release", { id })],
  [new RegExp(`agent-flow show ${ID}`, "g"), (_, id) => call("flow_get", { id })],
  // These stop where more CLI flags follow (`--mine`, `--label x`): the flow_* call would silently drop them, so the step stays CLI.
  [/agent-flow list --status (\w+)(?![\w,-]| -)/g, (_, status) => call("flow_list", { status: [status] })],
  [/agent-flow list(?![\w-]| -)/g, () => call("flow_list", {})],
  [/agent-flow claim --next(?![\w-]| -)/g, () => call("flow_claim", { next: true })],
  [/agent-flow ready(?![\w-]| -)/g, () => call("flow_ready", {})],
  [/or a human approves on the dashboard/g, () => 'or, only when the user has said they approve it: flow_human_action {"action":"approve", id, reason} (asks them in a dialog)'],
];

/** Rewrite the CLI commands in one next step into flow_* calls. */
export function mcpStep(step: string): string {
  let out = step;
  for (const [re, to] of RULES) out = out.replace(re, (...m: unknown[]) => to(...(m.slice(0, -2) as string[])));
  return out;
}

export function mcpSteps(steps: string[]): string[] {
  return steps.map(mcpStep);
}
