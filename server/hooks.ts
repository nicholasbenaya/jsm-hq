// Claude Code / Codex / Antigravity hooks → agent state. Each agent's hooks POST to
// /hook/<agentId>/<Event> with the hook's JSON payload.

import type { Hub } from "./hub";
import type { Inbox } from "./inbox";

interface HookPayload {
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  message?: string;
  notification_type?: string;
  lastUserInput?: string;
  toolCall?: { name?: string; args?: unknown };
  hookEventName?: string;
}

const clip = (s: string, n = 80) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/**
 * Whether the agent is inside a turn (prompt submitted, no Stop yet). Hooks can
 * arrive late or out of order (e.g. a PreToolUse after Stop), so only a new prompt
 * may turn an idle agent back to "working".
 */
const turnOpen = new Map<string, boolean>();

export interface HookResult {
  ok: boolean;
  /** JSON printed by the hook command; CLIs act on it (Stop: Claude uses block, Antigravity uses continue). */
  response?: Record<string, unknown>;
}

function isHqMcpToolCall(toolCall?: { name?: string; args?: unknown }): boolean {
  const name = toolCall?.name ?? "";
  if (name.startsWith("mcp_hq_")) return true;
  if (name === "call_mcp_tool" && toolCall?.args && typeof toolCall.args === "object") {
    const args = toolCall.args as Record<string, unknown>;
    return args.ServerName === "hq" || args.serverName === "hq";
  }
  return false;
}

/** True only for a single, unchained invocation of `.jsmhq/hq/bin/hq` or `node .jsmhq-cli.mjs`. */
export function isSafeHqCliCommand(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const cmd = raw.trim();
  if (!cmd || /[\r\n]/.test(cmd)) return false;

  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "$" || ch === "`") return false;
      if (ch === "\\" && i + 1 < cmd.length) {
        const next = cmd[++i];
        if (next === "$" || next === "`") return false;
        cur += next;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/[;|&<>`$()]/.test(ch)) return false;
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote !== null) return false;
  if (cur) tokens.push(cur);
  if (!tokens.length) return false;

  const hqBin = /^(?:\.[\\/])?\.jsmhq[\\/]hq[\\/]bin[\\/]hq(?:\.(?:cmd|ps1))?$/;
  const hqScript = /^(?:\.[\\/])?\.jsmhq-cli\.mjs$/;
  if (hqBin.test(tokens[0])) return true;
  if (/^node(?:\.exe)?$/i.test(tokens[0]) && tokens.length >= 2 && hqScript.test(tokens[1])) return true;
  return false;
}

function isHqToolCall(body: HookPayload): boolean {
  if (isHqMcpToolCall(body.toolCall)) return true;
  const toolName = body.tool_name ?? body.toolCall?.name ?? "";
  if (/^(run_command|bash|shell|execute_command)$/i.test(toolName)) {
    const args = (body.toolCall?.args ?? body.tool_input) as Record<string, unknown> | undefined;
    const cmd = args?.CommandLine ?? args?.command ?? args?.cmd;
    if (isSafeHqCliCommand(cmd)) return true;
  }
  return false;
}

export function handleHook(hub: Hub, inbox: Inbox, agentId: string, event: string, body: HookPayload): HookResult {
  const st = hub.status(agentId);
  const name = hub.name(agentId);
  if (!st) return { ok: false };
  const isAgy = hub.cfg(agentId)?.cli === "antigravity";
  inbox.noteHook(agentId, event);

  switch (event) {
    case "SessionStart":
      turnOpen.set(agentId, false);
      hub.setStatus(agentId, { state: "idle", note: "Ready" });
      if (isAgy) return { ok: true, response: {} };
      break;
    case "UserPromptSubmit":
    case "PreInvocation": {
      turnOpen.set(agentId, true);
      const prompt = body.prompt ?? body.lastUserInput;
      hub.setStatus(agentId, { state: "working", note: prompt ? clip(prompt.replace(/\s+/g, " ")) : null });
      if (st.state !== "working") hub.activity("task.started", agentId, `${name} is working`);
      if (isAgy) return { ok: true, response: {} };
      break;
    }
    case "PreToolUse": {
      // Stale: the turn already ended. (Unknown, e.g. after an HQ restart, is allowed.)
      if (turnOpen.get(agentId) !== false) {
        const toolName = body.tool_name ?? body.toolCall?.name;
        // Also clears "needs input" once a permission prompt is answered.
        if (st.state !== "working" || st.note?.startsWith("Asking")) hub.setStatus(agentId, { state: "working", note: toolName ? `Using ${toolName}` : null });
      }
      if (isAgy) {
        return { ok: true, response: { decision: isHqToolCall(body) ? "auto_approve" : "allow" } };
      }
      break;
    }
    case "PostToolUse":
      // A tool finished: if it was waiting on the user (a question or a permission), they answered.
      if (turnOpen.get(agentId) !== false && st.state === "needs-input") {
        hub.setStatus(agentId, { state: "working", note: "Continuing after your answer" });
      }
      if (isAgy) return { ok: true, response: {} };
      break;
    case "PermissionRequest": {
      // Codex: an approval prompt is waiting in the terminal.
      const what = body.tool_name ? `Approve ${body.tool_name}?` : "Approval needed in the terminal";
      hub.setStatus(agentId, { state: "needs-input", note: `Asking: ${what}` });
      hub.activity("agent.needs-input", agentId, `${name} needs you: ${what}`);
      break;
    }
    case "Notification": {
      const msg = body.message ?? "Needs your attention";
      // "Waiting for your input" fires after a finished turn sits idle — not urgent.
      if (/waiting for your input/i.test(msg) || body.notification_type === "idle_prompt") {
        hub.setStatus(agentId, { state: "idle", note: "Waiting for you" });
        break;
      }
      hub.setStatus(agentId, { state: "needs-input", note: `Asking: ${clip(msg)}` });
      hub.activity("agent.needs-input", agentId, `${name} needs you: ${clip(msg, 60)}`);
      break;
    }
    case "Stop": {
      // Messages that arrived while the agent was busy: hand them over now,
      // and the agent continues with them instead of stopping.
      const queued = inbox.takeForStop(agentId);
      if (queued) {
        turnOpen.set(agentId, true); // Agent continues: same turn
        hub.setStatus(agentId, { state: "working", note: "Reading new messages" });
        const decision = isAgy ? "continue" : "block";
        return { ok: true, response: { decision, reason: queued } };
      }
      turnOpen.set(agentId, false);
      hub.setStatus(agentId, { state: "idle", note: "Finished — ready for the next instruction" });
      hub.activity("agent.answered", agentId, `${name} finished a turn`);
      if (isAgy) return { ok: true, response: { decision: "stop" } };
      break;
    }
    case "SessionEnd":
      turnOpen.set(agentId, false);
      hub.setStatus(agentId, { state: "idle", note: "Session ended" });
      break;
    default:
      return { ok: false };
  }
  return { ok: true };
}
