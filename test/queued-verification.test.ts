import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardWaits } from "../server/board-waits";
import { PreferenceStore } from "../server/preferences";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

// The fixture uses a POSIX executable and a PATH containing only Git, Node and our fake queue.
const queueTest = test.skipIf(process.platform === "win32");
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "board queue ")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "managed repo"), linked = join(dir, "linked checkout"), bin = join(dir, "fake bin");
  mkdirSync(bin);
  for (const name of ["git", "node"]) symlinkSync(realpathSync(Bun.which(name)!), join(bin, name));
  const env = {
    PATH: bin, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    QUEUE_CALLS: join(dir, "calls"), QUEUE_RELEASE: join(dir, "release"),
  };
  writeFileSync(join(bin, "gradle-queue"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.QUEUE_CALLS, JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)})+"\\n");
console.log("queue stdout");
console.error("queue stderr");
const start = Date.now();
const timer = setInterval(() => {
  if (fs.existsSync(process.env.QUEUE_RELEASE)) {
    clearInterval(timer);
    process.exitCode = Number(fs.readFileSync(process.env.QUEUE_RELEASE, "utf8"));
  } else if (Date.now() - start > 10000 || !fs.existsSync(process.env.HOME)) process.exit(99);
}, 20);
`, { mode: 0o700 });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.email=board@example.invalid", "-c", "user.name=Board", ...args,
  ], { cwd, env, encoding: "utf8", timeout: 5000 }).trim();
  git(dir, "init", "-q", root);
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  writeFileSync(join(root, ".git", "info", "exclude"), "build/\n");
  git(root, "commit", "-q", "--allow-empty", "-m", "base");
  git(root, "worktree", "add", "-q", "--detach", linked);
  git(linked, "commit", "-q", "--allow-empty", "-m", "linked only");

  const prefs = new PreferenceStore(join(dir, "scope.json"));
  prefs.change(s => {
    s.coordinator = "owner";
    s.projects = ["project"];
  });
  const notifications: { body: string; sourceAgentId: string }[] = [];
  const sdk = {
    workspaces: { ref: () => ({ refresh: async () => ({ id: "ws", projectId: "project", workspaceDirectory: root }) }) },
    agents: { ref: () => ({
      refresh: async () => ({ agent: { id: "owner", status: "idle", pendingPermissions: [], activeTurn: null } }),
      send: async (body: string, opts: { sourceAgentId: string }) => {
        notifications.push({ body, sourceAgentId: opts.sourceAgentId });
      },
    }) },
  };
  function board() {
    const waits = new BoardWaits(prefs, {});
    cleanup.push(() => waits.stop());
    return waits;
  }
  const waits = board();
  async function arm(requestKey: string) {
    const receipt = await waits.execute({
      operation: "arm", projectId: "project", requestKey,
      deadline: new Date(Date.now() + 600_000).toISOString(),
      target: { kind: "workspace-job", workspaceId: "ws" },
    }, { agent: { id: "owner" }, paseo: sdk });
    const { runner, ticket, cwd } = receipt.job!;
    const launch = (tree?: string, from = cwd, program = "gradle-queue", commandArgs = args) =>
      spawnSync("node", [
        runner, ticket, "--detach", ...(tree ? ["--worktree", tree] : []), "--", program, ...commandArgs,
      ], { cwd: from, env, encoding: "utf8", timeout: 5000 });
    return { id: receipt.id, ticket, launch };
  }
  const args = [":app:test", "--tests", "sample.Check.test with spaces", "-Pvalue=$HOME"];
  return { dir, root, linked, env, git, waits, board, sdk, notifications, arm, args };
}

async function waitFor(path: string) {
  const until = Date.now() + 5000;
  while (!existsSync(path) && Date.now() < until) await Bun.sleep(20);
  expect(existsSync(path)).toBe(true);
}

queueTest("a linked checkout runs the queued check once, with private output and a durable nonzero result", async () => {
  const f = fixture();
  const { id, ticket, launch } = await f.arm("linked");
  const head = f.git(f.linked, "rev-parse", "HEAD");
  const started = launch(f.linked);
  expect(started.status).toBe(0);
  expect(JSON.parse(started.stdout)).toMatchObject({
    id, status: "started", log: ticket + ".log", evidence: ticket + ".evidence.json",
  });
  await waitFor(f.env.QUEUE_CALLS);
  expect(launch(f.linked).status).toBe(1);
  expect(existsSync(ticket + ".result")).toBe(false);
  expect(f.notifications).toHaveLength(0);
  f.waits.stop();
  const reports = join(f.linked, "app", "build", "test-results", "test");
  mkdirSync(reports, { recursive: true });
  writeFileSync(join(reports, "TEST-sample.xml"),
    '<testsuite tests="3" failures="1" errors="0" skipped="1"></testsuite>');
  writeFileSync(f.env.QUEUE_RELEASE, "7");
  await waitFor(ticket + ".result");
  expect(JSON.parse(readFileSync(f.env.QUEUE_CALLS, "utf8"))).toEqual({ cwd: f.linked, args: f.args });
  expect(statSync(ticket + ".log").mode & 0o777).toBe(0o600);
  const log = readFileSync(ticket + ".log", "utf8");
  expect(log).toContain("queue stdout");
  expect(log).toContain("queue stderr");
  expect(statSync(ticket + ".evidence.json").mode & 0o777).toBe(0o600);
  const evidence = JSON.parse(readFileSync(ticket + ".evidence.json", "utf8"));
  expect(evidence).toMatchObject({
    id, cwd: f.linked, headBefore: head, headAfter: head, exitCode: 7,
    tests: { status: "collected", attribution: "unverified", counts: { tests: 3, failures: 1, errors: 0, skipped: 1 } },
  });
  expect(evidence.treeBefore).toMatch(/^[a-f0-9]{64}$/);
  expect(evidence.treeAfter).toBe(evidence.treeBefore);
  const resumed = f.board();
  await resumed.resume(f.sdk);
  await resumed.resume(f.sdk);
  expect(f.notifications).toHaveLength(1);
  expect(f.notifications[0].sourceAgentId).toBe("plugin:coordinator-board");
  expect(JSON.parse(f.notifications[0].body.split("\n")[1])).toMatchObject({ waitId: id, event: "job-exited", exitCode: 7 });
}, 20000);

queueTest("a successful queue exit still preserves a changed revision for verification", async () => {
  const f = fixture();
  const { ticket, launch } = await f.arm("primary");
  const before = f.git(f.root, "rev-parse", "HEAD");
  expect(launch().status).toBe(0);
  await waitFor(f.env.QUEUE_CALLS);
  f.git(f.root, "commit", "-q", "--allow-empty", "-m", "arrived while running");
  const after = f.git(f.root, "rev-parse", "HEAD");
  expect(after).not.toBe(before);
  writeFileSync(f.env.QUEUE_RELEASE, "0");
  await waitFor(ticket + ".result");
  expect(JSON.parse(readFileSync(ticket + ".result", "utf8"))).toMatchObject({ event: "job-exited", exitCode: 0 });
  const evidence = JSON.parse(readFileSync(ticket + ".evidence.json", "utf8"));
  expect(evidence).toMatchObject({
    cwd: f.root, headBefore: before, headAfter: after, tests: { status: "missing" },
  });
  expect(evidence.treeAfter).not.toBe(evidence.treeBefore);
}, 20000);

queueTest("a linked checkout cannot replace the ticket root or run an unrelated command", async () => {
  const f = fixture();
  const other = join(f.dir, "other repo");
  f.git(f.dir, "init", "-q", other);
  f.git(other, "commit", "-q", "--allow-empty", "-m", "unrelated");
  expect((await f.arm("unrelated")).launch(other).status).toBe(1);
  expect((await f.arm("wrong-root")).launch(f.linked, f.linked).status).toBe(1);
  expect((await f.arm("unsupported")).launch(f.linked, f.root, "node").status).toBe(1);
  for (const control of ["--status", "--cancel", "--stop", "-p", "-p../other", "--project-dir=../other", "--include-build"]) {
    const { launch } = await f.arm("control-" + control);
    expect(launch(f.linked, f.root, "gradle-queue", [control]).status).toBe(1);
  }
  expect(existsSync(f.env.QUEUE_CALLS)).toBe(false);
}, 20000);
