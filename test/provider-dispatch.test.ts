import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchInput } from "../shared/dispatch";
import { creationUuid, dispatchWorker } from "../server/dispatch";
import { PreferenceStore } from "../server/preferences";
import { WorkerAssignment } from "../server/worker-assignment";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const choice = (provider: string) => ({ provider, model: "fixture/model", effort: null });
type Create = { agentId: string; config: { provider: string; modeId: string }; metadata: Record<string, unknown>; prompt?: string };
type Agent = { id: string; workspaceId: string; cwd: string; provider: string; currentModeId: string; metadata: Record<string, unknown> };
type Send = { messageId: string; sourceAgentId: string };

function fixture(projectId = "reserved") {
  // Windows temp paths can use short names. Pin the native spelling used by the host.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "board-policy-")));
  roots.push(root);
  for (const name of ["reserved", "new"]) mkdirSync(join(root, name));
  const projects = ["reserved", "new"].map(projectId => ({
    projectId, projectRootPath: join(root, projectId), projectDisplayName: "Same name",
  }));
  const project = projects.find(p => p.projectId === projectId)!;
  const workspace = { ...project, id: "space", name: "Main", workspaceDirectory: project.projectRootPath };
  const policy = (providers = ["codex", "alternate"]) => writeFileSync(join(root, "provider-policy.json"), JSON.stringify({
    version: 1, defaults: { providers: ["shared"] },
    projects: [{ projectId: "reserved", projectRootPath: join(root, "reserved"), providers }],
  }));
  policy();
  const coordinator = { id: "owner", workspaceId: workspace.id, cwd: workspace.workspaceDirectory,
    provider: projectId === "reserved" ? "codex" : "shared" };
  const job: DispatchInput = {
    projectId, workspaceId: workspace.id, grade: "C", title: "Synthetic task", prompt: "Review fixture",
    requestKey: "fixture-assignment", expectedRoute: choice(coordinator.provider),
  };
  const path = join(root, "scope.json");
  const store = new PreferenceStore(path);
  store.change(scope => {
    scope.requireProviderPolicy = true;
    scope.projects = [projectId];
    scope.coordinator = coordinator.id;
    scope.routing = { C: [job.expectedRoute] };
    scope.workerModeOverrides = { shared: "auto-review" };
    scope.usageRouting = false;
  });

  const requests: Create[] = [];
  const messages: (Send & { text: string })[] = [];
  const state = {
    providers: ["codex", "alternate", "shared"], worker: undefined as Agent | undefined,
    capacityRead() {}, timelineRead() {}, remote: false,
  };
  const remote = { serverId: "peer", label: "Peer", enabled: true, status: "online", metadata: {} };
  const alias = (name: string) => ({ extends: "codex", env: { CODEX_HOME: join(root, name) } });
  const page = (entries: unknown[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });
  const sdk = {
    hosts: {
      list: async () => ({ self: { serverId: "local", label: "Local" }, hosts: state.remote ? [remote] : [] }),
      client: async (): Promise<unknown> => sdk,
    },
    dispose() {},
    projects: { list: async () => ({ projects }) },
    config: { get: async () => ({ config: { providers: { alternate: alias("alternate"), omitted: alias("omitted") } } }) },
    providers: {
      listAvailable: async () => ({ providers: state.providers.map(provider => ({ provider, available: true })) }),
      listModels: async () => ({ models: [{ id: job.expectedRoute.model, label: "Fixture", isDefault: true }] }),
      listModes: async () => ({ modes: ["auto-review", "full-access"].map(id => ({ id, label: id })) }),
    },
    workspaces: {
      list: async () => page([workspace]),
      ref: (id: string) => ({ refresh: async () => id === workspace.id ? workspace : null, agents: {
        create: async (input: Create) => {
          requests.push(input);
          const { agentId, config, metadata } = input;
          state.worker ??= { id: agentId, workspaceId: id, cwd: workspace.workspaceDirectory, provider: config.provider.split("/")[0],
            currentModeId: config.modeId, metadata: { ...metadata } };
          return state.worker;
        },
      } }),
    },
    agents: {
      list: async () => { state.capacityRead(); return page([]); },
      ref: (id: string) => ({
        address: { serverId: "local" },
        refresh: async () => {
          const agent = id === coordinator.id ? coordinator : state.worker;
          return agent?.id === id ? { agent: { ...agent, status: "idle", pendingPermissions: [] } } : null;
        },
        send: async (text: string, options: Send) => { messages.push({ ...options, text }); },
        timeline: { refetch: async () => {
          state.timelineRead();
          return page(messages.map(m => ({ item: { type: "tool_call", callId: "paseo-agent-message:" + m.messageId,
            agentMessage: { event: "message", sender: { id: m.sourceAgentId }, text: m.text } } })));
        } },
      }),
    },
  };
  // Each call starts with a new store and queue, like a plugin restart.
  function assign(input = job) {
    const current = new PreferenceStore(path);
    return new WorkerAssignment(current, () => {}).assign(sdk as never, input, coordinator.id, () => current.read());
  }
  const dispatch = (placement: Parameters<typeof dispatchWorker>[3]) =>
    dispatchWorker(sdk as never, job, () => store.read(), placement);
  return { assign, dispatch, store, policy, job, state, projects, workspace, coordinator, requests, messages };
}

test("an unavailable permitted account can switch to the other one and retry without a second prompt", async () => {
  const f = fixture();
  f.state.providers = ["alternate", "shared"];
  const result = await f.assign();
  expect(result.route).toEqual(choice("alternate"));
  f.state.providers.push("codex");
  expect((await f.assign()).route).toEqual(result.route);
  expect(f.requests[0].config.provider).toBe("alternate/fixture/model");
  expect(f.requests.every(request => request.prompt === undefined)).toBe(true);
  expect(f.messages).toEqual([expect.objectContaining({ sourceAgentId: "owner", text: f.job.prompt })]);
  const before = f.requests.length;
  f.policy(["codex"]);
  await expect(f.assign()).rejects.toThrow(/provider policy/i);
  expect(f.requests).toHaveLength(before);
  expect(f.messages).toHaveLength(1);
});

test("a newly registered project with a matching name keeps only its allowed route on the pinned local host", async () => {
  const f = fixture("new");
  f.store.change(scope => { scope.routing.C = [choice("codex"), choice("alternate"), choice("shared")]; });
  const result = await f.assign({ ...f.job, expectedHostId: "local", platform: "any" });
  expect(result).toMatchObject({ route: choice("shared"), location: { serverId: "local" } });
  expect(f.requests[0].prompt).toBeUndefined();
  expect(f.messages).toHaveLength(1);
});

test("neither explicit overrides nor a saved grade can authorize a forbidden provider or absent alias", async () => {
  for (const [id, denied] of [["new", "codex"], ["new", "alternate"], ["reserved", "shared"], ["reserved", "omitted"]]) {
    const f = fixture(id);
    const expectedRoute = choice(denied);
    for (const enforce of [false, true]) {
      f.store.change(scope => { scope.enforceWorkerRoutes = enforce; scope.routing.C = [expectedRoute]; });
      await expect(f.assign({ ...f.job, expectedRoute, routeSource: "coordinator" })).rejects.toThrow(/provider policy/i);
      await expect(f.assign({ ...f.job, expectedRoute })).rejects.toThrow(/provider policy/i);
    }
    expect(f.requests).toHaveLength(0);
    expect(f.messages).toHaveLength(0);
  }
});

test("a legacy inline prompt or inconsistent provider is refused before replay", async () => {
  for (const change of ["inline", "metadata", "provider", "missing", "sibling"]) {
    const f = fixture();
    await f.assign();
    const worker = f.state.worker!;
    if (change === "inline") delete worker.metadata["coordinator-board/dispatch-deferred-prompt"];
    else if (change === "metadata") worker.metadata["coordinator-board/dispatch-route-provider"] = "shared";
    else worker.provider = change === "missing" ? "" : change === "sibling" ? "alternate" : "shared";
    await expect(f.assign()).rejects.toThrow(/provider policy/i);
    expect(f.requests).toHaveLength(1);
    expect(f.messages).toHaveLength(1);
  }
});

test("a workspace, registry or coordinator mismatch blocks local assignments without placement fields", async () => {
  for (const change of ["workspace", "registry", "coordinator", "mixed"]) {
    const f = fixture();
    if (change === "workspace") f.workspace.projectRootPath = f.projects[1].projectRootPath;
    if (change === "registry") f.projects.shift();
    if (change === "coordinator") f.coordinator.provider = "shared";
    if (change === "mixed") f.store.change(scope => scope.projects.push("new"));
    await expect(f.assign()).rejects.toThrow(/provider policy|registered project|allowed coordinator/i);
    expect(f.requests).toHaveLength(0);
    expect(f.messages).toHaveLength(0);
  }
});

test.each(["duplicate", "different", "unregistered"])("reject a worker with a root that is %s", async change => {
  const f = fixture();
  if (change === "duplicate") f.projects.push({ ...f.projects[0], projectId: "second" });
  else {
    if (change === "unregistered") f.projects.pop();
    f.coordinator.cwd = f.workspace.workspaceDirectory = join(f.projects[0].projectRootPath, "..", "new");
  }
  await expect(f.assign()).rejects.toThrow();
  expect(f.requests).toEqual([]);
  expect(f.messages).toEqual([]);
});

test.each(["provider", "receipt", "deferred"])("a change to the worker %s blocks delivery and replay", async field => {
  const f = fixture();
  f.state.timelineRead = () => {
    const worker = f.state.worker!;
    if (field === "provider") Object.assign(worker, { providerUnavailable: true });
    if (field === "receipt") worker.metadata["coordinator-board/dispatch-route-provider"] = "alternate";
    if (field === "deferred") delete worker.metadata["coordinator-board/dispatch-deferred-prompt"];
  };
  await expect(f.assign()).rejects.toThrow();
  expect(f.messages).toEqual([]);
  await expect(f.assign()).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
  expect(f.messages).toEqual([]);
});

test("a different worker cwd blocks delivery and subsequent same-key replay", async () => {
  const f = fixture();
  f.state.timelineRead = () => { f.state.worker!.cwd = f.projects[1].projectRootPath; };
  await expect(f.assign()).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
  expect(f.messages).toEqual([]);
  await expect(f.assign()).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
  expect(f.messages).toEqual([]);
});

test("revoking only the worker provider during the local capacity check prevents creation", async () => {
  const f = fixture();
  f.coordinator.provider = "alternate";
  f.store.change(scope => { scope.assignmentHosts.local = { enabled: true, limit: 1, platform: null, pairs: {} }; });
  let checked = false;
  f.state.capacityRead = () => { checked = true; f.policy(["alternate"]); };
  await expect(f.assign()).rejects.toThrow(/provider policy/i);
  expect(checked).toBe(true);
  expect(f.requests).toHaveLength(0);
});

test("a replay must recheck the provider after the placement callback", async () => {
  const f = fixture();
  f.coordinator.provider = "alternate";
  await f.assign();
  let checked = false;
  await expect(f.dispatch({
    projectId: f.job.projectId, beforeCreate: async () => { checked = true; f.policy(["alternate"]); },
  })).rejects.toThrow(/provider policy/i);
  expect(checked).toBe(true);
  expect(f.requests).toHaveLength(1);
  expect(f.messages).toHaveLength(1);
});

test("replay stops before create if the recorded parent changes during placement", async () => {
  const f = fixture();
  await f.assign();
  await expect(f.dispatch({
    projectId: f.job.projectId,
    beforeCreate: async () => { f.state.worker!.metadata["coordinator-board/dispatch-parent"] = "changed"; },
  })).rejects.toThrow("provider policy");
  expect(f.requests).toHaveLength(1);
  expect(f.messages).toHaveLength(1);
});

test("direct dispatch cannot change the local project or give a remote placement the same ID", async () => {
  for (const remote of [false, true]) {
    const f = fixture();
    if (!remote) f.workspace.projectId = "new";
    await expect(f.dispatch({
      projectId: f.workspace.projectId, beforeCreate: async () => {}, ...(remote && { parentServerId: "peer" }),
    })).rejects.toThrow(/local assignment/i);
    expect(f.requests).toHaveLength(0);
  }
});

test("a delivered receipt still requires its recorded account after an outage or a later provider change", async () => {
  for (const reason of ["outage", "drift"]) {
    const f = fixture();
    await f.assign();
    if (reason === "outage") f.state.providers = ["alternate", "shared"];
    else f.state.timelineRead = () => { f.state.worker!.provider = "shared"; };
    await expect(f.assign()).rejects.toThrow("provider policy");
    if (reason === "outage") expect(f.requests).toHaveLength(1);
    expect(f.messages).toHaveLength(1);
  }
});

test("a changed provider, coordinator, workspace or policy after creation withholds the deferred first prompt", async () => {
  for (const change of ["provider", "coordinator", "workspace", "policy"]) {
    const f = fixture();
    f.coordinator.provider = "alternate";
    f.state.timelineRead = () => {
      if (change === "provider") f.state.worker!.provider = "shared";
      if (change === "coordinator") f.coordinator.provider = "shared";
      if (change === "workspace") f.state.worker!.workspaceId = "different";
      if (change === "policy") f.policy(["alternate"]);
    };
    await expect(f.assign()).rejects.toThrow(/provider policy/i);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].prompt).toBeUndefined();
    expect(f.messages).toHaveLength(0);
  }
});

test("an interrupted full-access override resumes only while its original provider remains permitted", async () => {
  for (const revoked of [false, true]) {
    const f = fixture();
    const job = { ...f.job, routeSource: "coordinator" as const, expectedRoute: choice("alternate") };
    f.store.change(scope => { scope.requireFullWorkerAccess = true; });
    f.state.timelineRead = () => { throw new Error("Interrupted"); };
    await expect(f.assign(job)).rejects.toThrow(/confirm delivery/i);
    expect(f.requests[0].config.modeId).toBe("full-access");
    expect(f.requests[0].prompt).toBeUndefined();
    expect(f.messages).toHaveLength(0);
    f.state.timelineRead = () => {};
    if (revoked) {
      f.policy(["codex"]);
      await expect(f.assign(job)).rejects.toThrow(/provider policy/i);
      expect(f.requests).toHaveLength(1);
      expect(f.messages).toHaveLength(0);
    } else {
      expect((await f.assign(job)).route).toEqual(job.expectedRoute);
      expect(f.messages).toHaveLength(1);
    }
  }
});

test("manual pairs, saved receipts and tombstones cannot authorize a remote or mismatched project", async () => {
  for (const previous of ["none", "undelivered", "delivered", "retired", "relinked"]) {
    const f = fixture();
    f.state.remote = true;
    const job = previous === "none" ? { ...f.job, expectedHostId: "peer" } : f.job;
    f.store.change(scope => {
      scope.assignmentHosts.peer = { enabled: true, platform: null, limit: null, pairs: { reserved: "reserved" } };
      const id = creationUuid(job.requestKey, "agent");
      if (previous === "retired") scope.dispatchTombstones[id] = {
        serverId: "peer", requestKey: job.requestKey, retiredAt: new Date().toISOString(),
      };
      else if (previous !== "none") scope.dispatchReceipts[id] = {
        delivered: previous === "delivered",
        projectId: job.projectId, sourceProjectId: previous === "relinked" ? "new" : job.projectId,
        workspaceId: job.workspaceId, remote: previous !== "relinked",
        fingerprint: createHash("sha256").update(JSON.stringify({ ...job, platform: "any" })).digest("hex"),
        location: { serverId: previous === "relinked" ? "local" : "peer", label: "Fixture", reason: "explicit-host", running: 0 },
      };
    });
    await expect(f.assign(job)).rejects.toThrow(/local assignment/i);
    expect(f.requests).toHaveLength(0);
    expect(f.messages).toHaveLength(0);
  }
});
