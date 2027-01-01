import { afterEach, expect, test } from "bun:test";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoordinatorLifecycle } from "../server/lifecycle";
import { createOperations } from "../server/operations";
import { PreferenceStore } from "../server/preferences";
import { resolveRoute } from "../shared/dispatch";
import { operationState, setupCoordinator } from "../shared/operations";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const route = (provider: string) => ({ provider, model: "fixture/model", effort: null });
const start = (provider: string, expectedCoordinator: string | null = null, replace = false) => ({
  expectedCoordinator, replace, config: { provider: provider + "/fixture/model", modeId: "auto" },
});
type Create = { agentId: string; metadata: Record<string, unknown>; config: { provider: string; modeId: string }; prompt?: string };
type Callback = (input: unknown, context: { paseo: PluginHandlerContext["paseo"] }) => Promise<unknown>;

function fixture(selected = ["reserved"]) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "provider-coordinator-")));
  roots.push(root);
  const projects = ["reserved", "other", "new"].map(projectId => {
    const projectRootPath = join(root, projectId);
    mkdirSync(projectRootPath);
    return { projectId, projectRootPath, projectDisplayName: "Same display name" };
  });
  const policy = (providers = ["codex", "alternate"]) => writeFileSync(join(root, "provider-policy.json"), JSON.stringify({
    version: 1, defaults: { providers: ["shared"] },
    projects: [{ projectId: "reserved", projectRootPath: join(root, "reserved"), providers }],
  }));
  policy();
  const scopePath = join(root, "scope.json"), operationsRoot = join(root, "plugin-workspaces");
  const store = new PreferenceStore(scopePath, operationsRoot);
  store.change(s => {
    s.projects = selected;
    s.usageRouting = false;
    s.autoPinCoordinatorWorkspace = false;
    s.routing.M = ["shared", "codex", "alternate", "future"].map(route);
  });
  const created: Create[] = [], probes: string[] = [];
  const agents = new Map<string, { id: string; workspaceId: string; cwd: string; provider: string; currentModeId: string;
    metadata: Record<string, unknown> }>();
  const state = {
    available: ["codex", "alternate", "shared", "future"],
    onOpen() {}, onCount() {}, afterCreate(_id: string) {}, onProbe() {},
  };
  const operating = { id: "operations", projectId: "operations-project", workspaceDirectory: "",
    projectRootPath: "", projectDisplayName: "Operations" };
  const workspace = {
    id: "operations", current: () => ({ title: "Operations" }),
    agents: { create: async (request: Create) => {
      created.push(request);
      const { agentId, config, metadata } = request;
      agents.set(agentId, { id: agentId, workspaceId: "operations", provider: config.provider.split("/")[0],
        currentModeId: config.modeId, cwd: operating.workspaceDirectory, metadata });
      state.afterCreate(agentId);
    } },
  };
  const sdk = {
    projects: { list: async () => ({ projects }) },
    config: { get: async () => ({ config: { providers: {
      alternate: { extends: "codex", env: { CODEX_HOME: join(root, "profile-a") } },
      future: { extends: "codex", env: { CODEX_HOME: join(root, "profile-b") } },
      shared: { extends: "claude" },
    } } }) },
    providers: {
      listAvailable: async () => ({ providers: state.available.map(provider => ({ provider, available: true })) }),
      listModels: async (provider: string) => {
        probes.push(provider);
        state.onProbe();
        return { models: [{ id: "fixture/model", label: "Fixture", isDefault: true }] };
      },
      listModes: async () => ({ modes: [{ id: "auto", label: "Automatic" }] }),
    },
    workspaces: {
      open: async (directory: string) => {
        operating.workspaceDirectory = operating.projectRootPath = directory;
        if (!projects.includes(operating)) projects.push(operating);
        state.onOpen();
        return workspace;
      },
      ref: (id: string) => ({ refresh: async () => id === operating.id ? operating : projects.find(p => p.projectId === id)
        ? { ...projects.find(p => p.projectId === id), id, workspaceDirectory: join(root, id) } : null }),
    },
    agents: { ref: (id: string) => ({ refresh: async () => {
      const agent = agents.get(id);
      return agent ? { agent: { ...agent, status: "idle", pendingPermissions: [],
        capabilities: { supportsToolInvocations: true, supportsMcpServers: true } } } : null;
    } }) },
  } as unknown as PluginHandlerContext["paseo"];
  const count = async () => { state.onCount(); return { decisions: 1, ledger: 0 }; };
  const restart = () => new CoordinatorLifecycle(new PreferenceStore(scopePath, operationsRoot), operationsRoot, count);
  const lifecycle = restart();
  const handlers = new Map<string, Callback>();
  const operations = createOperations(store, operationsRoot, undefined, undefined, count);
  operations.register({ handle: (rpc: { name: string }, handle: Callback) => handlers.set(rpc.name, handle) } as unknown as PluginServerContext);
  const preview = async () => operationState.output.parse(
    await handlers.get(operationState.name)!(operationState.input.parse({ view: "setup" }), { paseo: sdk }));
  const setup = async (provider: string, selection?: "once" | "default") => setupCoordinator.output.parse(
    await handlers.get(setupCoordinator.name)!(setupCoordinator.input.parse({
      expectedCoordinator: null, replace: false, expectedRoute: route(provider), expectedModeId: "auto", selection,
    }), { paseo: sdk }));
  return { projects, sdk, store, policy, lifecycle, restart, setup, preview, created, probes, agents, state, operating };
}

test("M preview and setup retain only the two bound providers and can use the alternate", async () => {
  const f = fixture();
  const first = await f.preview();
  expect(first.providerPolicyActive).toBe(true);
  expect(first.routing.M).toEqual(["codex", "alternate"].map(route));
  expect(first.catalog.map(m => m.provider)).toEqual(["codex", "alternate"]);
  expect(first.catalog.every(m => !m.codexAccountIds?.includes("future"))).toBe(true);
  expect(resolveRoute("M", first.routing, first.catalog)).toEqual(route("codex"));
  f.state.available = ["alternate", "future", "shared"];
  const second = await f.preview();
  expect(resolveRoute("M", second.routing, second.catalog)).toEqual(route("alternate"));
  const result = await f.setup("alternate");
  expect(f.store.read().coordinator).toBe(result.sessionId);
  expect(f.created.map(item => item.config.provider)).toEqual(["alternate/fixture/model"]);
  expect(new Set(f.probes)).toEqual(new Set(["codex", "alternate"]));
});

test("two unbound projects use shared routing even with a protected provider first in saved M", async () => {
  const f = fixture(["other", "new"]);
  f.store.change(s => { s.routing.M = ["codex", "future", "shared"].map(route); });
  const preview = await f.preview();
  expect(preview.routing.M).toEqual([route("shared")]);
  expect(resolveRoute("M", preview.routing, preview.catalog)).toEqual(route("shared"));
  expect((await f.setup("shared")).reused).toBe(false);
  expect(f.created[0].config.provider).toBe("shared/fixture/model");
  expect(new Set(f.probes)).toEqual(new Set(["shared"]));
});

test("an exhausted M route cannot substitute a newly discovered account alias or shared provider", async () => {
  const f = fixture();
  f.state.available = ["future", "shared"];
  const preview = await f.preview();
  expect(resolveRoute("M", preview.routing, preview.catalog)).toBeNull();
  expect(preview.coordinatorMode).toBeNull();
  await expect(f.setup("codex")).rejects.toThrow();
  await expect(f.setup("alternate", "once")).rejects.toThrow();
  expect(f.probes).toEqual([]);
  expect(f.created).toEqual([]);
});

test.each(["once", "default"] as const)("manual %s picks cannot cross either boundary or persist a forbidden route", async (selection: "once" | "default") => {
  for (const [project, providers] of [["reserved", ["shared", "future"]], ["new", ["codex", "alternate", "future"]]] as const) {
    const f = fixture([project]);
    const before = f.store.read().routing;
    for (const provider of providers) await expect(f.setup(provider, selection)).rejects.toThrow("provider policy");
    expect(f.store.read().routing).toEqual(before);
    expect(f.created).toEqual([]);
    expect(f.probes).toEqual([]);
    const allowed = project === "new" ? "shared" : "alternate";
    const result = await f.setup(allowed, selection);
    if (selection === "default") {
      expect(result.defaultSaved).toBe(true);
      expect(f.store.read().routing.M?.[0]).toEqual(route(allowed));
    } else expect(f.store.read().routing).toEqual(before);
  }
});

test("an incompatible board cannot preview or start a coordinator for just one of its projects", async () => {
  const f = fixture(["reserved", "new"]);
  await expect(f.preview()).rejects.toThrow("share an allowed coordinator");
  for (const provider of ["shared", "codex", "alternate"]) {
    await expect(f.setup(provider, "once")).rejects.toThrow();
    await expect(f.lifecycle.ensure(f.sdk, start(provider))).rejects.toThrow();
  }
  expect(f.store.read().pendingCoordinator).toBeUndefined();
  expect(f.created).toEqual([]);
});

test("missing registrations, stale IDs and reassigned roots never inherit M access", async () => {
  for (const change of ["removed", "renamed", "moved", "duplicate"]) {
    const f = fixture(change === "renamed" ? ["replacement"] : ["reserved"]);
    if (change === "removed") f.projects.shift();
    if (change === "renamed") f.projects[0].projectId = "replacement";
    if (change === "moved") f.projects[0].projectRootPath = f.projects[1].projectRootPath;
    if (change === "duplicate") f.projects.push({ ...f.projects[0] });
    await expect(f.preview()).rejects.toThrow("registered project");
    await expect(f.setup("codex", "once")).rejects.toThrow("registered project");
    await expect(f.setup("shared", "default")).rejects.toThrow("registered project");
    expect(f.created).toEqual([]);
  }
});

test("setup rechecks policy after catalog and operating workspace awaits", async () => {
  for (const stage of ["catalog", "workspace"]) {
    const f = fixture();
    const revoke = () => f.policy(["alternate"]);
    if (stage === "catalog") f.state.onProbe = revoke;
    else f.state.onOpen = revoke;
    await expect(f.setup("codex", "default")).rejects.toThrow("policy");
    expect(f.store.read().coordinator).toBeNull();
    expect(f.store.read().routing.M?.[0]).toEqual(route("shared"));
    expect(f.created).toEqual([]);
  }
});

test("reusing a current or previously prepared coordinator verifies its live identity and provider", async () => {
  for (const prepared of [false, true]) {
    const f = fixture();
    const { sessionId } = await f.lifecycle.ensure(f.sdk, start("codex"));
    if (prepared) f.store.change(s => { s.coordinator = null; });
    const retry = () => f.restart().ensure(f.sdk, start("codex", prepared ? null : sessionId));
    const agent = f.agents.get(sessionId)!;
    agent.provider = "shared";
    await expect(retry()).rejects.toThrow("provider policy");
    agent.provider = "alternate";
    await expect(retry()).rejects.toThrow("provider policy");
    agent.provider = "codex";
    agent.id = "unrelated";
    await expect(retry()).rejects.toThrow("provider policy");
    agent.id = sessionId;
    expect(await retry()).toMatchObject({ sessionId, reused: true });
    expect(f.created).toHaveLength(1);
  }
});

test("a manually selected coordinator must live in the verified scope, even with a matching provider", async () => {
  const f = fixture();
  f.store.change(s => { s.coordinator = "selected"; });
  const agent = { id: "selected", workspaceId: "other", cwd: f.projects[0].projectRootPath,
    provider: "codex", currentModeId: "auto", metadata: {} };
  f.agents.set(agent.id, agent);
  const ensure = () => f.lifecycle.ensure(f.sdk, start("codex", agent.id));
  await expect(ensure()).rejects.toThrow("provider policy");
  agent.workspaceId = "reserved";
  expect(await ensure()).toMatchObject({ sessionId: agent.id, reused: true });
  expect(f.created).toEqual([]);
});

test("handover rechecks the registry, policy and previous provider after counting open cards", async () => {
  for (const change of ["registry", "policy", "previous provider"]) {
    const f = fixture();
    const first = await f.lifecycle.ensure(f.sdk, start("codex"));
    let counts = 0;
    f.state.onCount = () => {
      counts++;
      if (change === "registry") f.projects.shift();
      if (change === "policy") f.policy(["codex"]);
      if (change === "previous provider") f.agents.get(first.sessionId)!.provider = "shared";
    };
    await expect(f.lifecycle.ensure(f.sdk, start("alternate", first.sessionId, true))).rejects.toThrow();
    expect(counts).toBe(1);
    expect(f.created).toHaveLength(1);
    expect(f.store.read().coordinator).toBe(first.sessionId);
  }
});

test("a newly incompatible predecessor requires a clean replacement with no handover prompt", async () => {
  const f = fixture();
  const first = await f.lifecycle.ensure(f.sdk, start("codex"));
  f.store.change(s => { s.projects = ["other"]; });
  const replacement = start("shared", first.sessionId, true);
  await expect(f.lifecycle.ensure(f.sdk, replacement)).rejects.toThrow("provider policy");
  expect(f.created).toHaveLength(1);
  const next = await f.lifecycle.ensure(f.sdk, { ...replacement, skipHandoff: true });
  expect(next.sessionId).not.toBe(first.sessionId);
  expect(f.created[1].config.provider).toBe("shared/fixture/model");
  expect(f.created[1].prompt).toBeUndefined();
  expect(f.store.read().createdCoordinator?.skipHandoff).toBe(true);
});

test("coordinator launch and reuse require the live dedicated operating folder", async () => {
  const initial = fixture();
  initial.state.onOpen = () => { initial.operating.workspaceDirectory = initial.projects[1].projectRootPath; };
  await expect(initial.setup("codex")).rejects.toThrow();
  expect(initial.created).toEqual([]);
  const f = fixture();
  const { sessionId } = await f.setup("codex");
  const retry = () => f.restart().ensure(f.sdk, start("codex", sessionId));
  const agent = f.agents.get(sessionId)!;
  agent.cwd = f.projects[1].projectRootPath;
  await expect(retry()).rejects.toThrow();
  agent.cwd = f.operating.workspaceDirectory;
  f.operating.projectRootPath = f.projects[0].projectRootPath;
  await expect(retry()).rejects.toThrow();
  expect(f.created).toHaveLength(1);
});

test("a lost M receipt cannot be retried with a different account after restart", async () => {
  const f = fixture();
  f.state.afterCreate = () => { throw Error("lost acknowledgment"); };
  await expect(f.setup("codex")).rejects.toThrow("lost acknowledgment");
  f.state.afterCreate = () => {};
  const pending = f.store.read().pendingCoordinator;
  f.state.available = ["alternate"];
  await expect(f.restart().ensure(f.sdk, start("alternate"))).rejects.toThrow();
  expect(f.store.read().pendingCoordinator).toEqual(pending);
  expect(f.created).toHaveLength(1);
  f.state.available.push("codex");
  expect((await f.restart().ensure(f.sdk, start("codex"))).sessionId).toBe(pending!.id);
  expect(f.created).toHaveLength(1);
});

test("a lost creation acknowledgment never authorizes a stale pending coordinator after restart", async () => {
  const f = fixture();
  f.state.afterCreate = () => { throw Error("lost acknowledgment"); };
  const input = start("alternate");
  await expect(f.lifecycle.ensure(f.sdk, input)).rejects.toThrow("lost acknowledgment");
  const id = f.created[0].agentId;
  expect(f.store.read().pendingCoordinator?.id).toBe(id);
  f.policy(["codex"]);
  await expect(f.restart().ensure(f.sdk, input)).rejects.toThrow("provider policy");
  f.policy();
  f.agents.get(id)!.provider = "shared";
  await expect(f.restart().ensure(f.sdk, input)).rejects.toThrow("provider policy");
  expect(f.store.read().coordinator).toBeNull();
  f.agents.get(id)!.provider = "alternate";
  expect((await f.restart().ensure(f.sdk, input)).sessionId).toBe(id);
  expect(f.store.read().pendingCoordinator).toBeUndefined();
  expect(f.created).toHaveLength(1);
});

test("a policy change while creation is in flight prevents adoption and default persistence", async () => {
  const f = fixture();
  f.state.afterCreate = () => f.policy(["codex"]);
  await expect(f.setup("alternate", "default")).rejects.toThrow("policy");
  expect(f.created).toHaveLength(1);
  expect(f.store.read().coordinator).toBeNull();
  expect(f.store.read().routing.M?.[0]).toEqual(route("shared"));
});
