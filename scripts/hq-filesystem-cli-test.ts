// End-to-end verification for HQ's filesystem state projection (`.jsmhq/hq/`)
// and zero-schema `hq` CLI (`.jsmhq/hq/bin/hq` + `.jsmhq-cli.mjs`).
//
//   npx tsx scripts/hq-filesystem-cli-test.ts

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionItems } from "../server/actionItems";
import { adapters, AGY_MCP_CONFIG, CODEX_CONFIG } from "../server/adapters";
import { MCP_CONFIG, roleMd } from "../server/agentFiles";
import { isSafeHqCliCommand } from "../server/hooks";
import {
  HQ_BIN_CMD,
  HQ_BIN_POSIX,
  HQ_BIN_PS1,
  HQ_BOARD_FILE,
  HQ_CLI_SCRIPT,
  HQ_MY_TASK_FILE,
  HQ_STATE_FILE,
  projectAgentState,
  syncAllWorkspaces,
} from "../server/hqFs";
import { startHttp } from "../server/http";
import { Hub } from "../server/hub";
import { Inbox } from "../server/inbox";
import { Planner } from "../server/planner";
import { newAgent } from "../server/store";
import type { HqConfig, SetupState } from "../src/data/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const dummySetup: SetupState = {
  machine: { os: process.platform, arch: process.arch, cpus: 4, memoryGb: 16, persistentAgents: false },
  checks: [],
  sandboxReady: false,
  localReady: true,
  checkedAt: new Date().toISOString(),
};

function initGitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "init"], { cwd: dir });
}

function execAsync(cmd: string, args: string[], cwd: string): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
    child.on("error", (err) => resolve({ status: 1, stdout, stderr: err.message }));
  });
}

function runHq(dir: string, args: string[]) {
  return execAsync(process.execPath, [join(dir, HQ_CLI_SCRIPT), ...args], dir);
}

function runHqWrapper(dir: string, args: string[]) {
  const isWin = process.platform === "win32";
  return isWin
    ? execAsync("cmd.exe", ["/d", "/s", "/c", join(dir, HQ_BIN_CMD), ...args], dir)
    : execAsync("sh", [join(dir, HQ_BIN_POSIX), ...args], dir);
}

function createDirLink(target: string, linkPath: string) {
  try {
    symlinkSync(target, linkPath, "dir");
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
      symlinkSync(target, linkPath, "junction");
      return;
    }
    throw err;
  }
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "hq-fs-cli-test-"));
  process.env.HOME = root;
  process.env.USERPROFILE = root;

  const repoDir = join(root, "repo");
  const leadDir = join(root, "lead-clone");
  const workerDir = join(root, "worker-clone");
  const codexDir = join(root, "codex-clone");
  initGitRepo(repoDir);
  initGitRepo(leadDir);
  initGitRepo(workerDir);
  initGitRepo(codexDir);

  const lead = { ...newAgent("michael", "Michael", "Lead", "#ff77a8", true), cli: "claude" as const, mode: "local" as const, workspacePath: leadDir };
  const worker = { ...newAgent("dwight", "Dwight", "Developer", "#29adff", false), cli: "antigravity" as const, mode: "local" as const, workspacePath: workerDir };
  const codexWorker = { ...newAgent("jim", "Jim", "Developer", "#00e436", false), cli: "codex" as const, mode: "local" as const, workspacePath: codexDir };

  const cfg: HqConfig = {
    project: { id: "fs-test", name: "FS Test", repo: "org/fs-test", path: repoDir, hqPort: 0 },
    team: [lead, worker, codexWorker],
    workflow: {
      review: { enabled: true, tool: "human", command: "" },
      merge: { by: "human" },
      deploy: { enabled: false, tool: "instacloud", command: "", perAgentEnvironments: false },
    },
  };

  const repoInfo = { root: repoDir, name: "fs-test", github: "org/fs-test", originUrl: null, hasCodeRabbit: false, hasInsta: false };
  const hub = new Hub(repoInfo, "fs-test", cfg, { boards: [], tasks: [] }, dummySetup);
  const inbox = new Inbox(hub, { type: async () => true, enter: async () => true });
  const planner = new Planner(hub, inbox);
  planner.actions = new ActionItems(hub, planner);

  const agentToken = "test-agent-token-secret";
  const server = await startHttp({
    hub,
    inbox,
    planner,
    port: 0,
    browserToken: "test-browser-token",
    agentToken,
    distDir: null,
    allowedOrigins: [],
    commands: {},
  });
  const port = (server.address() as AddressInfo).port;
  cfg.project.hqPort = port;

  try {
    // 1. Adapter defaults: 0 MCP config bloat across Claude, Codex, and Antigravity
    // Pre-seed a stale .claude/hq-mcp.json to verify cleanup on upgrade.
    mkdirSync(join(leadDir, ".claude"), { recursive: true });
    writeFileSync(join(leadDir, MCP_CONFIG), '{"mcpServers":{"hq":{}}}\n');

    await adapters.claude.writeFiles(leadDir, lead, cfg, agentToken, { state: hub.snap });
    await adapters.antigravity.writeFiles(workerDir, worker, cfg, agentToken, { state: hub.snap });
    await adapters.codex.writeFiles(codexDir, codexWorker, cfg, agentToken, { state: hub.snap });

    assert(!existsSync(join(leadDir, MCP_CONFIG)), "Claude adapter must remove stale .claude/hq-mcp.json by default");
    assert(!adapters.claude.launch(lead).args.includes("--mcp-config"), "Claude launch must not pass --mcp-config by default");
    assert(!existsSync(join(workerDir, AGY_MCP_CONFIG)), "Antigravity adapter must not write .agents/mcp_config.json by default");
    const codexToml = readFileSync(join(codexDir, CODEX_CONFIG), "utf8");
    assert(!codexToml.includes("[mcp_servers.hq]"), "Codex config must not inject [mcp_servers.hq] by default");

    const claudeSettings = JSON.parse(readFileSync(join(leadDir, ".claude/settings.local.json"), "utf8"));
    assert(claudeSettings.permissions.allow.includes("Bash(./.jsmhq/hq/bin/hq:*)"), "Claude permissions must allow hq CLI");
    assert(!claudeSettings.permissions.allow.includes("mcp__hq"), "Claude permissions must drop mcp__hq in CLI-first mode");

    for (const dir of [leadDir, workerDir, codexDir]) {
      for (const rel of [HQ_MY_TASK_FILE, HQ_BOARD_FILE, HQ_STATE_FILE, HQ_CLI_SCRIPT, HQ_BIN_POSIX, HQ_BIN_CMD, HQ_BIN_PS1]) {
        assert(existsSync(join(dir, rel)), `Expected ${rel} in ${dir}`);
      }
      const gitStatus = execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).trim();
      assert(gitStatus === "", `Expected clean git status in ${dir}, got: ${gitStatus}`);
    }
    console.log("✓ adapters write CLI-first files with 0 MCP config bloat and clean git status");

    // 2. Role guidance: pointers to .jsmhq/hq/ and vertical generalist tasks
    const leadRole = roleMd(lead, cfg);
    assert(leadRole.includes("## HQ Files & CLI"), "Lead roleMd must include HQ Files & CLI section");
    assert(leadRole.includes("vertical, independent tasks"), "Lead roleMd must instruct vertical generalist tasks");
    assert(!leadRole.includes("## Team MCP"), "roleMd must not list Team MCP schema section");
    console.log("✓ roleMd points to .jsmhq/hq/ and vertical generalist task rules");

    // 3. Progressive --help discovery and wrapper execution
    const helpTop = await runHqWrapper(workerDir, ["--help"]);
    assert(helpTop.status === 0, `hq --help exited ${helpTop.status}: ${helpTop.stderr}`);
    assert(helpTop.stdout.includes("Usage: hq <command>") && helpTop.stdout.includes(".jsmhq/hq/my-task.md"), "Top-level --help output mismatch");

    const helpTaskCreate = await runHq(leadDir, ["task-create", "--help"]);
    assert(helpTaskCreate.status === 0 && helpTaskCreate.stdout.includes("--files"), "Subcommand --help must describe flags");

    const unknownCmd = await runHq(workerDir, ["nonexistent-cmd"]);
    assert(unknownCmd.status !== 0 && unknownCmd.stderr.includes("Unknown command"), "Unknown subcommand must exit non-zero");

    const missingFlagVal = await runHq(leadDir, ["task-create", "--title"]);
    assert(missingFlagVal.status !== 0 && missingFlagVal.stderr.includes("requires a value"), "Dangling value flag must exit non-zero");
    console.log("✓ hq --help progressive discovery and wrapper execution");

    // 4. Server-side lead-only authorization
    for (const args of [
      ["board-create", "Unauthorized Board"],
      ["task-create", "--title", "Unauthorized Task"],
      ["task-update", "B-T01", "--status", "done"],
      ["assign", "B-T01", "dwight"],
    ]) {
      const denied = await runHq(workerDir, args);
      assert(denied.status !== 0, `Worker command ${args[0]} must exit non-zero`);
      assert(denied.stderr.includes("Only the lead can do this"), `Worker command ${args[0]} must report lead-only error (got stderr=${JSON.stringify(denied.stderr)}, stdout=${JSON.stringify(denied.stdout)})`);
    }
    console.log("✓ server-side lead-only permission checks enforced");

    // 5. Full Lead -> Worker lifecycle and live `.jsmhq/hq/` projection
    hub.setSession("dwight", { state: "running", workspace: workerDir });
    hub.setStatus("dwight", { state: "idle", note: "Ready" });

    const boardRes = await runHq(leadDir, ["board-create", "Core API", "--active", "--json"]);
    assert(boardRes.status === 0, `board-create failed: ${boardRes.stderr}`);
    const board = JSON.parse(boardRes.stdout) as { id: string; status: string };
    assert(board.id === "CA" && board.status === "active", `Unexpected board: ${boardRes.stdout}`);

    const taskRes = await runHq(leadDir, [
      "task-create",
      "--title",
      "Add healthcheck endpoint",
      "--board",
      "CA",
      "--desc",
      "Expose GET /healthz with uptime",
      "--files",
      "server/http.ts, scripts/health-test.ts",
      "--done-when",
      "GET /healthz returns 200 JSON",
      "--json",
    ]);
    assert(taskRes.status === 0, `task-create failed: ${taskRes.stderr}`);
    const createdTask = JSON.parse(taskRes.stdout) as { id: string };
    assert(createdTask.id === "CA-T01", `Unexpected task id: ${createdTask.id}`);

    // Verify projected board.md and state.json updated immediately in workerDir
    const boardMdAfterCreate = readFileSync(join(workerDir, HQ_BOARD_FILE), "utf8");
    assert(boardMdAfterCreate.includes("CA-T01") && boardMdAfterCreate.includes("Add healthcheck endpoint"), "board.md must reflect created task");

    const assignRes = await runHq(leadDir, ["assign", "CA-T01", "dwight"]);
    assert(assignRes.status === 0 && assignRes.stdout.includes("Assigned CA-T01 to Dwight"), `assign failed: ${assignRes.stderr}`);

    // Dwight's my-task.md is immediately populated on disk before Dwight runs any command!
    const myTaskMd = readFileSync(join(workerDir, HQ_MY_TASK_FILE), "utf8");
    assert(myTaskMd.includes("# CA-T01: Add healthcheck endpoint"), "my-task.md must show assigned task header");
    assert(myTaskMd.includes("`server/http.ts`, `scripts/health-test.ts`"), "my-task.md must list allowed files");
    assert(myTaskMd.includes("[CA-T01] Add healthcheck endpoint"), "my-task.md must include PR title rule");

    // Worker subcommands: my-task, status, workers, tasks, msg, ask, access, set-status
    const myTaskCli = await runHq(workerDir, ["my-task", "--json"]);
    assert(myTaskCli.status === 0, `my-task failed: ${myTaskCli.stderr}`);
    const myTaskObj = JSON.parse(myTaskCli.stdout) as { id: string; status: string };
    assert(myTaskObj.id === "CA-T01" && myTaskObj.status === "in-progress", "hq my-task must transition todo -> in-progress");

    const workersCli = await runHq(leadDir, ["workers", "--json"]);
    const workersList = JSON.parse(workersCli.stdout) as { id: string; free: boolean; task: string | null }[];
    assert(workersList.find((w) => w.id === "dwight")?.task === "CA-T01", "hq workers must show Dwight's active task");
    assert(workersList.find((w) => w.id === "dwight")?.free === false, "Busy worker must not be marked free");

    const tasksCli = await runHq(workerDir, ["tasks", "--board", "CA", "--status", "in-progress", "--json"]);
    const tasksList = JSON.parse(tasksCli.stdout) as { id: string }[];
    assert(tasksList.length === 1 && tasksList[0].id === "CA-T01", "hq tasks filtering mismatch");

    const statusCli = await runHq(workerDir, ["status", "--json"]);
    const statusObj = JSON.parse(statusCli.stdout) as { boards: { id: string; inProgress: number }[] };
    assert(statusObj.boards.find((b) => b.id === "CA")?.inProgress === 1, "hq status board count mismatch");

    const msgCli = await runHq(workerDir, ["msg", "lead", "Endpoint implemented, opening PR now"]);
    assert(msgCli.status === 0 && msgCli.stdout.includes("Sent to Michael"), `hq msg failed: ${msgCli.stderr}`);
    assert(hub.snap.messages.some((m) => m.fromId === "dwight" && m.toId === "michael"), "Message must be recorded in Hub");

    const askCli = await runHq(workerDir, ["ask", "Add SENTRY_DSN", "--steps", "Add SENTRY_DSN in Settings -> Sandbox -> App variables", "--waiting"]);
    assert(askCli.status === 0 && askCli.stdout.includes("Action items"), `hq ask failed: ${askCli.stderr}`);
    assert((hub.snap.actionItems ?? []).some((i) => i.title === "Add SENTRY_DSN" && i.waiting), "Action item must be recorded");

    const localAccess = await runHq(workerDir, ["access", "docs.sentry.io", "--why", "Read SDK init options"]);
    assert(localAccess.status === 0 && localAccess.stdout.includes("Local mode"), `local hq access mismatch: ${localAccess.stdout}`);

    codexWorker.mode = "sandbox";
    const accessCli = await runHq(codexDir, ["access", "docs.sentry.io", "--why", "Read SDK init options"]);
    assert(accessCli.status === 0, `hq access failed: ${accessCli.stderr}`);
    assert((hub.snap.accessRequests ?? []).some((r) => r.agentId === "jim" && r.domain === "docs.sentry.io"), "Access request must be recorded");

    const reviewCli = await runHq(workerDir, ["set-status", "in-review", "--pr", "19", "--reason", "Ready for review"]);
    assert(reviewCli.status === 0 && reviewCli.stdout.includes("in-review"), `hq set-status failed: ${reviewCli.stderr}`);
    const stateJsonReview = JSON.parse(readFileSync(join(workerDir, HQ_STATE_FILE), "utf8")) as { tasks: { id: string; status: string; prNumber: number }[] };
    assert(stateJsonReview.tasks[0]?.status === "in-review" && stateJsonReview.tasks[0]?.prNumber === 19, "state.json must reflect PR #19 in-review");

    const doneCli = await runHq(leadDir, ["task-update", "CA-T01", "--status", "done"]);
    assert(doneCli.status === 0, `hq task-update failed: ${doneCli.stderr}`);
    const myTaskAfterDone = readFileSync(join(workerDir, HQ_MY_TASK_FILE), "utf8");
    assert(myTaskAfterDone.includes("No active task assigned right now."), "Completed task must clear worker my-task.md");
    console.log("✓ end-to-end hq CLI subcommands and reactive filesystem projection");

    // 6. Symlink traversal protection
    const outsideDir = join(root, "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "my-task.md"), "DO NOT OVERWRITE");

    rmSync(join(codexDir, ".jsmhq", "hq"), { recursive: true, force: true });
    createDirLink(outsideDir, join(codexDir, ".jsmhq", "hq"));

    let refusedSymlink = false;
    try {
      projectAgentState(codexDir, codexWorker, cfg, hub.snap);
    } catch (err) {
      refusedSymlink = String(err).includes("is a symlink");
    }
    assert(refusedSymlink, "projectAgentState must refuse writing through a symlinked .jsmhq/hq directory");
    assert(readFileSync(join(outsideDir, "my-task.md"), "utf8") === "DO NOT OVERWRITE", "External target file must remain untouched");

    // Reactive syncAllWorkspaces must survive a tampered workspace without throwing or writing outside.
    syncAllWorkspaces(hub);
    assert(readFileSync(join(outsideDir, "my-task.md"), "utf8") === "DO NOT OVERWRITE", "syncAllWorkspaces must not write through symlink");
    console.log("✓ symlink safety enforced on projected state files");

    // 7. Command-chaining guard for PreToolUse auto-approval
    assert(isSafeHqCliCommand("./.jsmhq/hq/bin/hq status"), "Expected clean POSIX hq command to be safe");
    assert(isSafeHqCliCommand('.jsmhq\\hq\\bin\\hq.cmd msg lead "All tests (12) passed"'), "Expected quoted args to be safe");
    assert(isSafeHqCliCommand("node .jsmhq-cli.mjs tasks --status todo --json"), "Expected direct node .jsmhq-cli.mjs call to be safe");
    assert(!isSafeHqCliCommand("./.jsmhq/hq/bin/hq status && rm -rf /"), "Must reject && chaining");
    assert(!isSafeHqCliCommand("./.jsmhq/hq/bin/hq status; id"), "Must reject ; chaining");
    assert(!isSafeHqCliCommand("./.jsmhq/hq/bin/hq status | tee out"), "Must reject pipe");
    assert(!isSafeHqCliCommand('./.jsmhq/hq/bin/hq msg lead "$(whoami)"'), "Must reject $() command substitution inside double quotes");
    assert(!isSafeHqCliCommand('./.jsmhq/hq/bin/hq msg lead "`whoami`"'), "Must reject backtick substitution inside double quotes");
    console.log("✓ PreToolUse auto-approval command-chaining guard");

    console.log("All HQ filesystem + CLI tests passed!");
  } finally {
    inbox.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {}
  }
}

void main();
