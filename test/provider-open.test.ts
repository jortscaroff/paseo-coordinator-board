import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { managedSessions } from "../server/session-links";
import { PreferenceStore } from "../server/preferences";
import { coordinatorOwnerKey } from "../server/coordinator-bootstrap";
import { dispatchParentKey } from "../server/dispatch";
import { boardScope } from "../shared/contract";
import { linkSession } from "../shared/session-links";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "board-local-open-")));
  const dir = join(root, "plugin-data", "coordinator-board");
  mkdirSync(dir, { recursive: true });
  const spaces = ["exclusive", "common", "new"].map(id => {
    const path = join(root, id);
    mkdirSync(path);
    return { id, projectId: id, projectRootPath: path, workspaceDirectory: path, projectDisplayName: "Same", name: "Fixture" };
  });
  const file = join(dir, "provider-policy.json");
  writeFileSync(file, JSON.stringify({
    version: 1, defaults: { providers: ["shared"] },
    projects: [{ projectId: "exclusive", projectRootPath: spaces[0].projectRootPath, providers: ["first", "second"] }],
  }));
  const store = new PreferenceStore(join(dir, "scope.json"));
  store.change(s => { s.projects = ["exclusive"]; s.coordinator = "manager"; });
  const hooks: ((event: { request: PluginSessionOpenRequest }, context: PluginHookContext) => Promise<PluginSessionOpenRequest | void>)[] = [];
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const old = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  try {
    const stop = contribute({
      registerSettings() {},
      handle({ name }: { name: string }, handler: never) { handlers.set(name, handler); },
      addHook(name: string, hook: never) {
        if (name === "agent.open.before") hooks.push(hook);
        return () => {};
      },
    } as never);
    cleanup.push(() => { stop(); rmSync(root, { recursive: true, force: true }); });
  } finally {
    if (old === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = old;
  }
  const actor = (id: string, workspaceId: string, provider: string) => ({ id, workspaceId, provider, labels: {}, metadata: {},
    status: "idle", pendingPermissions: [], updatedAt: new Date().toISOString() });
  const agents = [actor("manager", "exclusive", "first"), actor("peer", "exclusive", "second"),
    actor("stale", "exclusive", "shared"), actor("outside", "common", "shared")];
  const page = (entries: unknown[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });
  const paseo = {
    agents: { list: async () => page(agents.map(agent => ({ agent }))),
      ref: (id: string) => ({ refresh: async () => ({ agent: agents.find(a => a.id === id) }) }) },
    workspaces: { list: async () => page(spaces), ref: (id: string) => ({ refresh: async () => spaces.find(w => w.id === id) }) },
    projects: { list: async () => ({ projects: spaces }) },
    providers: {
      listAvailable: async () => ({ providers: ["first", "second", "shared"].map(provider => ({ provider, available: true })) }),
      listModels: async () => ({ models: [{ id: "fixture/model", label: "Fixture", isDefault: true }] }),
    },
  };
  async function open(overrides: Partial<PluginSessionOpenRequest>) {
    let request: PluginSessionOpenRequest = { agentId: "session", workspaceId: "exclusive", cwd: spaces[0].workspaceDirectory,
      provider: "first", purpose: "interactive", reason: "create", title: null, background: false,
      labels: {}, metadata: {}, tools: [], env: {}, mcpServers: {}, ...overrides };
    for (const hook of hooks) {
      const result = await hook({ request }, { paseo, signal: new AbortController().signal } as never);
      if (result) request = result;
    }
    return request.tools;
  }
  const call = (rpc: typeof boardScope | typeof linkSession, input: unknown) =>
    handlers.get(rpc.name)!(rpc.input.parse(input), { paseo });
  return { file, store, spaces, agents, open, call, paseo };
}

test("interactive create, resume, refresh and import require the real workspace and provider, including unmanaged projects", async () => {
  const { open, spaces } = fixture();
  for (const reason of ["create", "resume", "refresh", "import"] as const) {
    for (const space of spaces) {
      const target = { reason, workspaceId: space.id, cwd: space.workspaceDirectory };
      for (const provider of ["first", "second", "shared", "future"]) {
        const valid = space.id === "exclusive" ? ["first", "second"].includes(provider) : provider === "shared";
        if (valid) await open({ ...target, provider });
        else await expect(open({ ...target, provider })).rejects.toThrow("provider policy");
      }
    }
    await expect(open({ reason, workspaceId: null })).rejects.toThrow("provider policy");
    await expect(open({ reason, workspaceId: "missing" })).rejects.toThrow("provider policy");
    await expect(open({ reason, cwd: spaces[1].workspaceDirectory })).rejects.toThrow("provider policy");
  }
  await open({ purpose: "history", workspaceId: null, provider: "future" });
});

test("a Board coordinator can launch its assigned worker only on the permitted side", async () => {
  const { open, spaces } = fixture();
  const labels = { "paseo.parent-agent-id": "manager" };
  const metadata = { [dispatchParentKey]: "manager" };
  await expect(open({ labels })).rejects.toThrow("through the Board");
  await open({ labels, metadata, provider: "second" });
  await expect(open({ labels, metadata, provider: "shared" })).rejects.toThrow("provider policy");
  await expect(open({ labels, metadata, provider: "shared", workspaceId: "common", cwd: spaces[1].workspaceDirectory }))
    .rejects.toThrow("provider policy");
});

test("named and board_action assignments use the same plan and fail after a coordinator provider change", async () => {
  const { open, store, paseo, agents } = fixture();
  store.change(s => { s.usageRouting = false; });
  const tools = await open({ agentId: "manager" });
  const context = { paseo, agent: agents[0] } as never;
  const execute = (name: string, data: unknown) =>
    Promise.resolve(tools.find(t => t.name === name)!.execute(data as never, context));
  const projectId = "exclusive";
  const plan = await execute("board_action", { action: "plan_board_assignment", input: { projectId } });
  expect(JSON.parse(plan.text).routes.every((r: { route: { provider: string } }) => r.route.provider === "first")).toBe(true);
  const job = { projectId, workspaceId: projectId, grade: "C", title: "Fixture", prompt: "Review",
    requestKey: "synthetic-policy-job", expectedRoute: { provider: "shared", model: "fixture/model", effort: null },
    routeSource: "coordinator" };
  for (const provider of ["first", "shared"]) {
    agents[0].provider = provider;
    if (provider === "shared") job.expectedRoute.provider = "first";
    await expect(execute("assign_board_worker", { job })).rejects.toThrow("provider policy");
    await expect(execute("board_action", { action: "assign_board_worker", input: { job: { ...job, taskKind: "review" } } }))
      .rejects.toThrow("provider policy");
  }
});

test("the operating workspace exception requires a matching candidate, provider and managed scope", async () => {
  const { open, store } = fixture();
  const candidate = { agentId: "pending", workspaceId: "operations", metadata: { [coordinatorOwnerKey]: true } };
  await expect(open(candidate)).rejects.toThrow("provider policy");
  store.change(s => { s.pendingCoordinator = { id: "pending", previous: "manager", workspaceId: "operations",
    config: { provider: "first/model" } }; });
  await open(candidate);
  await expect(open({ ...candidate, workspaceId: "other" })).rejects.toThrow("provider policy");
  await expect(open({ ...candidate, provider: "second" })).rejects.toThrow("provider policy");
  store.change(s => { s.projects = ["common"]; });
  await expect(open(candidate)).rejects.toThrow("provider policy");
});

test("project edits and manual role selection cannot keep an incompatible coordinator or bridge a link", async () => {
  const { call, store } = fixture();
  const select = (sessionId: string) => call(boardScope, { kind: "coordinator", sessionId });
  const enable = (projectId: string, enabled: boolean) => call(boardScope, { kind: "project", projectId, enabled });
  await expect(select("stale")).rejects.toThrow("provider policy");
  await expect(enable("common", true)).rejects.toThrow("share an allowed coordinator");
  await expect(enable("missing", true)).rejects.toThrow();
  expect(store.read().projects).toEqual(["exclusive"]);
  await expect(call(linkSession, { sessionId: "outside", sourceProjectId: "common", targetProjectId: "exclusive",
    expectedTargetProjectId: null })).rejects.toThrow("provider policy");
  await select("peer");
  expect(store.read().coordinator).toBe("peer");
  await enable("exclusive", false);
  expect(store.read().coordinator).toBeNull();
  await enable("new", true);
  await enable("common", true);
  await select("outside");
  expect(store.read().coordinator).toBe("outside");
});

test("a superseded pending coordinator fails while registry verification is in flight", async () => {
  const { open, store, paseo, spaces } = fixture();
  store.change(s => { s.pendingCoordinator = { id: "pending", previous: "manager", workspaceId: "operations",
    config: { provider: "first/model" } }; });
  paseo.projects.list = async () => {
    store.change(s => { delete s.pendingCoordinator; });
    return { projects: spaces };
  };
  await expect(open({ agentId: "pending", workspaceId: "operations", metadata: { [coordinatorOwnerKey]: true } }))
    .rejects.toThrow("provider policy");
});

test("old cross-pool links and remote receipts cannot import other sessions into a strict plan", () => {
  const { store } = fixture();
  const scope = store.read();
  scope.sessionLinks.external = { sessionId: "external", sourceProjectId: "common", targetProjectId: "exclusive" } as never;
  scope.dispatchReceipts.remote = { remote: true, projectId: "exclusive", sourceProjectId: "copy", location: { serverId: "peer" } } as never;
  expect(managedSessions([
    { id: "external", projectId: "common" }, { id: "remote", projectId: "exclusive", sourceProjectId: "copy", serverId: "peer" },
  ] as never, scope)).toEqual([]);
});

test("open checks honor policy loss even if a coordinator connection was already prepared", async () => {
  const { file, open } = fixture();
  await open({});
  rmSync(file);
  await expect(open({ reason: "resume" })).rejects.toThrow("policy file");
});
