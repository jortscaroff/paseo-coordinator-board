import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isBoardPhotoMessage, readSessionPhoto } from "../shared/session-photos";
import { listSentRequests } from "../shared/sent-requests";
import { photoDigest } from "../server/reply-photos";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { MAX_WORK_IMAGE_BYTES, MAX_WORK_IMAGES_BYTES, askDigest, changeProjectConfiguration, operationState, requestWork, setupCoordinator, setProviderInclusion, setWorkerMode, updateRouting } from "../shared/operations";
import { coordinatorPinSettings, pinCurrentCoordinator, setCoordinatorAutoPin } from "../shared/operations";
import type { DispatchInput, RouteChoice } from "../shared/dispatch";
import { setUsageRouting } from "../shared/usage-routing";
import { createOperations } from "../server/operations";
import { PreferenceStore } from "../server/preferences";

const paths: string[] = [];
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }); });

const route = { provider: "codex", model: "gpt-6.2-sol", effort: "high" };
const coordinatorRoute = { ...route, effort: "medium" };
const alternate = { provider: "cursor", model: "gemini-4-neon-high", effort: null };
const projectId = "managed-project";
const workspaceId = "managed-workspace";
const coordinator = "coordinator-A";
const job: DispatchInput = {
  projectId, workspaceId, title: "Test", prompt: "Synthetic task", grade: "C",
  expectedRoute: route, requestKey: "synthetic-job-01",
};
type CreateInput = { agentId: string; idempotencyKey: string; clientMessageId: string; parent: string; config: { provider: string; modeId?: string; options?: { auto_accept?: boolean; service_tier?: string } }; prompt: string; metadata: Record<string, unknown> };
type Rpc = { name: string; input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown } };
type Callback = (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>;
const page = <T,>(entries: T[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });

// This fixture has no host registry, networking, transcripts, or model executor.
function scenario(facts?: Parameters<typeof createOperations>[2]) {
  const dir = mkdtempSync(join(tmpdir(), "board-coordinator-operations-"));
  paths.push(dir);
  const store = new PreferenceStore(join(dir, "scope.json"));
  store.change(s => { s.projects = [projectId]; s.coordinator = coordinator; });
  const workspaces = [
    { id: workspaceId, projectId, title: "관리 공간", name: "managed", projectDisplayName: "예제 프로젝트", workspaceDirectory: "/synthetic/selected" },
    { id: "other-space", projectId: "other-project", title: "다른 공간", name: "other", projectDisplayName: "예제 프로젝트", workspaceDirectory: "/synthetic/other" },
  ];
  const nativePins = new Map<string, string>();
  const sessions = new Map<string, CreateInput>();
  const sessionWorkspaces = new Map<string, string>();
  const sent: { agentId: string; text: string; messageId: string }[] = [];
  // Sent messages show up in a session's conversation only once `visible` is set.
  const history = { visible: false };
  const events: string[] = [];
  const activity = { quotas: {} as Record<string,number>, modes: [{id:"auto",label:"Default Permissions"}, {id:"auto-review",label:"Auto-review"}], beforeModelList: () => {}, providers: ["codex", "cursor"], hiddenProjects: new Set<string>() };
  const runtime = { supportsToolInvocations:true, supportsMcpServers:true };
  const speed = { ultrafast: true, error: false, extraModel: "" };
  const paseo = {
    projects: { list: async () => ({projects: workspaces.filter(w => !activity.hiddenProjects.has(w.projectId)).map(w => ({projectId: w.projectId, projectDisplayName: w.projectDisplayName, projectRootPath: w.workspaceDirectory}))}) },
    workspaces: {
      open: async () => ({
        id: workspaceId, current: () => ({ title: "코디네이터 운영" }),
        agents: { create: async (input: CreateInput) => { sessions.set(input.agentId,input); } },
      }),
      list: async () => { events.push("workspaces.list"); return page(workspaces); },
      ref: (id: string) => ({ refresh: async () => {
        const workspace = workspaces.find(w => w.id === id);
        return workspace ? {...workspace, pinnedAt: nativePins.get(id) ?? null} : null;
      }, setPinned: async (pin: boolean) => { expect(pin).toBe(true); events.push("workspace.pin:" + id); nativePins.set(id, "native-pin"); return { pinnedAt: "native-pin" }; },
        agents: { create: async (input: CreateInput) => {
          events.push("workspace.agents.create");
          const receipt = sessions.get(input.agentId);
          if (receipt) expect(input).toEqual(receipt);
          else {
            sessions.set(input.agentId, input);
            sessionWorkspaces.set(input.agentId, id);
          }
          return { id: input.agentId, workspaceId: id };
        } } }),
    },
    agents: {
      list: async () => page([{ agent: {id:coordinator, workspaceId, title:"운영 세션", status:"idle", pendingPermissions:[], updatedAt:"2026-11-22T01:00:00Z"}, project:{projectKey:projectId,projectName:"예제 프로젝트"} }]),
      ref: (id: string) => ({ refresh: async () => {
        if (id === coordinator) return {agent: {id, workspaceId, status:"idle", activeTurn:null, pendingPermissions:[]}};
        const existing = sessions.get(id);
        return existing ? {agent: {id, workspaceId: sessionWorkspaces.get(id) ?? workspaceId, provider:existing.config.provider.split("/", 1)[0], options:existing.config.options,
          capabilities:runtime, currentModeId: existing.config.modeId, status:"idle", pendingPermissions:[], metadata: existing.metadata,
          persistence: existing.config.provider.startsWith("alternate-codex/") ? {provider:"alternate-codex", metadata:{provider:"codex"}} : null,
        }} : null;
      }, send: async (text: string, options: {messageId: string}) => { sent.push({agentId:id, text, messageId:options.messageId}); },
      timeline: { refetch: async () => page(history.visible ? sent.filter(m => m.agentId === id)
        .map(m => ({item: {type: "user_message", messageId: m.messageId, text: m.text}})) : []) } }),
    },
    providers: {
      listUsage: async () => ({requestId:"usage",fetchedAt:new Date().toISOString(),providers:Object.entries(activity.quotas).map(([providerId,remainingPct])=>({
        providerId,displayName:providerId,status:"available",planLabel:null,windows:[{id:"weekly",label:"Weekly",remainingPct}],
      }))}),
      listAvailable: async () => { events.push("providers.list"); return {providers: activity.providers.map(provider => ({provider,available:provider !== "offline"}))}; },
      listModes: async () => ({modes:activity.modes}),
      listControls: async ({provider}: {provider: string}) => ({
        ...(speed.error && {error: "synthetic lookup error"}),
        controls: provider.startsWith("codex/") ? [{
          type: "select", key: "service_tier", label: "Speed",
          choices: [{value:"default",label:"Normal"},{value:"flex",label:"Flex"},{value:"priority",label:"Fast"}, ...(speed.ultrafast ? [{value:"ultrafast",label:"Ultrafast"}] : [])],
        }] : [],
      }),
      snapshot: async () => ({entries: [{provider: "custom-agent", label: "My Code Studio"}]}),
      listModels: async (provider: string) => {
        activity.beforeModelList();
        if (provider === "broken") throw new Error("private fixture message");
        if (provider === "empty") return {models:[]};
        if (provider === "custom-agent") return {models:[{id:"custom/v1", label:"My model"}]};
        const model = provider === "codex" ? route : alternate;
        return { models: [
          {id: model.model, label: "Fixture", thinkingOptions: model.effort ? [{id: model.effort}, {id: coordinatorRoute.effort}] : [], isDefault: true},
          ...(provider === "codex" && speed.extraModel ? [{id:speed.extraModel,label:"Other model"}] : []),
        ] };
      },
    },
  };
  const ops = createOperations(store, join(dir, "workspace"), facts);
  const handlers = new Map<string, Callback>();
  ops.register({ handle: (contract: Rpc, handler: Callback) => { handlers.set(contract.name,handler); } } as unknown as PluginServerContext);
  async function call(definition: Rpc, input: unknown, sdk: unknown = paseo) {
    const result = await handlers.get(definition.name)!(definition.input.parse(input), { paseo:sdk });
    return definition.output.parse(result) as any;
  }
  async function tool(name: string, input: unknown, caller = coordinator, sdk: unknown = paseo) {
    const t = ops.tools.find(t => t.name === name)!;
    const output = await t.execute(t.input.parse(input) as never, { paseo: sdk, agent: { id: caller } } as unknown as PluginHandlerContext & {agent: {id: string}});
    return JSON.parse(output.text);
  }
  return { handlers, events, sessions, sent, history, activity, runtime, speed, store, call, tool, dir, paseo };
}

test("initial setup requests only the diagnostics needed for its coordinator preview", async () => {
  const s = scenario();
  s.activity.providers.push("custom-agent");
  const calls = { labels: 0, usage: 0, projects: 0 };
  const providers = s.paseo.providers;
  const sdk = { projects: { list: () => { calls.projects++; return s.paseo.projects.list(); } }, providers: {
    ...providers,
    snapshot: () => { calls.labels++; return providers.snapshot(); },
    listUsage: () => { calls.usage++; return providers.listUsage(); },
  } };
  s.store.change(scope => { scope.coordinator = null; scope.usageRouting = false; });
  const preview = await s.call(operationState, { view: "setup" }, sdk);
  expect(calls).toEqual({ labels: 0, usage: 0, projects: 0 });
  expect(preview.usage).toBeUndefined();
  expect(preview.routingProjects).toBeUndefined();
  expect(preview.coordinatorMode?.id).toBe("auto-review");

  s.store.change(scope => { scope.usageRouting = true; });
  await s.call(operationState, { view: "setup" }, sdk);
  expect(calls).toEqual({ labels: 0, usage: 1, projects: 0 });
  s.store.change(scope => { scope.routing.M = [route]; });
  await s.call(operationState, { view: "setup" }, sdk);
  expect(calls).toEqual({ labels: 0, usage: 1, projects: 0 });

  const settings = await s.call(operationState, {}, sdk);
  expect(calls).toEqual({ labels: 1, usage: 2, projects: 1 });
  expect(settings.usage).toBeDefined();
  expect(settings.providers.find((p: { id: string }) => p.id === "custom-agent")?.label).toBe("My Code Studio");
});

test("settings keep board defaults when Paseo cannot list projects", async () => {
  const s = scenario();
  s.store.change(scope => {
    scope.workerModeOverrides = { codex: "auto-review" };
    scope.routing.C = [alternate];
    scope.projectRouting[projectId] = { C: [route] };
  });
  const healthy = await s.call(operationState, {});
  const sdk = { ...s.paseo, projects: { list: async () => { throw Error("offline"); } } };
  const partial = await s.call(operationState, {}, sdk);
  expect(partial.routingProjectsUnavailable).toBe(true);
  expect(partial.routingProjects).toBeUndefined();
  expect(partial.projectRouting).toBeUndefined();
  expect(partial.projectExcludedProviders).toBeUndefined();
  for (const field of ["routing", "workerModeOverrides", "catalog", "providers", "usage", "displayUsage", "revision"]) {
    expect(partial[field]).toEqual(healthy[field]);
  }
  expect((await s.call(operationState, {})).projectRouting[projectId]).toEqual({ C: [route] });
});

test("worker permission preferences apply to new sessions, retain creation receipts and cannot be elevated by an assignment", async () => {
  const s = scenario();
  s.activity.modes.push({id:"full-access",label:"Full Access"});
  const unrestricted = {...job, expectedModeId:"full-access"};
  await expect(s.tool("assign_board_worker",{job:unrestricted})).rejects.toThrow(/미리보기/);
  expect(s.sessions.size).toBe(0);
  const first = await s.tool("assign_board_worker",{job});
  expect(s.sessions.get(first.sessionId)?.config.modeId).toBe("auto-review");
  await s.call(setWorkerMode, {provider:"codex", modeId:"full-access", expectedRevision:0});
  const plan = await s.tool("plan_board_assignment",{});
  expect(plan.routes.find(r=>r.grade === "C")).toMatchObject({expectedModeId:"full-access"});
  const second = await s.tool("assign_board_worker",{job:{...unrestricted, requestKey:"synthetic-different-job"}});
  expect(s.sessions.get(second.sessionId)?.config.modeId).toBe("full-access");
  expect(await s.tool("assign_board_worker",{job})).toEqual(first);
  await expect(s.call(setWorkerMode, {provider:"codex", modeId:null, expectedRevision:0})).rejects.toThrow(/바뀌/);
  await s.call(setWorkerMode, {provider:"codex", modeId:null, expectedRevision:1});
  expect(s.sessions.get(second.sessionId)?.config.modeId).toBe("full-access");
  expect(s.store.read().workerModeOverrides).toEqual({});
});

test("a custom provider alias receives the mode explicitly selected for that host", async () => {
  const s = scenario();
  const provider = "studio-claude";
  s.activity.providers = [provider];
  s.activity.modes = [{id:"auto",label:"Auto mode"},{id:"default",label:"Always Ask"}];
  const expectedRoute = {provider, model:alternate.model, effort:null};
  await s.call(setWorkerMode, {provider,modeId:"auto",expectedRevision:0});
  expect((await s.call(operationState,{})).workerModeOverrides).toEqual({[provider]:"auto"});
  const worker = await s.tool("assign_board_worker",{job:{...job,expectedRoute}});
  expect(s.sessions.get(worker.sessionId)?.config.modeId).toBe("auto");
});

test("named project configurations can assign the same Codex model through different accounts", async () => {
  const s = scenario();
  const second = "alternate-codex";
  const gateway = "custom-gateway";
  const secondRoute = { ...route, provider: second };
  const gatewayRoute = { ...alternate, provider: gateway };
  s.activity.providers = ["codex", second, gateway];
  const sdk = {
    ...s.paseo,
    config: { get: async () => ({ config: { providers: {
      [second]: { extends: "codex" },
      [gateway]: { extends: "codex", models: [{ id: gatewayRoute.model, label: "Gateway" }] },
    } } }) },
    providers: {
      ...s.paseo.providers,
      listModels: (provider: string) => s.paseo.providers.listModels(provider === second ? "codex" : provider),
    },
  };
  const edit = (candidates: RouteChoice[], expectedRevision: number) =>
    s.call(updateRouting, { projectId, grade: "A", candidates, expectedRevision }, sdk);
  await edit([route], 0);
  await s.call(changeProjectConfiguration, { action: "create", projectId, name: "Second account", expectedRevision: 1 }, sdk);
  await expect(edit([gatewayRoute], 2)).rejects.toThrow(/등급/);
  await edit([secondRoute, route], 2);

  const assign = async (provider: string) => {
    const plan = await s.tool("plan_board_assignment", { projectId, needsHooks: true }, coordinator, sdk);
    const preview = plan.routes.find(entry => entry.grade === "A");
    expect(preview).toMatchObject({ route: { ...route, provider }, expectedModeId: "auto-review" });
    const worker = await s.tool("assign_board_worker", { job: { ...job, grade: "A", needsHooks: true,
      expectedRoute: preview.route, expectedModeId: preview.expectedModeId, requestKey: "synthetic-job-" + provider } }, coordinator, sdk);
    expect(s.sessions.get(worker.sessionId)?.config).toMatchObject({ provider: provider + "/" + route.model, modeId: "auto-review" });
    return worker.sessionId;
  };
  const secondWorker = await assign(second);
  await s.call(changeProjectConfiguration, { action: "select", projectId, id: null, expectedRevision: 3 }, sdk);
  expect(await assign("codex")).not.toBe(secondWorker);
  expect(s.sessions.get(secondWorker)?.config.provider).toBe(second + "/" + route.model);
});

test("Claude workers request advertised Auto and never silently fall back to Always Ask or Bypass", async () => {
  const s = scenario();
  const expectedRoute = {provider:"claude",model:alternate.model,effort:null};
  s.activity.providers = ["claude"];
  s.activity.modes = [{id:"default",label:"Always Ask"}, {id:"bypassPermissions",label:"Bypass"}];
  const assign = () => s.tool("assign_board_worker",{job:{...job,expectedRoute}});
  await expect(assign()).rejects.toThrow(/auto/);
  await expect(s.call(setWorkerMode, {provider:"claude",modeId:"bypassPermissions",expectedRevision:0})).rejects.toThrow(/권한/);
  expect(s.sessions.size).toBe(0);
  s.activity.modes.push({id:"auto", label:"Auto mode"});
  const result = await assign();
  expect(result.modeId).toBe("auto");
  expect(s.sessions.get(result.sessionId)?.config.modeId).toBe("auto");
});

test("digest requests follow the board language and older clients default to Korean", async () => {
  const s = scenario();
  await s.call(askDigest, { coordinator, requestKey: "digest-backward-compatible" });
  await s.call(askDigest, { coordinator, requestKey: "digest-english-language", language: "en" });
  expect(s.sent.map(message => message.agentId)).toEqual([coordinator, coordinator]);
  expect(s.sent[0].text).toContain("조회와 분류");
  expect(s.sent[1].text).toContain("in English");
  expect(s.sent[1].text).toContain("read_board_conversation");
  expect(s.sessions.size).toBe(0);
});

test("the board forwards the person's words only to the current coordinator; it does not create a worker", async () => {
  const s = scenario();
  const text = "선택한 프로젝트의 다음 작업을 검토해서 나눠 주세요.";
  const input = {coordinator, text, requestKey:"human-request-01"};
  await s.call(requestWork, input);
  await s.call(requestWork, input);
  expect(s.sent[0]).toMatchObject({agentId:coordinator, text});
  expect(s.sent[1]).toEqual(s.sent[0]);
  expect(s.sessions.size).toBe(0);
  await expect(s.call(requestWork, {...input, coordinator:"different-session"})).rejects.toThrow(/코디네이터/);
  expect(s.sent).toHaveLength(2);
});

test("work requests steer running coordinator profiles by their recorded implementation", async () => {
  const s = scenario();
  const text = "Check the build.";
  const input = { coordinator, text, requestKey: "profile-work-request" };
  const digest = { coordinator, requestKey: "profile-digest-request" };
  const sent: { text: string; activeTurnBehavior: string; messageId: string }[] = [];
  const active = {
    id: coordinator, status: "running", activeTurn: { id: "turn" }, pendingPermissions: Array<{ id: string }>(),
  };
  function withCoordinator(agent: typeof active & {
    provider: string;
    persistence?: { provider: string; metadata: { provider: string } };
    attentionReason?: string;
  }) {
    return {
      ...s.paseo,
      agents: { ref: () => ({
        refresh: async () => ({ agent }),
        send: async (text: string, options: { activeTurnBehavior: string; messageId: string }) => {
          sent.push({ text, ...options });
        },
      }) },
    };
  }
  for (const [provider, implementation] of [["work-profile", "codex"], ["second-account", "claude"]]) {
    const agent = { ...active, provider, persistence: { provider, metadata: { provider: implementation } } };
    await expect(s.call(requestWork, input, withCoordinator(agent))).resolves.toEqual({ ok: true });
    await expect(s.call(askDigest, digest, withCoordinator(agent))).rejects.toThrow();
    await expect(s.call(requestWork, input, withCoordinator({ ...agent, attentionReason: "permission" }))).rejects.toThrow();
    await expect(s.call(requestWork, input, withCoordinator({ ...agent, attentionReason: "error" }))).rejects.toThrow();
    await expect(s.call(requestWork, input, withCoordinator({ ...agent, pendingPermissions: [{ id: "permission" }] }))).rejects.toThrow();
  }
  await expect(s.call(requestWork, input, withCoordinator({ ...active, provider: "codex-profile" }))).rejects.toThrow();
  expect(sent).toHaveLength(2);
  expect(sent[0]).toMatchObject({ text, activeTurnBehavior: "steer" });
  expect(sent[1]).toEqual(sent[0]);
});

// A real one-pixel image in each accepted wire format.
const png = {mimeType:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mOYvLAHAAOLAcF4E9p3AAAAAElFTkSuQmCC"};
const webp = {mimeType:"image/webp",data:"UklGRi4AAABXRUJQVlA4ICIAAABwAQCdASoBAAEAAUAmJZQCdAFAAAD+67eowmknPaRBAAAA"};
const jpeg = {mimeType:"image/jpeg",data:"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAA//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ALQABv/Z"};

test("photo-only work requests reach the installed SDK wire encoder, and an uncertain delivery retries the same image blocks and ID",async()=>{
  const s=scenario();
  const input={coordinator,text:"",requestKey:"sdk-photos-request",images:[png,webp,jpeg]};
  const messages: any[]=[];
  const transport={
    getLastServerInfoMessage:()=>null,
    fetchAgent:async()=>({agent:{id:coordinator,status:"idle",pendingPermissions:[]}}),
    createRequestId:()=>"fixture-transport-id",
    sendAgentMessage:DaemonClient.prototype.sendAgentMessage,
    sendRequest:async ({message}: {message:unknown})=>{
      messages.push(message);
      if(messages.length===1) throw Error("lost acknowledgment");
      return {accepted:true};
    },
  };
  const sdk=createPaseoApi(transport as unknown as DaemonClient);
  try {
    await expect(s.call(requestWork,input,sdk)).rejects.toThrow("lost acknowledgment");
    for(const patch of [{images:[webp,png,jpeg]},{images:[webp]},{images:[],text:"replacement"}]) {
      await expect(s.call(requestWork,{...input,...patch},sdk)).rejects.toThrow(/새 요청/);
    }
    await s.call(requestWork,input,sdk);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({type:"send_agent_message_request",agentId:coordinator,text:"",images:input.images});
    expect(messages[1].messageId).toBe(messages[0].messageId);
    expect(messages[1].images).toEqual(messages[0].images);
    expect(isBoardPhotoMessage(messages[0].messageId)).toBe(true);
    const lookup = {sessionId: coordinator, messageId: messages[0].messageId, index: 0};
    for (const [index, image] of input.images.entries()) {
      expect(await s.call(readSessionPhoto, {...lookup, index})).toEqual({count: 3, image});
    }
    expect(await s.call(readSessionPhoto, {...lookup, sessionId: "other-session"})).toEqual({count: 0, image: null});
    expect(await s.call(readSessionPhoto, {...lookup, index: 3})).toEqual({count: 3, image: null});
    await s.call(requestWork,{...input,requestKey:"new-photos-request",text:"Review these",images:[png]},sdk);
    expect(messages[2]).toMatchObject({text:"Review these",images:[png]});
    const persisted=readFileSync(join(s.dir,"scope.json"),"utf8");
    for(const image of input.images) expect(persisted).not.toContain(image.data);
  } finally {await sdk.dispose();}
});

test("retries of photo requests reserved by a previous plugin keep the submitted ID", async () => {
  const s = scenario();
  const input = {coordinator, text: "Photo", requestKey: "old-photo-request", images: [png]};
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const h = hash([coordinator, input.requestKey, input.text, [photoDigest(png)]]);
  const legacy = [h.slice(0,8), h.slice(8,12), "4"+h.slice(13,16), "8"+h.slice(17,20), h.slice(20,32)].join("-");
  s.store.change(scope => { scope.workRequestIds[hash([coordinator, input.requestKey])] = legacy; });
  await s.call(requestWork, input);
  expect(s.sent[0].messageId).toBe(legacy);
});

test("work requests reject malformed, mislabeled and oversized photos without reserving a key or sending",async()=>{
  const s=scenario(),input={coordinator,text:"",requestKey:"invalid-work-photos"};
  const photoOfSize=(bytes:number)=>({...png,data:Buffer.alloc(bytes).toString("base64")});
  const full=photoOfSize(MAX_WORK_IMAGE_BYTES);
  for(const images of [[],[{...png,mimeType:"image/svg+xml"}],[{...png,data:png.data+"!"}],[{...png,data:"data:image/png;base64,"+png.data}],
    [{...png,data:webp.data}],[{...png,data:"YWJjZA=="}],[png,png,png,png,png],[photoOfSize(MAX_WORK_IMAGE_BYTES+1)],
    [full,full,photoOfSize(MAX_WORK_IMAGES_BYTES-2*MAX_WORK_IMAGE_BYTES+1)]]) {
    await expect(s.call(requestWork,{...input,images})).rejects.toThrow();
  }
  expect(s.sent).toHaveLength(0);
  expect(s.store.read().workRequestIds).toEqual({});
});

test("competing photo drafts cannot reuse a coordinator work request key",async()=>{
  const s=scenario(), input={coordinator,text:"Review",requestKey:"competing-photo-drafts"};
  const results=await Promise.allSettled([s.call(requestWork,{...input,images:[png]}),s.call(requestWork,{...input,images:[webp]})]);
  expect(results.map(r=>r.status).sort()).toEqual(["fulfilled","rejected"]);
  expect(s.sent).toHaveLength(1);
  expect((await s.call(listSentRequests, {})).requests.map((request: {messageId: string}) => request.messageId)).toEqual([s.sent[0].messageId]);
});

test("a sent work request stays on the board with its text, photos, coordinator and delivery", async () => {
  const s = scenario();
  const input = {coordinator, text: "Review the release notes and split the work.", requestKey: "history-request-01", images: [png]};
  await s.call(requestWork, input);
  const [request] = (await s.call(listSentRequests, {})).requests;
  expect(request).toMatchObject({coordinatorId: coordinator, messageId: s.sent[0].messageId, text: input.text, photoCount: 1, status: "sent"});
  expect(await s.call(readSessionPhoto, {sessionId: coordinator, messageId: request.messageId, index: 0})).toEqual({count: 1, image: png});
  s.history.visible = true;
  expect((await s.call(listSentRequests, {})).requests).toEqual([{...request, status: "delivered"}]);
  // A retry of the same request is the same entry, at the time it was first sent.
  await s.call(requestWork, input);
  expect((await s.call(listSentRequests, {})).requests).toEqual([{...request, status: "delivered"}]);
  await s.call(requestWork, {coordinator, text: "Then check the links.", requestKey: "history-request-02"});
  expect((await s.call(listSentRequests, {})).requests.map((entry: {text: string}) => entry.text)).toEqual(["Then check the links.", input.text]);
});

test("a request with a platform and host is kept and confirmed as the text the coordinator received", async () => {
  const s = scenario();
  await s.call(requestWork, {coordinator, text: "Run the desktop smoke test.", requestKey: "history-placed-01", platform: "linux", host: "build-host-a"});
  expect(s.sent.map(m => m.text)).toEqual(['Run the desktop smoke test.\n\nplatform: linux\nhost: "build-host-a"']);
  const [request] = (await s.call(listSentRequests, {})).requests;
  expect(request).toMatchObject({text: s.sent[0].text, status: "sent"});
  s.history.visible = true;
  expect((await s.call(listSentRequests, {})).requests).toEqual([{...request, status: "delivered"}]);
});

test("a request whose delivery was lost stays unconfirmed until it is seen or retried; a refused request is never listed", async () => {
  const s = scenario();
  const input = {coordinator, text: "Draft the migration plan.", requestKey: "history-lost-01"};
  const ref = s.paseo.agents.ref;
  const lost = {...s.paseo, agents: {...s.paseo.agents, ref: (id: string) => ({...ref(id), send: async (text: string, options: {messageId: string}) => {
    s.sent.push({agentId: id, text, messageId: options.messageId});
    throw Error("lost acknowledgment");
  }})}};
  await expect(s.call(requestWork, input, lost)).rejects.toThrow("lost acknowledgment");
  expect((await s.call(listSentRequests, {})).requests.map((entry: {status: string}) => entry.status)).toEqual(["pending"]);
  s.history.visible = true;
  expect((await s.call(listSentRequests, {})).requests.map((entry: {status: string}) => entry.status)).toEqual(["delivered"]);
  s.history.visible = false;
  await expect(s.call(requestWork, {...input, requestKey: "history-lost-02"}, lost)).rejects.toThrow("lost acknowledgment");
  await s.call(requestWork, {...input, requestKey: "history-lost-02"});
  expect((await s.call(listSentRequests, {})).requests.map((entry: {status: string}) => entry.status)).toEqual(["sent", "delivered"]);
  await expect(s.call(requestWork, {...input, coordinator: "different-session", requestKey: "history-refused"})).rejects.toThrow(/코디네이터/);
  expect((await s.call(listSentRequests, {})).requests).toHaveLength(2);
});

test("a history that cannot be written never stops a work request", async () => {
  const s = scenario();
  mkdirSync(join(s.store.directory, "sent-requests.json"));
  await s.call(requestWork, {coordinator, text: "Still deliver this.", requestKey: "history-unwritable"});
  expect(s.sent.map(m => m.text)).toEqual(["Still deliver this."]);
});

test("coordinator previews its managed workspaces and live route; no worker-create RPC is exposed to a card", async () => {
  const s = scenario();
  expect(s.handlers.has("board.assign-worker")).toBe(false);
  expect(s.handlers.has("board.remote-project")).toBe(false);
  const plan = await s.tool("plan_board_assignment", {});
  expect(plan.workspaces.map(w => w.id)).toEqual([workspaceId]);
  expect(plan.routes.find(r => r.grade === "C").route).toEqual(route);
  expect(s.sessions.size).toBe(0);
});

test("a saved C-grade route reaches the actual worker, the local coordinator is parent, and retries are idempotent", async () => {
  const s = scenario();
  const prefs = {grade:"C", candidates:[alternate], expectedRevision:0};
  await s.call(updateRouting, prefs);
  await expect(s.call(updateRouting, prefs)).rejects.toThrow(/배정표/);
  const state = await s.call(operationState, {});
  expect(state.routing.C).toEqual([alternate]);
  expect(state.revision).toBe(1);
  const plan = await s.tool("plan_board_assignment",{});
  const selected = plan.routes.find(r => r.grade === "C").route;
  expect(selected).toEqual(alternate);
  const withHooks = await s.tool("plan_board_assignment",{needsHooks:true});
  expect(withHooks.routes.find(r => r.grade === "C").route).toBeNull();
  await expect(s.tool("assign_board_worker",{job})).rejects.toThrow(/미리보기/);
  const input = {job:{...job, expectedRoute:selected}};
  const receipt = await s.tool("assign_board_worker",input);
  expect(await s.tool("assign_board_worker",input)).toEqual(receipt);
  expect(s.sessions.size).toBe(1);
  expect(s.sessions.get(receipt.sessionId)).toMatchObject({parent: coordinator, config: {provider: "cursor/gemini-4-neon-high"}, prompt: job.prompt});
});

test("routing settings return the current managed catalog and its overrides together", async () => {
  const s = scenario();
  const other = "other-project";
  const sessionOnly = "session-only-project";
  s.store.change(scope => {
    scope.projects.push(sessionOnly);
    scope.projectRouting = { [projectId]: { D: [route] }, [other]: { D: [alternate] }, [sessionOnly]: { D: [route] } };
    scope.projectExcludedProviders = { [projectId]: ["cursor"], [other]: ["codex"], [sessionOnly]: ["codex"] };
  });
  const initial = await s.call(operationState, {});
  expect(initial.routingProjects).toEqual([{ id: projectId, title: "예제 프로젝트", path: "/synthetic/selected" }]);
  expect(initial.projectRouting).toEqual({ [projectId]: { D: [route] } });
  expect(initial.projectExcludedProviders).toEqual({ [projectId]: ["cursor"] });
  await expect(s.call(updateRouting, { projectId: sessionOnly, grade: "D", candidates: [], expectedRevision: 0 })).rejects.toThrow(/Project not found/);
  await expect(s.tool("plan_board_assignment", { projectId: sessionOnly })).rejects.toThrow(/Managed project not found/);

  const sdk = { ...s.paseo, projects: { list: async () => {
    const catalog = await s.paseo.projects.list();
    s.store.change(scope => { scope.projects = [other, sessionOnly]; });
    return catalog;
  } } };
  const updated = await s.call(operationState, {}, sdk);
  expect(updated.routingProjects).toEqual([{ id: other, title: "예제 프로젝트", path: "/synthetic/other" }]);
  expect(updated.projectRouting).toEqual({ [other]: { D: [alternate] } });
  expect(updated.projectExcludedProviders).toEqual({ [other]: ["codex"] });

  s.store.change(scope => { scope.projects.push(projectId); });
  s.activity.hiddenProjects.add(other);
  const plan = await s.tool("plan_board_assignment", {});
  expect(plan.projects.map(p => p.id)).toEqual([projectId]);
  expect(plan.workspaces.map(w => w.projectId)).toEqual([projectId]);
});

test("project overrides persist per grade and reset to the latest board defaults", async () => {
  const s = scenario();
  const save = (grade: string, candidates: unknown[], expectedRevision: number, id?: string) =>
    s.call(updateRouting, { grade, candidates, expectedRevision, ...(id && { projectId: id }) });
  expect((await s.call(operationState, {})).projectRouting).toEqual({});
  await save("M", [route], 0);
  await save("C", [route], 1);
  await save("C", [alternate, route], 2, projectId);
  await save("D", [route], 3, projectId);
  await expect(save("C", [], 3, projectId)).rejects.toThrow(/배정표/);
  await expect(save("M", [route], 4, projectId)).rejects.toThrow();
  await expect(save("C", [route], 4, "other-project")).rejects.toThrow(/프로젝트/);
  s.store.change(scope => { scope.projects.push("unknown-project"); });
  await expect(save("C", [route], 4, "unknown-project")).rejects.toThrow(/프로젝트/);
  await save("C", [route, alternate], 4);
  expect((await s.call(operationState, {})).projectRouting).toEqual({
    [projectId]: { C: [alternate, route], D: [route] },
  });
  await save("C", [], 5, projectId);
  const state = await s.call(operationState, {});
  expect(state.projectRouting).toEqual({ [projectId]: { D: [route] } });
  expect(state.routing).toMatchObject({ C: [route, alternate], M: [route] });
  expect(state.coordinatorMode?.id).toBe("auto-review");
  const scoped = await s.tool("plan_board_assignment", { projectId });
  expect(scoped.routes.find(r => r.grade === "C").route).toEqual(route);
  await save("D", [], 6, projectId);
  expect(s.store.read().projectRouting).toEqual({});
});

test("a project configuration changes preview and new dispatch while preserving the default, other projects and prior receipts", async () => {
  const s = scenario();
  s.store.change(scope => {
    scope.projects.push("other-project");
    scope.projectRouting = { [projectId]: { C: [route] } };
  });
  const change = changeProjectConfiguration;
  const settings = () => s.call(operationState, {});
  const original = await settings();
  await s.call(change, { projectId, action: "create", name: "Fast", expectedRevision: original.revision });
  const created = await settings();
  const id = created.projectConfigurations[projectId].activeId;
  expect(created.projectRouting[projectId].C).toEqual([route]);
  await s.call(updateRouting, {projectId, grade: "C", candidates: [alternate], expectedRevision: created.revision});
  const configured = await settings();
  expect(configured.projectRouting[projectId].C).toEqual([alternate]);
  const plan = await s.tool("plan_board_assignment", {});
  expect(plan.projects.find(p => p.id === projectId)?.routes).toContainEqual({grade:"C",route:alternate});
  expect(plan.projects.find(p => p.id === "other-project")?.routes.find(r => r.grade === "C")?.route).toEqual(route);
  await expect(s.tool("assign_board_worker", {job})).rejects.toThrow(/미리보기/);
  const input = {job: {...job, expectedRoute: alternate}};
  const receipt = await s.tool("assign_board_worker", input);
  expect(receipt.route).toEqual(alternate);
  await s.call(change, { projectId, action: "select", id: null, expectedRevision: configured.revision });
  expect((await settings()).projectRouting[projectId].C).toEqual([route]);
  await expect(s.call(updateRouting, {projectId, grade:"C", candidates:[], expectedRevision:configured.revision})).rejects.toThrow(/바뀌었습니다/);
  expect(await s.tool("assign_board_worker", input)).toEqual(receipt);
  const restored = await settings();
  await s.call(change, { projectId, action: "select", id, expectedRevision: restored.revision });
  expect((await settings()).projectRouting[projectId].C).toEqual([alternate]);
  expect(s.store.read().projectRouting[projectId].C).toEqual([route]);
});

test("project configurations set the first worker prompt's speed and replay the original creation options", async () => {
  const s = scenario();
  const settings = () => s.call(operationState, {});
  const change = (input: Record<string, unknown>, expectedRevision: number) =>
    s.call(changeProjectConfiguration, { projectId, ...input, expectedRevision });
  await change({action:"set-speed", speed:"fast"}, 0);
  const initial = await settings();
  expect(initial.projectConfigurations[projectId].workerSpeed).toBe("fast");
  await change({action:"create", name:"Launch"}, initial.revision);
  const copied = await settings();
  expect(copied.projectConfigurations[projectId].workerSpeed).toBe("fast");
  await change({action:"set-speed", speed:"ultrafast"}, copied.revision);
  await expect(change({action:"set-speed", speed:"default"}, copied.revision)).rejects.toThrow(/Routing changed/);
  const first = await s.tool("assign_board_worker", {job});
  expect(s.sessions.get(first.sessionId)).toMatchObject({prompt:job.prompt, config:{options:{service_tier:"ultrafast"}}});
  const saved = await settings();
  await change({action:"select", id:null}, saved.revision);
  expect(await s.tool("assign_board_worker", {job})).toEqual(first);
  const next = await s.tool("assign_board_worker", {job:{...job, requestKey:"synthetic-job-02"}});
  expect(s.sessions.get(next.sessionId)?.config.options?.service_tier).toBe("priority");
});

test("worker speed uses Normal for an unsupported tier and stops before launch if speed lookup fails", async () => {
  const s = scenario();
  s.speed.ultrafast = false;
  await s.call(changeProjectConfiguration, {projectId, action:"set-speed", speed:"ultrafast", expectedRevision:0});
  const first = await s.tool("assign_board_worker", {job});
  expect(s.sessions.get(first.sessionId)?.config.options?.service_tier).toBe("default");
  s.speed.error = true;
  await expect(s.tool("assign_board_worker", {job:{...job, requestKey:"synthetic-job-02"}})).rejects.toThrow(/Could not verify/);
  expect(s.sessions.size).toBe(1);
});

test("a model speed wins over its configuration speed, is copied, and can be cleared", async () => {
  const s = scenario();
  s.speed.extraModel = "other-codex-model";
  const settings = () => s.call(operationState, {});
  const change = async (input: Record<string, unknown>) => s.call(changeProjectConfiguration, {
    ...input, projectId, expectedRevision: (await settings()).revision,
  });
  const model = {provider:route.provider,model:route.model};
  const setModel = (speed: string | null) => change({action:"set-model-speed", model, speed});
  const dispatch = async (key: string, expectedRoute = route) => {
    const receipt = await s.tool("assign_board_worker", {job: {...job, expectedRoute, routeSource:"coordinator", requestKey:key}});
    return s.sessions.get(receipt.sessionId)?.config.options?.service_tier;
  };
  await change({action:"set-speed", speed:"fast"});
  await setModel("ultrafast");
  expect((await settings()).projectConfigurations[projectId].modelSpeeds).toEqual([{...model,speed:"ultrafast"}]);
  expect(await dispatch("model-speed-first")).toBe("ultrafast");
  expect(await dispatch("model-speed-other",{...route,model:s.speed.extraModel,effort:null})).toBe("priority");
  await change({action:"create", name:"Copy"});
  expect((await settings()).projectConfigurations[projectId].modelSpeeds).toEqual([{...model,speed:"ultrafast"}]);
  await setModel("provider-default");
  expect(await dispatch("model-speed-provider")).toBeUndefined();
  await setModel("flex");
  expect(await dispatch("model-speed-flex")).toBe("flex");
  await setModel(null);
  expect(await dispatch("model-speed-cleared")).toBe("priority");
  await change({action:"select", id:null});
  expect(await dispatch("model-speed-original")).toBe("ultrafast");
  s.speed.ultrafast = false;
  expect(await dispatch("model-speed-target")).toBe("default");
  await expect(setModel("ultrafast")).rejects.toThrow(/does not offer/);
});

test("planning and dispatch use the destination project's candidate order and retain retry receipts", async () => {
  const s = scenario();
  const other = "other-project";
  s.store.change(scope => { scope.projects.push(other); });
  await s.call(updateRouting, { grade: "C", candidates: [route, alternate], expectedRevision: 0 });
  const before = await s.tool("plan_board_assignment", {});
  expect(before.routes.find(r => r.grade === "C").route).toEqual(route);
  await s.call(updateRouting, { projectId: other, grade: "C", candidates: [alternate, route], expectedRevision: 1 });

  const plan = await s.tool("plan_board_assignment", {});
  const routeFor = (id: string) => plan.projects.find(p => p.id === id).routes.find(r => r.grade === "C");
  expect(plan.routes).toBeUndefined();
  expect(routeFor(projectId)).toMatchObject({ route, expectedModeId: "auto-review" });
  expect(routeFor(other).route).toEqual(alternate);
  const scoped = await s.tool("plan_board_assignment", { projectId: other, needsHooks: true });
  expect(scoped.projects.map(p => p.id)).toEqual([other]);
  expect(scoped.workspaces.map(w => w.id)).toEqual(["other-space"]);
  expect(scoped.routes.find(r => r.grade === "C")).toMatchObject({ route, expectedModeId: "auto-review" });

  const destination = { ...job, projectId: other, workspaceId: "other-space" };
  await expect(s.tool("assign_board_worker", { job: destination })).rejects.toThrow(/미리보기/);
  const input = { job: { ...destination, expectedRoute: alternate } };
  const receipt = await s.tool("assign_board_worker", input);
  expect(s.sessions.get(receipt.sessionId)?.config.provider).toBe("cursor/gemini-4-neon-high");
  await s.call(updateRouting, { projectId: other, grade: "C", candidates: [], expectedRevision: 2 });
  expect(await s.tool("assign_board_worker", input)).toEqual(receipt);
  expect(s.sessions.size).toBe(1);
  await expect(s.tool("assign_board_worker", { job: { ...input.job, requestKey: "new-project-job" } })).rejects.toThrow(/미리보기/);
  s.store.change(scope => { scope.projects = [projectId, "unknown-project"]; });
  await expect(s.tool("plan_board_assignment", { projectId: other })).rejects.toThrow(/프로젝트/);
  await expect(s.tool("plan_board_assignment", { projectId: "unknown-project" })).rejects.toThrow(/프로젝트/);
  await expect(s.tool("assign_board_worker", input)).rejects.toThrow(/프로젝트/);
});

test("dispatch rechecks the project override after discovering models", async () => {
  const s = scenario();
  await s.call(updateRouting, { projectId, grade: "C", candidates: [route, alternate], expectedRevision: 0 });
  s.activity.beforeModelList = () => s.store.change(scope => { scope.projectRouting[projectId].C = [alternate, route]; });
  await expect(s.tool("assign_board_worker", { job })).rejects.toThrow(/미리보기/);
  expect(s.sessions.size).toBe(0);
});

test("the coordinator cannot dispatch to an excluded project, mismatched workspace, or withdrawn scope", async () => {
  const s = scenario();
  await expect(s.tool("assign_board_worker",{job:{...job, projectId:"other-project",workspaceId:"other-space"}})).rejects.toThrow(/프로젝트/);
  await expect(s.tool("assign_board_worker",{job:{...job, workspaceId:"other-space"}})).rejects.toThrow(/워크스페이스/);
  s.activity.beforeModelList = () => s.store.change(state => {state.projects=[];});
  await expect(s.tool("assign_board_worker",{job})).rejects.toThrow(/프로젝트/);
  expect(s.sessions.size).toBe(0);
});

test("coordinator rotation revokes both tools before discovery and again before spawning", async () => {
  const s = scenario();
  for (const [name, input] of [["plan_board_assignment",{}],["assign_board_worker",{job}]] as const) {
    await expect(s.tool(name,input,"old-coordinator")).rejects.toThrow(/코디네이터/);
  }
  expect(s.events).toEqual([]);
  s.activity.beforeModelList = () => s.store.change(state => {state.coordinator = "successor";});
  await expect(s.tool("assign_board_worker",{job})).rejects.toThrow(/코디네이터/);
  expect(s.sessions.size).toBe(0);
});

test("obsolete cross-host tool inputs fail closed instead of accidentally performing a local assignment", async () => {
  const s = scenario();
  await expect(s.tool("plan_board_assignment",{targetServerId:"removed-target"})).rejects.toThrow();
  await expect(s.tool("assign_board_worker",{targetServerId:"removed-target",job})).rejects.toThrow();
  expect(s.events).toEqual([]);
  expect(s.sessions.size).toBe(0);
});


test("catalog discovers new provider IDs, useful names and unavailable, empty and error states without inspecting config", async () => {
  const s = scenario();
  s.activity.providers.push("custom-agent", "empty", "broken", "offline");
  const state = await s.call(operationState, {});
  expect(state.providers.find(p => p.id === "custom-agent")).toEqual({id:"custom-agent",label:"My Code Studio",available:true,included:true,status:"ready",modelCount:1,workerModes:s.activity.modes});
  expect(state.providers.find(p => p.id === "empty")).toMatchObject({available:true,status:"empty",modelCount:0});
  expect(state.providers.find(p => p.id === "broken")).toMatchObject({available:true,status:"error",modelCount:null});
  expect(state.providers.find(p => p.id === "offline")).toMatchObject({available:false,status:"unavailable",modelCount:null});
  expect(JSON.stringify(state)).not.toContain("private fixture message");
  const choice = {provider:"custom-agent",model:"custom/v1",effort:null};
  await s.call(updateRouting,{grade:"C",candidates:[choice],expectedRevision:0});
  const plan = await s.tool("plan_board_assignment",{});
  expect(plan.routes.find(r => r.grade === "C").route).toEqual(choice);
  const created = await s.tool("assign_board_worker",{job:{...job,expectedRoute:choice}});
  expect(s.sessions.get(created.sessionId)?.config.provider).toBe("custom-agent/custom/v1");
  await expect(s.call(updateRouting,{grade:"A",candidates:[choice],expectedRevision:1})).rejects.toThrow(/등급/);
});

test("worker previews and dispatch share the same high-grade fallback, including Grok-only hosts and fresh changes", async () => {
  for (const provider of ["cursor", "custom-agent", "grok"]) {
    const s = scenario();
    s.activity.providers = ["empty", "offline", provider];
    const plan = await s.tool("plan_board_assignment", {});
    const hooks = await s.tool("plan_board_assignment", {needsHooks:true});
    expect(hooks.routes.every(r => r.route === null)).toBe(true);
    for (const {grade, route:selected} of plan.routes) {
      expect(selected?.provider).toBe(provider);
      const input = {...job, grade, expectedRoute:selected, requestKey:"fallback-job-" + grade};
      await expect(s.tool("assign_board_worker", {job:{...input, needsHooks:true}})).rejects.toThrow(/미리보기/);
      const created = await s.tool("assign_board_worker", {job:input});
      expect(s.sessions.get(created.sessionId)?.config.provider).toBe(provider + "/" + selected.model);
    }
    s.activity.providers.push("codex");
    const old = plan.routes.find(r => r.grade === "A").route;
    await expect(s.tool("assign_board_worker", {job:{...job, grade:"A", expectedRoute:old}})).rejects.toThrow(/미리보기/);
  }
});

test("excluding a provider preserves ordered overrides across reloads, and gates preview, workers and new coordinator sessions", async () => {
  const s = scenario();
  await s.call(updateRouting,{grade:"C",candidates:[route,alternate],expectedRevision:0});
  const off = {provider:"codex",included:false,expectedRevision:1};
  await s.call(setProviderInclusion,off);
  await expect(s.call(setProviderInclusion,{...off,included:true})).rejects.toThrow(/바뀌/);
  const state = await s.call(operationState,{});
  expect(state.providers.find(p=>p.id==="codex").included).toBe(false);
  expect(state.catalog.some(m=>m.provider==="codex")).toBe(false);
  expect(state.routing.C).toEqual([route,alternate]);
  expect(s.store.read().excludedProviders).toEqual(["codex"]);
  const plan = await s.tool("plan_board_assignment",{});
  expect(plan.routes.find(r=>r.grade==="C").route).toEqual(alternate);
  await expect(s.tool("assign_board_worker",{job})).rejects.toThrow(/미리보기/);
  await expect(s.call(setupCoordinator,{replace:true,expectedCoordinator:coordinator,expectedRoute:coordinatorRoute})).rejects.toThrow(/코디네이터 모델/);
  const current = await s.tool("assign_board_worker",{job:{...job,expectedRoute:alternate}});
  await s.call(setProviderInclusion,{provider:"cursor",included:false,expectedRevision:2});
  expect((await s.tool("plan_board_assignment",{})).routes.find(r=>r.grade==="C").route).toBeNull();
  expect(s.sessions.has(current.sessionId)).toBe(true);
  await s.call(setProviderInclusion,{provider:"codex",included:true,expectedRevision:3});
  expect((await s.tool("plan_board_assignment",{})).routes.find(r=>r.grade==="C").route).toEqual(route);
  expect(s.store.read().routing.C).toEqual([route,alternate]);
  await expect(s.call(setProviderInclusion,{provider:"not-registered",included:false,expectedRevision:4})).rejects.toThrow(/실행기/);
});

test("preference reads discard only malformed project routing and provider exclusion entries", () => {
  const s = scenario();
  const path = join(s.dir, "scope.json");
  const saved = {
    ...s.store.read(), routing: { A: [route] }, routingRevision: 7,
    projectRouting: { valid: { D: [alternate] }, broken: { D: [] }, "": { C: [route] } },
    projectExcludedProviders: { valid: [123], broken: ["cursor"], "": ["codex"], oversized: Array(257).fill("codex") },
  };
  writeFileSync(path, JSON.stringify(saved));
  const restored = s.store.read();
  expect(restored).toMatchObject({ coordinator, routing: saved.routing, routingRevision: 7 });
  expect(restored.projectRouting).toEqual({ valid: { D: [alternate] } });
  expect(restored.projectExcludedProviders).toEqual({ broken: ["cursor"] });

  writeFileSync(path, JSON.stringify({ ...saved, projectRouting: null, projectExcludedProviders: [] }));
  expect(s.store.read()).toMatchObject({ projectRouting: {}, projectExcludedProviders: {}, routing: saved.routing });
});

test("adding a project exclusion at the limit leaves the saved list and revision intact", async () => {
  const s = scenario();
  const excluded = Array.from({ length: 256 }, (_, index) => "custom-" + index);
  s.store.change(scope => { scope.projectExcludedProviders[projectId] = excluded; });
  await expect(s.call(setProviderInclusion, { projectId, provider: "cursor", included: false, expectedRevision: 0 }))
    .rejects.toThrow("256");
  expect(s.store.read().projectExcludedProviders[projectId]).toEqual(excluded);
  expect(s.store.read().routingRevision).toBe(0);
});

test("project provider exclusions gate all worker grades, preserve fallback order, and leave coordinator routing on the host", async () => {
  const s = scenario();
  const other = "other-project";
  s.store.change(scope => { scope.projects.push(other); });
  await s.call(updateRouting, { grade: "C", candidates: [route, alternate], expectedRevision: 0 });
  const receipt = await s.tool("assign_board_worker", { job });

  const exclude = { projectId, provider: "codex", included: false, expectedRevision: 1 };
  await s.call(setProviderInclusion, exclude);
  await expect(s.call(setProviderInclusion, { ...exclude, included: true })).rejects.toThrow(/바뀌/);
  await s.call(setProviderInclusion, { ...exclude, expectedRevision: 2 });
  const state = await s.call(operationState, {});
  expect(state.revision).toBe(2);
  expect(state.projectExcludedProviders).toEqual({ [projectId]: ["codex"] });
  expect(state.providers.find(p => p.id === "codex").included).toBe(true);
  expect(state.coordinatorMode?.id).toBe("auto-review");
  expect((await s.call(operationState, { view: "setup" })).projectExcludedProviders).toBeUndefined();
  expect(s.store.read().routing.C).toEqual([route, alternate]);

  const plan = await s.tool("plan_board_assignment", {});
  expect(plan.routes).toBeUndefined();
  expect(plan.projects.find(p => p.id === projectId).routes.map(r => r.route)).toEqual(Array(4).fill(alternate));
  expect(plan.projects.find(p => p.id === other).routes.find(r => r.grade === "C").route).toEqual(route);
  const hooks = await s.tool("plan_board_assignment", { projectId, needsHooks: true });
  expect(hooks.routes.every(r => r.route === null)).toBe(true);
  await expect(s.call(updateRouting, { projectId, grade: "D", candidates: [route], expectedRevision: 2 })).rejects.toThrow(/등급/);
  await s.call(updateRouting, { projectId, grade: "A", candidates: [alternate], expectedRevision: 2 });
  await expect(s.tool("assign_board_worker", { job: { ...job, requestKey: "excluded-project-job" } })).rejects.toThrow(/미리보기/);
  expect(await s.tool("assign_board_worker", { job })).toEqual(receipt);
  const fallback = await s.tool("assign_board_worker", { job: { ...job, expectedRoute: alternate, requestKey: "fallback-project-job" } });
  expect(s.sessions.get(fallback.sessionId)?.config.provider).toBe("cursor/gemini-4-neon-high");
  expect(s.sessions.size).toBe(2);
});

test("host provider switches apply across projects and preserve project exclusions", async () => {
  const s = scenario();
  const other = "other-project";
  const toggle = (provider: string, included: boolean, expectedRevision: number, id?: string) =>
    s.call(setProviderInclusion, { provider, included, expectedRevision, ...(id && { projectId: id }) });
  await expect(toggle("codex", false, 0, other)).rejects.toThrow(/프로젝트/);
  s.store.change(scope => { scope.projects.push(other, "unknown-project"); });
  await expect(toggle("codex", false, 0, "unknown-project")).rejects.toThrow(/프로젝트/);
  await expect(toggle("unknown-provider", false, 0, projectId)).rejects.toThrow(/실행기/);

  await toggle("codex", false, 0, projectId);
  await toggle("codex", false, 1);
  await expect(toggle("codex", false, 2, other)).rejects.toThrow(/호스트/);
  expect((await s.call(operationState, {})).coordinatorMode).toBeNull();
  expect((await s.tool("plan_board_assignment", { projectId: other })).routes.every(r => r.route?.provider === "cursor")).toBe(true);
  await toggle("codex", true, 2);
  expect((await s.call(operationState, {})).projectExcludedProviders).toEqual({ [projectId]: ["codex"] });
  expect((await s.tool("plan_board_assignment", { projectId })).routes.find(r => r.grade === "C").route).toEqual(alternate);
  expect((await s.tool("plan_board_assignment", { projectId: other })).routes.find(r => r.grade === "C").route).toEqual(route);
  s.store.change(scope => { scope.projects = [other]; });
  expect((await s.call(operationState, {})).projectExcludedProviders).toEqual({});
  s.store.change(scope => { scope.projects.push(projectId); });
  await toggle("codex", true, 3, projectId);
  expect(s.store.read().projectExcludedProviders).toEqual({});
  expect((await s.tool("plan_board_assignment", { projectId })).routes.find(r => r.grade === "C").route).toEqual(route);
});

test("a project can clear its own provider exclusion while the host keeps that provider disabled", async () => {
  const s = scenario();
  await s.call(setProviderInclusion, { projectId, provider: "codex", included: false, expectedRevision: 0 });
  await s.call(setProviderInclusion, { provider: "codex", included: false, expectedRevision: 1 });
  await s.call(setProviderInclusion, { projectId, provider: "codex", included: true, expectedRevision: 2 });
  const settings = await s.call(operationState, {});
  expect(settings.projectExcludedProviders).toEqual({});
  expect(settings.providers.find(p => p.id === "codex").included).toBe(false);
  expect(s.store.read().excludedProviders).toEqual(["codex"]);
  const planned = await s.tool("plan_board_assignment", { projectId });
  expect(planned.routes.every(r => r.route?.provider === "cursor")).toBe(true);
});

test("project routing settings reject a project removed while the host checks it", async () => {
  for (const [contract, edit] of [
    [setProviderInclusion, { provider: "codex", included: false }],
    [updateRouting, { grade: "C", candidates: [alternate] }],
  ] as const) {
    const s = scenario();
    const sdk = { ...s.paseo, projects: { list: async () => {
      s.store.change(scope => { scope.projects = []; });
      return s.paseo.projects.list();
    } } };
    await expect(s.call(contract, { ...edit, projectId, expectedRevision: 0 }, sdk)).rejects.toThrow(/프로젝트/);
    expect(s.store.read().routingRevision).toBe(0);
  }
});

test("dispatch rechecks project provider exclusions after discovering models", async () => {
  const s = scenario();
  s.activity.beforeModelList = () => s.store.change(scope => { scope.projectExcludedProviders = { [projectId]: ["codex"] }; });
  await expect(s.tool("assign_board_worker", { job })).rejects.toThrow(/미리보기/);
  expect(s.sessions.size).toBe(0);
});

test("all providers failing discovery still render settings and preserve existing preferences", async () => {
  const s = scenario();
  s.activity.providers = ["broken"];
  const state = await s.call(operationState,{});
  expect(state.catalog).toEqual([]);
  expect(state.providers[0]).toMatchObject({id:"broken",status:"error",modelCount:null});
  await s.call(setProviderInclusion,{provider:"broken",included:false,expectedRevision:0});
  expect((await s.call(operationState,{})).providers[0].included).toBe(false);
  await expect(s.tool("plan_board_assignment",{})).rejects.toThrow(/확인/);
});

test("rechecking preferences after discovery blocks a new worker if its provider was turned off mid-request", async () => {
  const s = scenario();
  s.activity.beforeModelList = () => s.store.change(v => { v.excludedProviders = ["codex"]; });
  await expect(s.tool("assign_board_worker", {job})).rejects.toThrow(/미리보기/);
  expect(s.sessions.size).toBe(0);
});

test("removing a custom tool from Paseo leaves its explicit route unassigned until the same tool returns", async () => {
  const s = scenario();
  const choice = {provider:"custom-agent",model:"custom/v1",effort:null};
  s.activity.providers.push(choice.provider);
  await s.call(updateRouting,{grade:"D",candidates:[choice],expectedRevision:0});
  s.activity.providers = ["codex","cursor"];
  expect((await s.tool("plan_board_assignment",{})).routes.find(r=>r.grade==="D").route).toBeNull();
  expect(s.store.read().routing.D).toEqual([choice]);
  s.activity.providers.push(choice.provider);
  expect((await s.tool("plan_board_assignment",{})).routes.find(r=>r.grade==="D").route).toEqual(choice);
});

test("새 코디네이터는 지원되는 자동 심사 모드를 미리 보여 주고 달라진 모드는 적용하지 않는다", async () => {
  const s = scenario();
  const state = await s.call(operationState, {});
  expect(state.coordinatorMode).toEqual({id:"auto-review",label:"Auto-review"});
  s.activity.modes = [{id:"auto",label:"Default Permissions"}, {id:"full-access",label:"Full Access"}];
  expect((await s.call(operationState, {})).coordinatorMode?.id).toBe("auto");
  await expect(s.call(setupCoordinator, {replace:true,expectedCoordinator:coordinator,expectedRoute:coordinatorRoute,expectedModeId:"auto-review"})).rejects.toThrow(/권한 모드/);
  s.activity.modes = [{id:"full-access",label:"Full Access"}];
  expect((await s.call(operationState, {})).coordinatorMode).toBeNull();
  await expect(s.call(setupCoordinator, {replace:true,expectedCoordinator:coordinator,expectedRoute:coordinatorRoute})).rejects.toThrow(/권한 모드/);
  expect(s.sessions.size).toBe(0);
});

test("OpenCode and Copilot need their actual safe coordinator mode and a tool-capable snapshot before replacing anyone", async () => {
  for (const [provider, modeId] of [["opencode", "build"], ["copilot", "https://agentclientprotocol.com/protocol/session-modes#agent"]]) {
    const s = scenario();
    s.activity.providers = [provider];
    s.activity.modes = [{id:"allow-all",label:"Unrestricted"}, {id:"full-access",label:"Unrestricted"}];
    const expectedRoute = {provider,model:alternate.model,effort:null};
    const input = {replace:true, expectedCoordinator:coordinator, expectedRoute, expectedModeId:modeId};
    expect((await s.call(operationState,{})).coordinatorMode).toBeNull();
    await expect(s.call(setupCoordinator,input)).rejects.toThrow(/권한 모드/);
    expect(s.sessions.size).toBe(0);
    s.activity.modes.push({id:modeId,label:"Safe mode"});
    expect((await s.call(operationState,{})).coordinatorMode).toEqual({id:modeId,label:"Safe mode"});
    s.runtime.supportsMcpServers = false;
    await expect(s.call(setupCoordinator,input)).rejects.toThrow(/도구 지원/);
    expect(s.store.read().coordinator).toBe(coordinator);
    s.runtime.supportsMcpServers = true;
    const created = await s.call(setupCoordinator,input);
    expect(s.sessions.size).toBe(2);
    expect(s.store.read().coordinator).toBe(created.sessionId);
    expect(s.sessions.get(created.sessionId)?.config.modeId).toBe(modeId);
    if (provider === "opencode") expect(s.sessions.get(created.sessionId)?.config.options).toEqual({auto_accept:false});
  }
});

test("explicit coordinator replacement supports a Codex alias alongside native Codex", async () => {
  const s = scenario();
  s.activity.providers = ["codex", "alternate-codex", "unknown"];
  const sdk = { ...s.paseo, config: { get: async () => ({ config: { providers: { "alternate-codex": { extends: "codex" } } } }) } };
  const preview = await s.call(operationState, {}, sdk);
  expect(preview.catalog.find(m => m.provider === "alternate-codex")?.coordinatorMode?.id).toBe("auto-review");
  expect(preview.catalog.find(m => m.provider === "unknown")?.coordinatorMode).toBeNull();
  s.runtime.supportsMcpServers = false;
  const input = { expectedCoordinator: coordinator, expectedRoute: {...alternate, provider: "alternate-codex"},
    expectedModeId: "auto-review", replace: true, selection: "default" };
  await expect(s.call(setupCoordinator, input, sdk)).rejects.toThrow(/도구 지원/);
  expect(s.store.read().coordinator).toBe(coordinator);
  expect(s.store.read().pendingCoordinator).toBeUndefined();
  s.runtime.supportsMcpServers = true;
  const replacement = await s.call(setupCoordinator, input, sdk);
  expect(s.store.read().coordinator).toBe(replacement.sessionId);
  expect(s.sessions.get(replacement.sessionId)?.config.provider).toBe("alternate-codex/" + alternate.model);
  expect(s.store.read().routing.M?.[0]).toEqual(input.expectedRoute);
  expect(s.sessions.size).toBe(2);
});

test("fresh Gateway replacement requires the configured adapter and its advertised mode", async () => {
  const s = scenario();
  const expectedRoute = { provider: "llmgateway", model: "vendor/fixture-model", effort: "medium" };
  s.activity.providers = [expectedRoute.provider];
  const config = { providers: { llmgateway: { extends: "codex", models: [{id: expectedRoute.model}] } } };
  const sdk = {
    ...s.paseo, config: { get: async () => ({ config }) },
    providers: { ...s.paseo.providers, listModels: async () => ({ models: [
      { id: expectedRoute.model, label: "Fixture", thinkingOptions: [{ id: expectedRoute.effort }], isDefault: true },
    ] }) },
  };
  const input = { expectedCoordinator: coordinator, expectedRoute, expectedModeId: "full-access",
    replace: true, selection: "once", skipHandoff: true };
  const preview = async () => (await s.call(operationState, {}, sdk)).catalog[0];
  for (const modes of [[], [{ id: "auto-review", label: "Auto-review" }], [{ id: "allow-all", label: "Unrestricted" }]]) {
    s.activity.modes = modes;
    expect((await preview()).coordinatorMode).toBeNull();
    await expect(s.call(setupCoordinator, input, sdk)).rejects.toThrow(/등급|권한 모드/);
  }
  s.activity.modes = [{id: "full-access", label: "Full access"}];
  config.providers.llmgateway.extends = "unknown";
  expect((await preview()).coordinatorMode).toBeNull();
  await expect(s.call(setupCoordinator, input, sdk)).rejects.toThrow(/등급|권한 모드/);
  config.providers.llmgateway.extends = "codex";
  expect(await preview()).toMatchObject({ coordinatorAdapter: "codex", coordinatorMode: { id: "full-access" } });
  const { expectedModeId, ...legacy } = input;
  await expect(s.call(setupCoordinator, legacy, sdk)).rejects.toThrow("Full Access");
  await expect(s.call(setupCoordinator, {...input, expectedModeId: "auto-review"}, sdk)).rejects.toThrow(/권한 모드|Full Access/);
  expect(s.store.read().coordinator).toBe(coordinator);
  expect(s.sessions.size).toBe(0);
  const created = await s.call(setupCoordinator, input, sdk);
  const session = s.sessions.get(created.sessionId);
  expect(session?.config).toMatchObject({ provider: "llmgateway/vendor/fixture-model", thinkingOptionId: "medium", modeId: "full-access" });
  expect(session).not.toHaveProperty("prompt");
  expect(s.store.read().coordinator).toBe(created.sessionId);
  expect(s.store.read().routing.M).toBeUndefined();
  expect(s.sent).toEqual([]);
});

test("coordinator choices require tool injection and an enabled handoff tool", async () => {
  const s = scenario();
  s.activity.providers = ["codex", "alternate-codex"];
  const config = {
    mcp: { enabled: true, injectIntoAgents: false },
    providers: { "alternate-codex": { extends: "codex", paseoTools: { disabledTools: ["read_board_conversation"] } } },
  };
  const sdk = { ...s.paseo, config: { get: async () => ({ config }) } };
  const preview = () => s.call(operationState, {}, sdk);
  expect((await preview()).catalog.every(model => !model.coordinatorMode)).toBe(true);
  config.mcp.injectIntoAgents = true;
  expect((await preview()).catalog.filter(model => model.coordinatorMode).map(model => model.provider)).toEqual(["codex"]);
  s.runtime.supportsMcpServers = false;
  await expect(s.call(setupCoordinator, {expectedCoordinator:coordinator, expectedRoute:coordinatorRoute, replace:true}, sdk))
    .rejects.toThrow(/도구 지원/);
  expect(s.store.read().coordinator).toBe(coordinator);
});

test("M prefers a verified native mode and falls back only when available defaults lack one, never for an unknown agent mode", async () => {
  const s = scenario();
  s.activity.providers = ["opencode", "custom-agent", "codex"];
  s.activity.modes = [{id:"build", label:"Build"}, {id:"auto-review",label:"Auto-review"}];
  expect((await s.call(operationState,{})).coordinatorMode?.id).toBe("auto-review");
  s.activity.modes = [{id:"build",label:"Build"}];
  expect((await s.call(operationState,{})).coordinatorMode?.id).toBe("build");
  s.activity.providers = ["custom-agent"];
  expect((await s.call(operationState,{})).coordinatorMode).toBeNull();
});

test("생성과 교체 RPC가 Claude 권한 모드를 명시하고 다이제스트는 기존 세션에 텍스트만 보낸다", async () => {
  const s = scenario();
  s.activity.providers = ["claude"];
  s.activity.modes = [{id:"bypassPermissions",label:"Bypass"}, {id:"default",label:"Always Ask"}, {id:"auto",label:"Auto mode"}];
  s.store.change(p => { p.coordinator = null; });
  const choice = {provider:"claude",model:alternate.model,effort:null};
  const first = await s.call(setupCoordinator,{expectedRoute:choice,expectedCoordinator:null,replace:false,expectedModeId:"auto"});
  expect(s.sessions.get(first.sessionId)?.config.modeId).toBe("auto");
  await s.call(askDigest,{coordinator:first.sessionId,requestKey:"digest-after-auto"});
  expect(s.sent.length).toBe(1);
  expect(s.sent[0].agentId).toBe(first.sessionId);
  s.activity.modes = s.activity.modes.filter(m => m.id !== "auto");
  expect((await s.call(operationState,{})).coordinatorMode?.id).toBe("default");
  const next = await s.call(setupCoordinator,{expectedRoute:choice,expectedCoordinator:first.sessionId,replace:true,expectedModeId:"default"});
  expect(s.sessions.get(next.sessionId)?.config.modeId).toBe("default");
  expect(s.sessions.get(first.sessionId)?.config.modeId).toBe("auto");
});

test("sidebar RPCs can pin a selected existing coordinator while auto-pin is off, without pinning another workspace", async () => {
  const s = scenario();
  expect(await s.call(coordinatorPinSettings, {})).toMatchObject({ enabled:true, workspace:{ id:workspaceId, coordinator, pinned:false } });
  await s.call(setCoordinatorAutoPin, {enabled:false});
  expect(s.store.read().autoPinCoordinatorWorkspace).toBe(false);
  await expect(s.call(pinCurrentCoordinator, {coordinator,workspaceId:"other-space"})).rejects.toThrow();
  expect(s.events).toEqual([]);
  const pin = () => s.call(pinCurrentCoordinator, {coordinator,workspaceId});
  await pin();
  await pin();
  expect(await s.call(coordinatorPinSettings, {})).toMatchObject({ enabled:false, workspace:{ pinned:true } });
  await s.call(setCoordinatorAutoPin, {enabled:true});
  expect(s.events).toEqual(["workspace.pin:" + workspaceId]);
});

test("only a digest click with enabled factual handling binds the exact coordinator message", async () => {
  const grants: string[] = [];
  const bound: string[][] = [];
  const cycle = "a".repeat(64);
  const s = scenario({
    async prepareCycle(_sdk, recipient, key) {
      expect(recipient).toBe(coordinator);
      grants.push(key);
      return key === "enabled-facts-01" ? cycle : null;
    },
    bindMessage(recipient, scope, messageId) { bound.push([recipient, scope, messageId]); },
  });
  await s.call(requestWork, {coordinator, requestKey:"regular-work-01", text:"Summarize progress."});
  await s.call(askDigest, {coordinator, requestKey:"legacy-digest-01"});
  await s.call(askDigest, {coordinator, requestKey:"disabled-facts-01", handleBoardFacts:true});
  await s.call(askDigest, {coordinator, requestKey:"enabled-facts-01", handleBoardFacts:true, language:"en"});
  expect(grants).toEqual(["disabled-facts-01", "enabled-facts-01"]);
  expect(bound).toEqual([[coordinator, cycle, s.sent[3].messageId]]);
  expect(s.sent.slice(0, 3).every(msg => !msg.text.includes("answer_board_fact"))).toBe(true);
  expect(s.sent[3].text).toContain(cycle);
  expect(s.sent[3].text).toContain("answer_board_fact");
});

test("usage-aware worker plans and dispatch agree, recheck capacity before creation and honor the saved toggle",async()=>{
  const s=scenario();
  s.activity.quotas={codex:10,cursor:70};
  const preview=async()=> (await s.tool("plan_board_assignment",{})).routes.find(r=>r.grade==="C").route;
  expect((await s.call(operationState,{})).usage).toHaveLength(2);
  expect(await preview()).toEqual(alternate);
  s.activity.quotas={codex:90,cursor:20};
  await expect(s.tool("assign_board_worker",{job:{...job,expectedRoute:alternate}})).rejects.toThrow(/미리보기/);
  expect(s.sessions.size).toBe(0);
  s.activity.quotas={codex:10,cursor:70};
  expect((await s.tool("assign_board_worker",{job:{...job,expectedRoute:alternate}})).route).toEqual(alternate);
  const status=await s.call(operationState,{});
  await s.call(setUsageRouting,{enabled:false,expectedRevision:status.revision});
  expect((await s.call(operationState,{})).usageRouting).toBe(false);
  await expect(s.call(setUsageRouting,{enabled:true,expectedRevision:status.revision})).rejects.toThrow();
  expect(await preview()).toEqual(route);
});

// Replacing with a model the person picked in the replacement box.
function replacementScenario() {
  const s = scenario();
  // Two coordinator-capable providers: the recommended one and the one the person picks instead.
  s.activity.providers = ["claude", "codex"];
  s.activity.modes = [{id:"auto",label:"Auto mode"}, {id:"auto-review",label:"Auto-review"}];
  const picked = {provider:"claude", model:alternate.model, effort:null};
  const replace = {replace:true, expectedCoordinator:coordinator};
  return { ...s, picked, replace };
}

test("fresh replacement RPC honors the model pick and verifies tools before switching", async () => {
  const s = replacementScenario();
  const before = s.store.read();
  const input = {...s.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"once", skipHandoff:true};
  s.runtime.supportsMcpServers = false;
  await expect(s.call(setupCoordinator, input)).rejects.toThrow("도구 지원");
  expect(s.store.read().coordinator).toBe(coordinator);
  expect(s.store.read().pendingCoordinator).toBeUndefined();
  s.runtime.supportsMcpServers = true;
  const created = await s.call(setupCoordinator, input);
  expect(s.sessions.get(created.sessionId)).not.toHaveProperty("prompt");
  expect(s.sessions.get(created.sessionId)?.config).toMatchObject({provider:"claude/" + alternate.model, modeId:"auto"});
  expect(s.store.read().createdCoordinator).toMatchObject({id:created.sessionId, skipHandoff:true});
  expect(s.store.read().routing).toEqual(before.routing);
  expect(s.store.read().routingRevision).toBe(before.routingRevision);
  expect(s.sent).toEqual([]);
});

test("a model picked for one replacement is used without changing the saved routing", async () => {
  const s = replacementScenario();
  const before = s.store.read();
  const created = await s.call(setupCoordinator, {...s.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"once"});
  expect(s.sessions.get(created.sessionId)?.config).toMatchObject({provider:"claude/" + alternate.model, modeId:"auto"});
  expect(s.store.read().coordinator).toBe(created.sessionId);
  expect(s.store.read().routing).toEqual(before.routing);
  expect(s.store.read().routingRevision).toBe(before.routingRevision);
});

test("a picked model saved as the default becomes the first M candidate and keeps the earlier ones as fallbacks", async () => {
  const s = replacementScenario();
  await s.call(updateRouting, {grade:"M", candidates:[route], expectedRevision:0});
  const created = await s.call(setupCoordinator, {...s.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"default"});
  expect(s.sessions.get(created.sessionId)?.config.provider).toBe("claude/" + alternate.model);
  expect(s.store.read().routing.M).toEqual([s.picked, route]);
  expect(s.store.read().routingRevision).toBe(2);
  // The next replacement without a pick resolves to the remembered model.
  const state = await s.call(operationState, {});
  expect(state.routing.M[0]).toEqual(s.picked);
  const next = await s.call(setupCoordinator, {replace:true, expectedCoordinator:created.sessionId, expectedRoute:s.picked, expectedModeId:"auto"});
  expect(s.sessions.get(next.sessionId)?.config.provider).toBe("claude/" + alternate.model);
  // Picking the model that is already first changes nothing.
  await s.call(setupCoordinator, {replace:true, expectedCoordinator:next.sessionId, expectedRoute:s.picked, expectedModeId:"auto", selection:"default"});
  expect(s.store.read().routing.M).toEqual([s.picked, route]);
  expect(s.store.read().routingRevision).toBe(2);
});

test("a picked model with no saved M routing starts the list, and a full list drops its last fallback", async () => {
  const s = replacementScenario();
  await s.call(setupCoordinator, {...s.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"default"});
  // The board's own choice until now stays behind the pick, so losing the picked provider does not leave M empty.
  expect(s.store.read().routing.M).toEqual([s.picked, coordinatorRoute]);
  const same = replacementScenario();
  await same.call(setupCoordinator, {...same.replace, expectedRoute:coordinatorRoute, expectedModeId:"auto-review", selection:"default"});
  expect(same.store.read().routing.M).toEqual([coordinatorRoute]);
  const full = replacementScenario();
  const fallbacks = Array.from({length:12}, (_, index) => ({provider:"codex", model:"fixture-" + index, effort:null}));
  full.store.change(scope => { scope.routing.M = fallbacks; });
  await full.call(setupCoordinator, {...full.replace, expectedRoute:full.picked, expectedModeId:"auto", selection:"default"});
  expect(full.store.read().routing.M).toEqual([full.picked, ...fallbacks.slice(0, 11)]);
});

test("a picked model outside the catalog, with an unsupported effort or from an excluded provider replaces nobody", async () => {
  const s = replacementScenario();
  const attempts = [
    {...s.picked, model:"not-in-catalog"},
    {...s.picked, effort:"imaginary"},
    {provider:"unregistered", model:alternate.model, effort:null},
  ];
  for (const expectedRoute of attempts) {
    for (const selection of ["once", "default"]) {
      await expect(s.call(setupCoordinator, {...s.replace, expectedRoute, selection})).rejects.toThrow(/사용할 수 있는|권한 모드/);
    }
  }
  const state = await s.call(operationState, {});
  await s.call(setProviderInclusion, {provider:"claude", included:false, expectedRevision:state.revision});
  await expect(s.call(setupCoordinator, {...s.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"default"})).rejects.toThrow(/사용할 수 있는/);
  expect(s.sessions.size).toBe(0);
  expect(s.store.read().coordinator).toBe(coordinator);
  expect(s.store.read().routing.M).toBeUndefined();
});

test("a picked model needs a verified coordinator mode, and a changed mode stops the replacement", async () => {
  const s = replacementScenario();
  await expect(s.call(setupCoordinator, {...s.replace, expectedRoute:s.picked, expectedModeId:"default", selection:"once"})).rejects.toThrow(/권한 모드/);
  const custom = {provider:"custom-agent", model:"custom/v1", effort:null};
  // Refused beside a provider with a coordinator mode, and also when it is the only provider on the host.
  for (const providers of [["claude", "custom-agent"], ["custom-agent"]]) {
    s.activity.providers = providers;
    await expect(s.call(setupCoordinator, {...s.replace, expectedRoute:custom, selection:"once"})).rejects.toThrow(/사용할 수 있는/);
  }
  expect(s.sessions.size).toBe(0);
  expect(s.store.read().coordinator).toBe(coordinator);
});

test("a retry of the same picked replacement returns the same session, and a stale screen cannot swap the default behind it", async () => {
  const s = replacementScenario();
  const input = {...s.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"default"};
  const created = await s.call(setupCoordinator, input);
  // The response was lost and the same request is sent again.
  const retried = await s.call(setupCoordinator, input);
  expect(retried).toMatchObject({sessionId:created.sessionId, reused:true, defaultSaved:true});
  expect(s.sessions.size).toBe(1);
  const saved = s.store.read();
  expect(saved.routing.M).toEqual([s.picked, coordinatorRoute]);
  // Another screen still shows the earlier coordinator and picks a different model.
  await expect(s.call(setupCoordinator, {...s.replace, expectedRoute:coordinatorRoute, expectedModeId:"auto-review", selection:"default"})).rejects.toThrow(/바뀌었습니다/);
  expect(s.sessions.size).toBe(1);
  expect(s.store.read().coordinator).toBe(created.sessionId);
  expect(s.store.read().routing.M).toEqual(saved.routing.M);
  expect(s.store.read().routingRevision).toBe(saved.routingRevision);
});

test("keeping the current coordinator never saves a picked model as the default", async () => {
  const s = replacementScenario();
  const kept = await s.call(setupCoordinator, {replace:false, expectedCoordinator:coordinator, expectedRoute:s.picked, expectedModeId:"auto", selection:"default"});
  expect(kept).toMatchObject({sessionId:coordinator, reused:true, defaultSaved:false});
  expect(s.store.read().routing.M).toBeUndefined();
  expect(s.store.read().routingRevision).toBe(0);
});

test("a picked model wins over usage-based routing, which still applies when nothing is picked", async () => {
  const s = replacementScenario();
  s.activity.quotas = {claude:5, codex:95};
  const state = await s.call(operationState, {});
  expect(state.usageRouting).toBe(true);
  // Left to the board, the provider with more capacity is chosen and a stale expectation is refused.
  await expect(s.call(setupCoordinator, {...s.replace, expectedRoute:s.picked, expectedModeId:"auto"})).rejects.toThrow(/코디네이터 모델/);
  const created = await s.call(setupCoordinator, {...s.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"once"});
  expect(s.sessions.get(created.sessionId)?.config.provider).toBe("claude/" + alternate.model);
  expect(s.store.read().routing.M).toBeUndefined();
});

test("a failed replacement does not remember the picked model", async () => {
  const s = replacementScenario();
  s.store.change(scope => { scope.projects = []; });
  await expect(s.call(setupCoordinator, {...s.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"default"})).rejects.toThrow(/프로젝트/);
  expect(s.store.read().routing.M).toBeUndefined();
  expect(s.store.read().routingRevision).toBe(0);
});

test("the fallback kept behind a remembered pick is the model the board recommended, usage included", async () => {
  const s = replacementScenario();
  // With more capacity on the other provider, the board itself would have chosen it.
  s.activity.quotas = {claude:95, codex:5};
  await s.call(setupCoordinator, {...s.replace, expectedRoute:coordinatorRoute, expectedModeId:"auto-review", selection:"default"});
  expect(s.store.read().routing.M).toEqual([coordinatorRoute, s.picked]);
  const plain = replacementScenario();
  plain.activity.quotas = {claude:95, codex:5};
  const state = await plain.call(operationState, {});
  await plain.call(setUsageRouting, {enabled:false, expectedRevision:state.revision});
  await plain.call(setupCoordinator, {...plain.replace, expectedRoute:s.picked, expectedModeId:"auto", selection:"default"});
  expect(plain.store.read().routing.M).toEqual([s.picked, coordinatorRoute]);
});

// The routing editor saves every change at once and undoes by saving the earlier list.
test("each routing change is saved on its own, and undoing a first change returns the grade to the recommendation", async () => {
  const s = scenario();
  const before = await s.call(operationState, {});
  expect(before.routing.C).toBeUndefined();
  await s.call(updateRouting, {grade:"C", candidates:[alternate, route], expectedRevision:before.revision});
  await s.call(updateRouting, {grade:"C", candidates:[route, alternate], expectedRevision:before.revision + 1});
  expect((await s.call(operationState, {})).routing.C).toEqual([route, alternate]);
  // Undo of the reorder, then of the first change.
  await s.call(updateRouting, {grade:"C", candidates:[alternate, route], expectedRevision:before.revision + 2});
  await s.call(updateRouting, {grade:"C", candidates:[], expectedRevision:before.revision + 3});
  const after = await s.call(operationState, {});
  expect(after.routing.C).toBeUndefined();
  expect(after.revision).toBe(before.revision + 4);
  expect((await s.tool("plan_board_assignment", {})).routes.find(r => r.grade === "C").route).toEqual(route);
});

test("a change made from a stale screen is refused and reports nothing as saved", async () => {
  const s = scenario();
  await s.call(updateRouting, {grade:"C", candidates:[alternate], expectedRevision:0});
  await expect(s.call(updateRouting, {grade:"D", candidates:[route], expectedRevision:0})).rejects.toThrow(/배정표가 바뀌었습니다/);
  const state = await s.call(operationState, {});
  expect(state.routing).toEqual({C:[alternate]});
  expect(state.revision).toBe(1);
});

test("the server checks every saved candidate again: effort, catalog, grade and excluded providers", async () => {
  const s = scenario();
  const refuse = async (grade: string, candidate: unknown) => {
    const {revision} = await s.call(operationState, {});
    await expect(s.call(updateRouting, {grade, candidates:[candidate], expectedRevision:revision})).rejects.toThrow(/사용할 수 있는|등급/);
  };
  await refuse("C", {...route, effort:"imaginary"});
  await refuse("C", {...route, model:"not-in-catalog"});
  await refuse("A", alternate);
  await s.call(setProviderInclusion, {provider:"cursor", included:false, expectedRevision:0});
  await refuse("C", alternate);
  const state = await s.call(operationState, {});
  expect(state.routing).toEqual({});
  expect(state.revision).toBe(1);
});

// Turning an account off for automatic assignment is stored as leaving its provider out.
test("an account turned off is left out of the recommendation and of usage-based selection, and comes back when turned on", async () => {
  const s = scenario();
  // Usage favours cursor for C, so the board would pick it.
  s.activity.quotas = {codex:10, cursor:90};
  const routeFor = async (grade: string) => (await s.tool("plan_board_assignment", {})).routes.find(r => r.grade === grade).route;
  expect(await routeFor("C")).toEqual(alternate);
  const first = await s.call(operationState, {});
  await s.call(setProviderInclusion, {provider:"cursor", included:false, expectedRevision:first.revision});
  expect(await routeFor("C")).toEqual(route);
  expect(await routeFor("D")).toEqual(route);
  const off = await s.call(operationState, {});
  expect(off.providers.find(p => p.id === "cursor").included).toBe(false);
  expect(off.catalog.some(m => m.provider === "cursor")).toBe(false);
  // A stale screen cannot flip it back.
  await expect(s.call(setProviderInclusion, {provider:"cursor", included:true, expectedRevision:first.revision})).rejects.toThrow(/바뀌었습니다/);
  await s.call(setProviderInclusion, {provider:"cursor", included:true, expectedRevision:off.revision});
  expect(await routeFor("C")).toEqual(alternate);
});

test("with every account turned off nothing is assigned, and an unknown account cannot be switched", async () => {
  const s = scenario();
  await s.call(setProviderInclusion, {provider:"codex", included:false, expectedRevision:0});
  await s.call(setProviderInclusion, {provider:"cursor", included:false, expectedRevision:1});
  const state = await s.call(operationState, {});
  expect(state.catalog).toEqual([]);
  expect(state.providers.every(p => !p.included)).toBe(true);
  for (const entry of (await s.tool("plan_board_assignment", {})).routes) expect(entry.route).toBeNull();
  await expect(s.tool("assign_board_worker", {job})).rejects.toThrow(/미리보기/);
  await expect(s.call(setupCoordinator, {replace:true, expectedCoordinator:coordinator, expectedRoute:route, selection:"once"})).rejects.toThrow(/사용할 수 있는/);
  await expect(s.call(setProviderInclusion, {provider:"not-on-this-host", included:false, expectedRevision:state.revision})).rejects.toThrow(/실행기/);
  expect(s.sessions.size).toBe(0);
});

test("the plan keeps dispatch identifiers visible before a long host policy or session list", async () => {
  const s = scenario();
  const policy = "Check scope before dispatch. ".repeat(600);
  writeFileSync(join(s.dir, "coordinator-start.md"), policy);
  const plan = await s.tool("plan_board_assignment", {projectId});
  const visible = JSON.stringify(plan).slice(0, 5000);
  expect(visible).toContain(workspaceId);
  expect(visible).toContain(projectId);
  expect(visible).toContain(route.model);
  expect(plan.hostInstructions.text.trim()).toBe(policy.trim());
});
