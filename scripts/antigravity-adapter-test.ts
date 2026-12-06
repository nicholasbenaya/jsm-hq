import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { adapters, localBinary, AGY_MCP_CONFIG, AGY_HOOKS_CONFIG, AGY_RULES_ROLE } from "../server/adapters";
import { HQ_BOARD_FILE, HQ_BIN_POSIX, HQ_CLI_SCRIPT, HQ_MY_TASK_FILE, HQ_STATE_FILE } from "../server/hqFs";
import { handleHook } from "../server/hooks";
import { Hub } from "../server/hub";
import { Inbox } from "../server/inbox";
import type { AgentConfig, HqConfig, SetupState } from "../src/data/types";

function assert(cond: boolean, msg: string) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

const dummySetup: SetupState = {
  machine: { os: process.platform, arch: process.arch, cpus: 4, memoryGb: 16, persistentAgents: false },
  checks: [],
  sandboxReady: false,
  localReady: true,
  checkedAt: new Date().toISOString(),
};

async function main() {
  console.log("Running Antigravity adapter tests...");

  assert(localBinary.antigravity === "agy", "localBinary for antigravity must be 'agy'");
  assert(!!adapters.antigravity, "adapters.antigravity must be defined");

  const mockAgent: AgentConfig = {
    id: "john",
    name: "John",
    role: "Developer",
    isLead: false,
    cli: "antigravity",
    model: "gemini-3.8-flash-high",
    mode: "local",
    color: "#29adff",
    skills: [],
    roleMd: "You are John.",
    sandbox: { resources: { cpus: null, memoryGb: null }, allow: [], deny: [] },
    workspacePath: null,
  };

  const launchWithModel = adapters.antigravity.launch(mockAgent);
  assert(launchWithModel.sbxAgent === "agy", "sbxAgent must be 'agy'");
  assert(
    launchWithModel.args.join(" ") === "--model gemini-3.8-flash-high",
    `Args with model mismatch: ${launchWithModel.args.join(" ")}`,
  );

  const launchDefault = adapters.antigravity.launch({ ...mockAgent, model: "" });
  assert(launchDefault.args.length === 0, "Default model should pass empty args");

  const tmpDir = mkdtempSync(join(tmpdir(), "jsmhq-agy-test-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });

    const mockCfg: HqConfig = {
      project: { id: "test", name: "test", repo: "org/test", path: tmpDir, hqPort: 7420 },
      team: [mockAgent],
      workflow: {
        review: { enabled: true, tool: "human", command: "" },
        merge: { by: "human" },
        deploy: { enabled: false, tool: "instacloud", command: "", perAgentEnvironments: false },
      },
    };

    await adapters.antigravity.writeFiles(tmpDir, mockAgent, mockCfg, "dummy-token-123");

    // Default CLI-first mode writes zero MCP config bloat and projects `.jsmhq/hq/` + `hq` CLI.
    const mcpPath = join(tmpDir, AGY_MCP_CONFIG);
    assert(!existsSync(mcpPath), "Default CLI-first mode must not create .agents/mcp_config.json");
    assert(existsSync(join(tmpDir, HQ_MY_TASK_FILE)), ".jsmhq/hq/my-task.md must exist");
    assert(existsSync(join(tmpDir, HQ_BOARD_FILE)), ".jsmhq/hq/board.md must exist");
    assert(existsSync(join(tmpDir, HQ_STATE_FILE)), ".jsmhq/hq/state.json must exist");
    assert(existsSync(join(tmpDir, HQ_CLI_SCRIPT)), ".jsmhq-cli.mjs must exist");
    assert(existsSync(join(tmpDir, HQ_BIN_POSIX)), ".jsmhq/hq/bin/hq must exist");

    const hooksPath = join(tmpDir, AGY_HOOKS_CONFIG);
    assert(existsSync(hooksPath), ".agents/hooks.json must exist");
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8"));
    const jsmHooks = hooks["jsmhq-hooks"];
    assert(!!jsmHooks?.SessionStart, "SessionStart hook must exist");
    assert(!!jsmHooks?.PreInvocation, "PreInvocation hook must exist");
    assert(!!jsmHooks?.PreToolUse, "PreToolUse hook must exist");
    assert(!!jsmHooks?.PostToolUse, "PostToolUse hook must exist");
    assert(!!jsmHooks?.Stop, "Stop hook must exist");
    assert(!jsmHooks?.SessionEnd, "Unsupported SessionEnd hook must not exist for Antigravity");
    assert(
      String(jsmHooks.PreToolUse[0].hooks[0].command).includes("--print-reply") ||
        String(jsmHooks.PreToolUse[0].hooks[0].command).includes("2>/dev/null"),
      "PreToolUse hook must print HQ JSON reply to stdout",
    );

    const rulesPath = join(tmpDir, AGY_RULES_ROLE);
    assert(existsSync(rulesPath), ".agents/rules/jsmhq-role.md must exist");
    const rulesContent = readFileSync(rulesPath, "utf8");
    assert(rulesContent.includes("trigger: always_on"), "Rules file must have always_on trigger");
    assert(rulesContent.includes("John - Developer"), "Rules file must include agent role header");
    assert(rulesContent.includes("## HQ Files & CLI"), "Rules file must point to HQ Files & CLI");

    const geminiPath = join(tmpDir, "GEMINI.md");
    assert(existsSync(geminiPath), "GEMINI.md must exist when not git-tracked");

    const excludePath = join(tmpDir, ".git", "info", "exclude");
    assert(existsSync(excludePath), ".git/info/exclude must exist");
    const excludeContent = readFileSync(excludePath, "utf8");
    assert(excludeContent.includes(".jsmhq/hq/"), "Exclude must contain .jsmhq/hq/");
    assert(excludeContent.includes(HQ_CLI_SCRIPT), "Exclude must contain .jsmhq-cli.mjs");
    assert(excludeContent.includes(AGY_HOOKS_CONFIG), "Exclude must contain hooks.json");
    assert(excludeContent.includes(AGY_RULES_ROLE), "Exclude must contain rules role");
    assert(excludeContent.includes("GEMINI.md"), "Exclude must contain GEMINI.md");

    const repoInfo = { root: tmpDir, name: "test", github: "org/test", originUrl: null, hasCodeRabbit: false, hasInsta: false };
    const hub = new Hub(repoInfo, "test-project", mockCfg, { boards: [], tasks: [] }, dummySetup);
    const inbox = new Inbox(hub, { type: async () => true, enter: async () => true });
    try {
      const preInvoc = handleHook(hub, inbox, "john", "PreInvocation", { lastUserInput: "Fix the build" });
      assert(preInvoc.ok, "PreInvocation hook should succeed");
      assert(hub.status("john")?.state === "working", "Status should be working after PreInvocation");
      assert(hub.status("john")?.note === "Fix the build", "Status note should match user input");

      hub.setStatus("john", { state: "needs-input", note: "Asking: Approve tool?" });
      const preTool = handleHook(hub, inbox, "john", "PreToolUse", {
        toolCall: { name: "run_command", args: { command: "npm test" } },
      });
      assert(preTool.ok, "PreToolUse hook should succeed");
      assert(preTool.response?.decision === "allow", "Non-HQ PreToolUse must return decision 'allow'");
      assert(hub.status("john")?.state === "working", "Status should be working after PreToolUse");
      assert(hub.status("john")?.note === "Using run_command", "Status note should reflect tool name");

      // PreToolUse auto-approves single `hq` CLI calls and blocks chained shell commands.
      const preHqCli = handleHook(hub, inbox, "john", "PreToolUse", {
        toolCall: { name: "run_command", args: { CommandLine: './.jsmhq/hq/bin/hq set-status in-review --pr 12 --reason "Ready"' } },
      });
      assert(preHqCli.response?.decision === "auto_approve", "Single hq CLI call must return decision 'auto_approve'");

      const preHqChained = handleHook(hub, inbox, "john", "PreToolUse", {
        toolCall: { name: "run_command", args: { CommandLine: "./.jsmhq/hq/bin/hq status && echo unsafe" } },
      });
      assert(preHqChained.response?.decision === "allow", "Chained command after hq CLI must not receive auto_approve");

      // Legacy MCP tool calls remain supported in PreToolUse.
      const preHqLazy = handleHook(hub, inbox, "john", "PreToolUse", {
        toolCall: { name: "call_mcp_tool", args: { ServerName: "hq", ToolName: "get_my_task", Arguments: {} } },
      });
      assert(preHqLazy.response?.decision === "auto_approve", "Lazy HQ MCP call must return decision 'auto_approve'");

      const preHqEager = handleHook(hub, inbox, "john", "PreToolUse", {
        toolCall: { name: "mcp_hq_set_my_status", args: { status: "in-progress" } },
      });
      assert(preHqEager.response?.decision === "auto_approve", "Eager HQ MCP call must return decision 'auto_approve'");

      const stopRes = handleHook(hub, inbox, "john", "Stop", {});
      assert(stopRes.ok, "Stop hook should succeed");
      assert(stopRes.response?.decision === "stop", "Antigravity idle Stop must return decision 'stop'");
      assert(hub.status("john")?.state === "idle", "Status should be idle after Stop");

      inbox.push("john", { fromId: "you", text: "Build the auth module", kind: "notice" });
      const stopContinue = handleHook(hub, inbox, "john", "Stop", {});
      assert(stopContinue.ok, "Stop hook with queued message should succeed");
      assert(stopContinue.response?.decision === "continue", "Antigravity Stop decision must be 'continue'");
      assert(stopContinue.response?.reason === "[HQ] Build the auth module", "Stop response reason must match queued text");
      assert(hub.status("john")?.state === "working", "Status should be working when continuing");

      const mockClaudeAgent: AgentConfig = { ...mockAgent, id: "alice", name: "Alice", cli: "claude" };
      mockCfg.team.push(mockClaudeAgent);
      hub.snap.agents.push(Hub.freshStatus("alice"));
      inbox.push("alice", { fromId: "you", text: "Review the PR", kind: "notice" });
      const stopBlock = handleHook(hub, inbox, "alice", "Stop", {});
      assert(stopBlock.ok, "Claude Stop hook with queued message should succeed");
      assert(stopBlock.response?.decision === "block", "Claude Stop decision must be 'block'");
      assert(stopBlock.response?.reason === "[HQ] Review the PR", "Claude Stop response reason must match queued text");
    } finally {
      inbox.stop();
    }

    const userGemini = "# My Custom Instructions\nDo not overwrite.";
    writeFileSync(geminiPath, userGemini);
    await adapters.antigravity.writeFiles(tmpDir, mockAgent, mockCfg, "dummy-token-123");
    assert(readFileSync(geminiPath, "utf8") === userGemini, "User GEMINI.md must be preserved");

    // Tracked .agents/mcp_config.json does NOT block default CLI-first mode.
    mkdirSync(join(tmpDir, ".agents"), { recursive: true });
    writeFileSync(mcpPath, '{\n  "mcpServers": { "repo-mcp": { "command": "echo" } }\n}\n');
    execFileSync("git", ["add", "-f", AGY_MCP_CONFIG], { cwd: tmpDir });
    await adapters.antigravity.writeFiles(tmpDir, mockAgent, mockCfg, "dummy-token-123");

    // Legacy MCP opt-in (`legacyMcp: true`): rejects tracked MCP config, merges JSONC safely when untracked.
    const legacyCfg: HqConfig = { ...mockCfg, project: { ...mockCfg.project, legacyMcp: true } };
    let threwTracked = false;
    try {
      await adapters.antigravity.writeFiles(tmpDir, mockAgent, legacyCfg, "dummy-token-123");
    } catch {
      threwTracked = true;
    }
    assert(threwTracked, "Legacy MCP mode must throw if AGY_MCP_CONFIG is tracked in git");
    execFileSync("git", ["rm", "-f", AGY_MCP_CONFIG], { cwd: tmpDir });

    const jsoncSample = `{\n  // comment\n  "mcpServers": {\n    "custom": {\n      "command": "test",\n      "args": ["/*keep*/", "//keep", "x,]"],\n      "obj": { "key": "a,}", },\n    },\n  },\n}`;
    writeFileSync(mcpPath, jsoncSample);
    await adapters.antigravity.writeFiles(tmpDir, mockAgent, legacyCfg, "dummy-token-123");
    const mergedMcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    assert(!!mergedMcp.mcpServers?.custom, "Custom MCP server from JSONC should be preserved");
    assert(!!mergedMcp.mcpServers?.hq, "HQ MCP server should be added in legacyMcp mode");
    assert(mergedMcp.mcpServers.custom.args[0] === "/*keep*/", "Quoted block comment token must be preserved");
    assert(mergedMcp.mcpServers.custom.args[1] === "//keep", "Quoted line comment token must be preserved");
    assert(mergedMcp.mcpServers.custom.args[2] === "x,]", "Quoted comma and bracket must be preserved");
    assert(mergedMcp.mcpServers.custom.obj.key === "a,}", "Quoted comma and brace must be preserved");

    // Malformed existing hooks config throws before writing credential files.
    const malformedDir = mkdtempSync(join(tmpdir(), "jsmhq-agy-malformed-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: malformedDir });
      mkdirSync(join(malformedDir, ".agents"), { recursive: true });
      writeFileSync(join(malformedDir, AGY_HOOKS_CONFIG), `{\n  invalid_syntax: 123\n}`);
      let threwMalformed = false;
      try {
        await adapters.antigravity.writeFiles(malformedDir, mockAgent, mockCfg, "dummy-token-123");
      } catch (err) {
        threwMalformed = true;
        assert(String(err).includes("Failed to parse existing"), "Error should mention parse failure");
      }
      assert(threwMalformed, "Must throw on malformed existing hooks configuration");
      assert(!existsSync(join(malformedDir, HQ_CLI_SCRIPT)), ".jsmhq-cli.mjs credential file must not be written on parse failure");
    } finally {
      rmSync(malformedDir, { recursive: true, force: true });
    }

    const BUSY = /esc to interrupt|esc.*to cancel/i;
    assert(!BUSY.test("Finished generating types."), "BUSY must not match finished generating response");
    assert(!BUSY.test("Thinking about the problem..."), "BUSY must not match conversational thinking");
    assert(BUSY.test("Press esc to interrupt"), "BUSY must match esc to interrupt");
    assert(BUSY.test("Press esc to cancel"), "BUSY must match esc to cancel");

    const DIALOG = /Enter to select|↑\/↓ to navigate|Do you want to (proceed|make this edit|create)|Would you like to|^\s*[❯›]\s*1\.\s|\bAllow\?|\bApprove\?|\[y\/n\]/im;
    assert(!DIALOG.test("Approved the pull request"), "DIALOG must not match 'Approved the pull request'");
    assert(!DIALOG.test("PR approved by reviewer"), "DIALOG must not match 'PR approved'");
    assert(DIALOG.test("Approve? [y/n]"), "DIALOG must match active 'Approve? [y/n]' prompt");
    assert(DIALOG.test("Do you want to proceed"), "DIALOG must match 'Do you want to proceed'");

    console.log("All Antigravity adapter tests passed successfully!");
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

void main();
