// The files HQ writes into each agent's folder. All of them are listed in the
// clone's .git/info/exclude, so they are never committed.

import { lstatSync } from "node:fs";
import { agentRead, agentRemove, agentWrite } from "./lib/agentFs";
import { run } from "./lib/exec";
import { join } from "node:path";
import { stackRoleMd } from "../src/data/stack";
import type { AgentConfig, HqConfig } from "../src/data/types";
import { HQ_FS_EXCLUDES, writeHqWorkspaceFiles, type ProjectedState } from "./hqFs";

/** Legacy Team MCP config, written only when `legacyMcp` or `HQ_LEGACY_MCP=1` is enabled. */
export const MCP_CONFIG = ".claude/hq-mcp.json";
/** Local mode on Windows: hooks run this with node (no sh or curl there). */
export const HOOK_SCRIPT = ".jsmhq-hook.mjs";
/** HQ's generated role file. Its own name, so a ROLE.md the project has is never overwritten. */
export const ROLE_FILE = ".jsmhq-role.md";
export const HQ_FILES = [ROLE_FILE, ".claude/settings.local.json", HOOK_SCRIPT];

export const legacyMcpEnabled = (cfg?: HqConfig): boolean =>
  process.env.HQ_LEGACY_MCP === "1" || Boolean(cfg?.project.legacyMcp);

/** Extra context for the generated role and projected workspace state. */
export interface RoleExtras {
  ownRole?: string | null;
  hasEnvFile?: boolean;
  state?: ProjectedState;
}

/** Recognises HQ-generated role files across both legacy MCP and CLI-first formats. */
export const isHqRole = (text: string) =>
  text.includes("You are managed by JSM HQ.") &&
  (text.includes("## Team MCP (server `hq`)") || text.includes("## HQ Files & CLI"));

/**
 * The folder's own ROLE.md, if it has one (it's included in the generated role). A ROLE.md that an
 * older HQ generated there is removed, along with the exclude line HQ added for it.
 */
export async function adoptRoleFile(dir: string): Promise<string | null> {
  const text = agentRead(dir, "ROLE.md");
  if (text === null) return null;
  if (!isHqRole(text)) return text.slice(0, 20_000);
  const tracked = await run("git", ["ls-files", "--error-unmatch", "ROLE.md"], { cwd: dir });
  if (!tracked.ok) {
    agentRemove(dir, "ROLE.md");
    removeFromExclude(dir, ["ROLE.md"]);
  }
  return null;
}
export const MARK = "# jsmhq-hook";
/** Same marker for node hook commands (cmd and PowerShell have no `#` comments). */
const MARK_ARG = "--jsmhq-hook";
const isOurs = (command: string) => command.includes(MARK) || command.includes(MARK_ARG);

/**
 * Hooks run where the agent runs. Sandboxes are Linux, so they use sh + curl;
 * a Local-mode agent on Windows uses the node script instead.
 * HQ_NODE_HOOKS=1 forces the script (to test it on macOS/Linux).
 */
export function hookScriptFor(agent: AgentConfig, dir: string): string | null {
  if (agent.mode !== "local" || (process.platform !== "win32" && process.env.HQ_NODE_HOOKS !== "1")) return null;
  return join(dir, HOOK_SCRIPT).replace(/\\/g, "/");
}

const HOOK_SCRIPT_SOURCE = `// Written by JSM HQ (git-excluded). Sends this agent's hook events to HQ.
// Usage: node .jsmhq-hook.mjs <url> <token> [--print-reply] | --print-role
import { readFileSync } from "node:fs";

const args = process.argv.slice(2).filter((a) => a !== "${MARK_ARG}");
if (args[0] === "--print-role") {
  try {
    process.stdout.write(readFileSync(new URL("./${ROLE_FILE}", import.meta.url), "utf8"));
  } catch {}
  process.exit(0);
}
const [url, token, print] = args;
let body = "";
let sent = false;
const send = async () => {
  if (sent) return;
  sent = true;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body || "{}",
      signal: AbortSignal.timeout(4000),
    });
    // Stop: HQ's reply ({"decision":"block",...}) hands over queued messages.
    if (print === "--print-reply" && res.ok) process.stdout.write(await res.text());
  } catch {}
  process.exit(0);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (body += d));
process.stdin.on("end", send);
setTimeout(send, 2000).unref();
`;

export function writeHookScript(dir: string) {
  agentWrite(dir, HOOK_SCRIPT, HOOK_SCRIPT_SOURCE);
}

// PostToolUse: the moment a question or permission prompt is answered, the tool completes.
const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "SessionEnd"] as const;

/** URL agents use to reach HQ: through the sandbox proxy, or straight to localhost. */
export function hqUrl(agent: AgentConfig, port: number): string {
  return agent.mode === "sandbox" ? `http://host.docker.internal:${port}` : `http://127.0.0.1:${port}`;
}

export function roleMd(agent: AgentConfig, cfg: HqConfig, extras: RoleExtras = {}): string {
  const team = cfg.team.map((a) => `- ${a.name} (${a.role}${a.isLead ? ", lead" : ""})${a.id === agent.id ? " <- you" : ""}`).join("\n");
  const rules = agent.isLead
    ? [
        "You plan the work and assign it to the team. You never write app code.",
        "Plan vertical, independent tasks that one generalist engineer can ship end-to-end: one task = one branch = one PR. Avoid splitting a single feature across persona handoffs (such as separate frontend, backend, and test tasks that wait on each other or play telephone).",
        "Keep file boundaries disjoint across parallel tasks so teammates never conflict. Give each task the files it may edit and a clear done-when.",
        "Assign only to agents that are running and free (check `.jsmhq/hq/board.md` or `./.jsmhq/hq/bin/hq workers`).",
        cfg.workflow.merge.by === "lead"
          ? "You merge PRs once they pass review (`gh pr merge <number> --squash --delete-branch`), one at a time, in an order that avoids conflicts. HQ tells you when each one passes."
          : "The user merges PRs; never merge one yourself. Decide the order they should land in, and tell the user if one blocks another.",
        "If the user changes who merges, HQ tells you. Follow the latest message.",
      ]
    : [
        "Work only on the task you were given. One task = one branch = one PR.",
        "When HQ tells you to start a task, read `.jsmhq/hq/my-task.md` and run `./.jsmhq/hq/bin/hq my-task` (marks it in-progress), then `git pull origin main` and create a branch.",
        'Edit only the files the task lists. Need another file? Ask the lead with `./.jsmhq/hq/bin/hq msg lead "..."`.',
        "Title PRs `[TASK-ID] Short title` and open them with `gh pr create`, then run `./.jsmhq/hq/bin/hq set-status in-review --pr <number>`.",
        "`set-status` notifies the lead automatically; do not send a duplicate message.",
        'If you are blocked or need a decision, run `./.jsmhq/hq/bin/hq set-status blocked --reason "<why>"`.',
      ];
  rules.push(
    'When you need the user to do something outside your workspace (create an account, database or API key, change a setting in a dashboard, or add an app variable), run `./.jsmhq/hq/bin/hq ask "<title>" --steps "<exact steps>"`, then keep working on what you can. Never include secret values; name the variable instead. Variables reach you through HQ: ask the user to add NAME to your App variables in HQ (Settings -> Sandbox -> App variables) and restart you; there is no env file inside your sandbox to edit.',
  );
  if (agent.mode === "sandbox")
    rules.push(
      'Your sandbox blocks most websites and APIs. If a request you need is blocked (a docs page or an API: usually a 403 saying "Approval required for <host>"), run `./.jsmhq/hq/bin/hq access <domain> --why "<reason>"`, then continue with other work until HQ tells you it was answered. Never work around the block.',
    );
  return [
    `# ${agent.name} - ${agent.role}`,
    "",
    agent.roleMd.trim(),
    "",
    "## Team",
    team,
    "",
    "## Rules",
    ...rules.map((r) => `- ${r}`),
    "",
    ...(stackRoleMd(cfg.stack) ? [stackRoleMd(cfg.stack), ""] : []),
    ...(extras.hasEnvFile
      ? [
          "## App variables",
          "Your session already has this project's app variables (from HQ's env file) as environment variables. There is no .env file for them. See the names with `printenv | cut -d= -f1`; never print or commit the values. Code reads them from the environment as usual. Don't create a .env file with them unless the user asks.",
          "",
        ]
      : []),
    ...(extras.ownRole?.trim() ? ["## From ROLE.md in this folder", extras.ownRole.trim(), ""] : []),
    "## HQ Files & CLI",
    "- `.jsmhq/hq/my-task.md`: your current assigned task spec, allowed files, dependencies, and PR title rules.",
    "- `.jsmhq/hq/board.md` and `.jsmhq/hq/state.json`: live boards, tasks, and worker statuses (read directly with file tools, `grep`, or `jq`).",
    "- `./.jsmhq/hq/bin/hq --help`: zero-schema CLI for status updates, task management, and messaging teammates (pass `--json` when structured output is needed).",
    "Messages that start with `[HQ]` come from JSM HQ: assignments from the lead, or messages from teammates. Act on them.",
    'Teammates work in isolated workspaces and cannot see your files or terminal. Talk to them only with `./.jsmhq/hq/bin/hq msg <agent> "<message>"`.',
    "",
    `Project: ${cfg.project.name} (${cfg.project.repo}). You are managed by JSM HQ.`,
    "",
  ].join("\n");
}

type HookEntry = { matcher?: string; hooks: { type: "command"; command: string; timeout?: number }[] };
type Settings = { hooks?: Record<string, HookEntry[]>; permissions?: { allow?: string[]; [k: string]: unknown }; [k: string]: unknown };

export function hookCommand(url: string, token: string, agentId: string, event: string, script: string | null = null, printReply = event === "Stop"): string {
  if (script) return `node "${script}" ${url}/hook/${agentId}/${event} ${token}${printReply ? " --print-reply" : ""} ${MARK_ARG}`;
  // Stop (and Antigravity hooks) print HQ's JSON reply to stdout.
  const out = printReply ? "2>/dev/null" : ">/dev/null 2>&1";
  return `curl -sf -m 4 -X POST -H 'Authorization: Bearer ${token}' -H 'Content-Type: application/json' --data-binary @- '${url}/hook/${agentId}/${event}' ${out} || true ${MARK}`;
}

/**
 * Hooks report state to HQ. SessionStart also prints ROLE.md, which Claude Code
 * adds to the session's context. Existing user hooks are kept.
 */
export function writeSettings(dir: string, agent: AgentConfig, port: number, token: string, useLegacyMcp = false) {
  const script = hookScriptFor(agent, dir);
  const file = ".claude/settings.local.json";
  let settings: Settings = {};
  const existing = agentRead(dir, file); // a symlink reads as missing: never pull in a host file
  if (existing) {
    try {
      settings = JSON.parse(existing) as Settings;
    } catch {
      settings = {};
    }
  }
  const hooks: Record<string, HookEntry[]> = { ...(settings.hooks ?? {}) };
  const url = hqUrl(agent, port);
  for (const event of HOOK_EVENTS) {
    const kept = (hooks[event] ?? [])
      .map((e) => ({ ...e, hooks: e.hooks.filter((h) => !isOurs(h.command)) }))
      .filter((e) => e.hooks.length);
    const ours: HookEntry["hooks"] = [{ type: "command", command: hookCommand(url, token, agent.id, event, script), timeout: 5 }];
    if (event === "SessionStart")
      ours.unshift({ type: "command", command: script ? `node "${script}" --print-role ${MARK_ARG}` : `cat "$CLAUDE_PROJECT_DIR/${ROLE_FILE}" 2>/dev/null || true ${MARK}` });
    hooks[event] = [...kept, event === "PreToolUse" || event === "PostToolUse" ? { matcher: "*", hooks: ours } : { hooks: ours }];
  }
  const prevAllow = (settings.permissions?.allow ?? []).filter((p) => useLegacyMcp || p !== "mcp__hq");
  const allow = new Set([
    ...prevAllow,
    "Bash(./.jsmhq/hq/bin/hq:*)",
    "Bash(.jsmhq/hq/bin/hq:*)",
    "Bash(node .jsmhq-cli.mjs:*)",
    ...(useLegacyMcp ? ["mcp__hq"] : []),
  ]);
  agentWrite(dir, file, JSON.stringify({ ...settings, hooks, permissions: { ...(settings.permissions ?? {}), allow: [...allow] } }, null, 2) + "\n");
}

/** Legacy Team MCP config: HQ's URL plus this agent's identity and token. */
export function writeMcpConfig(dir: string, agent: AgentConfig, port: number, token: string) {
  const config = {
    mcpServers: {
      hq: { type: "http", url: `${hqUrl(agent, port)}/mcp`, headers: { Authorization: `Bearer ${token}`, "X-HQ-Agent": agent.id } },
    },
  };
  agentWrite(dir, MCP_CONFIG, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
}

/** Claude Code's files: the role (loaded by SessionStart), hooks, and the `.jsmhq/hq/` state + `hq` CLI. */
export function writeClaudeFiles(dir: string, agent: AgentConfig, cfg: HqConfig, token: string, extras: RoleExtras = {}) {
  const useLegacyMcp = legacyMcpEnabled(cfg);
  excludeFromGit(dir, [...HQ_FILES, ...HQ_FS_EXCLUDES, ...(useLegacyMcp ? [MCP_CONFIG] : [])]);
  agentWrite(dir, ROLE_FILE, roleMd(agent, cfg, extras));
  writeSettings(dir, agent, cfg.project.hqPort, token, useLegacyMcp);
  writeHqWorkspaceFiles(dir, agent, cfg, token, extras.state);
  if (useLegacyMcp) {
    writeMcpConfig(dir, agent, cfg.project.hqPort, token);
  } else {
    agentRemove(dir, MCP_CONFIG);
    removeFromExclude(dir, [MCP_CONFIG]);
  }
  if (hookScriptFor(agent, dir)) writeHookScript(dir);
}

/** Removes lines HQ added to .git/info/exclude. */
export function removeFromExclude(dir: string, paths: string[]) {
  const file = ".git/info/exclude";
  const current = agentRead(dir, file);
  if (current === null) return;
  const next = current.split("\n").filter((l) => !paths.includes(l)).join("\n");
  if (next !== current) agentWrite(dir, file, next);
}

/** Adds paths to .git/info/exclude (a per-clone .gitignore that is never committed). */
export function excludeFromGit(dir: string, paths: string[]) {
  // Only a real .git folder (a worktree's .git is a file; a symlink isn't followed).
  try {
    if (!lstatSync(join(dir, ".git")).isDirectory()) return;
  } catch {
    return;
  }
  const file = ".git/info/exclude";
  const current = agentRead(dir, file) ?? "";
  const missing = paths.filter((p) => !current.split("\n").includes(p));
  if (missing.length) agentWrite(dir, file, current + (current.endsWith("\n") || !current ? "" : "\n") + "# JSM HQ\n" + missing.join("\n") + "\n");
}
