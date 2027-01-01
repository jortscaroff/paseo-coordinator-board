import { closeSync, fstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { dispatchProjectId, gradeSchema, projectProviderExclusions, routePolicySchema, sameRoute,
  type CatalogModel, type ProjectExcludedProviders, type RouteChoice, type RoutePolicy } from "../shared/dispatch";
import { openNoFollowSync } from "./safe-open";

const invalid = "호스트 실행기 정책 파일을 확인하세요. / Check the host provider policy file.";
const identity = "프로젝트 등록과 실제 경로를 확인하세요. / Could not verify the registered project and its root.";
export const providerDenied = "이 프로젝트의 실행기 정책에서 허용하지 않습니다. / The project provider policy does not allow this selection.";
export const policyChanged = "실행기 정책이나 관리 범위가 바뀌었습니다. / Provider policy or project scope changed. Refresh the plan.";
export const localOnly = "실행기 정책 적용 시 로컬 배정만 가능합니다. / Provider policy requires a local assignment.";
const incompatible = "관리 프로젝트가 함께 쓸 수 있는 코디네이터가 없습니다. / Select projects that share an allowed coordinator provider.";

// Provider IDs are the first component of Paseo's provider/model string. Models can contain slashes.
const providerId = z.string().min(1).max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const pool = z.strictObject({
  providers: z.array(providerId).min(1).max(256),
  fallbacks: routePolicySchema.optional(),
});
const binding = pool.extend({
  projectId: dispatchProjectId.refine(id => id.trim() === id && id !== "unassigned"),
  projectRootPath: z.string().min(1).max(4096).refine(isAbsolute),
});

export const providerPolicySchema = z.strictObject({
  version: z.literal(1), defaults: pool, projects: z.array(binding).min(1).max(256),
}).refine(value => {
  const pools = [value.defaults, ...value.projects];
  const unique = (ids: string[]) => new Set(ids).size === ids.length;
  return unique(pools.flatMap(p => p.providers)) && unique(value.projects.map(p => p.projectId)) &&
    unique(value.projects.map(p => p.projectRootPath)) &&
    pools.every(p => Object.values(p.fallbacks ?? {}).every(routes =>
      routes.every(route => p.providers.includes(route.provider))));
});
export type ProviderPolicy = z.infer<typeof providerPolicySchema>;
export type PolicyScope = {
  projects: string[]; coordinator: string | null; requireProviderPolicy?: true; providerPolicy?: ProviderPolicy;
  excludedProviders: string[]; projectExcludedProviders?: ProjectExcludedProviders;
};
export type Registry = readonly { projectId: string; projectRootPath: string }[];
type Sdk = Partial<Pick<PluginHandlerContext["paseo"], "projects">>;
type Pool = z.infer<typeof pool>;
export type ProviderGate = Pool | undefined;

// Kept out of scope.json and all RPCs. A corrupt policy must never become an empty preference.
export function readProviderPolicy(directory: string, required: boolean): ProviderPolicy | undefined {
  let fd: number;
  try { fd = openNoFollowSync(join(directory, "provider-policy.json")); }
  catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(invalid);
  }
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 1024 * 1024) throw new Error(invalid);
    return providerPolicySchema.parse(JSON.parse(readFileSync(fd, "utf8")));
  } catch { throw new Error(invalid); }
  finally { closeSync(fd); }
}

export function policyRevision(scope: PolicyScope) {
  if (scope.requireProviderPolicy && !scope.providerPolicy) throw new Error(invalid);
  if (!scope.providerPolicy) return undefined;
  return createHash("sha256").update(JSON.stringify([scope.providerPolicy, scope.projects, scope.coordinator,
    scope.excludedProviders, scope.projectExcludedProviders])).digest("hex");
}

export function requireSamePolicy(revision: string | undefined, current: PolicyScope) {
  if (revision !== policyRevision(current)) throw new Error(policyChanged);
}

export async function projectRegistry(paseo: Sdk): Promise<Registry> {
  try {
    const result = await paseo.projects?.list();
    if (Array.isArray(result?.projects)) return result.projects;
  } catch { /* The RPC may include private paths. */ }
  throw new Error(identity);
}

function rootOf(path: string) {
  try {
    if (isAbsolute(path) && statSync(path).isDirectory()) return realpathSync.native(path);
  } catch { /* Missing and unreadable roots are both unverified. */ }
  throw new Error(identity);
}

function inside(root: string, directory: string) {
  const path = relative(root, directory);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

export function requireWorkspaceDirectory(workspace: string, cwd: string) {
  if (!inside(rootOf(workspace), rootOf(cwd))) throw new Error(providerDenied);
}

// Neither an old ID under a new root nor a re-registered root under a new ID inherits permission.
export function projectPool(policy: ProviderPolicy, id: string, registry: Registry, workspaceRoot?: string, directory?: string): Pool {
  const matches = registry.filter(p => p.projectId === id);
  if (!id || id !== id.trim() || id === "unassigned" || matches.length !== 1) throw new Error(identity);
  const root = rootOf(matches[0].projectRootPath);
  if (workspaceRoot !== undefined && rootOf(workspaceRoot) !== root) throw new Error(identity);
  const byId = policy.projects.find(p => p.projectId === id);
  const cwd = directory === undefined ? root : rootOf(directory);
  const byRoot = policy.projects.filter(p => {
    const reserved = rootOf(p.projectRootPath);
    if (p !== byId && (inside(reserved, root) || inside(reserved, cwd))) throw new Error(identity);
    return reserved === root;
  });
  if (byRoot.length > 1 || byId !== byRoot[0]) throw new Error(identity);
  return byId ?? policy.defaults;
}

export function projectGate(scope: PolicyScope, id: string, registry: Registry, workspaceRoot?: string, directory?: string): ProviderGate {
  if (!scope.providerPolicy) return;
  const pool = projectPool(scope.providerPolicy, id, registry, workspaceRoot, directory);
  const excluded = [...scope.excludedProviders, ...projectProviderExclusions(scope.projectExcludedProviders, id)];
  return { ...pool, providers: pool.providers.filter(p => !excluded.includes(p)) };
}

export function coordinatorGate(scope: PolicyScope, registry: Registry, displayOnly = false): ProviderGate {
  if (!scope.providerPolicy) return;
  const gates = scope.projects.map(id => projectGate(scope, id, registry)!);
  const providers = gates[0]?.providers.filter(p => gates.every(gate => gate.providers.includes(p)));
  if (!providers || (!displayOnly && !providers.length)) throw new Error(incompatible);
  return { providers, fallbacks: gates[0].fallbacks };
}

// Settings must still offer excluded providers so the owner can re-enable one.
export function settingsGate(scope: PolicyScope, registry: Registry): ProviderGate {
  if (!scope.providerPolicy) return;
  if (!scope.projects.length) return scope.providerPolicy.defaults;
  return coordinatorGate({ ...scope, providerPolicy: scope.providerPolicy, excludedProviders: [], projectExcludedProviders: {} }, registry);
}

export function requireProvider(gate: ProviderGate, provider: unknown) {
  if (gate && (typeof provider !== "string" || !gate.providers.includes(provider))) throw new Error(providerDenied);
}

export function policyCatalog(catalog: CatalogModel[], gate: ProviderGate) {
  if (!gate) return catalog;
  const allowed = (id: string) => gate.providers.includes(id);
  return catalog.filter(m => allowed(m.provider)).map(m => m.codexAccountIds
    ? { ...m, codexAccountIds: m.codexAccountIds.filter(allowed) } : m);
}

// Project presets can outlive their original provider. Retain permitted choices in order,
// then use the host's reviewed alternatives. An empty grade recommends only inside the gate.
export function policyRoutes(routes: RoutePolicy, gate: ProviderGate): RoutePolicy {
  if (!gate) return routes;
  const result: RoutePolicy = {};
  for (const grade of gradeSchema.options) {
    // Hosts supporting an explicit empty list use it to pause a grade.
    if (routes[grade]?.length === 0) { result[grade] = []; continue; }
    const candidates: RouteChoice[] = [];
    for (const choice of [...(routes[grade] ?? []), ...(gate.fallbacks?.[grade] ?? [])]) {
      if (gate.providers.includes(choice.provider) && !candidates.some(c => sameRoute(c, choice))) candidates.push(choice);
    }
    if (candidates.length) result[grade] = candidates.slice(0, 12);
  }
  return result;
}
