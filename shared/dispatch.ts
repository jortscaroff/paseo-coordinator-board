import { z } from "zod";
import { preferCapacity, type AccountUsage } from "./usage-routing";
import { hostIdentity, placementFields } from "./host-assignment";

const identifier = z.string().min(1).max(256);
export const dispatchProjectId = z.string().min(1).max(4096);
export const gradeSchema = z.enum(["A", "B", "C", "D", "M"]);
export const workerGradeSchema = z.enum(["A", "B", "C", "D"]);
export const routeChoiceSchema = z.object({
  provider: identifier,
  model: identifier,
  effort: identifier.nullable(),
});
export const workerModeProvider = identifier.refine(id => !["__proto__", "constructor", "prototype"].includes(id));
const fullAccessWorkerMode = z.enum(["full-access", "bypassPermissions"]);
export function recommendedWorkerMode(provider: string, catalog?: readonly CatalogModel[]): string | undefined {
  const adapter = workerAdapterFor(provider, catalog);
  if (adapter === "claude") return "auto";
  if (adapter === "codex") return "auto-review";
}
export function effectiveWorkerMode(provider: string, overrides?: Record<string, string | undefined>, catalog?: readonly CatalogModel[]): string | undefined {
  return overrides && Object.hasOwn(overrides, provider) ? overrides[provider] : recommendedWorkerMode(provider, catalog);
}
export const workerModeOption = z.object({ id: identifier, label: z.string() });
export const providerEntrySchema = z.object({
  id: identifier, label: z.string(), available: z.boolean(), included: z.boolean(),
  workerModes: z.array(workerModeOption).nullable().optional(),
  status: z.enum(["ready", "empty", "unavailable", "error"]), modelCount: z.number().int().nonnegative().nullable(),
});
export type ProviderEntry = z.infer<typeof providerEntrySchema>;

export const catalogModelSchema = z.object({
  provider: identifier, model: identifier, label: z.string(),
  efforts: z.array(identifier), isDefault: z.boolean(),
  coordinatorMode: z.object({ id: identifier, label: z.string() }).nullable().optional(),
  coordinatorAdapter: z.enum(["claude", "codex"]).optional(),
  workerAdapter: z.enum(["claude", "codex"]).optional(),
  fullAccessWorkerMode: fullAccessWorkerMode.optional(),
  codexAccountIds: z.array(identifier).optional(),
});
const candidateList = z.array(routeChoiceSchema).min(1).max(12);
export const routePolicySchema = z.partialRecord(gradeSchema, candidateList);
const projectRoutePolicySchema = z.partialRecord(workerGradeSchema, candidateList);
export const projectRoutingSchema = z.record(dispatchProjectId, projectRoutePolicySchema);
export const maxProjectExcludedProviders = 256;
export const projectExcludedProvidersSchema = z.record(dispatchProjectId, z.array(identifier).max(maxProjectExcludedProviders));
export const projectConfigurationName = z.string().trim().min(1).max(60);
export const projectConfigurationId = z.uuid();
export const workerSpeedSchema = z.enum(["default", "fast", "ultrafast"]);
export const modelSpeedTierSchema = z.enum(["default", "flex", "fast", "ultrafast"]);
export const modelSpeedSchema = z.union([modelSpeedTierSchema, z.literal("provider-default")]);
export const modelKeySchema = routeChoiceSchema.pick({ provider: true, model: true });
const modelSpeedsSchema = z.array(modelKeySchema.extend({ speed: modelSpeedSchema }));
const configurationLabel = z.object({ id: projectConfigurationId, name: projectConfigurationName });
export const projectConfigurationLimit = 12;
export const projectConfigurationsSchema = z.record(dispatchProjectId, z.object({
  activeId: projectConfigurationId.nullable(),
  defaultWorkerSpeed: workerSpeedSchema.optional(),
  defaultModelSpeeds: modelSpeedsSchema.optional(),
  configurations: z.array(configurationLabel.extend({
    routes: projectRoutePolicySchema, workerSpeed: workerSpeedSchema.optional(), modelSpeeds: modelSpeedsSchema.optional(),
  })).max(projectConfigurationLimit),
}));
export const projectConfigurationLabelsSchema = z.record(dispatchProjectId, z.object({
  activeId: projectConfigurationId.nullable(), configurations: z.array(configurationLabel), workerSpeed: workerSpeedSchema.optional(),
  modelSpeeds: modelSpeedsSchema.optional(),
}));
export const workspaceChoiceSchema = z.object({ id: identifier, projectId: dispatchProjectId, title: z.string() });
export const dispatchInputSchema = z.strictObject({
  projectId: dispatchProjectId, workspaceId: identifier, grade: workerGradeSchema,
  title: z.string().trim().min(1).max(160), prompt: z.string().trim().min(1).max(24000),
  requestKey: z.string().min(12).max(96).regex(/^[a-zA-Z0-9_-]+$/),
  expectedRoute: routeChoiceSchema, expectedModeId: identifier.optional(), needsHooks: z.boolean().optional(),
  routeSource: z.literal("coordinator").optional(),
  ...placementFields, expectedHostId: hostIdentity.optional(),
});
export const taskKindSchema = z.enum(["lookup", "execution", "implementation", "diagnosis", "review", "design"]);
export const assignmentInputSchema = dispatchInputSchema.extend({
  taskKind: taskKindSchema.optional(),
  wait: z.strictObject({ deadline: z.iso.datetime({ offset: true }) }).optional(),
});

export type Grade = z.infer<typeof gradeSchema>;
export type WorkerGrade = z.infer<typeof workerGradeSchema>;
export type RouteChoice = z.infer<typeof routeChoiceSchema>;
export type CatalogModel = z.infer<typeof catalogModelSchema>;
export type RoutePolicy = z.infer<typeof routePolicySchema>;
export type ProjectRouting = z.infer<typeof projectRoutingSchema>;
export type ProjectConfigurations = z.infer<typeof projectConfigurationsSchema>;
export type WorkerSpeed = z.infer<typeof workerSpeedSchema>;
export type ModelSpeed = z.infer<typeof modelSpeedSchema>;
export type ModelSpeedTier = z.infer<typeof modelSpeedTierSchema>;
export type ModelKey = z.infer<typeof modelKeySchema>;
export type ProjectExcludedProviders = z.infer<typeof projectExcludedProvidersSchema>;
export type WorkspaceChoice = z.infer<typeof workspaceChoiceSchema>;
export type DispatchInput = z.infer<typeof assignmentInputSchema>;

export function projectConfigurationsFor(configurations: ProjectConfigurations | undefined, projectId: string) {
  return configurations && Object.hasOwn(configurations, projectId) ? configurations[projectId] : undefined;
}

export function activeProjectConfiguration(state: ProjectConfigurations[string] | undefined) {
  return state?.configurations.find(configuration => configuration.id === state.activeId);
}

export function projectWorkerSpeed(state: ProjectConfigurations[string] | undefined) {
  const active = activeProjectConfiguration(state);
  return active ? active.workerSpeed : state?.defaultWorkerSpeed;
}

export function projectModelSpeeds(state: ProjectConfigurations[string] | undefined) {
  const active = activeProjectConfiguration(state);
  return (active ? active.modelSpeeds : state?.defaultModelSpeeds) ?? [];
}

export function sameModel(a: ModelKey, b: ModelKey) {
  return a.provider === b.provider && a.model === b.model;
}

export function workerSpeedForModel(state: ProjectConfigurations[string] | undefined, model: ModelKey) {
  const speed = projectModelSpeeds(state).find(entry => sameModel(entry, model))?.speed;
  return speed === "provider-default" ? undefined : speed ?? projectWorkerSpeed(state);
}

export function projectRouteOverrides(projectRouting: ProjectRouting | undefined, projectId: string, configurations?: ProjectConfigurations) {
  const active = activeProjectConfiguration(projectConfigurationsFor(configurations, projectId));
  if (active) return active.routes;
  return projectRouting && Object.hasOwn(projectRouting, projectId) ? projectRouting[projectId] : undefined;
}

export function routingForProject(routing: RoutePolicy, projectRouting: ProjectRouting | undefined, projectId: string,
  configurations?: ProjectConfigurations): RoutePolicy {
  const overrides = projectRouteOverrides(projectRouting, projectId, configurations);
  return overrides ? { ...routing, ...overrides } : routing;
}

export function projectProviderExclusions(exclusions: ProjectExcludedProviders | undefined, projectId?: string): readonly string[] {
  return exclusions && projectId && Object.hasOwn(exclusions, projectId) ? exclusions[projectId] : [];
}

function primary(provider: string): provider is "claude" | "codex" {
  return provider === "claude" || provider === "codex";
}

function workerAdapterFor(provider: string, catalog?: readonly CatalogModel[]) {
  return primary(provider) ? provider : catalog?.find(model => model.provider === provider)?.workerAdapter;
}

export function supportsWorkerHooks(provider: string, catalog?: readonly CatalogModel[]) {
  return workerAdapterFor(provider, catalog) !== undefined;
}

export function eligibleProvider(grade: Grade, provider: string, needsHooks = false, catalog?: readonly CatalogModel[], source: "explicit" | "automatic" = "explicit") {
  if (needsHooks && !supportsWorkerHooks(provider, catalog)) return false;
  if (grade === "M") {
    if (!catalog) return primary(provider);
    // Old catalogs omitted mode discovery for Claude Code and Codex.
    const hasMode = (m: CatalogModel) => !!m.coordinatorMode || (m.coordinatorMode === undefined && primary(m.provider));
    return catalog.some(m => m.provider === provider && hasMode(m));
  }
  if (grade === "A" || grade === "B") {
    // An explicit Gateway route can run ordinary work without claiming native hook support.
    if (source === "explicit" && provider === "llmgateway") return true;
    return supportsWorkerHooks(provider, catalog) || (!!catalog && !catalog.some(m => primary(m.provider) || m.workerAdapter));
  }
  if (grade === "C" && provider === "grok") {
    return !!catalog && !catalog.some(m => m.provider !== "grok");
  }
  return true;
}

export function sameRoute(a: RouteChoice, b: RouteChoice) {
  return a.provider === b.provider && a.model === b.model && a.effort === b.effort;
}

type Recommendation = [provider: string, model: string, effort: string];
const recommendations: Record<Grade, Recommendation[]> = {
  A: [["codex", "gpt-6.3-astra", "xhigh"], ["claude", "claude-fable-5-2", "xhigh"], ["codex", "gpt-6.2-astra", "xhigh"], ["claude", "claude-opus-5-5", "max"]],
  B: [["claude", "claude-opus-5-5", "high"], ["codex", "gpt-6.2-sol", "max"], ["claude", "claude-fable-5-2", "high"], ["codex", "gpt-6.3-astra", "high"]],
  C: [["codex", "gpt-6.2-sol", "high"], ["claude", "claude-sonnet-5-5", "high"], ["claude", "claude-opus-5-5", "medium"]],
  D: [["codex", "gpt-6-luna", "low"], ["claude", "claude-haiku-5-5", "medium"], ["claude", "claude-sonnet-5-5", "medium"]],
  M: [["codex", "gpt-6.2-sol", "medium"], ["claude", "claude-opus-5-5", "medium"], ["codex", "gpt-6.3-astra", "medium"]],
};

export function available(choice: RouteChoice, catalog: CatalogModel[]) {
  return catalog.some(m => m.provider === choice.provider && m.model === choice.model &&
    (choice.effort === null || m.efforts.includes(choice.effort)));
}

export function includedCatalog(catalog: CatalogModel[], excludedProviders: readonly string[], projectExclusions: readonly string[] = []) {
  const excluded = new Set([...excludedProviders, ...projectExclusions]);
  return catalog.filter(m => !excluded.has(m.provider));
}

export function codexAccountFallback(choice: RouteChoice, catalog: CatalogModel[], allowed = catalog): RouteChoice | null {
  if (catalog.some(model => model.provider === choice.provider)) return null;
  const alternate = allowed.find(model => model.codexAccountIds?.includes(choice.provider)
    && model.model === choice.model && (choice.effort === null || model.efforts.includes(choice.effort)));
  return alternate ? { ...choice, provider: alternate.provider } : null;
}

export function validateCandidates(grade: Grade, candidates: RouteChoice[], catalog: CatalogModel[], saved: RouteChoice[] = []) {
  const seen: RouteChoice[] = [];
  for (const choice of candidates) {
    const retained = saved.some(prior => sameRoute(prior, choice));
    if (!retained && (!eligibleProvider(grade, choice.provider, false, catalog) || !available(choice, catalog))) {
      throw new Error("이 등급과 호스트에서 사용할 수 있는 실행기·모델·추론 강도를 선택해 주세요.");
    }
    if (seen.some(prior => sameRoute(prior, choice))) throw new Error("같은 배정 후보가 두 번 있습니다.");
    seen.push(choice);
  }
}

// The models the board tries on its own, best first: the recommendation table, then each remaining provider's default.
export function recommendedRoutes(grade: Grade, catalog: CatalogModel[], needsHooks = false): RouteChoice[] {
  const eligible = eligibleCatalog(grade, catalog, needsHooks, "automatic");
  const native = grade === "M" ? eligible.filter(model => primary(model.provider) || model.codexAccountIds) : [];
  const allowed = native.length ? native : eligible;
  const choices: RouteChoice[] = [];
  for (const [provider, model, effort] of recommendations[grade]) {
    const match = allowed.find(m => m.provider === provider && m.model === model);
    const route = match ? { provider, model, effort: match.efforts.includes(effort) ? effort : null }
      : codexAccountFallback({ provider, model, effort }, catalog, allowed);
    if (route) choices.push(route);
  }
  const seen = new Set(choices.map(choice => choice.provider));
  for (const model of [...allowed.filter(m => m.isDefault),...allowed]) {
    if (seen.has(model.provider)) continue;
    seen.add(model.provider);
    const effort = grade !== "M" && primary(model.provider) && model.efforts.includes("high") ? "high" : null;
    choices.push({provider:model.provider,model:model.model,effort});
  }
  return choices;
}

function eligibleCatalog(grade: Grade, catalog: CatalogModel[], needsHooks: boolean, source: "explicit" | "automatic" = "explicit") {
  const providers = new Set(catalog.map(m => m.provider));
  for (const provider of providers) {
    if (!eligibleProvider(grade, provider, needsHooks, catalog, source)) providers.delete(provider);
  }
  return catalog.filter(m => providers.has(m.provider));
}

export function resolveRoute(grade: Grade, policy: RoutePolicy, catalog: CatalogModel[], needsHooks = false, usage:readonly AccountUsage[] = []): RouteChoice | null {
  const overrides = policy[grade];
  if (overrides) {
    const allowed = eligibleCatalog(grade, catalog, needsHooks);
    for (const choice of overrides) {
      if (available(choice, allowed)) return choice;
      const alternate = codexAccountFallback(choice, catalog, allowed);
      if (alternate) return alternate;
    }
    return null;
  }
  return preferCapacity(recommendedRoutes(grade, catalog, needsHooks),usage);
}
