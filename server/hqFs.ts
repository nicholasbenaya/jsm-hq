// Projects HQ board, task, and worker state into `.jsmhq/hq/` inside each agent's
// workspace and writes the zero-schema `hq` CLI executable (all git-excluded).

import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig, AgentStatus, Board, HqConfig, Task } from "../src/data/types";
import { excludeFromGit, hqUrl } from "./agentFiles";
import type { Hub } from "./hub";
import { agentWrite } from "./lib/agentFs";
import { log } from "./lib/log";
import { workspaceFor } from "./workspace";

export const HQ_FS_DIR = ".jsmhq/hq";
export const HQ_MY_TASK_FILE = ".jsmhq/hq/my-task.md";
export const HQ_BOARD_FILE = ".jsmhq/hq/board.md";
export const HQ_STATE_FILE = ".jsmhq/hq/state.json";
export const HQ_BIN_POSIX = ".jsmhq/hq/bin/hq";
export const HQ_BIN_CMD = ".jsmhq/hq/bin/hq.cmd";
export const HQ_BIN_PS1 = ".jsmhq/hq/bin/hq.ps1";
export const HQ_CLI_SCRIPT = ".jsmhq-cli.mjs";
export const HQ_FS_EXCLUDES = [".jsmhq/hq/", HQ_CLI_SCRIPT];

export interface ProjectedState {
  boards: Board[];
  tasks: Task[];
  agents: AgentStatus[];
}

function activeTaskFor(agentId: string, tasks: Task[], agents: AgentStatus[]): Task | undefined {
  const st = agents.find((a) => a.agentId === agentId);
  const byCurrent = st?.currentTaskId
    ? tasks.find((t) => t.id.toLowerCase() === st.currentTaskId!.trim().toLowerCase())
    : undefined;
  if (byCurrent && byCurrent.ownerId === agentId && byCurrent.status !== "done") return byCurrent;
  const mine = tasks.filter((t) => t.ownerId === agentId && t.status !== "done");
  return mine.find((t) => t.status === "in-progress") ?? mine.find((t) => t.status === "todo") ?? mine[0];
}

export function renderMyTaskMd(agent: AgentConfig, cfg: HqConfig, state: ProjectedState): string {
  const task = activeTaskFor(agent.id, state.tasks, state.agents);
  if (!task) {
    return [
      "# Current Task",
      "",
      "No active task assigned right now.",
      "- Read `.jsmhq/hq/board.md` or `.jsmhq/hq/state.json` to inspect boards, tasks, and teammates.",
      "- Run `./.jsmhq/hq/bin/hq --help` for coordination commands.",
      "",
    ].join("\n");
  }
  const board = state.boards.find((b) => b.id === task.boardId);
  const waitingOn = task.needs.filter((id) => state.tasks.find((t) => t.id.toLowerCase() === id.toLowerCase())?.status !== "done");
  const files = task.files ?? [];
  const allowedFiles = files.length
    ? files.map((f) => `\`${f}\``).join(", ")
    : "any files required for this task (keep scope tight)";
  const lines = [
    `# ${task.id}: ${task.title}`,
    "",
    `- **Status:** ${task.status}${task.prNumber ? ` (PR #${task.prNumber})` : ""}`,
    `- **Board:** ${board ? `${board.id} (${board.title})` : task.boardId}`,
    `- **Owner:** ${agent.name} (\`${agent.id}\`)`,
    `- **Waiting on:** ${waitingOn.length ? waitingOn.join(", ") : "none"}`,
    `- **Allowed files:** ${allowedFiles}`,
  ];
  if (task.description?.trim()) lines.push("", "## Description", "", task.description.trim());
  if (task.doneWhen?.trim()) lines.push("", "## Done When", "", task.doneWhen.trim());
  if (task.note?.trim()) lines.push("", "## Note", "", task.note.trim());
  lines.push(
    "",
    "## Workflow Rules",
    "",
    `- Pull latest \`main\` and create a dedicated branch (for example \`${agent.id}/${task.id.toLowerCase()}\`).`,
    `- Edit only the allowed files listed above. Ask the lead via \`./.jsmhq/hq/bin/hq msg lead "..."\` if you need broader scope.`,
    `- Open one PR titled \`[${task.id}] ${task.title}\` targeting \`${cfg.project.repo || "origin"}\`.`,
    `- Report progress with \`./.jsmhq/hq/bin/hq set-status in-progress\`, \`in-review --pr <number>\`, or \`blocked --reason "<why>"\`.`,
    "",
  );
  return lines.join("\n");
}

export function renderBoardMd(cfg: HqConfig, state: ProjectedState): string {
  const ownerName = (id: string | null) => (id ? (cfg.team.find((a) => a.id === id)?.name ?? id) : "unassigned");
  const lines = [`# ${cfg.project.name} Board`, "", "## Workers", ""];
  for (const a of cfg.team) {
    const st = state.agents.find((s) => s.agentId === a.id);
    const cur = activeTaskFor(a.id, state.tasks, state.agents);
    const roleTag = a.isLead ? `${a.role}, lead` : a.role;
    const session = st?.session.state ?? "stopped";
    const status = st?.state ?? "idle";
    const free = session === "running" && !a.isLead && !cur ? ", free" : "";
    const taskNote = cur ? `, task=${cur.id}` : "";
    const note = st?.note ? ` (${st.note})` : "";
    lines.push(`- **${a.name}** (\`${a.id}\`, ${roleTag}): session=${session}, state=${status}${free}${taskNote}${note}`);
  }
  lines.push("", "## Boards & Tasks", "");
  const sorted = [...state.boards].sort((x, y) => x.order - y.order);
  if (!sorted.length) {
    lines.push("_No boards yet._", "");
    return lines.join("\n");
  }
  for (const b of sorted) {
    lines.push(`### ${b.id}: ${b.title} [${b.status}]`, "");
    const tasks = state.tasks.filter((t) => t.boardId === b.id);
    if (!tasks.length) {
      lines.push("_No tasks._", "");
      continue;
    }
    for (const t of tasks) {
      const tFiles = t.files ?? [];
      const meta = [
        `owner: ${ownerName(t.ownerId)}`,
        t.prNumber ? `PR #${t.prNumber}` : "",
        t.needs.length ? `needs: ${t.needs.join(", ")}` : "",
        tFiles.length ? `files: ${tFiles.join(", ")}` : "",
      ].filter(Boolean);
      lines.push(`- [${t.status}] **${t.id}** ${t.title} (${meta.join("; ")})`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function renderStateJson(agent: AgentConfig, cfg: HqConfig, state: ProjectedState): string {
  const ownerName = (id: string | null) => (id ? (cfg.team.find((a) => a.id === id)?.name ?? id) : null);
  const payload = {
    project: { id: cfg.project.id, name: cfg.project.name, repo: cfg.project.repo },
    you: agent.id,
    workers: cfg.team.map((a) => {
      const st = state.agents.find((s) => s.agentId === a.id);
      const cur = activeTaskFor(a.id, state.tasks, state.agents);
      const running = st?.session.state === "running";
      return {
        id: a.id,
        name: a.name,
        role: a.role,
        lead: a.isLead,
        you: a.id === agent.id,
        running,
        session: st?.session.state ?? "stopped",
        state: st?.state ?? "idle",
        note: st?.note ?? null,
        task: cur?.id ?? st?.currentTaskId ?? null,
        free: running && !a.isLead && !cur,
      };
    }),
    boards: [...state.boards]
      .sort((x, y) => x.order - y.order)
      .map((b) => ({ id: b.id, title: b.title, status: b.status, order: b.order })),
    tasks: state.tasks.map((t) => ({
      id: t.id,
      boardId: t.boardId,
      title: t.title,
      description: t.description ?? "",
      status: t.status,
      ownerId: t.ownerId,
      owner: ownerName(t.ownerId),
      files: t.files ?? [],
      doneWhen: t.doneWhen ?? "",
      needs: t.needs,
      prNumber: t.prNumber,
      note: t.note,
    })),
  };
  return JSON.stringify(payload, null, 2) + "\n";
}

export function hqCliSource(url: string, token: string, agentId: string): string {
  return `#!/usr/bin/env node
// Generated by JSM HQ (git-excluded). Zero-schema CLI for HQ coordination.

const HQ_URL = ${JSON.stringify(url)};
const HQ_TOKEN = ${JSON.stringify(token)};
const HQ_AGENT = ${JSON.stringify(agentId)};

const GENERAL_HELP = \`Usage: hq <command> [options] [--json]

State files in this workspace (0-token reads):
  .jsmhq/hq/my-task.md   Current assigned task spec and file boundaries
  .jsmhq/hq/board.md     Human-readable boards, tasks, and worker states
  .jsmhq/hq/state.json   Structured snapshot for jq / scripts

Commands (pass "<command> --help" for flags):
  status                 Summary of agents and boards
  workers                List teammates and availability
  tasks                  List tasks [--board <id>] [--status <st>] [--owner <name>]
  my-task                Show your active task and mark todo -> in-progress
  set-status <status>    Update your task: in-progress | in-review | blocked | done
  msg <agent> <text>     Send a message to a teammate or "lead"
  ask <title>            Add a user action item (--steps <text> [--waiting])
  access <domain>        Request sandbox network access (--why <reason>)

Lead-only commands:
  board-create <title>   Create a board [--active]
  task-create            Create a task (--title <t> [--board <id>] [--files <csv>] ...)
  task-update <id>       Update a task ([--status <st>] [--title <t>] [--files <csv>] ...)
  assign <taskId> <who>  Assign a task to an agent
\`;

const CMD_HELP = {
  status: "Usage: hq status [--json]\\nShow live agent statuses and board task counts.",
  workers: "Usage: hq workers [--json]\\nList team members, running sessions, and whether each worker is free.",
  tasks: "Usage: hq tasks [--board <id>] [--status <todo|in-progress|in-review|done|blocked>] [--owner <agent>] [--json]",
  "my-task": "Usage: hq my-task [--json]\\nPrint your current assigned task (marks a todo task in-progress).",
  "set-status": "Usage: hq set-status <in-progress|in-review|blocked|done> [--pr <number>] [--reason <text>] [--json]",
  msg: 'Usage: hq msg <agent|lead> "<message>" [--json]\\nDeliver a message to another agent immediately when idle or on Stop.',
  ask: 'Usage: hq ask "<title>" --steps "<exact steps without secrets>" [--waiting] [--json]',
  access: 'Usage: hq access <domain> --why "<reason>" [--json]',
  "board-create": 'Usage: hq board-create "<title>" [--active] [--json]\\nLead only. Create a planned or active board.',
  "task-create": 'Usage: hq task-create --title "<title>" [--board <id>] [--desc "<text>"] [--files "a.ts,b.ts"] [--done-when "<criteria>"] [--needs "B-T01"] [--json]\\nLead only. Create an independent vertical task (1 task = 1 branch = 1 PR).',
  "task-update": 'Usage: hq task-update <taskId> [--title "<title>"] [--desc "<text>"] [--files "a.ts,b.ts"] [--done-when "<criteria>"] [--needs "B-T01"] [--status <todo|in-progress|in-review|done|blocked>] [--json]\\nLead only. Edit an existing task.',
  assign: "Usage: hq assign <taskId> <agent> [--json]\\nLead only. Assign a task to an agent and notify them.",
};

const BOOLEAN_FLAGS = new Set(["help", "h", "json", "active", "waiting"]);

function parseArgs(argv) {
  const flags = new Map();
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h") {
      flags.set("help", "true");
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags.set(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const key = a.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags.set(key, "true");
        } else if (i + 1 >= argv.length) {
          die(\`Flag --\${key} requires a value.\`, 2);
        } else {
          flags.set(key, argv[++i]);
        }
      }
      continue;
    }
    pos.push(a);
  }
  return { flags, pos };
}

const csv = (v) =>
  v === undefined ? undefined : v.split(",").map((s) => s.trim()).filter(Boolean);

function die(msg, code = 1) {
  process.stderr.write(msg.endsWith("\\n") ? msg : msg + "\\n");
  process.exit(code);
}

function formatHuman(cmd, result) {
  if (typeof result === "string") return result;
  if (cmd === "workers" && Array.isArray(result)) {
    return result
      .map((w) => \`\${w.name} (\${w.id}, \${w.role}\${w.lead ? ", lead" : ""}\${w.you ? ", you" : ""}): \${w.running ? w.state : "stopped"}\${w.task ? \` [task: \${w.task}]\` : ""}\${w.free ? " [free]" : ""}\`)
      .join("\\n");
  }
  if (cmd === "tasks" && Array.isArray(result)) {
    if (!result.length) return "No matching tasks.";
    return result
      .map((t) => \`[\${t.status}] \${t.id} (\${t.board}): \${t.title} | owner: \${t.owner ?? "unassigned"}\${t.needs?.length ? \` | needs: \${t.needs.join(",")}\` : ""}\`)
      .join("\\n");
  }
  return JSON.stringify(result, null, 2);
}

const { flags, pos } = parseArgs(process.argv.slice(2));
const cmd = pos[0];
const rest = pos.slice(1);
const jsonOut = flags.has("json");

if (!cmd || cmd === "help") {
  const target = cmd === "help" ? rest[0] : null;
  if (target && CMD_HELP[target]) {
    process.stdout.write(CMD_HELP[target] + "\\n");
    process.exit(0);
  }
  process.stdout.write(GENERAL_HELP);
  process.exit(0);
}

if (flags.has("help")) {
  if (CMD_HELP[cmd]) {
    process.stdout.write(CMD_HELP[cmd] + "\\n");
    process.exit(0);
  }
  die(\`Unknown command "\${cmd}". Run "hq --help" for usage.\`, 2);
}

let action = "";
let params = {};

switch (cmd) {
  case "status":
    action = "get_status";
    break;
  case "workers":
    action = "list_workers";
    break;
  case "tasks":
    action = "list_tasks";
    params = { boardId: flags.get("board"), status: flags.get("status"), owner: flags.get("owner") };
    break;
  case "my-task":
    action = "get_my_task";
    break;
  case "set-status": {
    const status = rest[0] ?? flags.get("status");
    if (!status) die(CMD_HELP["set-status"], 2);
    const prRaw = flags.get("pr");
    const prNumber = prRaw !== undefined ? Number(prRaw) : undefined;
    if (prRaw !== undefined && (!Number.isInteger(prNumber) || prNumber <= 0)) die("--pr must be a positive integer.", 2);
    action = "set_my_status";
    params = { status, prNumber, note: flags.get("reason") ?? flags.get("note") };
    break;
  }
  case "msg": {
    const to = rest[0] ?? flags.get("to");
    const text = flags.get("text") ?? rest.slice(1).join(" ").trim();
    if (!to || !text) die(CMD_HELP.msg, 2);
    action = "send_message";
    params = { to, text };
    break;
  }
  case "ask": {
    const title = flags.get("title") ?? rest.join(" ").trim();
    const details = flags.get("steps") ?? flags.get("details") ?? "";
    if (!title || !details.trim()) die(CMD_HELP.ask, 2);
    action = "ask_user";
    params = { title, details, waiting: flags.has("waiting") ? true : undefined };
    break;
  }
  case "access": {
    const domain = flags.get("domain") ?? rest[0];
    const reason = flags.get("why") ?? flags.get("reason") ?? "";
    if (!domain || !reason.trim()) die(CMD_HELP.access, 2);
    action = "request_access";
    params = { domain, reason };
    break;
  }
  case "board-create": {
    const title = flags.get("title") ?? rest.join(" ").trim();
    if (!title) die(CMD_HELP["board-create"], 2);
    action = "create_board";
    params = { title, active: flags.has("active") ? true : undefined };
    break;
  }
  case "task-create": {
    const title = flags.get("title") ?? rest.join(" ").trim();
    if (!title) die(CMD_HELP["task-create"], 2);
    action = "create_task";
    params = {
      title,
      boardId: flags.get("board"),
      description: flags.get("desc") ?? flags.get("description"),
      files: csv(flags.get("files")),
      doneWhen: flags.get("done-when") ?? flags.get("doneWhen"),
      needs: csv(flags.get("needs")),
    };
    break;
  }
  case "task-update": {
    const taskId = rest[0] ?? flags.get("id") ?? flags.get("task");
    if (!taskId) die(CMD_HELP["task-update"], 2);
    action = "update_task";
    params = {
      taskId,
      title: flags.get("title"),
      boardId: flags.get("board"),
      description: flags.get("desc") ?? flags.get("description"),
      files: flags.has("files") ? csv(flags.get("files")) : undefined,
      doneWhen: flags.get("done-when") ?? flags.get("doneWhen"),
      needs: flags.has("needs") ? csv(flags.get("needs")) : undefined,
      status: flags.get("status"),
    };
    break;
  }
  case "assign": {
    const taskId = rest[0] ?? flags.get("task");
    const agent = rest[1] ?? flags.get("agent");
    if (!taskId || !agent) die(CMD_HELP.assign, 2);
    action = "assign_task";
    params = { taskId, agent };
    break;
  }
  default:
    die(\`Unknown command "\${cmd}". Run "hq --help" for usage.\`, 2);
}

try {
  const res = await fetch(\`\${HQ_URL}/api/hq\`, {
    method: "POST",
    headers: {
      Authorization: \`Bearer \${HQ_TOKEN}\`,
      "X-HQ-Agent": HQ_AGENT,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action, params }),
    signal: AbortSignal.timeout(10000),
  });
  const raw = await res.text();
  let body = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {}
  if (!res.ok || !body?.ok) {
    die(\`Error: \${body?.error || raw || res.statusText}\`, 1);
  }
  const out = jsonOut ? JSON.stringify(body.result, null, 2) : formatHuman(cmd, body.result);
  process.stdout.write(out + "\\n");
} catch (err) {
  die(\`Error reaching HQ (\${HQ_URL}): \${err instanceof Error ? err.message : String(err)}\`, 1);
}
`;
}

const POSIX_WRAPPER = `#!/bin/sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)"
exec node "$DIR/${HQ_CLI_SCRIPT}" "$@"
`;

const CMD_WRAPPER = `@echo off\r\nnode "%~dp0..\\..\\..\\${HQ_CLI_SCRIPT}" %*\r\n`;

const PS1_WRAPPER = `& node "$PSScriptRoot\\..\\..\\..\\${HQ_CLI_SCRIPT}" @args\r\nexit $LASTEXITCODE\r\n`;

/** Projects `.jsmhq/hq/{my-task.md,board.md,state.json}` safely into an agent's workspace. */
export function projectAgentState(dir: string, agent: AgentConfig, cfg: HqConfig, state: ProjectedState = { boards: [], tasks: [], agents: [] }) {
  excludeFromGit(dir, HQ_FS_EXCLUDES);
  agentWrite(dir, HQ_MY_TASK_FILE, renderMyTaskMd(agent, cfg, state));
  agentWrite(dir, HQ_BOARD_FILE, renderBoardMd(cfg, state));
  agentWrite(dir, HQ_STATE_FILE, renderStateJson(agent, cfg, state));
}

/** Writes `.jsmhq-cli.mjs` and `.jsmhq/hq/bin/hq` wrappers (excluding them from git before writing credentials). */
export function writeHqCli(dir: string, agent: AgentConfig, port: number, token: string) {
  excludeFromGit(dir, HQ_FS_EXCLUDES);
  const url = hqUrl(agent, port);
  agentWrite(dir, HQ_CLI_SCRIPT, hqCliSource(url, token, agent.id), { mode: 0o700 });
  agentWrite(dir, HQ_BIN_POSIX, POSIX_WRAPPER, { mode: 0o755 });
  agentWrite(dir, HQ_BIN_CMD, CMD_WRAPPER);
  agentWrite(dir, HQ_BIN_PS1, PS1_WRAPPER);
}

/** Writes both the `hq` CLI and projected state files into an agent's workspace. */
export function writeHqWorkspaceFiles(
  dir: string,
  agent: AgentConfig,
  cfg: HqConfig,
  token: string,
  state: ProjectedState = { boards: [], tasks: [], agents: [] },
) {
  writeHqCli(dir, agent, cfg.project.hqPort, token);
  projectAgentState(dir, agent, cfg, state);
}

function isGitRepoDir(dir: string): boolean {
  try {
    return lstatSync(join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

/** Refreshes `.jsmhq/hq/` state files across every initialized agent clone. */
export function syncAllWorkspaces(hub: Hub) {
  const cfg = hub.snap?.config;
  if (!cfg || !Array.isArray(cfg.team) || typeof hub.slug !== "string" || !hub.slug) return;
  const state: ProjectedState = {
    boards: Array.isArray(hub.snap.boards) ? hub.snap.boards : [],
    tasks: Array.isArray(hub.snap.tasks) ? hub.snap.tasks : [],
    agents: Array.isArray(hub.snap.agents) ? hub.snap.agents : [],
  };
  for (const agent of cfg.team) {
    const st = state.agents.find((a) => a.agentId === agent.id);
    const dir = st?.session?.workspace || workspaceFor(agent, hub.slug);
    if (!isGitRepoDir(dir)) continue;
    try {
      projectAgentState(dir, agent, cfg, state);
    } catch (err) {
      log.warn(`hqFs sync skipped for ${agent.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
