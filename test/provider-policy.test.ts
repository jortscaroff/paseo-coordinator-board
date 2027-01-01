import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createOperations } from "../server/operations";
import { PreferenceStore } from "../server/preferences";
import { policyCatalog, policyRoutes, projectGate, providerPolicySchema } from "../server/provider-policy";
import { gradeSchema, resolveRoute, type CatalogModel } from "../shared/dispatch";
import { operationState, setProviderInclusion, updateRouting, workerModelSpeedOptions } from "../shared/operations";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const route = (provider: string) => ({ provider, model: "fixture/model", effort: null });
const grades = (...providers: string[]) => Object.fromEntries(gradeSchema.options.map(grade => [grade, providers.map(route)]));
const page = (entries: unknown[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });

function fixture(id = "shared-project") {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "policy-fixture-")));
  dirs.push(dir);
  const file = join(dir, "provider-policy.json");
  const prefs = join(dir, "scope.json");
  const projects = ["exclusive", "shared-project", "new-project"].map(projectId => {
    const projectRootPath = join(dir, projectId);
    mkdirSync(projectRootPath);
    return { projectId, projectRootPath, projectDisplayName: "Duplicate" };
  });
  const policy = {
    version: 1, defaults: { providers: ["gateway", "claude"], fallbacks: grades("gateway", "claude") },
    projects: [{ projectId: "exclusive", projectRootPath: projects[0].projectRootPath,
      providers: ["codex", "alternate"], fallbacks: grades("codex", "alternate") }],
  };
  writeFileSync(file, JSON.stringify(policy));
  const store = new PreferenceStore(prefs);
  const owner = { id: "coordinator", workspaceId: id, cwd: join(dir, id), status: "idle", pendingPermissions: [],
    updatedAt: new Date().toISOString(), provider: id === "exclusive" ? "alternate" : "claude" };
  store.change(scope => {
    scope.projects = [id];
    scope.coordinator = owner.id;
    scope.routing = grades("unknown", "codex", "alternate", "gateway");
    scope.usageRouting = true;
  });
  const workspaces = projects.map(p => ({ ...p, id: p.projectId, workspaceDirectory: p.projectRootPath, name: "space" }));
  const observed: string[] = [];
  const sdk = {
    projects: { list: async () => ({ projects }) },
    agents: { list: async () => page([{ agent: owner }]), ref: () => ({ refresh: async () => ({ agent: owner }) }) },
    workspaces: { list: async () => page(workspaces), ref: (key: string) => ({ refresh: async () => workspaces.find(w => w.id === key) }) },
    config: { get: async () => ({ config: { providers: {
      alternate: { extends: "codex", env: { CODEX_HOME: join(dir, "alternate") } },
      unknown: { extends: "codex", env: { CODEX_HOME: join(dir, "later") } },
      gateway: { extends: "codex", models: [{ id: "fixture/model" }] },
    } } }) },
    providers: {
      listAvailable: async () => ({ providers: ["unknown", "codex", "alternate", "gateway", "claude"].map(provider => ({ provider, available: true })) }),
      listModes: async () => ({ modes: [{ id: "auto", label: "Automatic" }] }),
      listModels: async (provider: string) => {
        observed.push(provider);
        return { models: [{ id: "fixture/model", label: "Fixture", isDefault: true }] };
      },
      listControls: async () => { throw new Error("unexpected controls lookup"); },
      listUsage: async () => ({ providers: [] }),
      snapshot: async () => ({ entries: [] }),
    },
  };
  const operations = createOperations(store, dir);
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  operations.register({ handle: ({ name }: { name: string }, callback: never) => handlers.set(name, callback) } as never);
  const call = async (rpc: typeof operationState | typeof setProviderInclusion | typeof updateRouting | typeof workerModelSpeedOptions, input: unknown) =>
    rpc.output.parse(await handlers.get(rpc.name)!(rpc.input.parse(input), { paseo: sdk }));
  async function plan(needsHooks = false) {
    const tool = operations.tools.find(t => t.name === "plan_board_assignment")!;
    const response = await tool.execute({ projectId: id, needsHooks } as never, { paseo: sdk, agent: owner } as never);
    return JSON.parse(response.text);
  }
  return { dir, file, prefs, store, policy, projects, owner, call, plan, observed, sdk, operations };
}

test("the host file is private, opt-in survives a store restart and errors never downgrade to legacy routing", () => {
  const f = fixture();
  const stored = JSON.parse(readFileSync(f.prefs, "utf8"));
  expect(stored.requireProviderPolicy).toBe(true);
  expect(stored.providerPolicy).toBeUndefined();
  expect(JSON.stringify(f.store.read())).not.toContain(f.dir);
  expect(new PreferenceStore(f.prefs).read().providerPolicy).toEqual(f.policy);
  rmSync(f.file);
  for (const store of [f.store, new PreferenceStore(f.prefs)]) {
    expect(() => store.read()).toThrow("policy file");
    expect(() => store.change(scope => { scope.projects = []; })).toThrow("policy file");
  }
  for (const input of ["{", "null", "{}", JSON.stringify({ ...f.policy, enabled: false })]) {
    writeFileSync(f.file, input);
    expect(() => new PreferenceStore(f.prefs).read()).toThrow("policy file");
  }
});

test("reject ambiguous bindings, overlapping pools, provider paths, empty lists and out-of-pool defaults", () => {
  const { policy } = fixture();
  const binding = policy.projects[0];
  for (const patch of [
    { version: 2 }, { projects: [] }, { projects: [binding, binding] },
    { projects: [{ ...binding, projectRootPath: "relative" }] },
    { projects: [{ ...binding, projectId: " untrusted" }] },
    { defaults: { providers: ["shared"], fallbacks: grades("codex") } },
    ...[[], ["shared", "shared"], ["codex"], ["alternate"], ["codex/alias"], [" shared"], ["__proto__"]]
      .map(providers => ({ defaults: { providers } })),
  ]) expect(providerPolicySchema.safeParse({ ...policy, ...patch }).success).toBe(false);
});

test("a new ID at a protected root and a moved ID are both unverified", () => {
  const f = fixture();
  const scope = f.store.read();
  const [original, other] = f.projects;
  for (const project of [
    { ...original, projectId: "recreated" }, { ...original, projectRootPath: other.projectRootPath },
    { ...original, projectRootPath: "unknown" },
  ]) expect(() => projectGate(scope, project.projectId, [project])).toThrow("registered project");
  expect(() => projectGate(scope, "missing", f.projects)).toThrow("registered project");
  expect(() => projectGate(scope, other.projectId, f.projects, original.projectRootPath)).toThrow("registered project");
});

test("an unrelated missing directory cannot grant access or disable verified projects", () => {
  const f = fixture();
  const [bound, ordinary, missing] = f.projects;
  rmSync(missing.projectRootPath, { recursive: true });
  const gate = (id: string) => projectGate(f.store.read(), id, f.projects);
  expect(() => gate(missing.projectId)).toThrow("registered project");
  expect(gate(ordinary.projectId)?.providers).toEqual(f.policy.defaults.providers);
  expect(gate(bound.projectId)?.providers).toEqual(f.policy.projects[0].providers);
});

test("a second live ID at the same canonical root denies both, even through a directory alias", () => {
  const f = fixture();
  const [bound, other] = f.projects;
  const alias = join(f.dir, "alias");
  symlinkSync(bound.projectRootPath, alias, "junction");
  other.projectRootPath = alias;
  for (const { projectId } of [bound, other])
    expect(() => projectGate(f.store.read(), projectId, f.projects)).toThrow("registered project");
});

test("replacing the pinned directory with a link cannot silently move the binding", () => {
  const f = fixture();
  const [bound] = f.projects;
  const replacement = join(f.dir, "replacement");
  renameSync(bound.projectRootPath, replacement);
  symlinkSync(replacement, bound.projectRootPath, "junction");
  expect(() => projectGate(f.store.read(), bound.projectId, f.projects)).toThrow("registered project");
});

function linkedFixture(separate = false) {
  const f = fixture();
  const [bound] = f.projects;
  const parent = join(f.dir, "container");
  mkdirSync(parent);
  const root = join(parent, "repo");
  mkdirSync(root);
  bound.projectRootPath = f.policy.projects[0].projectRootPath = root;
  writeFileSync(f.file, JSON.stringify(f.policy));
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=" + join(f.dir, "empty"),
    "-c", "commit.gpgSign=false", "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", ...args],
    { cwd: root, shell: false, timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(f.dir, "no-config"), GIT_TERMINAL_PROMPT: "0" } });
  git("init", ...(separate ? ["--separate-git-dir=" + join(f.dir, "separate-admin")] : []));
  git("commit", "--allow-empty", "-m", "fixture");
  const linked = join(f.dir, "linked checkout");
  git("worktree", "add", "--detach", linked);
  const reportedCommon = (cwd: string) => realpathSync.native(
    git("-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").trim());
  const otherGate = (projectRootPath: string) => projectGate(f.store.read(), "alias",
    [...f.projects, { projectId: "alias", projectRootPath }]);
  return { f, root, parent, bound, linked, git, reportedCommon, otherGate };
}

test("external worktrees require a live reciprocal Git link and cannot be registered under a second ID", () => {
  const { f, root, parent, bound, linked } = linkedFixture();
  const gate = (cwd: string) => projectGate(f.store.read(), bound.projectId, f.projects, root, cwd);
  const child = join(linked, "src");
  mkdirSync(child);
  expect(gate(child)?.providers).toEqual(f.policy.projects[0].providers);
  // The owner must still be unambiguous when the working directory is outside it.
  const scope = f.store.read();
  const conflicting = [...f.projects, { projectId: "ancestor", projectRootPath: parent }];
  expect(() => projectGate(scope, bound.projectId, conflicting, root, child)).toThrow("registered project");
  const copy = join(f.dir, "copy");
  mkdirSync(copy);
  writeFileSync(join(copy, ".git"), readFileSync(join(linked, ".git")));
  expect(() => gate(copy)).toThrow("registered project");
  f.projects.push({ ...bound, projectId: "alias", projectRootPath: linked });
  expect(() => gate(linked)).toThrow("registered project");
  expect(() => projectGate(f.store.read(), "alias", f.projects)).toThrow("registered project");
});

test("a nested marker cannot hide the protected worktree from a second registration", () => {
  const { f, root, linked, git, reportedCommon, otherGate } = linkedFixture();
  const child = join(linked, "child");
  mkdirSync(join(child, ".git"), { recursive: true });
  expect(reportedCommon(child)).toBe(join(root, ".git"));
  expect(() => otherGate(child)).toThrow("registered project");
  // Like a nested repository under the main checkout, it still overlaps after initialization.
  git("init", child);
  expect(() => otherGate(child)).toThrow("registered project");
  const other = join(f.dir, "independent");
  git("init", other);
  expect(otherGate(other)?.providers).toEqual(f.policy.defaults.providers);
});

test("a relocated worktree admin path cannot turn the shared Git directory into a new project", () => {
  const { f, root, linked, reportedCommon, otherGate } = linkedFixture();
  const file = join(linked, ".git");
  const relocated = join(f.dir, "metadata");
  const gitPath = (path: string) => path.split(sep).join("/");
  renameSync(readFileSync(file, "utf8").trim().slice("gitdir: ".length), relocated);
  writeFileSync(file, "gitdir: " + gitPath(relocated) + "\n");
  writeFileSync(join(relocated, "commondir"), gitPath(join(root, ".git")) + "\n");
  expect(reportedCommon(linked)).toBe(join(root, ".git"));
  expect(() => otherGate(linked)).toThrow("registered project");
  writeFileSync(join(relocated, "commondir"), "../missing\n");
  expect(() => otherGate(linked)).toThrow("registered project");
});

test("a separate Git directory still identifies the protected checkout behind a worktree", () => {
  const { f, root, linked, bound, reportedCommon, otherGate } = linkedFixture(true);
  expect(reportedCommon(linked)).toBe(reportedCommon(root));
  expect(() => otherGate(linked)).toThrow("registered project");
  expect(projectGate(f.store.read(), bound.projectId, f.projects)?.providers).toEqual(f.policy.projects[0].providers);
  // Only a standard reciprocal entry at the main root can authorize external work.
  expect(() => projectGate(f.store.read(), bound.projectId, f.projects, root, linked)).toThrow("registered project");
});

test("a second project cannot claim a protected repository's separate metadata directory", () => {
  const { root, reportedCommon, otherGate } = linkedFixture(true);
  const admin = reportedCommon(root);
  for (const path of [admin, join(admin, "objects")])
    expect(() => otherGate(path)).toThrow("registered project");
});

test("a malformed registered checkout also fails verification when it is the only project", () => {
  const f = fixture("exclusive");
  const [bound] = f.projects;
  writeFileSync(join(bound.projectRootPath, ".git"), "gitdir: ../missing\n");
  expect(() => projectGate(f.store.read(), bound.projectId, [bound])).toThrow("registered project");
});

function twoRepositories() {
  const data = linkedFixture();
  const { f, git } = data;
  const ordinary = f.projects[1];
  const main = ordinary.projectRootPath;
  const sharedTree = join(f.dir, "shared-worktree");
  git("init", main);
  git("-C", main, "commit", "--allow-empty", "-m", "unrelated");
  git("-C", main, "worktree", "add", "--detach", sharedTree);
  const providers = (project: typeof ordinary, cwd: string) =>
    projectGate(f.store.read(), project.projectId, f.projects, project.projectRootPath, cwd)?.providers;
  return { ...data, ordinary, sharedTree, providers };
}

for (const side of ["shared", "bound"]) {
  test(side + " workspaces cannot be nested in the other project's linked checkout", () => {
    const { f, git, bound, linked, ordinary, sharedTree, providers, reportedCommon } = twoRepositories();
    expect(providers(bound, linked)).toEqual(f.policy.projects[0].providers);
    expect(providers(ordinary, sharedTree)).toEqual(f.policy.defaults.providers);
    const project = side === "shared" ? ordinary : bound;
    const nested = join(side === "shared" ? linked : sharedTree, "nested");
    git("-C", project.projectRootPath, "worktree", "add", "--detach", nested);
    expect(reportedCommon(nested)).toBe(join(project.projectRootPath, ".git"));
    expect(() => providers(project, nested)).toThrow("registered project");
  }, 20_000);
}

test("a protected main checkout cannot sit inside a shared worktree", () => {
  const { f, git, sharedTree, bound, providers } = twoRepositories();
  const root = join(sharedTree, "nested");
  git("init", root);
  bound.projectRootPath = f.policy.projects[0].projectRootPath = root;
  writeFileSync(f.file, JSON.stringify(f.policy));
  expect(() => providers(bound, root)).toThrow("registered project");
}, 20_000);

test("another registration inside a protected external checkout blocks use of that checkout", () => {
  const { f, linked, bound, root } = linkedFixture();
  const nested = join(linked, "nested");
  mkdirSync(nested);
  f.projects[1].projectRootPath = nested;
  expect(() => projectGate(f.store.read(), bound.projectId, f.projects, root, linked)).toThrow("registered project");
});

test("account fallback hints, user exclusions, usage and hook requirements stay inside the positive list", () => {
  const f = fixture("exclusive");
  const gate = projectGate(f.store.read(), "exclusive", f.projects);
  const catalog: CatalogModel[] = ["alternate", "unknown", "claude"].map(provider => ({
    ...route(provider), label: provider, efforts: [], isDefault: true, workerAdapter: "codex",
    coordinatorMode: { id: "auto", label: "Automatic" }, codexAccountIds: ["unknown", "codex", "alternate"],
  }));
  expect(policyRoutes({ C: [] }, gate).C).toEqual([]);
  const safe = policyCatalog(catalog, gate);
  expect(safe).toHaveLength(1);
  expect(safe[0].codexAccountIds).toEqual(["codex", "alternate"]);
  expect(catalog[0].codexAccountIds).toContain("unknown");
  const usage = ["unknown", "alternate"].map((providerId, index) => ({
    providerId, label: "Fixture", status: "available" as const, fetchedAt: new Date().toISOString(), plan: null, balances: [],
    windows: [{ id: "weekly", label: "Weekly", remainingPct: index ? 5 : 100, resetsAt: null, summary: false }],
  }));
  for (const grade of gradeSchema.options) {
    expect(resolveRoute(grade, policyRoutes(grades("unknown"), gate), safe)?.provider).toBe("alternate");
    expect(resolveRoute(grade, {}, safe, true, usage)?.provider).toBe("alternate");
    expect(resolveRoute(grade, {}, policyCatalog(catalog.slice(1), gate))).toBeNull();
  }
});

test("saved configurations, missing grades and inherited routes share the plan's restrictions", async () => {
  for (const id of ["exclusive", "shared-project", "new-project"]) {
    const f = fixture(id);
    const exclusive = id === "exclusive";
    const uuid = "a621d53d-8b81-4aaf-878a-32d6a5dc8e64";
    f.store.change(s => {
      s.projectRouting[id] = { D: [route("unknown")] };
      s.projectConfigurations[id] = { activeId: uuid, configurations: [{ id: uuid, name: "Fixture",
        routes: { A: [route("unknown")], C: [route(exclusive ? "alternate" : "claude")] } }] };
    });
    const plan = await f.plan();
    expect(plan.gradingInstructions).toContain("M is the coordinator");
    expect(plan.routes).toEqual(plan.projects[0].routes);
    expect(plan.routes.map((r: any) => r.route.provider)).toEqual(exclusive
      ? ["codex", "codex", "alternate", "codex"] : ["claude", "claude", "claude", "gateway"]);
    const hooks = await f.plan(true);
    expect(hooks.routes.every((r: any) => (exclusive ? ["codex", "alternate"] : ["claude"]).includes(r.route.provider))).toBe(true);
    const settings = await f.call(operationState, {});
    expect(settings).toMatchObject({ providerPolicyActive: true });
    expect(JSON.stringify(settings)).not.toContain("unknown");
    expect(new Set(f.observed)).toEqual(new Set(exclusive ? ["codex", "alternate"] : ["gateway", "claude"]));
  }
});

test("editing a retained forbidden candidate, provider inclusion and model probes cannot widen policy", async () => {
  const f = fixture();
  const projectId = f.owner.workspaceId, expectedRevision = 0, provider = "codex";
  for (const grade of ["M", "C"]) {
    await expect(f.call(updateRouting, { grade, candidates: [route(provider)], expectedRevision })).rejects.toThrow("provider policy");
  }
  await expect(f.call(updateRouting, { projectId, grade: "D", candidates: [route(provider)], expectedRevision })).rejects.toThrow("provider policy");
  await expect(f.call(setProviderInclusion, { projectId, provider, included: true, expectedRevision })).rejects.toThrow("provider policy");
  await expect(f.call(workerModelSpeedOptions, { projectId, model: { provider, model: "fixture/model" } })).rejects.toThrow("provider policy");
  expect(f.store.read().routingRevision).toBe(0);
  expect(f.observed).toEqual([]);
});

test("a partial preset does not hide an inherited grade and disabled providers can be restored", async () => {
  const f = fixture("exclusive");
  f.store.change(scope => {
    scope.routing.C = [route("alternate")];
    scope.projectRouting.exclusive = { D: [route("codex")] };
  });
  const state = operationState.output.parse(await f.call(operationState, {}));
  expect(state.projectRouting?.exclusive.C).toBeUndefined();
  expect(state.routing.C?.[0].provider).toBe("alternate");
  expect((await f.plan()).routes.find((r: any) => r.grade === "C").route.provider).toBe("alternate");
  f.store.change(s => { s.excludedProviders = ["codex", "alternate"]; });
  const disabled = operationState.output.parse(await f.call(operationState, {}));
  expect(disabled.catalog).toEqual([]);
  expect(disabled.providers).toHaveLength(2);
  expect(disabled.coordinatorMode).toBeNull();
  await expect(f.call(operationState, { view: "setup" })).rejects.toThrow("share an allowed coordinator");
  await f.call(setProviderInclusion, { provider: "alternate", included: true, expectedRevision: 0 });
  const restored = operationState.output.parse(await f.call(operationState, { view: "setup" }));
  expect(restored.catalog.map(m => m.provider)).toEqual(["alternate"]);
});

test("nested registrations and workspaces cannot borrow the shared pool inside a bound project", () => {
  const f = fixture();
  const [bound, ordinary] = f.projects;
  const nested = join(bound.projectRootPath, "nested");
  mkdirSync(nested);
  expect(() => projectGate(f.store.read(), ordinary.projectId, [{ ...ordinary, projectRootPath: nested }])).toThrow("registered project");
  expect(() => projectGate(f.store.read(), ordinary.projectId, f.projects, ordinary.projectRootPath, nested)).toThrow("registered project");
});

test("changing the policy after a plan invalidates the tool's in-turn permission", async () => {
  const f = fixture("exclusive");
  await f.plan();
  const tool = f.operations.tools.find(t => t.name === "assign_board_worker")!;
  writeFileSync(f.file, JSON.stringify({ ...f.policy, defaults: { providers: ["shared"] } }));
  await expect(tool.execute({ job: {
    projectId: "exclusive", workspaceId: "exclusive", expectedRoute: route("codex"), requestKey: "policy-changed",
    grade: "C", title: "Review", prompt: "Fixture",
  } } as never, { paseo: f.sdk, agent: f.owner } as never)).rejects.toThrow("plan_board_assignment");
});
