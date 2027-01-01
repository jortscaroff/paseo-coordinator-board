import { createHash } from "node:crypto";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { reportingKey } from "../shared/contract";
import {
  assignmentInputSchema, available, codexAccountFallback, effectiveWorkerMode, includedCatalog, projectConfigurationsFor, projectProviderExclusions, workerSpeedForModel,
  resolveRoute, routingForProject, sameRoute, supportsWorkerHooks, modelSpeedTierSchema,
  type CatalogModel, type DispatchInput, type ModelKey, type ModelSpeedTier, type ProviderEntry, type ProjectConfigurations, type ProjectRouting, type RouteChoice, type RoutePolicy, type WorkspaceChoice,
} from "../shared/dispatch";
import { requireMatchingProfile, verifyCoordinator, verifySessionLocation } from "./provider-guard";
import { localOnly, policyCatalog, policyRevision, policyRoutes, projectGate, projectRegistry, providerDenied,
  requireProvider, requireSamePolicy, type PolicyScope, type ProviderGate, type Registry } from "./provider-policy";
import type { Preferences } from "./preferences";
import { readAccountUsage } from "./usage-routing";
import { canReceiveBoardInput, readPages } from "./discovery";
import { workspacePathIsAbsolute } from "../shared/host-assignment";

export { resolveRoute, validateCandidates } from "../shared/dispatch";

type Sdk = PluginHandlerContext["paseo"];
type PaseoWorkspace = Awaited<ReturnType<Sdk["workspaces"]["list"]>>["entries"][number];
type PaseoAgentConfig = Parameters<Sdk["agents"]["create"]>[0]["config"];
type DispatchScope = PolicyScope & Pick<Preferences, "createdCoordinator"> & {
  routing: RoutePolicy;
  projectRouting?: ProjectRouting;
  projectConfigurations?: ProjectConfigurations;
  enforceWorkerRoutes?: boolean;
  usageRouting?: boolean;
  requireFullWorkerAccess?: boolean;
  workerModeOverrides?: Record<string, string>;
};
type Directory = { providers: Omit<ProviderEntry, "included">[]; catalog: CatalogModel[] };

// These adapters have a known permission contract and Paseo tool transport.
// ACP mode names are provider-specific; a custom "agent" or "auto" is not evidence.
const coordinatorModes = new Map<string, string[]>([
  ["claude", ["auto", "default"]],
  ["codex", ["auto-review", "auto"]],
  ["copilot", ["https://agentclientprotocol.com/protocol/session-modes#agent"]],
  ["opencode", ["build"]],
]);

type ProviderMode = NonNullable<Awaited<ReturnType<Sdk["providers"]["listModes"]>>["modes"]>[number];
const unavailableFullAccess = "대상 호스트에서 작업자의 전체 접근 모드를 확인할 수 없습니다. / Could not verify Full Access for this worker on the destination host.";

function fullAccessModeOf(adapter: string, modes: ProviderMode[] | null) {
  const id = adapter === "codex" ? "full-access" : adapter === "claude" ? "bypassPermissions" : undefined;
  return id && modes?.some(mode => mode.id === id) ? id : undefined;
}

export function eligibleWorkerCatalog(catalog: CatalogModel[], requireFullAccess: boolean) {
  return requireFullAccess ? catalog.filter(model => model.fullAccessWorkerMode) : catalog;
}

async function readModes(paseo: Pick<Sdk, "providers">, provider: string, cwd?: string): Promise<ProviderMode[] | null> {
  try {
    const result = await paseo.providers.listModes(provider, cwd ? { cwd } : undefined);
    return !result.error && Array.isArray(result.modes) ? result.modes : null;
  } catch {
    return null;
  }
}

function coordinatorModeOf(adapter: string, modes: ProviderMode[] | null, provider: string) {
  // This local gateway cannot run codex-auto-review. Require Full Access for Board handovers.
  if (provider === "llmgateway" && adapter === "codex") {
    const mode = modes?.find(m => m.id === "full-access");
    return mode ? { id: mode.id, label: mode.label } : null;
  }
  for (const id of coordinatorModes.get(adapter) ?? []) {
    const mode = modes?.find(m => m.id === id && m.colorTier !== "dangerous");
    if (mode) return { id, label: mode.label };
  }
  return null;
}

function workerModesOf(provider: string, modes: ProviderMode[] | null) {
  return modes?.filter(mode => {
    // This installation's LLM Gateway provider extends Codex.
    if ((provider === "codex" || provider === "llmgateway") && mode.id === "full-access") return true;
    return mode.colorTier !== "dangerous" && mode.id !== "bypassPermissions";
  }).map(({id, label}) => ({id, label})) ?? null;
}

export async function requireWorkerMode(paseo: Pick<Sdk, "providers">, provider: string, id: string, cwd?: string) {
  const modes = workerModesOf(provider, await readModes(paseo, provider, cwd));
  if (!modes?.some(mode => mode.id === id))
    throw new Error(`${provider} 작업 권한 모드 '${id}'를 확인할 수 없습니다. 설정에서 사용할 수 있는 작업 권한을 선택하세요. / Could not verify the '${id}' worker permission mode for ${provider}. Choose an available worker mode in Settings.`);
}

export async function readProviderAvailability(paseo: Pick<Sdk, "providers">) {
  try {
    const result = await paseo.providers.listAvailable();
    if (!result.error) return result.providers;
  } catch {
    // RPC diagnostics may contain local paths or configuration details.
  }
  throw new Error("호스트의 실행기 목록을 확인하지 못했습니다. / Could not read the host's provider list.");
}

type ProviderSdk = Pick<Sdk, "providers"> & Partial<Pick<Sdk, "config">>;
const coordinatorTools = ["read_board_conversation", "plan_board_assignment", "assign_board_worker"];
const codexEnvironment = z.object({
  CODEX_HOME: z.string().optional(),
  OPENAI_BASE_URL: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
});
type ProviderConfig = NonNullable<Awaited<ReturnType<Sdk["config"]["get"]>>["config"]["providers"]>[string];

function hasCustomModels(config?: ProviderConfig) {
  return [config?.models, config?.additionalModels].some(models => Array.isArray(models) && models.length > 0);
}

function isCodexAccount(id: string, config?: ProviderConfig) {
  if (hasCustomModels(config)) return false;
  const env = codexEnvironment.safeParse(config?.env ?? {});
  if (!env.success || env.data.OPENAI_BASE_URL || env.data.OPENAI_API_KEY) return false;
  return id === "codex" || (config?.extends === "codex" && !!env.data.CODEX_HOME);
}

export async function readProviderDirectory(paseo: ProviderSdk, cwd?: string, withLabels = false, withCoordinatorModes = false,
  requireFullAccess = false, gate?: ProviderGate): Promise<Directory> {
  const [availability, labels, config] = await Promise.all([
    readProviderAvailability(paseo),
    withLabels ? paseo.providers.snapshot().then(s => new Map(s.entries.map(e => [e.provider, e.label]))).catch(() => null) : null,
    Promise.resolve().then(async () => (await paseo.config?.get())?.config).catch(() => undefined),
  ]);
  const providerConfig = config?.providers;
  const codexAccountIds = [...new Set(["codex", ...Object.keys(providerConfig ?? {})])]
    .filter(id => isCodexAccount(id, providerConfig?.[id]));
  const visible = gate ? availability.filter(p => gate.providers.includes(p.provider)) : availability;
  const rows = await Promise.all(visible.map(async ({ provider, available, error }) => {
    const configured = providerConfig && Object.hasOwn(providerConfig, provider) ? providerConfig[provider] : undefined;
    available = available && configured?.enabled !== false;
    const info: Omit<ProviderEntry, "included"> = {
      id: provider, label: labels?.get(provider)?.trim() || provider, available,
      status: available ? "error" : "unavailable", modelCount: null,
    };
    const models: CatalogModel[] = [];
    if (available && !error) {
      try {
        const result = await paseo.providers.listModels(provider, cwd ? { cwd } : undefined);
        if (!result.error && Array.isArray(result.models)) {
          const base = configured?.extends;
          const alias = !coordinatorModes.has(provider) && (base === "codex" || base === "claude") ? base : undefined;
          const workerAdapter = hasCustomModels(configured) ? undefined : alias;
          const adapter = alias ?? provider;
          const readsCoordinatorModes = withCoordinatorModes && (withLabels || coordinatorModes.has(adapter));
          const modes = (readsCoordinatorModes || requireFullAccess) && result.models.some(m => m.isSelectable !== false)
            ? await readModes(paseo, provider, cwd) : null;
          const fullAccessWorkerMode = requireFullAccess ? fullAccessModeOf(adapter, modes) : undefined;
          const toolPolicy = configured?.paseoTools;
          const hasTools = config?.mcp?.enabled !== false && config?.mcp?.injectIntoAgents !== false
            && toolPolicy?.enabled !== false && !coordinatorTools.some(name => toolPolicy?.disabledTools?.includes(name));
          const coordinatorMode = hasTools ? coordinatorModeOf(adapter, modes, provider) : null;
          if (withLabels && withCoordinatorModes) info.workerModes = requireFullAccess
            ? modes?.filter(mode => mode.id === fullAccessWorkerMode).map(({ id, label }) => ({ id, label })) ?? null
            : workerModesOf(provider, modes);
          for (const model of result.models) {
            if (model.isSelectable === false) continue;
            models.push({
              provider, model: model.id, label: model.label, isDefault: !!model.isDefault,
              // Cursor exposes effort variants as selectable model IDs.
              efforts: provider === "cursor" ? [] : (model.thinkingOptions ?? []).map(option => option.id),
              ...(withCoordinatorModes ? { coordinatorMode } : {}),
              ...(coordinatorMode && alias && { coordinatorAdapter: alias }),
              ...(workerAdapter && { workerAdapter }),
              ...(fullAccessWorkerMode && { fullAccessWorkerMode }),
              ...(codexAccountIds.includes(provider) && { codexAccountIds }),
            });
          }
          info.modelCount = models.length;
          info.status = models.length ? "ready" : "empty";
        }
      } catch {
        // Keep this provider visible with unknown count; other providers still work.
      }
    }
    return { info, models };
  }));
  return { providers: rows.map(row => row.info), catalog: policyCatalog(rows.flatMap(row => row.models), gate) };
}

export async function readCatalog(paseo: ProviderSdk, cwd?: string, withCoordinatorModes = false, requireFullAccess = false, gate?: ProviderGate) {
  const directory = await readProviderDirectory(paseo, cwd, false, withCoordinatorModes, requireFullAccess, gate);
  const available = directory.providers.filter(p => p.available);
  if (available.length && available.every(p => p.status === "error"))
    throw new Error("이 호스트의 모델 목록을 읽지 못했습니다. 연결을 확인하고 다시 시도해 주세요. / Could not read this host's model list. Check the connection and try again.");
  return directory.catalog;
}

export function configForRoute(choice: RouteChoice): PaseoAgentConfig {
  return {
    provider: choice.provider + "/" + choice.model,
    ...(choice.effort !== null ? { thinkingOptionId: choice.effort } : {}),
  };
}

function usable(workspace: PaseoWorkspace) {
  return !workspace.internal && !workspace.background && !workspace.archivingAt && !!workspace.workspaceDirectory &&
    (!workspace.setupStatus || workspace.setupStatus === "completed");
}

export async function readManagedWorkspaces(paseo: Pick<Sdk, "workspaces">, projects: string[]): Promise<WorkspaceChoice[]> {
  if (!projects.length) return [];
  const rows = await readPages<PaseoWorkspace>(page => paseo.workspaces.list({
    filter: { includeBackground: false }, sort: [{ key: "project_id", direction: "asc" }], page,
  }));
  return rows.filter(w => usable(w) && projects.includes(w.projectId)).map(w => ({
    id: w.id, projectId: w.projectId, title: w.title?.trim() || w.name,
  }));
}

// A caller-chosen UUID keeps old hosts from silently falling back to unkeyed create-and-prompt.
export function creationUuid(key: string, kind: "agent" | "prompt") {
  const bytes = createHash("sha256").update("coordinator-board/dispatch/" + kind + "/" + key).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

const fingerprintKey = "coordinator-board/dispatch-intent";
export const dispatchParentKey = "coordinator-board/dispatch-parent";
const modeKey = "coordinator-board/dispatch-mode";
const serviceTierKey = "coordinator-board/dispatch-service-tier";
const deferredPromptKey = "coordinator-board/dispatch-deferred-prompt";
const routeSourceKey = "coordinator-board/dispatch-route-source";
const routeProviderKey = "coordinator-board/dispatch-route-provider";
export const assignmentReceiptKey = "coordinator-board/assignment-receipt";

type WorkerTarget = {
  projectId: string;
  parentServerId?: string;
  receiptFingerprint?: string;
  beforeCreate: () => Promise<void>;
  deliver?: (worker: Awaited<ReturnType<Sdk["agents"]["create"]>>, parent: string, messageId: string, text: string,
    requiredMode?: string) => Promise<void>;
};

export async function readWorkerSpeedTiers(paseo: ProviderSdk, model: ModelKey, cwd: string): Promise<Partial<Record<ModelSpeedTier, string>> | null> {
  const result = await paseo.providers.listControls({ provider: model.provider + "/" + model.model, cwd }).catch(() => null);
  if (!result || result.error)
    throw new Error("대상 호스트의 작업 속도를 확인할 수 없습니다. / Could not verify worker speed on the destination host.");
  const control = result.controls?.find(control => control.type === "select" && control.key === "service_tier");
  if (control?.type !== "select") return null;
  const offered = new Set(control.choices.map(choice => choice.value));
  const tiers: Partial<Record<ModelSpeedTier, string>> = {};
  for (const speed of modelSpeedTierSchema.options) {
    if (offered.has(speed)) tiers[speed] = speed;
  }
  tiers.fast ??= control.choices.find(choice => choice.label.toLowerCase() === "fast")?.value
    ?? (offered.has("priority") ? "priority" : undefined);
  return tiers;
}

function validateCoordinatorRoute(route: RouteChoice, catalog: CatalogModel[], excluded: string[], needsHooks: boolean | undefined,
  modeId: string | undefined) {
  if (excluded.includes(route.provider))
    throw new Error("보드 배정에서 제외한 실행기입니다. 활성화된 실행기를 선택해 주세요. / This route uses an excluded provider. Choose an enabled provider.");
  if (!available(route, catalog))
    throw new Error("대상 호스트에서 실행기·모델·추론 강도를 확인할 수 없습니다. / This provider, model or reasoning effort is unavailable in the destination catalog.");
  if (needsHooks && !supportsWorkerHooks(route.provider, catalog))
    throw new Error("이 실행기는 작업에 필요한 네이티브 훅을 지원하지 않습니다. / This provider does not support the native hooks required for this task.");
  if (!modeId)
    throw new Error("설정에서 이 실행기의 작업 권한 모드를 선택해 주세요. / Choose a worker permission mode for this provider in Settings.");
}

export async function dispatchWorker(paseo: Pick<Sdk, "agents" | "workspaces"> & Partial<Pick<Sdk, "projects">> & ProviderSdk, request: DispatchInput,
  getScope: () => DispatchScope, placement?: WorkerTarget) {
  const input = assignmentInputSchema.parse(request);
  const start = getScope();
  const revision = policyRevision(start);
  if (start.providerPolicy && (placement?.parentServerId || placement?.deliver ||
      (placement && placement.projectId !== input.projectId))) throw new Error(localOnly);
  let registry: Registry = start.providerPolicy ? await projectRegistry(paseo) : [];
  const scopeForProject = (state = getScope()) => {
    requireSamePolicy(revision, state);
    const gate = projectGate(state, input.projectId, registry);
    requireProvider(gate, input.expectedRoute.provider);
    if (typeof state.coordinator !== "string" || !state.coordinator) throw new Error("현재 기기의 코디네이터를 먼저 지정해 주세요.");
    if (!state.projects.includes(input.projectId)) throw new Error("이 호스트에서 관리할 프로젝트를 먼저 선택해 주세요.");
    return {
      workerModeOverrides: state.workerModeOverrides ?? {},
      requireFullAccess: state.requireFullWorkerAccess === true,
      coordinator: state.coordinator,
      gate,
      routing: policyRoutes(routingForProject(state.routing, state.projectRouting, input.projectId, state.projectConfigurations), gate),
      configuration: projectConfigurationsFor(state.projectConfigurations, input.projectId),
      excluded: [...state.excludedProviders, ...projectProviderExclusions(state.projectExcludedProviders, input.projectId)],
      enforceRoutes: state.enforceWorkerRoutes === true,
      usageRouting: state.usageRouting !== false,
    };
  };
  const initial = scopeForProject(start.providerPolicy ? getScope() : start);
  const routeSource = input.routeSource ?? "board";
  const usesBoardUsage = (scope: typeof initial) =>
    (routeSource === "board" || scope.enforceRoutes) && scope.usageRouting && !scope.routing[input.grade];
  const sessionId = creationUuid(input.requestKey, "agent");
  const fingerprint = createHash("sha256").update(JSON.stringify([
    input.projectId, input.workspaceId, input.grade, input.title, input.prompt, !!input.needsHooks,
    input.expectedRoute.provider, input.expectedRoute.model, input.expectedRoute.effort,
    // Preserve the fingerprint of requests made before choosing a route source was possible.
    ...(input.routeSource ? [input.routeSource] : []),
    ...(input.taskKind ? [{ taskKind: input.taskKind }] : []),
  ])).digest("hex");
  const workspace = paseo.workspaces.ref(input.workspaceId);
  const [target, receipt] = await Promise.all([workspace.refresh(), paseo.agents.ref(sessionId).refresh()]);
  if (!target?.workspaceDirectory || target.id !== input.workspaceId || target.projectId !== (placement?.projectId ?? input.projectId) || !usable(target) ||
      (placement?.parentServerId && !workspacePathIsAbsolute(target.workspaceDirectory))) {
    throw new Error("선택한 프로젝트에서 작업 가능한 워크스페이스를 다시 골라 주세요.");
  }
  let parent: string;
  let modeId: string | undefined;
  let serviceTier: string | undefined;
  let includeRouteSource = true;
  let deferredLocalPrompt = (initial.requireFullAccess || !!initial.gate) && !placement?.deliver;
  let route = input.expectedRoute;
  // Repeat live identity checks after host placement and again after the timeline read.
  const verifyTarget = async (current = target) => {
    if (!initial.gate) return;
    if (!current || current.id !== target.id || current.projectId !== input.projectId || !usable(current) ||
        !current.projectRootPath || current.workspaceDirectory !== target.workspaceDirectory) throw new Error(providerDenied);
    const state = getScope();
    requireSamePolicy(revision, state);
    registry = await projectRegistry(paseo);
    await verifyCoordinator(paseo, state, registry);
    const gate = projectGate(state, input.projectId, registry, current.projectRootPath, current.workspaceDirectory ?? undefined);
    requireProvider(gate, route.provider);
    scopeForProject();
  };
  if (initial.gate) await verifyTarget();
  type Agent = NonNullable<Awaited<ReturnType<ReturnType<Sdk["agents"]["ref"]>["refresh"]>>>["agent"];
  const verifyWorker = (agent: Agent) => {
    requireMatchingProfile(agent);
    // Check the receipt on every live read. An old inline create cannot be safely
    // replayed with a deferred prompt, even when the account and workspace match.
    const recorded = agent.metadata?.[routeProviderKey];
    if (agent.id !== sessionId || agent.archivedAt || agent.internal || agent.workspaceId !== target.id ||
        agent.provider !== route.provider || agent.metadata?.[fingerprintKey] !== fingerprint ||
        agent.metadata[dispatchParentKey] !== initial.coordinator || agent.metadata[deferredPromptKey] !== true ||
        (recorded !== undefined ? recorded : input.expectedRoute.provider) !== route.provider)
      throw new Error(providerDenied);
    const state = getScope();
    requireSamePolicy(revision, state);
    verifySessionLocation(state, registry, target, agent);
  };
  const readWorkerCatalog = () => readCatalog(paseo, target.workspaceDirectory, false, initial.requireFullAccess, initial.gate);
  const verifyFullAccess = (catalog: CatalogModel[]) => {
    const required = catalog.find(model => model.provider === route.provider)?.fullAccessWorkerMode;
    if (!required) throw new Error(unavailableFullAccess);
    return required;
  };
  let verifyBeforeCreate: (() => void) | undefined;
  if (receipt) {
    scopeForProject();
    if (receipt.agent.id !== sessionId || receipt.agent.workspaceId !== target.id || receipt.agent.archivedAt ||
        receipt.agent.internal || receipt.agent.metadata?.[fingerprintKey] !== fingerprint ||
        (placement?.receiptFingerprint && receipt.agent.metadata?.[assignmentReceiptKey] !== placement.receiptFingerprint)) {
      throw new Error("이미 다른 작업에 사용한 요청입니다. 새 작업으로 시작해 주세요.");
    }
    const previousParent = receipt.agent.metadata[dispatchParentKey];
    if (typeof previousParent !== "string" || !previousParent) throw new Error("기존 작업의 상위 세션을 확인할 수 없습니다.");
    parent = previousParent;
    const previousMode = receipt.agent.metadata[modeKey];
    if (typeof previousMode === "string") modeId = previousMode;
    const previousTier = receipt.agent.metadata[serviceTierKey];
    if (typeof previousTier === "string") serviceTier = previousTier;
    const previousProvider = receipt.agent.metadata[routeProviderKey];
    if (typeof previousProvider === "string") route = { ...route, provider: previousProvider };
    if (initial.gate) {
      requireProvider(initial.gate, route.provider);
      verifyWorker(receipt.agent);
    }
    if (initial.requireFullAccess || initial.gate) {
      const catalog = await readWorkerCatalog();
      if (initial.gate && (!available(route, catalog) || (input.needsHooks && !supportsWorkerHooks(route.provider, catalog))))
        throw new Error(providerDenied);
      if (initial.requireFullAccess && (modeId !== verifyFullAccess(catalog) || receipt.agent.currentModeId !== modeId))
        throw new Error(unavailableFullAccess);
    }
    // Replay old create payloads without metadata added in later versions.
    deferredLocalPrompt = receipt.agent.metadata[deferredPromptKey] === true;
    includeRouteSource = Object.hasOwn(receipt.agent.metadata, routeSourceKey);
    // An agent snapshot alone does not confirm that its initial prompt was accepted.
    // Replay the original creation key/payload so the daemon settles that operation.
  } else {
    const checkUsage = usesBoardUsage(initial);
    const [catalog, usage] = await Promise.all([
      readWorkerCatalog(),
      checkUsage ? readAccountUsage(paseo) : [],
    ]);
    const selectRoute = (state: typeof initial) => {
      const enabled = eligibleWorkerCatalog(includedCatalog(catalog, state.excluded), state.requireFullAccess);
      const expected = input.expectedRoute;
      if (routeSource === "coordinator" && !state.enforceRoutes) {
        const allowed = input.needsHooks ? enabled.filter(model => supportsWorkerHooks(model.provider, enabled)) : enabled;
        return codexAccountFallback(expected, enabled, allowed) ?? expected;
      }
      if (checkUsage !== usesBoardUsage(state))
        throw new Error("배정 설정이 바뀌었습니다. 미리보기를 다시 확인해 주세요. / Routing settings changed. Preview the assignment again.");
      const selected = resolveRoute(input.grade, state.routing, enabled, input.needsHooks, state.usageRouting ? usage : []);
      if (!selected && state.requireFullAccess) throw new Error(unavailableFullAccess);
      if (selected && sameRoute(expected, selected)) return selected;
      if (selected) {
        const alternate = codexAccountFallback(expected, enabled, enabled.filter(model => model.provider === selected.provider));
        if (alternate && sameRoute(alternate, selected)) return selected;
      }
      throw new Error("현재 배정 결과가 미리보기와 다릅니다. 호스트와 모델을 다시 확인해 주세요. / The current route differs from the preview. Check the host and model.");
    };
    route = selectRoute(initial);
    const provider = route.provider;
    requireProvider(initial.gate, provider);
    const workerSpeed = workerSpeedForModel(initial.configuration, route);
    modeId = initial.requireFullAccess ? verifyFullAccess(catalog) : effectiveWorkerMode(provider, initial.workerModeOverrides, catalog);
    if (routeSource === "coordinator") validateCoordinatorRoute(route, catalog, initial.excluded, input.needsHooks, modeId);
    const [tiers] = await Promise.all([
      workerSpeed ? readWorkerSpeedTiers(paseo, route, target.workspaceDirectory) : null,
      modeId && !initial.requireFullAccess ? requireWorkerMode(paseo, provider, modeId, target.workspaceDirectory) : null,
    ]);
    if (tiers && workerSpeed) serviceTier = tiers[workerSpeed] ?? "default";
    const state = scopeForProject();
    if (!sameRoute(route, selectRoute(state)))
      throw new Error("배정 설정이 바뀌었습니다. 미리보기를 다시 확인해 주세요. / Routing settings changed. Preview the assignment again.");
    if (workerSpeedForModel(state.configuration, route) !== workerSpeed)
      throw new Error("작업 속도 설정이 바뀌었습니다. 미리보기를 다시 확인해 주세요. / Worker speed settings changed. Preview the assignment again.");
    if (!initial.requireFullAccess && modeId !== effectiveWorkerMode(provider, state.workerModeOverrides, catalog))
      throw new Error("작업 권한 설정이 바뀌었습니다. 미리보기를 다시 확인해 주세요. / Worker permission settings changed. Preview the assignment again.");
    if (routeSource === "coordinator") {
      validateCoordinatorRoute(route, catalog, state.excluded, input.needsHooks, modeId);
    }
    parent = state.coordinator;
    // Placement can await another host. Recheck the selected route after it returns.
    verifyBeforeCreate = () => {
      const current = scopeForProject();
      if (current.enforceRoutes !== initial.enforceRoutes || current.coordinator !== parent ||
          !sameRoute(route, selectRoute(current)))
        throw new Error("배정 설정이 바뀌었습니다. 미리보기를 다시 확인해 주세요. / Routing settings changed. Preview the assignment again.");
    };
  }
  if (input.expectedModeId !== undefined && input.expectedModeId !== modeId)
    throw new Error("작업 권한이 배정 미리보기와 다릅니다. 호스트 설정을 다시 확인해 주세요. / The worker permission mode differs from the assignment preview. Check the host settings.");
  if (initial.gate) scopeForProject();
  await placement?.beforeCreate();
  const revalidate = async () => {
    const live = await workspace.refresh();
    if (!live) throw new Error(providerDenied);
    await verifyTarget(live);
  };
  if (initial.gate) {
    await revalidate();
    if (receipt) {
      const live = (await paseo.agents.ref(sessionId).refresh())?.agent;
      if (!live || live.metadata?.[routeProviderKey] !== receipt.agent.metadata?.[routeProviderKey] ||
          (modeId && live.currentModeId !== modeId)) throw new Error(providerDenied);
      verifyWorker(live);
    }
  }
  verifyBeforeCreate?.();
  const checkAccessPolicy = (agent?: Agent) => {
    const current = scopeForProject();
    requireProvider(current.gate, route.provider);
    if (current.gate && agent) verifyWorker(agent);
    if (current.requireFullAccess !== initial.requireFullAccess)
      throw new Error("작업 권한 설정이 바뀌었습니다. 미리보기를 다시 확인해 주세요. / Worker permission settings changed. Preview the assignment again.");
  };
  checkAccessPolicy();
  const messageId = creationUuid(input.requestKey, "prompt");
  const worker = await workspace.agents.create({
    agentId: sessionId, idempotencyKey: "coordinator-board/worker/" + input.requestKey,
    ...(!placement?.deliver && !deferredLocalPrompt && { clientMessageId: messageId, prompt: input.prompt }),
    parent: placement?.parentServerId ? { serverId: placement.parentServerId, agentId: parent } : parent,
    config: { ...configForRoute(route), ...(modeId && { modeId }), ...(serviceTier && { options: { service_tier: serviceTier } }) },
    title: input.title,
    metadata: {
      ...(!placement?.parentServerId && { [reportingKey]: true }),
      [fingerprintKey]: fingerprint, "coordinator-board/grade": input.grade,
      ...(input.taskKind && { "coordinator-board/task-kind": input.taskKind }),
      [dispatchParentKey]: parent, ...(modeId && { [modeKey]: modeId }),
      ...(deferredLocalPrompt && { [deferredPromptKey]: true }),
      ...(includeRouteSource && { [routeSourceKey]: routeSource }),
      ...(route.provider !== input.expectedRoute.provider && { [routeProviderKey]: route.provider }),
      ...(serviceTier && { [serviceTierKey]: serviceTier }),
      ...(placement?.receiptFingerprint && { [assignmentReceiptKey]: placement.receiptFingerprint }),
    },
  });
  if (worker.id !== sessionId || worker.workspaceId !== target.id) throw new Error("생성된 세션과 대상 워크스페이스가 일치하는지 확인해 주세요.");
  if (modeId || initial.gate) {
    const agent = (await paseo.agents.ref(sessionId).refresh())?.agent;
    if (initial.gate) {
      if (!agent || agent.id !== sessionId || agent.archivedAt || agent.internal) throw new Error(providerDenied);
      checkAccessPolicy(agent);
    }
    if (modeId && agent?.currentModeId !== modeId)
      throw new Error(`작업 세션 ${sessionId}을 만들었지만 요청한 권한 '${modeId}'를 확인할 수 없습니다. 기존 세션에서 권한을 확인하세요. / Worker ${sessionId} was created, but its '${modeId}' permission mode could not be verified. Check the existing session.`);
  }
  if (placement?.deliver) await placement.deliver(worker, parent, messageId, input.prompt, initial.requireFullAccess ? modeId : undefined);
  else if (deferredLocalPrompt) await sendWorkerAssignment(paseo, sessionId, parent, undefined, messageId, input.prompt, checkAccessPolicy, modeId, initial.gate ? revalidate : undefined);
  return { sessionId, route, ...(modeId && { modeId }), ...(input.taskKind && { taskKind: input.taskKind }) };
}

type MessagePage = Awaited<ReturnType<ReturnType<Sdk["agents"]["ref"]>["timeline"]["refetch"]>>;

export function hasSourcedMessage(page: MessagePage, messageId: string, sender: string, text: string) {
  return !page.error && !page.gap && !page.staleCursor && page.entries.some(({ item }) =>
    item.type === "tool_call" && item.callId === "paseo-agent-message:" + messageId &&
    item.agentMessage?.event === "message" && item.agentMessage.sender.id === sender && item.agentMessage.text === text);
}

export async function sendWorkerAssignment(paseo: Pick<Sdk, "agents">, sessionId: string, sourceAgentId: string,
  sourceAgentServerId: string | undefined, messageId: string, text: string,
  checkScope: (agent: NonNullable<Awaited<ReturnType<ReturnType<Sdk["agents"]["ref"]>["refresh"]>>>["agent"]) => void,
  requiredMode?: string, revalidate?: () => Promise<void>) {
  const worker = paseo.agents.ref(sessionId);
  const options = { sourceAgentId, sourceAgentServerId, messageId };
  const unconfirmed = (cause?: unknown) => Object.assign(new Error(
    "작업 지시의 전송 여부를 확인하지 못했습니다. 같은 요청 키로 다시 확인해 주세요. / Could not confirm delivery of the work request. Retry with the same request key.",
    { cause },
  ), { code: (cause as { code?: string } | null)?.code });

  const timeline = await worker.timeline.refetch({ direction: "tail", projection: "projected", limit: 48 })
    .catch(cause => { throw unconfirmed(cause); });
  if (timeline.error || timeline.gap || timeline.staleCursor) throw unconfirmed();
  const delivered = hasSourcedMessage(timeline, messageId, sourceAgentId, text);
  if (delivered && !revalidate) return;
  if (revalidate) await revalidate();
  const agent = (await worker.refresh().catch(cause => { throw unconfirmed(cause); }))?.agent;
  if (!agent || agent.id !== sessionId || agent.archivedAt || agent.internal || (!delivered && !canReceiveBoardInput(agent, false))) {
    throw new Error(sourceAgentServerId
      ? "원격 세션이 작업 지시를 받을 수 있는 상태인지 확인해 주세요. / Check whether the remote session is ready for a work request."
      : "작업 세션이 지시를 받을 수 있는 상태인지 확인해 주세요. / Check whether the worker session is ready for a work request.");
  }
  if (requiredMode && agent.currentModeId !== requiredMode) throw new Error(unavailableFullAccess);
  checkScope(agent);
  if (delivered) return;
  // Use the host's queue. A failed send can only be checked again by an explicit same-key replay.
  await worker.send(text, options).catch(cause => { throw unconfirmed(cause); });
}
