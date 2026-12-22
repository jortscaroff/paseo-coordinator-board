import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { discoverBoardSessions } from "../server/board-sessions";
import { boardActions, boardActionTool } from "../server/board-guide";
import { BoardWaits } from "../server/board-waits";
import { ProjectPullRequests } from "../server/prs";
import { ClarificationSender } from "../server/clarifications";
import { bootstrapFileName, maxAssignmentPolicyBytes } from "../server/coordinator-bootstrap";
import { ConversationReader } from "../server/conversation";
import { DecisionSender, decorateDecision } from "../server/decisions";
import { creationUuid } from "../server/dispatch";
import { NoteStore } from "../server/notes";
import { createOperations } from "../server/operations";
import { recoverPlacement, type NotifyPlacementRecovery } from "../server/placement-recovery";
import { maxDispatchTombstones, PreferenceStore, setCoordinator } from "../server/preferences";
import { isCurrentMembership } from "../server/session-links";
import { dispatchHosts, saveDispatchHost } from "../shared/dispatch-hosts";
import { requestWork } from "../shared/operations";
import type { DispatchInput } from "../shared/dispatch";
import { sessionClarificationCard } from "../shared/clarifications";

const paths: string[] = [];
const waitServices: BoardWaits[] = [];
afterEach(() => { for (const service of waitServices.splice(0)) service.stop(); });
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }); });
const page = <T,>(entries: T[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });
const expectedRoute = { provider: "codex", model: "gpt-5.4", effort: "high" };
const coordinator = "board-owner";
const projectId = "alpha-mac";
const winProjectId = "alpha-win";
const local = { serverId: "mac-host", label: "Mac" };
const remote = { serverId: "win-host", label: "Windows", status: "online", enabled: true, metadata: {}, registrationId: "host-registration" };
const modeId = "auto-review";
const unsupportedSteer = "Update the Paseo host to steer a running turn from an agent. Leave the behavior out to queue the message, or use interrupt.";

type Agent = {
  id: string; workspaceId: string; title: string; status: string; pendingPermissions: { id: string; title: string; kind?: "tool" }[];
  labels?: Record<string, string>; attentionReason?: string; backgroundWork?: { count: number };
  updatedAt: string; currentModeId?: string; metadata?: Record<string, unknown>; archivedAt?: string;
};
type Create = { agentId: string; config: { provider: string; modeId?: string }; title: string;
  idempotencyKey: string; parent: unknown; prompt?: string; metadata: Record<string, unknown> };
type Send = { sourceAgentId?: string; sourceAgentServerId?: string; messageId: string; activeTurnBehavior?: "steer" | "interrupt" };
type TimelineItem =
  | { type: "tool_call"; callId: string; name: string; status: string; agentMessage: { event: "message"; sender: { id: string }; text: string } }
  | { type: "assistant_message" | "user_message"; text: string; messageId?: string };

function daemon(projectId: string, path: string, remoteUrl: string) {
  const projects = [{ projectId, projectRootPath: path, projectDisplayName: projectId }];
  const workspace = { id: projectId + "-space", projectId, name: "Main work", workspaceDirectory: path, gitRuntime: { remoteUrl } };
  const agentProject = { projectKey: projectId, projectName: projectId, workspaceName: workspace.name };
  const agents = new Map<string, Agent>();
  const creates = new Map<string, Create>();
  const sends: { id: string; text: string; options: Send }[] = [];
  const sendAttempts: Send[] = [];
  const timelines = new Map<string, TimelineItem[]>();
  const state = { newWorker: {} as Partial<Agent>, loseNextSendAck: false, permissionsOnCreate: false, disposals: 0,
    failLoad: false, failRef: false, workingReads: 0, mostReads: 0, readIds: [] as string[],
    pauseReads: new Map<string, Promise<void>>(), agentSteerUnsupported: false,
    rejectNextSend: undefined as ((agent: Agent) => Error) | undefined };
  function add(id: string, status = "idle", more: Partial<Agent> = {}) {
    const agent = { id, workspaceId: workspace.id, title: id, status, pendingPermissions: [], updatedAt: "2026-01-01T00:00:00Z", ...more };
    agents.set(id, agent);
    return agent;
  }
  const sdk = {
    projects: { list: async () => ({ projects }) },
    workspaces: {
      list: async () => page([workspace]),
      ref: (id: string) => ({ refresh: async () => id === workspace.id ? workspace : null, agents: { create: async (input: Create) => {
        expect(id).toBe(workspace.id);
        const previous = creates.get(input.agentId);
        if (previous) expect(input).toEqual(previous);
        else {
          creates.set(input.agentId, input);
          add(input.agentId, "idle", { title: input.title, metadata: input.metadata, currentModeId: input.config.modeId,
            ...(typeof input.parent === "string" && { labels: { "paseo.parent-agent-id": input.parent } }),
            ...state.newWorker, pendingPermissions: state.permissionsOnCreate ? [{ id: "allow-fs", kind: "tool", title: "Confirm file access" }] : [] });
        }
        return { id: input.agentId, workspaceId: id };
      } } }),
    },
    agents: {
      list: async ({ filter }: { filter?: { statuses?: string[] } } = {}) => {
        if (state.failLoad && filter?.statuses) throw Error("Load unavailable");
        return page([...agents.values()].filter(agent => !filter?.statuses || filter.statuses.includes(agent.status))
          .map(agent => ({ agent, project: agentProject })));
      },
      ref: (id: string) => ({
        refresh: async () => {
          state.readIds.push(id);
          state.workingReads++;
          state.mostReads = Math.max(state.workingReads, state.mostReads);
          try {
            await new Promise(resolve => setTimeout(resolve, 0));
            await state.pauseReads.get(id);
            if (state.failRef) throw Error("Agent lookup unavailable");
            return agents.has(id) ? { agent: agents.get(id), project: agentProject } : null;
          } finally { state.workingReads--; }
        },
        timeline: { refetch: async () => ({
          epoch: "fixture", entries: (timelines.get(id) ?? []).map((item, seqEnd) => ({ item, seqEnd })),
        }) },
        send: async (text: string, options: Send) => {
          sendAttempts.push(options);
          if (state.agentSteerUnsupported && options.sourceAgentId && options.activeTurnBehavior === "steer") throw Error(unsupportedSteer);
          if (state.rejectNextSend) {
            const reject = state.rejectNextSend;
            state.rejectNextSend = undefined;
            throw reject(agents.get(id)!);
          }
          sends.push({ id, text, options });
          const item: TimelineItem = options.sourceAgentId
            ? { type: "tool_call", name: "agent_message", status: "completed", callId: "paseo-agent-message:" + options.messageId,
              agentMessage: { event: "message", sender: { id: options.sourceAgentId }, text } }
            : { type: "user_message", text, messageId: options.messageId };
          timelines.set(id, [...timelines.get(id) ?? [], item]);
          if (state.loseNextSendAck) {
            state.loseNextSendAck = false;
            throw new Error("Connection lost after message acceptance");
          }
        },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
      listModels: async () => ({ models: [{ id: expectedRoute.model, label: "Codex", isDefault: true, thinkingOptions: [{ id: "high" }] }] }),
      listModes: async () => ({ modes: [{ id: modeId, label: "Auto review" }] }),
    },
    dispose: async () => { state.disposals++; },
  };
  return { sdk, workspace, projects, agents, creates, sends, sendAttempts, timelines, state, add };
}

function scenario() {
  const dir = mkdtempSync(join(tmpdir(), "board-host-assignment-"));
  paths.push(dir);
  const store = new PreferenceStore(join(dir, "scope.json"));
  store.change(scope => {
    scope.coordinator = coordinator;
    scope.projects = [projectId];
    scope.usageRouting = false;
    scope.routing.C = [expectedRoute];
    scope.assignmentHosts[local.serverId] = { platform: "mac", enabled: true, limit: null, pairs: {} };
  });
  const mac = daemon(projectId, "/Users/you/projects/alpha", "https://git.example.com/team/alpha.git");
  const win = daemon(winProjectId, "D:\\projects\\alpha", "git@git.example.com:team/alpha.git");
  mac.add(coordinator);
  mac.add("mac-one", "running");
  mac.add("mac-two", "running");
  const registration = { ...remote };
  const registry = { single: false, failed: false };
  const sdk = { ...mac.sdk, agents: { ...mac.sdk.agents, ref: (id: string) => ({
    ...mac.sdk.agents.ref(id), address: { agentId: id, serverId: local.serverId },
  }) }, hosts: {
    list: async () => {
      if (registry.failed) throw Error("Host directory unavailable");
      return { self: local, hosts: registry.single ? [] : [registration] };
    },
    client: async (id: string) => {
      expect(id).toBe(remote.serverId);
      if (registration.status !== "online") throw Object.assign(new Error("Offline"), { code: "host_offline" });
      return win.sdk;
    },
  } } as unknown as PluginHandlerContext["paseo"];
  const clock = { now: Date.now() };
  const waits = new BoardWaits(store, new ProjectPullRequests(store), () => clock.now);
  waitServices.push(waits);
  const operations = createOperations(store, join(dir, "workspaces"), undefined, undefined, undefined, waits);
  const handlers = new Map<string, (input: unknown, context: { paseo: typeof sdk }) => Promise<unknown>>();
  operations.register({
    handle: (contract: { name: string }, handler: (input: unknown, context: { paseo: typeof sdk }) => Promise<unknown>) => handlers.set(contract.name, handler),
  } as unknown as PluginServerContext);
  async function call<T>(contract: { name: string; input: { parse(input: unknown): unknown }; output: { parse(input: unknown): T } }, input: unknown) {
    return contract.output.parse(await handlers.get(contract.name)!(contract.input.parse(input), { paseo: sdk }));
  }
  async function tool(name: string, input: unknown) {
    const tool = operations.tools.find(tool => tool.name === name)!;
    const result = await tool.execute(tool.input.parse(input), { paseo: sdk, agent: { id: coordinator } } as Parameters<typeof tool.execute>[1]);
    return JSON.parse(result.text!);
  }
  const plan = (options = {}) => tool("plan_board_assignment", { projectId, ...options });
  const actionTool = boardActionTool(boardActions(operations.tools));
  async function action(name: string, input: unknown, paseo = sdk, caller = coordinator) {
    const result = await actionTool.execute({ action: name, input }, { paseo, agent: { id: caller } } as Parameters<typeof actionTool.execute>[1]);
    if (result.isError) throw Error(result.text);
    return JSON.parse(result.text!);
  }
  const assign = (job: DispatchInput) => tool("assign_board_worker", { job });
  const job: DispatchInput = { projectId, workspaceId: win.workspace.id, expectedHostId: remote.serverId, expectedRoute,
    expectedModeId: modeId, title: "Check checkout", prompt: "Review the checkout.", grade: "C", requestKey: "example-worker-key", platform: "any" };
  return { dir, sdk, store, mac, win, registration, registry, call, tool, action, plan, assign, job, waits, clock, finishTurn: operations.finishTurn };
}

function watchedAssignment() {
  const s = scenario();
  const wait = { deadline: new Date(Date.now() + 600_000).toISOString() };
  const job = { ...s.job, expectedHostId: local.serverId, workspaceId: s.mac.workspace.id, wait };
  const dispatch = () => s.action("assign_board_worker", { job });
  return { ...s, job, dispatch };
}

test("assignment waits use a stable key and deliver one sourced result after the coordinator can receive it", async () => {
  const s = watchedAssignment();
  s.mac.state.newWorker = { status: "running" };
  const [first, replay] = await Promise.all([s.dispatch(), s.dispatch()]);
  expect(replay).toEqual(first);
  expect(s.mac.creates.size).toBe(1);
  expect(first.wait).toMatchObject({
    id: expect.any(String), status: "watching", deadline: s.job.wait.deadline,
    requestKey: "assignment:" + s.job.requestKey, target: { kind: "worker", workerId: first.sessionId },
  });
  const owner = s.mac.agents.get(coordinator)!;
  owner.pendingPermissions = [{ id: "permission", title: "Confirm access" }];
  s.mac.agents.get(first.sessionId)!.status = "error";
  await s.waits.resume(s.sdk);
  expect(s.mac.sends).toHaveLength(0);
  s.waits.stop();
  const recovered = new BoardWaits(s.store, new ProjectPullRequests(s.store));
  waitServices.push(recovered);
  owner.pendingPermissions = [];
  await recovered.resume(s.sdk);
  await recovered.resume(s.sdk);
  expect(s.mac.sends).toHaveLength(1);
  expect(s.mac.sends[0]).toMatchObject({
    id: coordinator, options: { sourceAgentId: "plugin:coordinator-board", messageId: first.wait.id },
  });
  expect(s.mac.sends[0].text).toContain("worker-error");
});

test("conflicting assignment waits identify the existing watch without retrying the worker", async () => {
  for (const manual of [true, false]) {
    const s = watchedAssignment();
    s.mac.state.newWorker = { status: "running" };
    const { wait, ...job } = s.job;
    const first = manual ? await s.assign(job) : await s.dispatch();
    const existing = manual ? await s.waits.execute({
      operation: "arm", requestKey: "manual-wait", projectId, deadline: wait.deadline,
      target: { kind: "worker", workerId: first.sessionId },
    }, { paseo: s.sdk, agent: { id: coordinator } }) : first.wait;
    s.job.wait.deadline = new Date(Date.parse(wait.deadline) + 1000).toISOString();
    const receipt = await s.dispatch();
    expect(receipt.sessionId).toBe(first.sessionId);
    expect(receipt.wait).toMatchObject({ status: "conflict", id: existing.id, deadline: existing.deadline });
    expect(s.mac.creates.size).toBe(1);
  }
});

test("an assignment completed or blocked before registration reports the observation without another wake", async () => {
  for (const event of ["worker-error", "needs-input", "worker-idle"]) {
    const s = watchedAssignment();
    if (event === "worker-error") s.mac.state.newWorker = { status: "error" };
    if (event === "needs-input") s.mac.state.permissionsOnCreate = true;
    if (event === "worker-idle") s.mac.state.newWorker = { attentionReason: "finished" };
    const receipt = await s.dispatch();
    expect(receipt.wait).toMatchObject({ status: "observed", result: { event } });
    s.clock.now = Date.parse(s.job.wait.deadline) + 1;
    expect(await s.dispatch()).toEqual(receipt);
    await s.waits.resume(s.sdk);
    expect(s.mac.creates.size).toBe(1);
    expect(s.mac.sends).toHaveLength(0);
  }
});

test("an unverified worker cannot be watched and keeps its assignment receipt for recovery", async () => {
  const s = watchedAssignment();
  s.mac.state.newWorker = { labels: { "paseo.parent-agent-id": "other" } };
  const receipt = await s.dispatch();
  expect(receipt).toMatchObject({
    sessionId: creationUuid(s.job.requestKey, "agent"), route: expectedRoute, modeId,
    wait: { status: "unconfirmed", requestKey: "assignment:" + s.job.requestKey, deadline: s.job.wait.deadline },
  });
  expect(await s.waits.resume(s.sdk)).toEqual({ active: 0 });
  expect(receipt.wait.id).toBeUndefined();
  s.mac.agents.get(receipt.sessionId)!.labels = { "paseo.parent-agent-id": coordinator };
  const { status, message, ...arm } = receipt.wait;
  const retry = await s.waits.execute(arm, { paseo: s.sdk, agent: { id: coordinator } });
  expect(retry.status).toBe("watching");
  expect((await s.dispatch()).wait.id).toBe(retry.id);
  const { wait, ...legacyJob } = s.job;
  expect((await s.assign(legacyJob)).sessionId).toBe(receipt.sessionId);
  expect(s.mac.creates.size).toBe(1);
  expect(s.mac.sends).toHaveLength(0);
});

test("invalid or remote assignment waits are refused before worker creation", async () => {
  const s = watchedAssignment();
  for (const input of [
    { wait: { deadline: new Date(0).toISOString() } },
    { wait: { deadline: new Date(Date.now() + 8 * 86_400_000).toISOString() } },
    { wait: { ...s.job.wait, workerId: "another-worker" } },
    { expectedHostId: remote.serverId, workspaceId: s.win.workspace.id },
    { expectedHostId: undefined, workspaceId: s.win.workspace.id },
  ]) await expect(s.action("assign_board_worker", { job: { ...s.job, ...input } })).rejects.toThrow(/deadline|workerId|local/);
  await expect(s.assign(s.job)).rejects.toThrow();
  expect(s.win.creates.size + s.mac.creates.size).toBe(0);
});

test("the plan reads the whole policy and invalidates dispatch after a tail-only edit", async () => {
  const s = scenario();
  const path = join(s.store.directory, bootstrapFileName);
  const prefix = "Long host instructions.\n".repeat(220);
  writeFileSync(path, prefix + "Old final rule.");
  expect((await s.plan()).hostInstructions).toEqual({ text: prefix + "Old final rule.", truncated: false });
  writeFileSync(path, prefix + "New final rule.");
  await expect(s.assign(s.job)).rejects.toThrow(/Call plan_board_assignment/);
  expect(s.win.creates.size).toBe(0);
  expect((await s.plan()).hostInstructions.text).toEndWith("New final rule.");
  await expect(s.assign(s.job)).resolves.toMatchObject({ grade: "C" });
});

test("an oversized or invalid policy cannot be partially applied or bypassed by dispatch", async () => {
  const s = scenario();
  const path = join(s.store.directory, bootstrapFileName);
  for (const [content, error] of [[Buffer.alloc(maxAssignmentPolicyBytes + 1, 120), /64 KiB/], [Buffer.from([0xff]), /UTF-8/]] as const) {
    writeFileSync(path, content);
    await expect(s.plan()).rejects.toThrow(error);
    await expect(s.assign(s.job)).rejects.toThrow(error);
    expect(s.win.creates.size).toBe(0);
  }
  writeFileSync(path, "Valid rules.");
  await s.plan();
  rmSync(path);
  await expect(s.assign(s.job)).rejects.toThrow(/Call plan_board_assignment/);
  expect((await s.plan()).hostInstructions).toBeUndefined();
  await expect(s.assign(s.job)).resolves.toMatchObject({ grade: "C" });
});

test("a previous turn finishing during an outstanding plan cannot arm dispatch in the next turn", async () => {
  const s = scenario();
  writeFileSync(join(s.store.directory, bootstrapFileName), "Verify this turn.");
  const listing = s.win.sdk.providers.listModels;
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  s.win.sdk.providers.listModels = async (...args) => {
    reached.resolve();
    await resume.promise;
    return listing(...args);
  };
  const preview = s.plan();
  await reached.promise;
  s.finishTurn(coordinator);
  resume.resolve();
  await expect(preview).rejects.toThrow(/Call plan_board_assignment/);
  await expect(s.assign(s.job)).rejects.toThrow(/Call plan_board_assignment/);
  await s.plan();
  await expect(s.assign(s.job)).resolves.toMatchObject({ grade: "C" });
});

test("compact assignment plans preserve active work and decisions, count only scoped history and leave full plans intact", async () => {
  const s = scenario();
  const other = { ...s.mac.workspace, projectId: "other", id: "elsewhere" };
  s.mac.sdk.workspaces.list = async () => page([s.mac.workspace, other]);
  s.store.change(scope => {
    scope.projects.push(other.projectId);
    scope.judgments.review = { projectId, kind: "review", text: "Review the result.", evidenceId: "latest" };
  });
  s.mac.add("out-of-scope", "closed", { workspaceId: other.id });
  s.mac.add("other-result", "closed", { workspaceId: other.id, attentionReason: "finished" });
  s.mac.add("history", "closed");
  s.mac.add("unread", "closed", { title: "Result to inspect", attentionReason: "finished" });
  s.mac.add("review", "closed", { attentionReason: "finished" });
  s.mac.add("needs-answer", "closed", { pendingPermissions: [{ id: "ask", title: "Permission needed" }] });
  s.mac.add("background", "closed", { backgroundWork: { count: 1 } });
  s.mac.add("failed", "closed", { attentionReason: "error" });
  s.mac.add("error", "error");
  s.mac.add("idle");
  writeFileSync(join(s.dir, bootstrapFileName), "Check the host rules.");
  const read = (sessionView?: string) => s.action("plan_board_assignment", { projectId, sessionView });
  const original = await s.plan();
  const { sessions, ...unchanged } = original;
  expect(sessions.map((row: { id: string }) => row.id).sort()).toEqual([
    coordinator, "mac-one", "mac-two", "history", "unread", "review", "needs-answer", "background", "failed", "error", "idle",
  ].sort());
  const { sessions: visible, closedForReview, omittedClosed, ...rest } = await read("compact");
  expect(rest).toEqual(unchanged);
  expect(omittedClosed).toBe(1);
  expect(closedForReview).toMatchObject([{ id: "unread", title: "Result to inspect" }]);
  expect(visible).toEqual(sessions.filter((row: { id: string }) => row.id !== "history" && row.id !== "unread"));
  expect(await read("all")).toEqual(original);
  expect(await read()).toEqual(original);
  await expect(read("invalid")).rejects.toThrow(/sessionView/);
  await expect(s.plan({ sessionView: "compact" })).rejects.toThrow(/sessionView/);
});

function versionedScenario() {
  const s = scenario();
  const path = join(s.store.directory, bootstrapFileName);
  writeFileSync(path, "Read all host rules.");
  const trace = { session: "native-one", epoch: "history-one", compact: false, gap: false, seq: 10 };
  const sdk = { ...s.sdk, agents: { ...s.sdk.agents, ref: (id: string) => {
    const handle = s.sdk.agents.ref(id);
    if (id !== coordinator) return handle;
    return { ...handle, timeline: { refetch: async () => ({
      agent: { id, persistence: { sessionId: trace.session } }, epoch: trace.epoch, reset: false,
      staleCursor: false, gap: trace.gap, hasOlder: false, hasNewer: false,
      startCursor: { epoch: trace.epoch, seq: 1 }, endCursor: { epoch: trace.epoch, seq: trace.seq },
      entries: trace.compact ? [
        { item: { type: "compaction", status: "loading" }, seqStart: trace.seq - 1, seqEnd: trace.seq - 1 },
        { item: { type: "compaction", status: "completed" }, seqStart: trace.seq, seqEnd: trace.seq },
      ] : [],
    }) } };
  } } } as unknown as typeof s.sdk;
  const preview = (baseRevision?: string, more = {}) => s.action("plan_board_assignment", {
    projectId, incremental: baseRevision ? { baseRevision } : {}, ...more,
  }, sdk);
  return { s, path, trace, sdk, preview };
}

function applySessions(previous: unknown[], change: { set: unknown[] } | { parts: ({ copy: [number, number] } | { rows: unknown[] })[] }) {
  if ("set" in change) return change.set;
  return change.parts.flatMap(part => "rows" in part ? part.rows : previous.slice(part.copy[0], part.copy[0] + part.copy[1]));
}

test("compact and full plans retain independent bases through close, reopen and compaction", async () => {
  const { s, preview, trace } = versionedScenario();
  const compact = (revision?: string) => preview(revision, { sessionView: "compact" });
  const worker = s.mac.add("worker", "idle");
  const first = await compact();
  expect(first.kind).toBe("full");
  const full = await preview(first.revision, { sessionView: "all" });
  expect(full.kind).toBe("full");
  expect(full.plan).toEqual(await s.plan());

  worker.status = "closed";
  const closed = await compact(first.revision);
  expect(closed).toMatchObject({ kind: "delta", baseRevision: first.revision, changes: { omittedClosed: { set: 1 } } });
  const all = await preview(full.revision);
  expect(all).toMatchObject({ kind: "delta", baseRevision: full.revision });
  const remaining = applySessions(first.plan.sessions, closed.changes.sessions);
  expect(remaining).toEqual(first.plan.sessions.filter((row: { id: string }) => row.id !== worker.id));
  expect(applySessions(full.plan.sessions, all.changes.sessions)).toEqual((await s.plan()).sessions);
  worker.status = "idle";
  const reopened = await compact(closed.revision);
  expect(reopened).toMatchObject({ kind: "delta", baseRevision: closed.revision, changes: { omittedClosed: { set: 0 } } });
  expect(applySessions(remaining, reopened.changes.sessions)).toEqual(first.plan.sessions);

  const wrongView = await compact(all.revision);
  expect(wrongView.kind).toBe("full");
  expect(wrongView.plan).toEqual(first.plan);
  trace.seq++;
  trace.compact = true;
  expect((await compact(wrongView.revision)).kind).toBe("full");
});

test("only a retained current assignment plan can produce a delta and arm this turn's dispatch", async () => {
  const { s, path, trace, sdk, preview } = versionedScenario();
  const first = await preview();
  expect(first.kind).toBe("full");
  expect(first.plan).toEqual(await s.plan());
  s.finishTurn(coordinator);
  await expect(s.assign(s.job)).rejects.toThrow(/Call plan_board_assignment/);
  const delta = await preview(first.revision);
  expect(delta).toMatchObject({ kind: "delta", baseRevision: first.revision, changes: {} });
  await expect(s.assign(s.job)).resolves.toMatchObject({ grade: "C" });
  trace.compact = true;
  trace.seq++;
  const compacted = await preview(delta.revision);
  expect(compacted.kind).toBe("full");
  expect(compacted.revision).not.toBe(delta.revision);
  expect((await preview(compacted.revision)).kind).toBe("delta");
  trace.compact = false;
  trace.session = "native-two";
  expect((await preview(compacted.revision)).kind).toBe("full");
  const fresh = await preview();
  expect((await preview(fresh.revision, { needsHooks: true })).kind).toBe("full");
  trace.gap = true;
  expect((await preview(fresh.revision)).kind).toBe("full");
  trace.gap = false;
  const beforeEdit = await preview();
  writeFileSync(path, "Changed host rules.");
  expect((await preview(beforeEdit.revision)).plan.hostInstructions.text).toBe("Changed host rules.");
  const beforeRouteEdit = await preview();
  s.store.change(scope => scope.routingRevision++);
  expect((await preview(beforeRouteEdit.revision)).kind).toBe("full");
  const beforeHostEdit = await preview();
  s.store.change(scope => scope.assignmentRevision++);
  expect((await preview(beforeHostEdit.revision)).kind).toBe("full");
  await expect(s.action("plan_board_assignment", { projectId, incremental: { baseRevision: beforeEdit.revision } }, sdk, "another-owner")).rejects.toThrow();
  const beforeReplacement = await preview();
  s.store.change(scope => setCoordinator(scope, "replacement-owner"));
  s.store.change(scope => setCoordinator(scope, coordinator));
  await expect(s.assign(s.job)).rejects.toThrow(/Call plan_board_assignment/);
  expect((await preview(beforeReplacement.revision)).kind).toBe("full");
});

test("a configured host policy is read before dispatch and refreshed on edits and new turns", async () => {
  const s = scenario();
  const policyFile = join(s.store.directory, bootstrapFileName);
  writeFileSync(policyFile, "Revision one");
  await expect(s.assign(s.job)).rejects.toThrow(/Call plan_board_assignment/);
  expect(s.win.creates.size).toBe(0);

  const plan = await s.plan();
  expect(plan.gradingInstructions).toContain("hardest unresolved decision");
  expect(plan.hostInstructions).toEqual({ text: "Revision one", truncated: false });

  writeFileSync(policyFile, "Revision two");
  await expect(s.assign(s.job)).rejects.toThrow(/Call plan_board_assignment/);
  expect(s.win.creates.size).toBe(0);
  const gradeDRoute = { ...expectedRoute, effort: null };
  s.store.change(scope => { scope.routing.D = [gradeDRoute]; });
  const updatedPlan = await s.plan();
  expect(updatedPlan.hostInstructions.text).toBe("Revision two");
  expect(updatedPlan.routes.find(route => route.grade === "D").route).toEqual(gradeDRoute);
  await expect(s.assign({ ...s.job, grade: "D" })).rejects.toThrow(/current route differs/);
  expect(s.win.creates.size).toBe(0);

  const receipt = await s.assign(s.job);
  expect(receipt).toMatchObject({ grade: "C", route: expectedRoute });
  expect(s.win.creates.size).toBe(1);

  s.finishTurn(coordinator);
  await expect(s.assign(s.job)).rejects.toThrow(/same request key/);
  await s.plan();
  expect(await s.assign(s.job)).toEqual(receipt);
  expect(s.win.creates.size).toBe(1);
});

test("tools match projects across path and Git URL formats and expose the reason for the selected host", async () => {
  const s = scenario();
  const directory = await s.call(dispatchHosts, { settings: true });
  expect(directory.hosts.find(host => host.id === remote.serverId)).toMatchObject({ detected: "windows", online: true });
  expect((await s.plan()).location).toMatchObject({ serverId: remote.serverId, reason: "least-busy", running: 0 });
  expect((await s.plan({ platform: "windows" })).workspaces).toEqual([{ id: s.win.workspace.id, projectId, title: s.win.workspace.name }]);
  expect((await s.plan({ host: "Mac" })).location).toMatchObject({ serverId: local.serverId, reason: "explicit-host" });
  s.win.add("win-one", "running");
  s.win.add("win-two", "initializing");
  expect((await s.plan()).location).toMatchObject({ serverId: local.serverId, reason: "board-tie", running: 2 });
});

test("remote assignment follows the selected project's model override and provider exclusions", async () => {
  const s = scenario();
  const override = { ...expectedRoute, effort: null };
  s.store.change(scope => { scope.projectRouting[projectId] = { C: [override] }; });
  const plan = await s.plan({ platform: "windows" });
  expect(plan.location.serverId).toBe(remote.serverId);
  expect(plan.routes.find(r => r.grade === "C").route).toEqual(override);

  s.store.change(scope => { scope.projectExcludedProviders[projectId] = ["codex"]; });
  const excluded = await s.plan({ platform: "windows" });
  expect(excluded.routes.find(r => r.grade === "C").route).toBeNull();
  const job = { ...s.job, platform: "windows" as const, expectedRoute: override };
  await expect(s.assign(job)).rejects.toThrow();
  expect(s.win.creates.size).toBe(0);

  s.store.change(scope => { delete scope.projectExcludedProviders[projectId]; });
  const assigned = await s.assign(job);
  expect(assigned).toMatchObject({ route: override, location: { serverId: remote.serverId } });
  expect(s.win.creates.size).toBe(1);
});

test("settings can pin a project pair, cap a host, and explain unavailable placements without creating an agent", async () => {
  const s = scenario();
  s.win.workspace.gitRuntime.remoteUrl = "https://git.example.com/team/different.git";
  await expect(s.plan({ platform: "windows" })).rejects.toThrow(/워크스페이스/);
  expect(s.store.read().assignmentNotice).toMatchObject({ projectId, failure: "project-unavailable" });
  const settings = { enabled: true, platform: "windows", limit: 1, pairs: { [projectId]: winProjectId } };
  await s.call(saveDispatchHost, { settings, serverId: remote.serverId, expectedRevision: 0 });
  expect((await s.plan({ platform: "windows" })).location.serverId).toBe(remote.serverId);
  s.win.add("another-session", "running");
  await expect(s.plan({ host: "Windows" })).rejects.toThrow(/상한/);
  s.registration.status = "offline";
  await expect(s.assign({ ...s.job, platform: "windows" })).rejects.toThrow(/연결/);
  expect(s.store.read().assignmentNotice?.failure).toBe("host-offline");
  expect(s.mac.creates.size + s.win.creates.size).toBe(0);
});

test("only a concrete pinned assignment rejected at capacity records recovery metadata", async () => {
  const s = scenario();
  const settings = { enabled: true, platform: "linux", limit: 1, pairs: { [projectId]: winProjectId } };
  await s.call(saveDispatchHost, { settings, serverId: remote.serverId, expectedRevision: 0 });
  s.win.add("capacity-blocker", "running");
  const scopePath = join(s.dir, "scope.json");
  const savedDenials = () => Object.values(JSON.parse(readFileSync(scopePath, "utf8")).placementRecoveries ?? {});

  await expect(s.plan({ host: "Windows", platform: "linux" })).rejects.toThrow(/상한/);
  expect(savedDenials()).toEqual([]);

  const job = { ...s.job, host: "Windows", platform: "linux" as const };
  await expect(s.assign(job)).rejects.toThrow(/상한/);
  expect(savedDenials()).toEqual([expect.objectContaining({
    requestKey: job.requestKey, coordinatorId: coordinator, projectId, serverId: remote.serverId,
    sourceProjectId: winProjectId, workspaceId: job.workspaceId,
  })]);
  expect(readFileSync(scopePath, "utf8")).not.toContain(job.prompt);
  expect(s.win.creates.size).toBe(0);
});

async function deniedPlacement() {
  const s = scenario();
  const settings = { enabled: true, platform: "linux", limit: 1, pairs: { [projectId]: winProjectId } };
  await s.call(saveDispatchHost, { settings, serverId: remote.serverId, expectedRevision: 0 });
  const blocker = s.win.add("capacity-blocker", "running");
  const job = { ...s.job, platform: "linux" as const };
  await expect(s.assign(job)).rejects.toThrow(/상한/);
  return { ...s, blocker, job };
}

test("an explicit tick wakes once for freed capacity and preserves the original request key", async () => {
  const s = await deniedPlacement();
  const notices: Parameters<NotifyPlacementRecovery>[0][] = [];
  const notify: NotifyPlacementRecovery = async event => { notices.push(event); return "sent"; };
  const tick = (serverId = remote.serverId) => recoverPlacement(s.sdk,
    new PreferenceStore(join(s.dir, "scope.json")), { projectId, serverId }, notify);

  expect(await tick()).toEqual({ checked: 1, notified: 0 });
  s.blocker.status = "idle";
  expect(await tick("unrelated-server")).toEqual({ checked: 0, notified: 0 });
  const outcomes = await Promise.all([tick(), tick()]);
  expect(outcomes.map(result => result.notified).sort()).toEqual([0, 1]);
  expect((await tick()).notified).toBe(0);
  expect(notices).toHaveLength(1);
  expect(notices[0].coordinatorId).toBe(coordinator);
  expect(JSON.parse(notices[0].body.split("\n")[1])).toMatchObject({
    authority: "information-only", requestKey: s.job.requestKey, serverId: remote.serverId,
  });
  expect(s.win.creates.size).toBe(0);
});

test("a denial cannot wake once the assignment has been delivered or its worker already exists", async () => {
  const accepted = await deniedPlacement();
  accepted.blocker.status = "idle";
  const receipt = await accepted.assign(accepted.job);
  expect(accepted.store.read().dispatchReceipts[receipt.sessionId].delivered).toBe(true);

  const previous = await deniedPlacement();
  previous.blocker.status = "idle";
  previous.win.add(creationUuid(previous.job.requestKey, "agent"), "closed");
  const notify: NotifyPlacementRecovery = async () => "sent";
  const input = { projectId, serverId: remote.serverId };
  expect(await recoverPlacement(accepted.sdk, accepted.store, input, notify)).toEqual({ checked: 0, notified: 0 });
  expect(await recoverPlacement(previous.sdk, previous.store, input, notify)).toEqual({ checked: 1, notified: 0 });
});

test("a slot taken during recovery and a replaced coordinator each block the wake", async () => {
  const s = await deniedPlacement();
  s.blocker.status = "idle";
  let loadReads = 0;
  const originalList = s.win.sdk.agents.list;
  s.win.sdk.agents.list = async options => {
    if (options?.filter?.statuses && ++loadReads === 2) s.blocker.status = "running";
    return originalList(options);
  };
  const notify: NotifyPlacementRecovery = async () => "sent";
  const tick = () => recoverPlacement(s.sdk, s.store, { projectId, serverId: remote.serverId }, notify);
  expect(await tick()).toEqual({ checked: 1, notified: 0 });

  s.blocker.status = "idle";
  s.store.change(scope => setCoordinator(scope, "replacement-coordinator"));
  expect(await tick()).toEqual({ checked: 0, notified: 0 });
});

test("an unavailable sender can try again with the same wake ID, while unconfirmed delivery cannot", async () => {
  const s = await deniedPlacement();
  s.blocker.status = "idle";
  const attempted: string[] = [];
  const notify: NotifyPlacementRecovery = async event => {
    attempted.push(event.messageId);
    return attempted.length === 1 ? "unavailable" : "unconfirmed";
  };
  const tick = () => recoverPlacement(s.sdk, s.store, { projectId, serverId: remote.serverId }, notify);
  await tick();
  await tick();
  expect(await tick()).toEqual({ checked: 0, notified: 0 });
  expect(attempted).toHaveLength(2);
  expect(attempted[0]).toBe(attempted[1]);
});

test("remote assignments keep their location on replay and won't repeat an accepted attributed prompt", async () => {
  const s = scenario();
  s.win.state.loseNextSendAck = true;
  await expect(s.assign(s.job)).rejects.toThrow(/Could not confirm delivery/);
  expect(s.win.sendAttempts).toHaveLength(1);
  const [child] = s.win.creates.keys();
  expect(s.win.creates.get(child)).toMatchObject({ parent: { agentId: coordinator, serverId: local.serverId } });
  expect(s.win.creates.get(child)?.prompt).toBeUndefined();
  expect(s.win.sends).toEqual([{
    id: child, text: s.job.prompt, options: { sourceAgentId: coordinator, sourceAgentServerId: local.serverId,
      messageId: expect.any(String) },
  }]);
  s.win.agents.get(child)!.pendingPermissions = [{ id: "permission-1", title: "Confirm permission" }];
  s.win.add("win-load-one", "running");
  s.win.add("win-load-two", "running");
  s.win.add("win-load-three", "running");
  expect((await s.plan()).location.serverId).toBe(local.serverId);
  const receipt = await s.assign(s.job);
  expect(receipt).toMatchObject({ sessionId: child, location: { serverId: remote.serverId } });
  expect(s.store.read().dispatchReceipts[child].routeSource).toBe("board");
  expect(s.win.creates.get(child)?.metadata["coordinator-board/dispatch-route-source"]).toBe("board");
  expect(await s.assign(s.job)).toEqual(receipt);
  expect(s.win.sends).toHaveLength(1);
  expect(s.win.creates.size).toBe(1);
  expect(s.mac.creates.size).toBe(0);
  expect(s.win.state.disposals).toBeGreaterThan(0);
  await expect(s.assign({ ...s.job, expectedHostId: local.serverId })).rejects.toThrow(/다른 작업/);
});

test("the coordinator can pin a different catalog route on the remote host and replay it once", async () => {
  const s = scenario();
  s.win.sdk.providers.listModels = async () => ({ models: [
    { id: expectedRoute.model, label: "Codex", isDefault: true, thinkingOptions: [{ id: "high" }] },
    { id: "alternate-model", label: "Alternate model", isDefault: false, thinkingOptions: [{ id: "low" }] },
  ] });
  const alternate = { ...expectedRoute, model: "alternate-model", effort: "low" };
  const job: DispatchInput = { ...s.job, expectedRoute: alternate, routeSource: "coordinator", taskKind: "review" };
  const assign = (job: DispatchInput) => s.action("assign_board_worker", { job });
  expect((await s.plan()).routes.find((entry: { grade: string }) => entry.grade === job.grade).route).toEqual(expectedRoute);
  await expect(assign({ ...job, routeSource: undefined })).rejects.toThrow(/미리보기/);
  expect(s.win.creates.size).toBe(0);

  s.win.state.loseNextSendAck = true;
  await expect(assign(job)).rejects.toThrow(/Could not confirm delivery/);
  const [sessionId] = s.win.creates.keys();
  expect(s.win.creates.get(sessionId)).toMatchObject({
    config: { provider: "codex/alternate-model", thinkingOptionId: "low", modeId },
    metadata: { "coordinator-board/dispatch-route-source": "coordinator", "coordinator-board/task-kind": "review" },
  });
  expect(s.store.read().dispatchReceipts[sessionId]).toMatchObject({ routeSource: "coordinator", taskKind: "review" });
  await expect(assign({ ...job, routeSource: undefined })).rejects.toThrow(/different task/);
  s.win.sdk.providers.listModels = async () => ({ models: [] });
  const result = await assign(job);
  expect(result).toMatchObject({ sessionId, route: alternate, taskKind: "review", location: { serverId: remote.serverId } });
  expect(await assign(job)).toEqual(result);
  expect(s.win.creates.size).toBe(1);
  expect(s.mac.creates.size).toBe(0);
  expect(s.win.sendAttempts).toEqual([{
    sourceAgentId: coordinator, sourceAgentServerId: local.serverId, messageId: creationUuid(job.requestKey, "prompt"),
  }]);
  expect(s.win.sends).toHaveLength(1);
});

test("a coordinator-chosen route cannot create a remote worker with a provider excluded by the project", async () => {
  const s = scenario();
  s.store.change(scope => {
    scope.projectExcludedProviders = { [projectId]: [expectedRoute.provider] };
  });

  await expect(s.assign({ ...s.job, routeSource: "coordinator" })).rejects.toThrow(/excluded provider/);
  expect(s.mac.creates.size + s.win.creates.size).toBe(0);
});

test("remote first instructions work without agent steering and replay only once", async () => {
  const s = scenario();
  s.win.state.agentSteerUnsupported = true;
  const receipt = await s.assign(s.job);
  expect(await s.assign(s.job)).toEqual(receipt);
  expect(s.win.creates.size).toBe(1);
  expect(s.win.sends).toEqual([{
    id: receipt.sessionId, text: s.job.prompt,
    options: { sourceAgentId: coordinator, sourceAgentServerId: local.serverId, messageId: creationUuid(s.job.requestKey, "prompt") },
  }]);
  expect(s.win.sendAttempts).toHaveLength(1);
  expect(s.mac.sends).toBeEmpty();
});

test("a steering compatibility rejection waits for explicit replay with the same attributed message ID", async () => {
  const s = scenario();
  s.win.state.rejectNextSend = () => Error(unsupportedSteer);
  const options = { sourceAgentId: coordinator, sourceAgentServerId: local.serverId, messageId: creationUuid(s.job.requestKey, "prompt") };
  await expect(s.assign(s.job)).rejects.toThrow(/같은 요청 키.*Retry with the same request key/);
  expect(s.win.sendAttempts).toEqual([options]);
  expect(s.win.sends).toBeEmpty();
  const [sessionId] = s.win.creates.keys();
  const receipt = await s.assign(s.job);
  expect(receipt.sessionId).toBe(sessionId);
  expect(await s.assign(s.job)).toEqual(receipt);
  expect(s.win.sendAttempts).toEqual([options, options]);
  expect(s.win.sends).toHaveLength(1);
  expect(s.win.creates.size).toBe(1);
});

test("the same request key recovers a created worker that never got its first instruction", async () => {
  const s = scenario();
  s.win.state.rejectNextSend = () => Error("Connection closed before acceptance");
  await expect(s.assign(s.job)).rejects.toThrow(/Could not confirm delivery/);
  expect(s.win.sends).toBeEmpty();
  const [sessionId] = s.win.creates.keys();
  expect(s.store.read().dispatchReceipts[sessionId].delivered).toBeUndefined();

  const receipt = await s.assign(s.job);
  expect(receipt.sessionId).toBe(sessionId);
  expect(s.win.creates.size).toBe(1);
  expect(s.win.sendAttempts).toEqual([s.win.sends[0].options, s.win.sends[0].options]);
  expect(s.win.sends).toHaveLength(1);
});

test("a permission request that appears before explicit replay stops delivery", async () => {
  const s = scenario();
  s.win.state.rejectNextSend = agent => {
    agent.pendingPermissions = [{ id: "permission-1", title: "Confirm permission" }];
    return Error(unsupportedSteer);
  };
  await expect(s.assign(s.job)).rejects.toThrow(/Could not confirm delivery/);
  await expect(s.assign(s.job)).rejects.toThrow(/Check whether the remote session is ready/);
  expect(s.win.sendAttempts).toHaveLength(1);
  expect(s.win.sends).toBeEmpty();
});

test("a new remote worker that asks for permission does not receive a work prompt", async () => {
  const s = scenario();
  s.win.state.permissionsOnCreate = true;
  await expect(s.assign(s.job)).rejects.toThrow(/작업 지시/);
  expect(s.win.creates.size).toBe(1);
  expect(s.win.sends).toHaveLength(0);
  const rows = await discoverBoardSessions(s.sdk, s.store);
  expect(rows.find(row => row.serverId === remote.serverId)).toMatchObject({ projectId, nativePending: true, lane: "human",
    detail: "응답을 기다리는 요청 1건 · Confirm file access" });
});

test("remote session questions join the managed project and the user's reply uses that worker's host", async () => {
  const s = scenario();
  const { sessionId } = await s.assign(s.job);
  const { sessionId: otherWorker } = await s.assign({ ...s.job, requestKey: "example-unrelated-worker" });
  s.win.timelines.set(sessionId, [{ type: "assistant_message", text: "Which option do you prefer?" }]);
  const scope = s.store.read();
  const reader = new ConversationReader();
  const rows = await discoverBoardSessions(s.sdk, s.store);
  const remoteRow = rows.find(row => row.id === sessionId)!;
  expect(remoteRow).toMatchObject({ serverId: remote.serverId, projectId, sourceProjectId: winProjectId, assignment: { label: "Windows" } });
  expect(isCurrentMembership(remoteRow, scope)).toBe(true);
  expect(isCurrentMembership(remoteRow, { ...scope, projects: [] })).toBe(false);
  expect((await s.tool("plan_board_assignment", {})).sessions.find((row: { id: string }) => row.id === sessionId)).toMatchObject({ projectId });
  const evidence = (await reader.decorate(s.sdk, rows, scope)).get(sessionId);
  decorateDecision(remoteRow, undefined, scope, evidence);
  expect(remoteRow.decision?.question).toBe("Which option do you prefer?");
  const notes = new NoteStore(join(s.dir, "notes.json"));
  const reply = { projectId, sessionId, recipientId: sessionId, version: remoteRow.decision!.version, action: "reply" as const,
    text: "The second option", requestKey: "example-reply-key" };
  s.win.state.readIds = [];
  await new DecisionSender(s.store, notes, reader).send(s.sdk, reply);
  expect(s.win.state.readIds).not.toContain(otherWorker);
  expect(s.win.sends.at(-1)).toMatchObject({ id: sessionId, text: expect.stringContaining("The second option") });
  expect(s.mac.sends).toHaveLength(0);
  s.win.agents.get(sessionId)!.metadata = {};
  expect((await discoverBoardSessions(s.sdk, s.store)).some(row => row.id === sessionId)).toBe(false);
});

test("a board clarification for a remote worker sends on that worker's host", async () => {
  const s = scenario();
  const { sessionId } = await s.assign(s.job);
  s.win.timelines.set(sessionId, [{ type: "assistant_message", text: "Which option do you prefer?" }]);
  const sessions = await discoverBoardSessions(s.sdk, s.store);
  const row = sessions.find(row => row.id === sessionId)!;
  const scope = s.store.read();
  const evidence = await new ConversationReader().decorate(s.sdk, sessions, scope);
  decorateDecision(row, undefined, scope, evidence.get(sessionId));
  const sender = new ClarificationSender(s.store, async () => ({ sessions, notes: {}, coordinator }));
  const card = sessionClarificationCard(row)!;
  const input = { card, recipientId: sessionId, question: "What does the first option change?", requestKey: "example-clarification-key" };
  const result = await sender.send(s.sdk, input);
  expect(await sender.send(s.sdk, input)).toEqual(result);
  expect(s.win.sends.filter(entry => entry.options.messageId === result.messageId)).toEqual([
    expect.objectContaining({ id: sessionId, text: expect.stringContaining(input.question) }),
  ]);
  expect(s.mac.sends).toBeEmpty();
});

test("selected placement fields enter the same explicit work request and change its retry identity", async () => {
  const s = scenario();
  const request = { coordinator, requestKey: "example-work-request", text: "Check the installer.", platform: "windows", host: "Windows" };
  await s.call(requestWork, request);
  expect(s.mac.sends[0]).toMatchObject({ id: coordinator, text: "Check the installer.\n\nplatform: windows\nhost: \"Windows\"" });
  await expect(s.call(requestWork, { ...request, platform: "mac" })).rejects.toThrow(/새 요청/);
  expect(s.mac.sends).toHaveLength(1);
});

test.each([false, true])("a single board host keeps local dispatch when load is unknown or the registry fails (%s)", async failed => {
  const s = scenario();
  s.registry.single = true;
  s.registry.failed = failed;
  s.mac.state.failLoad = true;
  const job = { ...s.job, workspaceId: s.mac.workspace.id, expectedHostId: local.serverId, platform: "mac" as const };
  expect((await s.plan({ platform: "mac" })).workspaces.map((entry: { id: string }) => entry.id)).toEqual([s.mac.workspace.id]);
  const receipt = await s.assign(job);
  expect(await s.assign(job)).toEqual(receipt);
  expect(s.mac.creates.size).toBe(1);
  expect(s.win.creates.size).toBe(0);
  expect(s.store.read().dispatchReceipts).toEqual({});
  await expect(s.assign({ ...job, expectedHostId: remote.serverId })).rejects.toThrow(/host/i);
  await expect(s.plan({ platform: "windows" })).rejects.toThrow(/operating system/i);
});

test("discovery drops completed missing or archived receipts and preserves uncertain or unreachable ones", async () => {
  const s = scenario();
  const jobs = await Promise.all([s.job, { ...s.job, requestKey: "example-archived-job" },
    { ...s.job, requestKey: "example-unconfirmed-job" }].map(s.assign));
  const [missing, archived, pending] = jobs.map(job => job.sessionId);
  s.win.agents.delete(missing);
  s.win.agents.get(archived)!.archivedAt = new Date().toISOString();
  s.win.agents.delete(pending);
  s.store.change(scope => { scope.dispatchReceipts[pending].delivered = false; });
  s.win.state.failRef = true;
  await discoverBoardSessions(s.sdk, s.store);
  expect(Object.keys(s.store.read().dispatchReceipts)).toHaveLength(3);
  s.win.state.failRef = false;
  await discoverBoardSessions(s.sdk, s.store);
  expect(Object.keys(s.store.read().dispatchReceipts)).toEqual([pending]);
  expect(new Set(Object.keys(s.store.read().dispatchTombstones))).toEqual(new Set([missing, archived]));
  s.win.state.readIds = [];
  await discoverBoardSessions(s.sdk, s.store);
  expect(s.win.state.readIds).toEqual([pending]);
});

test("a retry after receipt cleanup cannot create a second worker on a less busy host", async () => {
  const s = scenario();
  // Workspace IDs can coincide across independent hosts.
  s.win.workspace.id = s.mac.workspace.id;
  const job = { ...s.job, workspaceId: s.mac.workspace.id, expectedHostId: undefined };
  const receipt = await s.assign(job);
  expect(receipt.location.serverId).toBe(remote.serverId);
  s.win.agents.get(receipt.sessionId)!.archivedAt = new Date().toISOString();
  await discoverBoardSessions(s.sdk, s.store);
  expect(s.store.read().dispatchReceipts[receipt.sessionId]).toBeUndefined();
  for (const id of ["win-one", "win-two", "win-three"]) s.win.add(id, "running");
  expect((await s.plan()).location.serverId).toBe(local.serverId);
  await expect(s.assign(job)).rejects.toThrow(/다른 작업/);
  expect(s.mac.creates.size).toBe(0);
  expect(s.win.creates.size).toBe(1);
  expect(s.win.sends).toHaveLength(1);
});

test("an online host with an unknown request history blocks an unverified creation", async () => {
  const s = scenario();
  s.win.state.failRef = true;
  await expect(s.assign({ ...s.job, workspaceId: s.mac.workspace.id, expectedHostId: local.serverId })).rejects.toThrow(/Check the host connections/);
  expect(s.mac.creates.size + s.win.creates.size).toBe(0);
  s.win.state.failRef = false;
  expect((await s.assign({ ...s.job, workspaceId: s.mac.workspace.id, expectedHostId: local.serverId })).location.serverId).toBe(local.serverId);
});

test("discovery prunes by project and age before remote lookups and limits concurrent requests", async () => {
  const s = scenario();
  const { sessionId } = await s.assign(s.job);
  const excluded = "00000000-0000-8000-8000-000000000001";
  const expired = "00000000-0000-8000-8000-000000000002";
  s.store.change(scope => {
    const entry = scope.dispatchReceipts[sessionId];
    scope.dispatchReceipts[excluded] = { ...entry, projectId: "unmanaged" };
    scope.dispatchReceipts[expired] = { ...entry, createdAt: "2020-01-01T00:00:00Z" };
    for (let i = 3; i <= 257; i++) {
      const id = `00000000-0000-8000-8000-${String(i).padStart(12, "0")}`;
      scope.dispatchReceipts[id] = { ...entry, delivered: false };
    }
  });
  s.win.state.readIds = [];
  s.win.state.mostReads = 0;
  await discoverBoardSessions(s.sdk, s.store);
  expect(s.win.state.readIds).toHaveLength(256);
  expect(s.win.state.readIds).not.toContain(excluded);
  expect(s.win.state.readIds).not.toContain(expired);
  expect(s.win.state.mostReads).toBeGreaterThan(1);
  expect(s.win.state.mostReads).toBeLessThanOrEqual(4);
  expect(Object.keys(s.store.read().dispatchReceipts)).toHaveLength(256);
  s.store.change(scope => { scope.dispatchReceipts[sessionId].delivered = false; });
  await expect(s.assign({ ...s.job, requestKey: "example-at-receipt-limit" })).rejects.toThrow(/30일.*30 days/);
  expect(s.win.creates.size).toBe(1);
});

test("a full receipt store frees ended sessions first, then the oldest delivered idle session", async () => {
  const s = scenario();
  const [running, oldest, newer, archived, deleted] = await Promise.all([
    s.job,
    { ...s.job, requestKey: "oldest-idle-worker" },
    { ...s.job, requestKey: "newer-idle-worker" },
    { ...s.job, requestKey: "archived-test-worker" },
    { ...s.job, requestKey: "deleted-test-worker" },
  ].map(s.assign)).then(results => results.map(result => result.sessionId));
  s.win.agents.get(running)!.status = "running";
  s.win.agents.get(archived)!.archivedAt = new Date().toISOString();
  s.win.agents.delete(deleted);
  s.store.change(scope => {
    for (const [id, days] of [[running, 10], [oldest, 8], [newer, 6]] as const) {
      scope.dispatchReceipts[id].createdAt = new Date(Date.now() - days * 86_400_000).toISOString();
    }
    for (let i = 0; i < 251; i++) {
      scope.dispatchReceipts[creationUuid("pending-" + i, "agent")] = { ...scope.dispatchReceipts[running], delivered: false };
    }
  });
  const add = async (index: number) => (await s.assign({ ...s.job, requestKey: "new-worker-at-limit-" + index })).sessionId;
  await add(1);
  let receipts = s.store.read().dispatchReceipts;
  expect(receipts[archived]).toBeUndefined();
  expect(receipts[deleted]).toBeUndefined();
  expect(receipts[oldest]).toBeDefined();
  expect(Object.keys(receipts)).toHaveLength(255);
  await add(2);
  const added = await add(3);
  receipts = s.store.read().dispatchReceipts;
  expect(Object.keys(receipts)).toHaveLength(256);
  expect(receipts[oldest]).toBeUndefined();
  expect(s.store.read().dispatchTombstones[oldest]).toMatchObject({ serverId: remote.serverId, requestKey: "oldest-idle-worker" });
  for (const id of [running, newer, added, creationUuid("pending-0", "agent")]) expect(receipts[id]).toBeDefined();
});

test("receipt pressure keeps remote conversation questions, question notes and pending replies on the board", async () => {
  const s = scenario();
  const [question, note, waiting, idle] = await Promise.all([
    s.job,
    { ...s.job, requestKey: "manual-question-note" },
    { ...s.job, requestKey: "pending-board-reply" },
    { ...s.job, requestKey: "idle-with-no-question" },
  ].map(s.assign)).then(results => results.map(result => result.sessionId));
  s.win.timelines.set(question, [{ type: "assistant_message", text: "Which option do you prefer?" }]);
  new NoteStore(join(s.dir, "notes.json")).update({
    sessionId: note, kind: "question", text: "Which branch should we use?", expectedRevision: 0,
  });
  s.store.change(scope => {
    scope.decisionReceipts["pending-reply"] = { sessionId: waiting, version: "fixture", fingerprint: "fixture", status: "pending" };
    for (const [id, days] of [[question, 10], [note, 9], [waiting, 8], [idle, 7]] as const) {
      scope.dispatchReceipts[id].createdAt = new Date(Date.now() - days * 86_400_000).toISOString();
    }
    for (let i = 0; i < 252; i++) {
      scope.dispatchReceipts[creationUuid("pending-" + i, "agent")] = { ...scope.dispatchReceipts[idle], delivered: false };
    }
  });
  await s.assign({ ...s.job, requestKey: "new-worker-with-open-questions" });
  const receipts = s.store.read().dispatchReceipts;
  expect(receipts[idle]).toBeUndefined();
  const rows = await discoverBoardSessions(s.sdk, s.store, new Set([question, note, waiting]));
  for (const id of [question, note, waiting]) {
    expect(receipts[id]).toBeDefined();
    expect(rows.find(row => row.id === id)?.serverId).toBe(remote.serverId);
  }
  const scope = s.store.read();
  const evidence = await new ConversationReader().decorate(s.sdk, rows, scope);
  const notes = new NoteStore(join(s.dir, "notes.json")).visible(new Set([note]));
  for (const row of rows) decorateDecision(row, notes[row.id], scope, evidence.get(row.id));
  expect(rows.find(row => row.id === question)?.decision?.source).toBe("conversation");
  expect(rows.find(row => row.id === note)?.decision?.source).toBe("person-note");
});

test.each([false, true])("a retired receipt pins an unpinned retry across an outage (legacy receipt: %s)", async legacy => {
  const s = scenario();
  s.win.workspace.id = s.mac.workspace.id;
  const job = { ...s.job, workspaceId: s.mac.workspace.id, expectedHostId: undefined };
  const receipt = await s.assign(job);
  expect(receipt.location.serverId).toBe(remote.serverId);
  s.store.change(scope => {
    const saved = scope.dispatchReceipts[receipt.sessionId];
    saved.createdAt = "2020-01-01T00:00:00Z";
    if (legacy) delete saved.requestKey;
  });
  await discoverBoardSessions(s.sdk, s.store);
  const scope = s.store.read();
  expect(scope.dispatchReceipts[receipt.sessionId]).toBeUndefined();
  s.registration.status = "offline";
  expect((await s.plan()).location.serverId).toBe(local.serverId);
  await expect(s.assign(job)).rejects.toThrow(/offline or disabled/);
  expect(s.mac.creates.size).toBe(0);
  expect(scope.dispatchTombstones[receipt.sessionId]).toEqual({
    serverId: remote.serverId, ...(legacy ? {} : { requestKey: job.requestKey }), retiredAt: expect.any(String),
  });
  s.registration.status = "online";
  for (const id of ["win-one", "win-two", "win-three"]) s.win.add(id, "running");
  expect((await s.plan()).location.serverId).toBe(local.serverId);
  const retry = await s.assign(job);
  expect(retry.sessionId).toBe(receipt.sessionId);
  expect(retry.location.serverId).toBe(remote.serverId);
  expect(s.mac.creates.size).toBe(0);
  expect(s.win.creates.size).toBe(1);
  expect(s.win.sends).toHaveLength(1);
});

test("retired placement records expire and retain the newest entries at the limit", () => {
  const s = scenario();
  const expired = creationUuid("expired-placement-key", "agent");
  const oldest = creationUuid("fixture-placement-0", "agent");
  const latest = creationUuid("fixture-placement-" + maxDispatchTombstones, "agent");
  s.store.change(scope => {
    scope.dispatchTombstones[expired] = { serverId: local.serverId, retiredAt: "2020-01-01T00:00:00Z" };
    for (let i = 0; i <= maxDispatchTombstones; i++) {
      const requestKey = "fixture-placement-" + i;
      scope.dispatchTombstones[creationUuid(requestKey, "agent")] = {
        serverId: local.serverId, requestKey, retiredAt: new Date(Date.now() - 60_000 + i).toISOString(),
      };
    }
  });
  s.store.readDispatchScope();
  const retained = s.store.read().dispatchTombstones;
  expect(Object.keys(retained)).toHaveLength(maxDispatchTombstones);
  expect(retained[expired]).toBeUndefined();
  expect(retained[oldest]).toBeUndefined();
  expect(retained[latest]?.serverId).toBe(local.serverId);
});

test("four stalled remote reads time out and let the next session load", async () => {
  const s = scenario();
  const { sessionId } = await s.assign(s.job);
  let resume!: () => void;
  const pause = new Promise<void>(resolve => { resume = resolve; });
  const stalled = Array.from({ length: 4 }, (_, i) => creationUuid("slow-worker-" + i, "agent"));
  s.store.change(scope => {
    const receipt = scope.dispatchReceipts[sessionId];
    scope.dispatchReceipts = Object.fromEntries([...stalled, sessionId].map(id => [id, receipt]));
  });
  for (const id of stalled) s.win.state.pauseReads.set(id, pause);
  const discovery = discoverBoardSessions(s.sdk, s.store, undefined, { timeoutMs: 80 });
  const watchdog = AbortSignal.timeout(1200);
  try {
    const rows = await Promise.race([discovery, new Promise<never>((_, reject) => {
      watchdog.addEventListener("abort", () => reject(new Error("Remote queue did not advance")), { once: true });
    })]);
    expect(rows.some(row => row.id === sessionId)).toBe(true);
    expect(stalled.every(id => !!s.store.read().dispatchReceipts[id])).toBe(true);
  } finally {
    resume();
    await discovery;
  }
});

test("an older assignment call without placement fields still obeys the local host's switch and limit", async () => {
  // Codex on the 0.6.0 release PR: the legacy local path created workers after assignments were turned off or the host
  // was full, because it skipped the placement checks.
  const legacy = (s: ReturnType<typeof scenario>) => {
    const { expectedHostId, platform, ...job } = s.job;
    return s.assign({ ...job, workspaceId: s.mac.workspace.id, requestKey: "legacy-worker-key" });
  };
  const off = scenario();
  off.store.change(scope => { scope.assignmentHosts[local.serverId] = { ...scope.assignmentHosts[local.serverId], enabled: false }; });
  await expect(legacy(off)).rejects.toThrow(/배정이 꺼져/);
  expect(off.mac.creates.size + off.win.creates.size).toBe(0);
  const full = scenario();
  full.store.change(scope => { scope.assignmentHosts[local.serverId] = { ...scope.assignmentHosts[local.serverId], limit: 2 }; });
  await expect(legacy(full)).rejects.toThrow(/상한/);
  expect(full.mac.creates.size + full.win.creates.size).toBe(0);
});

test("a local assignment without placement fields rechecks routing after the session count", async () => {
  const s = scenario();
  s.store.change(scope => { scope.assignmentHosts[local.serverId].limit = 3; });
  const list = s.sdk.agents.list.bind(s.sdk.agents);
  s.sdk.agents.list = async input => {
    const result = await list(input);
    if (input?.filter?.statuses) {
      s.store.change(scope => {
        scope.projectExcludedProviders[projectId] = [expectedRoute.provider];
        scope.routingRevision++;
      });
    }
    return result;
  };
  const { expectedHostId, platform, ...job } = s.job;
  await expect(s.assign({ ...job, workspaceId: s.mac.workspace.id })).rejects.toThrow(/Preview the assignment again/);
  expect(s.store.read().assignmentNotice?.failure).toBe("placement-changed");
  expect(s.mac.creates.size + s.win.creates.size).toBe(0);
});

test("enforced routing blocks a coordinator override on a paired destination before creating a worker", async () => {
  const s = scenario();
  s.store.change(scope => { scope.enforceWorkerRoutes = true; });
  s.win.sdk.providers.listModels = async () => ({ models: [
    { id: expectedRoute.model, label: "Codex", isDefault: true, thinkingOptions: [{ id: "high" }] },
    { id: "alternate-model", label: "Alternate model", isDefault: false, thinkingOptions: [{ id: "low" }] },
  ] });
  await s.plan();
  const alternate = { ...expectedRoute, model: "alternate-model", effort: "low" };
  await expect(s.assign({ ...s.job, expectedRoute: alternate, routeSource: "coordinator" })).rejects.toThrow(/differs from the preview/);
  expect(s.mac.creates.size + s.win.creates.size).toBe(0);
});
