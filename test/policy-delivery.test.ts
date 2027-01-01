import { afterEach, expect, test } from "bun:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardFacts } from "../server/board-facts";
import { BoardWaits } from "../server/board-waits";
import { ClarificationSender } from "../server/clarifications";
import { ConversationReader } from "../server/conversation";
import { DecisionSender } from "../server/decisions";
import { sendCoordinatorRequest } from "../server/digest";
import { discoverSessions } from "../server/discovery";
import { MergeNotifications } from "../server/merge-notifications";
import { NoteStore } from "../server/notes";
import { PreferenceStore } from "../server/preferences";
import { PullChangeRequests } from "../server/pull-change-requests";
import { QuestionNotices } from "../server/question-judgments";
import { decorateDecision } from "../server/session-decisions";
import { WorkerWatch } from "../server/worker-watch";

const directories: string[] = [];
afterEach(() => {
  for (const root of directories.splice(0)) rmSync(root, { recursive: true, force: true });
});

const projectId = "reserved";
const coordinator = "owner";
const sessionId = "worker";
const requestKey = "delivery-test-key";
const target = { projectId, repo: "example/sample", number: 5 };
const at = "2026-01-01T01:00:00.000Z";
const page = <T>(entries: T[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });

function fixture() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "board-policy-delivery-")));
  directories.push(dir);
  const projects = [projectId, "other"].map(id => {
    const projectRootPath = join(dir, id);
    mkdirSync(projectRootPath);
    return { projectId: id, projectRootPath };
  });
  writeFileSync(join(dir, "provider-policy.json"), JSON.stringify({
    version: 1, defaults: { providers: ["shared"] },
    projects: [{ ...projects[0], providers: ["dedicated", "alternate"] }],
  }));
  const restart = () => new PreferenceStore(join(dir, "scope.json"));
  const store = restart();
  store.change(scope => { scope.projects = [projectId]; scope.coordinator = coordinator; });
  const workspace = { ...projects[0], id: "workspace", workspaceDirectory: projects[0].projectRootPath };
  const agents = Object.fromEntries([coordinator, sessionId].map(id => [id, {
    id, workspaceId: workspace.id, cwd: workspace.workspaceDirectory, status: "idle", provider: "dedicated", updatedAt: at,
    pendingPermissions: [] as unknown[], activeTurn: null as { turnId: string } | null,
    labels: id === sessionId ? { "paseo.parent-agent-id": coordinator } : {},
    metadata: id === sessionId ? { "coordinator-board/dispatch-parent": coordinator, "coordinator-board/dispatch-intent": "fixture" } : {},
  }]));
  const worker = agents[sessionId], owner = agents[coordinator];
  const sent: { id: string; sourceAgentId?: string }[] = [];
  const question = { type: "assistant_message", text: "Which color should we use? Please choose one." };
  const digest = { type: "user_message", text: "Digest", messageId: "digest" };
  const entry = (id: string) => ({ agent: { ...agents[id] }, project: { projectKey: projectId } });
  const sdk = {
    projects: { list: async () => ({ projects }) },
    workspaces: {
      list: async () => page([workspace]),
      ref: (id: string) => ({ refresh: async () => id === workspace.id ? workspace : null }),
    },
    agents: {
      list: async () => page(Object.keys(agents).map(entry)),
      ref: (id: string) => ({
        refresh: async () => entry(id),
        timeline: { refetch: async () => ({ epoch: id, entries: [{ item: id === coordinator ? digest : question, seqEnd: 1 }] }) },
        send: async (_text: string, options: { sourceAgentId?: string }) => sent.push({ id, sourceAgentId: options.sourceAgentId }),
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];
  const notes = new NoteStore(join(dir, "notes.json"));
  const reader = new ConversationReader();
  async function row() {
    const row = (await discoverSessions(sdk)).find(r => r.id === sessionId)!;
    await reader.decorate(sdk, [row], store.read());
    decorateDecision(row, undefined, store.read());
    return row;
  }
  return { sdk, store, restart, owner, worker, sent, notes, reader, question, row, workspace, projects };
}

test("closed coordinator requests check the live provider and entire scope before reserving a message", async () => {
  const { sdk, store, owner, sent } = fixture();
  owner.status = "closed";
  let reserved = 0;
  const ask = () => sendCoordinatorRequest(sdk, store, coordinator, requestKey, "Review", {
    reserveMessage: id => { reserved++; return id; },
  });
  owner.provider = "shared";
  await expect(ask()).rejects.toThrow();
  owner.provider = "alternate";
  store.change(scope => scope.projects.push("other"));
  await expect(ask()).rejects.toThrow();
  expect(reserved).toBe(0);
  expect(sent).toHaveLength(0);
  store.change(scope => { scope.projects = [projectId]; });
  await ask();
  expect(reserved).toBe(1);
  expect(sent).toHaveLength(1);
});

test("a rejected judgment notice does not consume its retry window", async () => {
  const { sdk, store, owner, sent } = fixture();
  store.change(scope => {
    scope.raisedQuestions[sessionId] = {
      projectId, title: "Example", projectTitle: "Project", workspaceTitle: "Main",
      questions: [{ key: "item", epoch: "v1", seq: 1, question: "Choose one?", raisedAt: at, later: 1, judge: "spoke-after" }],
    };
  });
  const notices = new QuestionNotices(store);
  owner.provider = "shared";
  expect(await notices.deliver(sdk)).toBe("unavailable");
  expect(store.read().judgmentNotice).toBeUndefined();
  owner.provider = "dedicated";
  expect(await notices.deliver(sdk)).toBe("sent");
  expect(sent).toEqual([{ id: coordinator, sourceAgentId: "plugin:coordinator-board" }]);
});

test("a new project can send through a shared provider only while its live registration is verifiable", async () => {
  const { sdk, store, owner, sent, projects, workspace } = fixture();
  Object.assign(workspace, projects[1], { workspaceDirectory: projects[1].projectRootPath });
  owner.cwd = workspace.workspaceDirectory;
  store.change(scope => { scope.projects = ["other"]; });
  const ask = () => sendCoordinatorRequest(sdk, store, coordinator, requestKey, "Review");
  for (const provider of ["dedicated", "alternate", "unlisted"]) {
    owner.provider = provider;
    await expect(ask()).rejects.toThrow("provider policy");
  }
  owner.provider = "shared";
  const live = projects.pop()!;
  await expect(ask()).rejects.toThrow();
  projects.push(live);
  expect(sent).toHaveLength(0);
  await ask();
  expect(sent).toHaveLength(1);
});

test("an unavailable profile on a closed coordinator cannot receive a queued request", async () => {
  const { sdk, store, owner, sent } = fixture();
  Object.assign(owner, { status: "closed", providerUnavailable: true, persistence: null });
  await expect(sendCoordinatorRequest(sdk, store, coordinator, requestKey, "Review")).rejects.toThrow("provider policy");
  expect(sent).toEqual([]);
});

test.each(["persistence", "runtimeInfo"])("the outer %s provider must agree, even when the adapter is shared", async field => {
  const { sdk, store, owner, sent } = fixture();
  const ask = () => sendCoordinatorRequest(sdk, store, coordinator, requestKey, "Review");
  Object.assign(owner, { [field]: { provider: "alternate", metadata: { provider: "codex" } } });
  await expect(ask()).rejects.toThrow("provider policy");
  expect(sent).toEqual([]);
  Object.assign(owner, { [field]: { provider: owner.provider, metadata: { provider: "codex" } } });
  await ask();
  expect(sent).toHaveLength(1);
});

test("an out-of-scope coordinator cwd at either recipient read prevents delivery", async () => {
  for (const late of [false, true]) {
    const { sdk, store, owner, sent, projects, workspace } = fixture();
    const wrong = () => { owner.cwd = projects[1].projectRootPath; };
    if (!late) wrong();
    else Object.assign(sdk.workspaces, { ref: () => ({ refresh: async () => { wrong(); return workspace; } }) });
    await expect(sendCoordinatorRequest(sdk, store, coordinator, requestKey, "Review")).rejects.toThrow();
    expect(sent).toHaveLength(0);
  }
});

test("scope changes during recipient verification stop a coordinator send", async () => {
  const { sdk, store, sent, workspace } = fixture();
  Object.assign(sdk.workspaces, { ref: () => ({ refresh: async () => {
    store.change(scope => { scope.excludedProviders.push("dedicated"); });
    return workspace;
  } }) });
  await expect(sendCoordinatorRequest(sdk, store, coordinator, requestKey, "Review")).rejects.toThrow();
  expect(sent).toHaveLength(0);
});

test("a queued PR request stops when a restarted board finds the worker on a forbidden provider", async () => {
  const { sdk, store, restart, worker, sent } = fixture();
  const headSha = "a".repeat(40);
  const pull = { ...target, headSha, title: "Fixture", projectIds: [projectId], lane: "review", reason: "ready",
    judgment: { ownerSessionId: sessionId } };
  const view = async () => ({ coordinator, projects: [{ id: projectId }], pullRequests: { items: [pull] },
    sessions: [{ id: sessionId, projectId, status: worker.status }] }) as never;
  const input = { ...target, headSha, recipientId: sessionId, requestKey, text: "Keep the old test" };
  const requests = new PullChangeRequests(store, view);
  worker.provider = "shared";
  expect((await requests.send(sdk, input)).status).toBe("changed");
  expect(store.read().pullChangeRequests).toEqual({});
  worker.provider = "alternate";
  worker.status = "running";
  worker.activeTurn = { turnId: "turn" };
  expect((await requests.send(sdk, input)).status).toBe("queued");
  worker.status = "idle";
  worker.activeTurn = null;
  worker.provider = "shared";
  await new PullChangeRequests(restart(), view).resume(sdk);
  expect(Object.values(store.read().pullChangeRequests)[0]).toMatchObject({ status: "queued", queue: { stopped: true } });
  expect(sent).toHaveLength(0);
});

test("a merge notification cannot use a previously eligible owner after a workspace rebind", async () => {
  const { sdk, store, workspace, worker, sent } = fixture();
  const notices = new MergeNotifications(store, () => sessionId, async () => () => true);
  const entry = { projectId, title: "Fixture", at, pullMerge: { repo: target.repo, number: target.number,
    status: "merged" as const, mergeSha: "a".repeat(40) } };
  worker.status = "running";
  expect((await notices.confirmed(sdk, entry, notices.owner(target))).status).toBe("queued");
  worker.status = "idle";
  workspace.projectId = "other";
  await notices.resume(sdk);
  expect(Object.values(store.read().pullMergeHistory)[0].pullMerge.notification?.status).toBe("unavailable");
  expect(sent).toHaveLength(0);
});

test("a queued card reply rechecks the worker when the session becomes idle", async () => {
  const { sdk, store, restart, row, worker, notes, reader, sent } = fixture();
  const version = (await row()).decision!.version;
  worker.status = "running";
  worker.activeTurn = { turnId: "turn" };
  const sender = new DecisionSender(store, notes, reader);
  const input = { projectId, sessionId, version, requestKey, recipientId: sessionId, action: "reply" as const, text: "Blue" };
  const queued = await sender.send(sdk, input);
  expect(queued.queued).toBe(true);
  worker.status = "idle";
  worker.activeTurn = null;
  worker.provider = "shared";
  await new DecisionSender(restart(), notes, new ConversationReader()).resume(sdk);
  expect(store.read().queuedDecisions[queued.messageId]?.stopped).toBe(true);
  expect(store.read().decisionReceipts).toEqual({});
  expect(sent).toHaveLength(0);
});

test("a clarification validates the live provider after the card read and before its pending receipt", async () => {
  const { sdk, store, row, worker, sent } = fixture();
  const session = await row();
  const card = { kind: "session" as const, sessionId, projectId, version: session.decision!.version };
  const input = { card, recipientId: sessionId, requestKey, question: "Which palette?" };
  let provider = "shared";
  const sender = new ClarificationSender(store, async () => {
    worker.provider = provider;
    return { sessions: [session], notes: {}, coordinator };
  });
  await expect(sender.send(sdk, input)).rejects.toThrow("provider policy");
  expect(store.read().clarifications).toEqual({});
  provider = "alternate";
  await sender.send(sdk, input);
  expect(sent).toEqual([{ id: sessionId, sourceAgentId: undefined }]);
});

test("a sourced fact reply requires both the current coordinator and its worker to be eligible", async () => {
  const { sdk, store, row, question, owner, worker, sent, notes, reader } = fixture();
  question.text = "Is this session included in a managed project?";
  const evidenceId = (await row()).evidenceId!;
  const facts = new BoardFacts(store, notes, reader);
  const cycleId = (await facts.prepareCycle(sdk, coordinator, requestKey))!;
  facts.bindMessage(coordinator, cycleId, "digest");
  const reply = () => facts.tool.execute({ cycleId, evidenceId, sessionId }, { paseo: sdk, agent: owner } as never);
  for (const recipient of [owner, worker]) {
    recipient.provider = "shared";
    await expect(reply()).rejects.toThrow("provider policy");
    expect(sent).toHaveLength(0);
    recipient.provider = "alternate";
  }
  await reply();
  expect(sent).toEqual([{ id: sessionId, sourceAgentId: coordinator }]);
});

test("a completion wait stays undelivered until the same coordinator is eligible again", async () => {
  const { sdk, store, owner, worker, sent } = fixture();
  worker.status = "running";
  worker.activeTurn = { turnId: "turn" };
  const waits = new BoardWaits(store, {} as never);
  try {
    await waits.execute({
      operation: "arm", projectId, requestKey, deadline: new Date(Date.now() + 600_000).toISOString(),
      target: { kind: "worker", workerId: sessionId },
    }, { paseo: sdk, agent: owner });
    worker.status = "idle";
    worker.activeTurn = null;
    owner.provider = "shared";
    await waits.resume(sdk);
    expect(sent).toHaveLength(0);
    owner.provider = "alternate";
    await waits.resume(sdk);
    expect(sent).toEqual([{ id: coordinator, sourceAgentId: "plugin:coordinator-board" }]);
  } finally { waits.stop(); }
});

test("a saved host pairing cannot restart a remote capacity retry under a local policy", async () => {
  const { sdk, store, owner, sent } = fixture();
  const serverId = "remote";
  store.change(scope => {
    scope.assignmentHosts[serverId] = { enabled: true, platform: "linux", limit: null, pairs: { [projectId]: "peer" } };
  });
  const host = { serverId, label: "Remote", enabled: true, status: "online", metadata: { platform: "linux" } };
  Object.assign(sdk, { hosts: {
    list: async () => ({ self: { serverId: "local", label: "Local" }, hosts: [host] }),
    client: async () => ({ dispose: async () => {} }),
  } });
  const watch = new WorkerWatch(store, Date.now, async (_sdk, _store, _request, notify) => {
    const result = await notify({ coordinatorId: coordinator, messageId: "recovery", body: "Ready" });
    return { checked: 1, notified: Number(result === "sent") };
  });
  for (const provider of ["shared", "dedicated"]) {
    owner.provider = provider;
    expect(await watch.tick(sdk, { projectId, serverId })).toEqual({ state: "inactive", checked: 0, notified: 0 });
    expect(sent).toHaveLength(0);
  }
});
