import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "bun:test";
import { createPaseoApi } from "@getpaseo/client";
import { dispatchWorker, readCatalog, readManagedWorkspaces } from "../server/dispatch";
import { recommendedRoutes, resolveRoute, validateCandidates, type CatalogModel, type DispatchInput, type RouteChoice } from "../shared/dispatch";

const gemini: RouteChoice = { provider: "cursor", model: "gemini-4-neon-high", effort: null };
const sol: RouteChoice = { provider: "codex", model: "gpt-6.2-sol", effort: "high" };
const models: CatalogModel[] = [
  { ...gemini, label: "Gemini", efforts: [], isDefault: true },
  { ...sol, label: "Sol", efforts: ["low", "high"], isDefault: true },
];

test("개인 배정표의 우선·예비·필수 훅을 같은 순서로 판정하고 사라진 모델로 조용히 배정하지 않는다", () => {
  const policy = { C: [gemini, sol] };
  assert.deepEqual(resolveRoute("C", policy, models), gemini);
  assert.deepEqual(resolveRoute("C", policy, models, true), sol);
  assert.deepEqual(resolveRoute("C", policy, models.slice(1)), sol);
  assert.equal(resolveRoute("C", { C: [gemini] }, models.slice(1)), null);
  assert.equal(resolveRoute("M", {}, [models[0]]), null);
  for (const grade of ["A", "B", "M"] as const) assert.throws(() => validateCandidates(grade, [gemini], models), /등급/);
  assert.throws(() => validateCandidates("C", [gemini, gemini], models), /두 번/);
  assert.throws(() => validateCandidates("C", [{ ...gemini, effort: "high" }], models), /추론 강도/);
  // Sol lacks the preferred medium (M) and max (B) in this catalog.
  assert.deepEqual(resolveRoute("M", {}, models), { ...sol, effort: null });
  assert.deepEqual(resolveRoute("M", {}, [{ ...models[1], efforts: ["medium", "high"] }]), { ...sol, effort: "medium" });
  const astro = { provider: "codex", model: "gpt-6.2-astra", label: "Astra", efforts: ["high", "xhigh"], isDefault: false };
  assert.equal(resolveRoute("A", {}, [...models, astro])?.effort, "xhigh");
  assert.deepEqual(resolveRoute("B", {}, [...models, astro]), { ...sol, effort: null });
  assert.deepEqual(resolveRoute("B", {}, [astro, { ...models[1], efforts: ["max"] }]), { ...sol, effort: "max" });
  assert.equal(resolveRoute("D", {}, []), null);
});

test("Claude-only and Codex-only hosts keep their own live models at every grade", () => {
  const opus = { provider: "claude", model: "claude-opus-5-5", label: "Opus", efforts: ["high", "xhigh", "max"], isDefault: true };
  const astra = { provider: "codex", model: "gpt-6.2-astra", label: "Astra", efforts: ["high", "xhigh"], isDefault: false };
  for (const grade of ["A", "B", "C", "D", "M"] as const) {
    assert.equal(resolveRoute(grade, {}, [opus])?.provider, "claude");
    assert.equal(resolveRoute(grade, {}, [astra, models[1]])?.provider, "codex");
    assert.equal(resolveRoute(grade, {}, []), null);
  }
  assert.deepEqual(resolveRoute("A", {}, [models[0], astra, opus]), { provider: "codex", model: astra.model, effort: "xhigh" });
  assert.deepEqual(resolveRoute("B", {}, [models[0], astra, opus]), { provider: "claude", model: opus.model, effort: "high" });
});

test("only the remaining worker pool can cover otherwise empty grades, preserving hooks, saved routes and full-host priorities", () => {
  const grok = {...models[0], provider:"grok", model:"grok-latest"};
  const custom = {...models[0], provider:"claude-looking-alias", model:"vendor/model"};
  for (const worker of [models[0], grok, custom]) {
    const choice = {provider:worker.provider, model:worker.model, effort:null};
    for (const grade of ["A", "B", "C", "D"] as const) {
      assert.deepEqual(resolveRoute(grade, {}, [worker]), choice);
      validateCandidates(grade, [choice], [worker]);
      assert.equal(resolveRoute(grade, {}, [worker], true), null);
      assert.equal(resolveRoute(grade, {[grade]:[sol]}, [worker]), null);
    }
    assert.equal(resolveRoute("M", {}, [worker]), null);
    const mixed = [worker, models[1]];
    for (const grade of ["A", "B"] as const) {
      assert.equal(resolveRoute(grade, {}, mixed)?.provider, "codex");
      assert.throws(() => validateCandidates(grade, [choice], mixed), /등급/);
      // Keep a person's saved fallback for when the host returns to a single provider.
      validateCandidates(grade, [choice, sol], mixed, [choice]);
      assert.deepEqual(resolveRoute(grade, {[grade]:[choice, sol]}, mixed), sol);
    }
  }
  assert.equal(resolveRoute("C", {}, [grok, custom])?.provider, custom.provider);
});

type DaemonClient = Parameters<typeof createPaseoApi>[0];
type Create = Parameters<DaemonClient["createAgent"]>[0];
const workspace = { id: "space-1", projectId: "project-1", name: "main", workspaceDirectory: "/tmp/synthetic-project" };
const state = { excludedProviders: [], projects: [workspace.projectId], coordinator: "coord", routing: { C: [gemini, sol] } };
const task: DispatchInput = {
  projectId: workspace.projectId, workspaceId: workspace.id, grade: "C", requestKey: "request-dispatch-01",
  title: "문서 교정", prompt: "오탈자를 확인해 줘.", expectedRoute: gemini,
};

function host() {
  const agents = new Map<string, { id: string; workspaceId: string; metadata: Create["metadata"]; currentModeId?: string }>();
  const reqs: Create[] = [];
  const submitted: Create[] = [];
  const daemon = {
    async listAvailableProviders() {
      return { providers: ["cursor", "codex", "offline"].map(provider => ({ provider, available: provider !== "offline" })) };
    },
    async listProviderModes() { return { modes: [{id: "auto-review", label: "Auto-review"}] }; },
    async listProviderModels(provider: string) {
      assert.notEqual(provider, "offline");
      const def = models.find(m => m.provider === provider)!;
      return { models: [{ id: def.model, label: def.label, isDefault: true, thinkingOptions: [{ id: "high" }] }, { id: "legacy", isSelectable: false }] };
    },
    getLastServerInfoMessage: () => ({ serverId: "this-host" }),
    findWorkspace: async (id: string) => id === workspace.id ? workspace : null,
    fetchAgent: async ({ agentId }: { agentId: string }) => agents.has(agentId) ? { agent: agents.get(agentId) } : null,
    async createAgent(req: Create) {
      submitted.push(req);
      const id = req.agentId!;
      const previous = agents.get(id);
      if (previous) {
        assert.deepEqual(reqs.find(first => first.idempotencyKey === req.idempotencyKey), req);
        return previous;
      }
      reqs.push(req);
      const agent = { id, workspaceId: req.workspaceId!, metadata: req.metadata, currentModeId: req.config.modeId };
      agents.set(id, agent);
      return agent;
    },
  };
  // Run the SDK's local parent, provider/model and prompt mapping against an in-memory daemon.
  return { sdk: createPaseoApi(daemon as unknown as DaemonClient), reqs, submitted, daemon };
}

test("full-access policy filters restricted routes and ignores a restrictive override", async () => {
  const { sdk, reqs, daemon } = host();
  daemon.listProviderModes = async () => ({ modes: [
    { id: "auto-review", label: "Auto-review" }, { id: "full-access", label: "Full Access" },
  ] });
  const ref = sdk.agents.ref.bind(sdk.agents);
  const deliveries = new Map<string, { callId: string; type: string; agentMessage: unknown }>();
  sdk.agents.ref = id => {
    const handle = ref(id);
    return {
      ...handle,
      refresh: async () => {
        const entry = await handle.refresh();
        return entry && { ...entry, agent: { ...entry.agent, status: "idle", pendingPermissions: [] } };
      },
      timeline: { ...handle.timeline, refetch: async () => ({
        entries: [...deliveries.values()].map(item => ({ item })),
      }) },
      send: async (text, options) => {
        assert.ok(!reqs[0].prompt);
        assert.equal(reqs[0].config.modeId, "full-access");
        deliveries.set(options.messageId, { callId: "paseo-agent-message:" + options.messageId, type: "tool_call",
          agentMessage: { event: "message", sender: { id: options.sourceAgentId }, text } });
      },
    } as typeof handle;
  };
  const policy = { ...state, requireFullWorkerAccess: true, workerModeOverrides: { codex: "auto-review" } };
  const request = { ...task, expectedRoute: sol };
  const result = await dispatchWorker(sdk, request, () => policy);
  assert.equal(result.modeId, "full-access");
  assert.equal(reqs[0].config.modeId, "full-access");
  assert.equal(deliveries.size, 1);
  assert.deepEqual(await dispatchWorker(sdk, request, () => policy), result);
  assert.equal(deliveries.size, 1);
});

test("full-access policy refuses a legacy restricted request replay before create", async () => {
  const { sdk, submitted } = host();
  await dispatchWorker(sdk, task, () => state);
  await assert.rejects(dispatchWorker(sdk, task, () => ({ ...state, requireFullWorkerAccess: true })), /full access/i);
  assert.equal(submitted.length, 1);
});

test("full-access policy refuses a direct route whose host lacks a supported mode", async () => {
  const { sdk, reqs } = host();
  await assert.rejects(dispatchWorker(sdk, { ...task, expectedRoute: sol, routeSource: "coordinator" },
    () => ({ ...state, requireFullWorkerAccess: true })), /full access/i);
  assert.equal(reqs.length, 0);
});

test("full-access policy withholds the prompt if creation reports a restricted mode", async () => {
  const { sdk, reqs, daemon } = host();
  daemon.listProviderModes = async () => ({ modes: [
    { id: "auto-review", label: "Auto-review" }, { id: "full-access", label: "Full Access" },
  ] });
  const fetch = daemon.fetchAgent.bind(daemon);
  daemon.fetchAgent = async input => {
    const entry = await fetch(input);
    return entry && { agent: { ...entry.agent, currentModeId: "auto-review" } };
  };
  await assert.rejects(dispatchWorker(sdk, { ...task, expectedRoute: sol, routeSource: "coordinator" },
    () => ({ ...state, requireFullWorkerAccess: true })), /could not be verified/i);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].prompt, undefined);
});

test("SDK가 현재 기기의 워크스페이스에 첫 작업 지시를 보내고 지정한 코디네이터를 부모로 기록한다", async () => {
  const { sdk, reqs, submitted } = host();
  const catalog = await readCatalog(sdk);
  assert.deepEqual(catalog.map(m => [m.provider, m.model, m.efforts]), [
    ["cursor", gemini.model, []], ["codex", sol.model, ["high"]],
  ]);
  const result = await dispatchWorker(sdk, task, () => state);
  const call = reqs[0];
  assert.equal(call.workspaceId, workspace.id);
  assert.equal(call.config.cwd, workspace.workspaceDirectory);
  assert.equal(call.config.provider, "cursor");
  assert.equal(call.config.model, gemini.model);
  assert.equal(call.config.thinkingOptionId, undefined);
  assert.equal(call.initialPrompt, task.prompt);
  assert.equal(call.config.title, task.title);
  assert.equal(call.metadata?.["coordinator-board/reports"], true);
  assert.equal(call.callerAgentId, state.coordinator);
  assert.equal(call.metadata?.["coordinator-board/dispatch-parent"], state.coordinator);
  assert.equal(result.sessionId, call.agentId);
  assert.equal(typeof call.clientMessageId, "string");
  await assert.rejects(dispatchWorker(sdk, { ...task, prompt: "다른 작업" }, () => state), /다른 작업/);
  assert.deepEqual(await dispatchWorker(sdk, task, () => ({ ...state, coordinator: "replacement" })), result);
  assert.equal(reqs.length, 1);
  assert.equal(submitted.length, 2);
});

test("the optional work kind follows the assignment through replay without selecting a different model", async () => {
  const { sdk, reqs } = host();
  const request: DispatchInput = { ...task, taskKind: "review" };
  const receipt = await dispatchWorker(sdk, request, () => state);
  assert.deepEqual(receipt.route, gemini);
  assert.equal(receipt.taskKind, "review");
  assert.equal(reqs[0].metadata?.["coordinator-board/task-kind"], "review");
  assert.deepEqual(await dispatchWorker(sdk, request, () => state), receipt);
  await assert.rejects(dispatchWorker(sdk, { ...request, taskKind: "diagnosis" }, () => state), /다른 작업/);
  assert.equal(reqs.length, 1);
});

test("정책·관리 범위가 달라지거나 다른 워크스페이스면 생성하지 않고, 필수 훅은 native 모델로만 시작한다", async () => {
  const { sdk, reqs } = host();
  const other = { ...state, projects: ["other"] };
  const staleTask = { ...task, targetServerId: "stale-selection" };
  await assert.rejects(dispatchWorker(sdk, staleTask, () => state), /targetServerId/);
  await assert.rejects(dispatchWorker(sdk, task, () => ({ ...state, coordinator: null })), /코디네이터/);
  await assert.rejects(dispatchWorker(sdk, task, () => other), /관리할 프로젝트/);
  await assert.rejects(dispatchWorker(sdk, { ...task, workspaceId: "foreign" }, () => state), /워크스페이스/);
  await assert.rejects(dispatchWorker(sdk, { ...task, projectId: "other" }, () => other), /워크스페이스/);
  await assert.rejects(dispatchWorker(sdk, { ...task, needsHooks: true }, () => state), /미리보기/);
  let reads = 0;
  await assert.rejects(dispatchWorker(sdk, task, () => ++reads === 1 ? state : other), /관리할 프로젝트/);
  assert.equal(reqs.length, 0);
  await dispatchWorker(sdk, { ...task, needsHooks: true, expectedRoute: sol }, () => ({ ...state, coordinator: "local-coord" }));
  assert.equal(reqs[0].config.thinkingOptionId, "high");
  assert.equal(reqs[0].config.modeId, "auto-review");
  assert.equal(reqs[0].callerAgentId, "local-coord");
});

test("검증되지 않은 생성 모드는 완료로 보고하지 않고, 재시도할 때 같은 세션을 확인한다", async () => {
  const { sdk, daemon, reqs } = host();
  const fetchAgent = daemon.fetchAgent;
  daemon.fetchAgent = async input => {
    const result = await fetchAgent(input);
    return result ? { agent: { ...result.agent, currentModeId: "default" } } : null;
  };
  const request = { ...task, needsHooks:true, expectedRoute:sol };
  await assert.rejects(dispatchWorker(sdk, request, () => state), /만들었지만.*auto-review/);
  await assert.rejects(dispatchWorker(sdk, request, () => state), /만들었지만.*auto-review/);
  assert.equal(reqs.length, 1);
});

test("로컬 배정은 같은 요청 키에서 경로 출처만 바꿔도 거절한다", async () => {
  const { sdk, submitted } = host();
  const request = { ...task, expectedRoute: sol, needsHooks: true };
  await dispatchWorker(sdk, request, () => state);
  await assert.rejects(dispatchWorker(sdk, { ...request, routeSource: "coordinator" }, () => state), /다른 작업/);
  assert.equal(submitted.length, 1);
});

test("권한과 경로 출처를 기록하기 전에 생성한 작업은 최초 페이로드 그대로 재확인한다", async () => {
  const { sdk, reqs, submitted } = host();
  const request = { ...task, needsHooks:true, expectedRoute:sol };
  await dispatchWorker(sdk, request, () => state);
  const original = reqs[0];
  delete original.metadata!["coordinator-board/dispatch-mode"];
  delete original.metadata!["coordinator-board/dispatch-route-source"];
  delete original.config.modeId;
  original.metadata!["coordinator-board/dispatch-intent"] = createHash("sha256").update(JSON.stringify([
    task.projectId, task.workspaceId, task.grade, task.title, task.prompt, true, sol.provider, sol.model, sol.effort,
  ])).digest("hex");
  const replay = await dispatchWorker(sdk, request, () => state);
  assert.equal(replay.sessionId, original.agentId);
  assert.equal("modeId" in replay, false);
  assert.equal(reqs.length, 1);
  assert.equal(submitted.length, 2);
});

test("명시한 경로의 실행기·모델·강도와 제외 목록을 확인한다", async () => {
  const { sdk, submitted } = host();
  const request: DispatchInput = { ...task, routeSource: "coordinator", expectedRoute: sol };
  await assert.rejects(dispatchWorker(sdk, request, () => ({ ...state, excludedProviders: ["codex"] })), /excluded provider/i);
  for (const expectedRoute of [
    { ...sol, provider: "missing" }, { ...sol, model: "missing" },
    { ...sol, model: "legacy" }, { ...sol, effort: "unsupported" },
  ]) {
    await assert.rejects(dispatchWorker(sdk, { ...request, expectedRoute }, () => state), /destination catalog/i);
  }
  assert.equal(submitted.length, 0);
});

test("명시한 경로에 필수 훅과 작업 권한 모드가 있어야 한다", async () => {
  const { sdk, submitted, daemon } = host();
  const request: DispatchInput = { ...task, routeSource: "coordinator" };
  const configured = { ...state, workerModeOverrides: { cursor: "auto-review" } };
  await assert.rejects(dispatchWorker(sdk, { ...request, needsHooks: true }, () => configured), /native hooks/i);
  await assert.rejects(dispatchWorker(sdk, request, () => state), /choose a worker permission mode/i);
  await assert.rejects(dispatchWorker(sdk, { ...request, expectedModeId: "another-mode" }, () => configured), /differs from the assignment/i);
  daemon.listProviderModes = async () => ({ modes: [] });
  await assert.rejects(dispatchWorker(sdk, request, () => configured), /could not verify.*worker permission mode/i);
  assert.equal(submitted.length, 0);
});

test("직접 저장한 실행기 기본 강도를 보존하고 추천 목록 밖의 기본 모델은 지원되는 high를 고른다", () => {
  const model = {...models[1],provider:"codex",model:"new-default",efforts:["low","high"],isDefault:true};
  assert.equal(resolveRoute("C", {}, [model])?.effort, "high");
  const saved = { provider:"codex",model:model.model, effort:null };
  assert.equal(resolveRoute("C", { C:[saved] }, [model])?.effort, null);
});

test("워크스페이스 목록은 페이지를 넘겨 관리 프로젝트의 준비된 작업 위치만 표시한다", async () => {
  const calls: (string | undefined)[] = [];
  const sdk = { workspaces: { list: async ({ page }: { page: { cursor?: string } }) => {
    calls.push(page.cursor);
    return page.cursor ? { entries: [{ ...workspace, title: "선택 가능" }], pageInfo: { hasMore: false, nextCursor: null } } :
      { entries: [{ ...workspace, id: "other", projectId: "other" }, { ...workspace, internal: true }, { ...workspace, setupStatus: "failed" }, { ...workspace, archivingAt: "now" }],
        pageInfo: { hasMore: true, nextCursor: "page-2" } };
  } } } as unknown as Parameters<typeof readManagedWorkspaces>[0];
  assert.deepEqual(await readManagedWorkspaces(sdk, []), []);
  assert.deepEqual(await readManagedWorkspaces(sdk, [workspace.projectId]), [{ id: workspace.id, projectId: workspace.projectId, title: "선택 가능" }]);
  assert.deepEqual(calls, [undefined, "page-2"]);
});

test("생성 결과를 잃은 뒤 세션 행만 보고 성공 처리하지 않고 같은 데몬 영수증을 다시 조회한다", async () => {
  const { sdk, daemon, reqs, submitted } = host();
  const create = daemon.createAgent;
  let reconcile = false;
  daemon.createAgent = async req => {
    const result = await create(req);
    if (!reconcile) throw new Error("첫 프롬프트 전송 확인 중 연결 끊김");
    return result;
  };
  await assert.rejects(dispatchWorker(sdk, task, () => state), /연결 끊김/);
  await assert.rejects(dispatchWorker(sdk, task, () => state), /연결 끊김/);
  reconcile = true;
  const result = await dispatchWorker(sdk, task, () => state);
  assert.equal(result.sessionId, reqs[0].agentId);
  assert.equal(reqs.length, 1);
  assert.equal(submitted.length, 3);
});

test("동시에 온 같은 요청은 한 작업과 첫 메시지에 연결된다", async () => {
  const { sdk, reqs, submitted } = host();
  const [a, b] = await Promise.all([
    dispatchWorker(sdk, task, () => state), dispatchWorker(sdk, task, () => state),
  ]);
  assert.deepEqual(a, b);
  assert.equal(reqs.length, 1);
  assert.equal(submitted.length, 2);
});

test("일부 모델 목록 장애는 다른 실행기를 막지 않고 전체 조회 장애를 모델 0개로 위장하지 않는다", async () => {
  const { sdk, daemon } = host();
  const list = daemon.listProviderModels;
  daemon.listProviderModels = async provider => {
    if (provider === "cursor") throw new Error("synthetic account diagnostic");
    return list(provider);
  };
  assert.deepEqual((await readCatalog(sdk)).map(m => m.provider), ["codex"]);
  daemon.listProviderModels = async () => { throw new Error("synthetic account diagnostic"); };
  await assert.rejects(readCatalog(sdk), /연결을 확인/);
});

test("the board's own candidates are listed best first, and the first one is what an unsaved grade uses", () => {
  const opus = { provider: "claude", model: "claude-opus-5-5", label: "Opus", efforts: ["high", "xhigh"], isDefault: true };
  const sonnet = { provider: "claude", model: "claude-sonnet-5-5", label: "Sonnet", efforts: ["medium", "high"], isDefault: false };
  const catalog = [...models, sonnet, opus];
  assert.deepEqual(recommendedRoutes("C", catalog), [
    sol, { provider: "claude", model: sonnet.model, effort: "high" },
    { provider: "claude", model: opus.model, effort: null }, gemini,
  ]);
  for (const grade of ["A", "B", "C", "D", "M"] as const) {
    assert.deepEqual(recommendedRoutes(grade, catalog)[0] ?? null, resolveRoute(grade, {}, catalog));
  }
  // Providers a grade does not accept are left out, and hooks narrow the list further.
  assert.deepEqual(recommendedRoutes("A", catalog).map(route => route.provider), ["claude", "codex"]);
  assert.deepEqual(recommendedRoutes("C", catalog, true).map(route => route.provider), ["codex", "claude", "claude"]);
  assert.deepEqual(recommendedRoutes("D", []), []);
  assert.deepEqual(recommendedRoutes("C", [models[0]]), [gemini]);
});

test("saved Codex routes follow an enabled account at each grade and keep the model and effort", () => {
  const second: RouteChoice = { ...sol, provider: "codex2" };
  const account = { ...models[1], codexAccountIds: ["codex", "codex2"],
    coordinatorMode: { id: "auto-review", label: "Auto review" } };
  const alternate = { ...account, provider: second.provider, workerAdapter: "codex" as const };
  const gateway = { ...models[1], provider: "gateway" };
  for (const grade of ["A", "B", "C", "D", "M"] as const) {
    assert.deepEqual(resolveRoute(grade, { [grade]: [sol] }, [alternate, gateway], true), second);
    assert.deepEqual(resolveRoute(grade, { [grade]: [second] }, [account, gateway], true), sol);
    assert.deepEqual(resolveRoute(grade, { [grade]: [sol] }, [account, alternate]), sol);
    assert.deepEqual(resolveRoute(grade, { [grade]: [second] }, [account, alternate]), second);
    assert.equal(resolveRoute(grade, { [grade]: [sol] }, [gateway]), null);
    assert.equal(resolveRoute(grade, { [grade]: [sol] }, [{ ...alternate, efforts: ["low"] }]), null);
    assert.equal(resolveRoute(grade, { [grade]: [sol] }, [{ ...alternate, model: "different-model" }]), null);
  }
  assert.deepEqual(resolveRoute("C", { C: [sol, gemini] }, [alternate, models[0]]), second);
  assert.deepEqual(resolveRoute("C", { C: [sol, gemini] }, [gateway, models[0]]), gemini);
  assert.equal(resolveRoute("M", { M: [sol] }, [{ ...alternate, coordinatorMode: null }]), null);
});

test("recommendations keep a disabled Codex account's model and effort ahead of later candidates", () => {
  const account = { ...models[1], provider: "codex2", isDefault: false, efforts: ["medium", "high"], codexAccountIds: ["codex", "codex2"],
    workerAdapter: "codex" as const, coordinatorMode: { id: "auto-review", label: "Auto review" } };
  const sonnet = { ...models[0], provider: "claude", model: "claude-sonnet-5-5", efforts: ["high"] };
  const defaultModel = { ...account, model: "a-different-default", isDefault: true };
  const gateway = { ...defaultModel, provider: "gateway", model: sol.model, codexAccountIds: undefined };
  const expected = { ...sol, provider: account.provider };
  assert.deepEqual(resolveRoute("C", {}, [gateway, sonnet, defaultModel, account]), expected);
  assert.deepEqual(resolveRoute("M", {}, [gateway, sonnet, defaultModel, account]), { ...expected, effort: "medium" });
  assert.deepEqual(resolveRoute("C", {}, [models[1], gateway, sonnet, defaultModel, account]), sol);
  assert.equal(resolveRoute("C", {}, [sonnet, defaultModel, { ...account, efforts: ["low"] }])?.provider, "claude");
});

test("worker creation follows the enabled Codex account and retry keeps the account originally used", async () => {
  for (const [disabled, enabled] of [["codex", "codex2"], ["codex2", "codex"]]) {
    for (const routeSource of [undefined, "coordinator"] as const) {
      const { sdk, daemon, reqs, submitted } = host();
      const config = { providers: { codex2: { extends: "codex", env: { CODEX_HOME: "/synthetic/codex2" } } } };
      const configured = { ...sdk, config: { ...sdk.config,
        get: async () => ({ config }) as Awaited<ReturnType<typeof sdk.config.get>>,
      } };
      daemon.listAvailableProviders = async () => ({
        providers: ["codex", "codex2"].map(provider => ({ provider, available: true })),
      });
      daemon.listProviderModels = async () => ({
        models: [{ id: sol.model, label: "Sol", isDefault: true, thinkingOptions: [{ id: "high" }] }],
      });
      const expectedRoute = { ...sol, provider: disabled };
      const request = { ...task, expectedRoute, routeSource, needsHooks: true, expectedModeId: "auto-review" };
      const scope = { ...state, routing: { C: [expectedRoute] },
        projectExcludedProviders: { [workspace.projectId]: [disabled] } };
      const result = await dispatchWorker(configured, request, () => scope);
      assert.deepEqual(result.route, { ...sol, provider: enabled });
      assert.equal(reqs[0].config.provider, enabled);
      assert.equal(reqs[0].config.model, sol.model);
      assert.equal(reqs[0].config.thinkingOptionId, "high");
      assert.deepEqual(await dispatchWorker(configured, request, () => state), result);
      assert.equal(submitted.length, 2);
      assert.equal(reqs.length, 1);
      const restored = await dispatchWorker(configured, { ...request, requestKey: "restored-account-request" },
        () => ({ ...scope, projectExcludedProviders: {} }));
      assert.deepEqual(restored.route, expectedRoute);
      assert.equal(reqs[1].config.provider, disabled);
    }
  }
});

test("enforced routing checks coordinator choices against the active project, including effort and hooks", async () => {
  const { sdk, submitted } = host();
  const project = {
    ...state, enforceWorkerRoutes: true, routing: { C: [sol] },
    projectConfigurations: { [task.projectId]: { activeId: "profile", configurations: [
      { id: "profile", name: "Profile", routes: { C: [gemini, sol] } },
    ] } },
  };
  const alternate = { ...task, expectedRoute: sol, routeSource: "coordinator" as const };
  await assert.rejects(dispatchWorker(sdk, alternate, () => project), /differs from the preview/);
  await assert.rejects(dispatchWorker(sdk, { ...alternate, needsHooks: true, expectedRoute: { ...sol, effort: null } },
    () => project), /differs from the preview/);
  assert.equal(submitted.length, 0);
  const result = await dispatchWorker(sdk, { ...alternate, needsHooks: true }, () => project);
  assert.deepEqual(result.route, sol);
});

test("enforcement preserves retries of a previously accepted coordinator choice", async () => {
  const { sdk, reqs } = host();
  const job = { ...task, expectedRoute: sol, routeSource: "coordinator" as const };
  const first = await dispatchWorker(sdk, job, () => state);
  const replay = await dispatchWorker(sdk, job, () => ({ ...state, enforceWorkerRoutes: true }));
  assert.deepEqual(replay, first);
  assert.equal(reqs.length, 1);
});
