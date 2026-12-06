// Shared HQ coordination operations for the `hq` CLI (`POST /api/hq`) and the
// optional legacy Team MCP server (`POST /mcp`).

import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { requestAccess } from "./access";
import type { Hub } from "./hub";
import type { Planner } from "./planner";

export class LeadOnlyError extends Error {
  constructor() {
    super('Only the lead can do this. Ask the lead with `./.jsmhq/hq/bin/hq msg lead "..."`.');
  }
}

const taskStatusEnum = z.enum(["todo", "in-progress", "in-review", "done", "blocked"]);
const workerStatusEnum = z.enum(["in-progress", "blocked", "in-review", "done"]);

const SCHEMAS = {
  list_workers: z.object({}),
  get_status: z.object({}),
  list_tasks: z.object({
    boardId: z.string().optional().describe("Board id, e.g. P3"),
    status: taskStatusEnum.optional(),
    owner: z.string().optional().describe("Agent id or name"),
  }),
  create_board: z.object({
    title: z.string().min(1),
    active: z.boolean().optional().describe("Agents only pick tasks from active boards"),
  }),
  create_task: z.object({
    title: z.string().min(1),
    boardId: z.string().optional().describe("Defaults to the first active board"),
    description: z.string().optional().describe("What to build and why"),
    files: z.array(z.string()).optional().describe("The only files/folders this task may edit"),
    doneWhen: z.string().optional().describe("Acceptance criteria"),
    needs: z.array(z.string()).optional().describe("Task ids that must be done first"),
  }),
  update_task: z.object({
    taskId: z.string().min(1),
    boardId: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    files: z.array(z.string()).optional(),
    doneWhen: z.string().optional(),
    needs: z.array(z.string()).optional(),
    status: taskStatusEnum.optional(),
  }),
  assign_task: z.object({
    taskId: z.string().min(1),
    agent: z.string().min(1).describe("Agent id or name"),
  }),
  get_my_task: z.object({}),
  set_my_status: z.object({
    status: workerStatusEnum,
    note: z.string().optional().describe("Why you are blocked, or a short summary"),
    prNumber: z.number().int().positive().optional(),
  }),
  ask_user: z.object({
    title: z.string().min(1).describe("What to do, in a few words"),
    details: z.string().min(1).describe("Exact steps without secret values"),
    waiting: z.boolean().optional().describe("True if you can't continue without it"),
  }),
  request_access: z.object({
    domain: z.string().min(1),
    reason: z.string().min(1),
  }),
  send_message: z.object({
    to: z.string().min(1),
    text: z.string().min(1),
  }),
} as const;

export type HqActionName = keyof typeof SCHEMAS;

/** Executes one validated HQ coordination operation on behalf of agent `me`. */
export function executeHqAction(hub: Hub, planner: Planner, me: string, action: string, rawParams: unknown = {}): unknown {
  if (!(action in SCHEMAS)) throw new Error(`Unknown HQ action: ${action}`);
  const isLead = !!hub.cfg(me)?.isLead;
  const leadOnly = () => {
    if (!isLead) throw new LeadOnlyError();
  };
  const taskView = (id: string) => {
    const t = planner.task(id);
    return t && { ...t, owner: t.ownerId ? hub.name(t.ownerId) : null };
  };

  const parsed = SCHEMAS[action as HqActionName].safeParse(rawParams ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw new Error(`Invalid arguments for ${action} (${path}${issue?.message ?? "validation failed"})`);
  }

  switch (action as HqActionName) {
    case "list_workers":
      return hub.snap.config.team.map((a) => {
        const st = hub.status(a.id);
        return {
          id: a.id,
          name: a.name,
          role: a.role,
          lead: a.isLead,
          you: a.id === me,
          running: st?.session.state === "running",
          state: st?.state,
          task: st?.currentTaskId ?? null,
          free: st?.session.state === "running" && !a.isLead && !planner.currentTask(a.id),
        };
      });

    case "get_status":
      return {
        agents: hub.snap.agents.map((s) => ({
          id: s.agentId,
          name: hub.name(s.agentId),
          state: s.state,
          note: s.note,
          task: s.currentTaskId,
          session: s.session.state,
        })),
        boards: hub.snap.boards.map((b) => {
          const ts = hub.snap.tasks.filter((t) => t.boardId === b.id);
          const n = (st: string) => ts.filter((t) => t.status === st).length;
          return {
            id: b.id,
            title: b.title,
            status: b.status,
            todo: n("todo"),
            inProgress: n("in-progress"),
            inReview: n("in-review"),
            blocked: n("blocked"),
            done: n("done"),
          };
        }),
      };

    case "list_tasks": {
      const { boardId, status, owner } = parsed.data as z.infer<typeof SCHEMAS.list_tasks>;
      const ownerId = owner ? planner.agentId(owner) : undefined;
      const list = hub.snap.tasks.filter(
        (t) => (!boardId || t.boardId === boardId) && (!status || t.status === status) && (!owner || t.ownerId === ownerId),
      );
      return list.map((t) => ({
        id: t.id,
        board: t.boardId,
        title: t.title,
        status: t.status,
        owner: t.ownerId ? hub.name(t.ownerId) : null,
        needs: t.needs,
      }));
    }

    case "create_board": {
      leadOnly();
      const { title, active } = parsed.data as z.infer<typeof SCHEMAS.create_board>;
      return planner.createBoard(title, active ? "active" : "planned");
    }

    case "create_task": {
      leadOnly();
      return planner.createTask(parsed.data as z.infer<typeof SCHEMAS.create_task>, me);
    }

    case "update_task": {
      leadOnly();
      const { taskId, ...patch } = parsed.data as z.infer<typeof SCHEMAS.update_task>;
      return planner.updateTask(taskId, patch);
    }

    case "assign_task": {
      leadOnly();
      const { taskId, agent } = parsed.data as z.infer<typeof SCHEMAS.assign_task>;
      const t = planner.assign(taskId, agent, me);
      return `Assigned ${t.id} to ${hub.name(t.ownerId)}. They have been told to start.`;
    }

    case "get_my_task": {
      const t = planner.currentTask(me);
      if (!t) return 'You have no task right now. Wait for the lead, or ask with `./.jsmhq/hq/bin/hq msg lead "..."`.';
      if (t.status === "todo") planner.setStatus(me, "in-progress");
      const blockedBy = t.needs.filter((n) => planner.task(n)?.status !== "done");
      return {
        ...taskView(t.id),
        waitingOn: blockedBy,
        rules: `Work only on this task, on its own branch. Edit only the listed files. Title the PR \`[${t.id}] ${t.title}\`. When the PR is open, run \`./.jsmhq/hq/bin/hq set-status in-review --pr <number>\`.`,
      };
    }

    case "set_my_status": {
      const { status, note, prNumber } = parsed.data as z.infer<typeof SCHEMAS.set_my_status>;
      const t = planner.setStatus(me, status, note, prNumber);
      return `${t.id} is now ${t.status}.`;
    }

    case "ask_user": {
      const { title, details, waiting } = parsed.data as z.infer<typeof SCHEMAS.ask_user>;
      if (!planner.actions) throw new Error("Action items aren't available.");
      if (!details.trim()) throw new Error("Add the steps in details, so the user knows exactly what to do.");
      const item = planner.actions.add(me, title, details, !!waiting);
      return `Added to the user's Action items (${item.id}). ${waiting ? "Wait for HQ's message, or work on something else meanwhile." : "Keep working; HQ will message you when it's done."}`;
    }

    case "request_access": {
      const { domain, reason } = parsed.data as z.infer<typeof SCHEMAS.request_access>;
      return requestAccess(hub, me, domain, reason);
    }

    case "send_message": {
      const { to, text } = parsed.data as z.infer<typeof SCHEMAS.send_message>;
      const toId = planner.agentId(to);
      if (toId === me) throw new Error("That's you.");
      planner.message(me, to, text);
      return `Sent to ${hub.name(toId)}.`;
    }
  }
}

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (value: unknown): Result => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (msg: string): Result => ({ content: [{ type: "text", text: msg }], isError: true });

function runTool(hub: Hub, planner: Planner, me: string, action: HqActionName) {
  return async (args: unknown): Promise<Result> => {
    try {
      return ok(executeHqAction(hub, planner, me, action, args));
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  };
}

function buildServer(hub: Hub, planner: Planner, me: string): McpServer {
  const server = new McpServer({ name: "hq", version: "0.1.0" });

  server.registerTool(
    "list_workers",
    { description: "The team: each agent's id, name, role, whether they are running, and what they are doing now." },
    runTool(hub, planner, me, "list_workers"),
  );
  server.registerTool(
    "get_status",
    { description: "Live status of every agent (state, note, current task) plus the active boards with task counts." },
    runTool(hub, planner, me, "get_status"),
  );
  server.registerTool(
    "list_tasks",
    { description: "Tasks, optionally filtered by board, status or owner.", inputSchema: SCHEMAS.list_tasks.shape },
    runTool(hub, planner, me, "list_tasks"),
  );
  server.registerTool(
    "create_board",
    { description: "Lead only. Create a board (a phase or an area of work).", inputSchema: SCHEMAS.create_board.shape },
    runTool(hub, planner, me, "create_board"),
  );
  server.registerTool(
    "create_task",
    { description: "Lead only. Add a task. Keep tasks small: one task = one branch = one PR.", inputSchema: SCHEMAS.create_task.shape },
    runTool(hub, planner, me, "create_task"),
  );
  server.registerTool(
    "update_task",
    { description: "Lead only. Edit a task's details or status.", inputSchema: SCHEMAS.update_task.shape },
    runTool(hub, planner, me, "update_task"),
  );
  server.registerTool(
    "assign_task",
    { description: "Lead only. Give a task to an agent.", inputSchema: SCHEMAS.assign_task.shape },
    runTool(hub, planner, me, "assign_task"),
  );
  server.registerTool(
    "get_my_task",
    { description: "Your current task: title, description, allowed files, done-when, and dependencies. Marks it in progress." },
    runTool(hub, planner, me, "get_my_task"),
  );
  server.registerTool(
    "set_my_status",
    { description: "Update your current task: in-progress, blocked, in-review, or done.", inputSchema: SCHEMAS.set_my_status.shape },
    runTool(hub, planner, me, "set_my_status"),
  );
  server.registerTool(
    "ask_user",
    { description: "Ask the user to complete an external setup step. Never include secret values.", inputSchema: SCHEMAS.ask_user.shape },
    runTool(hub, planner, me, "ask_user"),
  );
  server.registerTool(
    "request_access",
    { description: "Ask the user to allow a blocked domain for your sandbox.", inputSchema: SCHEMAS.request_access.shape },
    runTool(hub, planner, me, "request_access"),
  );
  server.registerTool(
    "send_message",
    { description: "Send a message to another agent (id, name, or \"lead\").", inputSchema: SCHEMAS.send_message.shape },
    runTool(hub, planner, me, "send_message"),
  );

  return server;
}

/** Handles one MCP HTTP request for an already-authenticated agent (legacy opt-in). */
export async function handleMcp(hub: Hub, planner: Planner, agentId: string, req: IncomingMessage, res: ServerResponse, body: unknown) {
  const server = buildServer(hub, planner, agentId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
