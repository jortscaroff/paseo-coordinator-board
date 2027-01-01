import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { coordinatorOwnerKey } from "./coordinator-bootstrap";
import { operatingDirectory } from "./operating-folders";
import { pinnedRoot, rootOf } from "./provider-roots";
import type { Preferences, PreferenceStore } from "./preferences";
import { coordinatorGate, localOnly, policyRevision, projectGate, projectPool, projectRegistry, providerDenied,
  requireProvider, requireSamePolicy, requireWorkspaceDirectory, type PolicyScope, type Registry } from "./provider-policy";

type Sdk = PluginHandlerContext["paseo"];
type LiveSdk = Pick<Sdk, "agents" | "workspaces"> & Partial<Pick<Sdk, "projects">>;
type Agent = NonNullable<Awaited<ReturnType<ReturnType<Sdk["agents"]["ref"]>["refresh"]>>>["agent"];
type Current = PolicyScope & Pick<Preferences, "createdCoordinator">;
type Workspace = Awaited<ReturnType<typeof verifiedWorkspace>>;

// The outer IDs identify the configured provider. Nested metadata may name its adapter.
export function requireMatchingProfile(agent: Pick<Agent, "provider" | "runtimeInfo" | "persistence" | "providerUnavailable">) {
  if (agent.providerUnavailable || (agent.persistence && agent.persistence.provider !== agent.provider) ||
      (agent.runtimeInfo && agent.runtimeInfo.provider !== agent.provider)) throw new Error(providerDenied);
}

export function verifySessionLocation(scope: PolicyScope, registry: Registry, workspace: Workspace,
  session: { provider: string; cwd: string }) {
  const { projectId, projectRootPath, workspaceDirectory } = workspace;
  if (!workspaceDirectory || !projectRootPath || !session.cwd) throw new Error(providerDenied);
  requireWorkspaceDirectory(workspaceDirectory, session.cwd);
  requireProvider(projectGate(scope, projectId, registry, projectRootPath, workspaceDirectory), session.provider);
  if (session.cwd !== workspaceDirectory)
    requireProvider(projectGate(scope, projectId, registry, projectRootPath, session.cwd), session.provider);
}

export async function verifyOperatingWorkspace(paseo: Pick<Sdk, "workspaces">, scope: PolicyScope, registry: Registry,
  owner: Pick<NonNullable<Preferences["pendingCoordinator"]>, "workspaceId" | "language">, cwd: string) {
  if (!scope.providerPolicy || !scope.operatingRoot || !cwd) throw new Error(providerDenied);
  const workspace = await verifiedWorkspace(paseo, owner.workspaceId);
  const expected = pinnedRoot(operatingDirectory(scope.operatingRoot, owner.language));
  if (!workspace.workspaceDirectory || !workspace.projectRootPath || rootOf(cwd) !== expected ||
      rootOf(workspace.workspaceDirectory) !== expected || rootOf(workspace.projectRootPath) !== expected ||
      projectPool(scope.providerPolicy, workspace.projectId, registry, workspace.projectRootPath, cwd) !== scope.providerPolicy.defaults)
    throw new Error(providerDenied);
}

export async function verifiedWorkspace(paseo: Pick<Sdk, "workspaces">, workspaceId?: string | null) {
  if (!workspaceId) throw new Error(providerDenied);
  const workspace = await paseo.workspaces.ref(workspaceId).refresh();
  if (!workspace || workspace.id !== workspaceId || !workspace.projectId || !workspace.projectRootPath ||
      !workspace.workspaceDirectory || workspace.archivingAt || workspace.internal)
    throw new Error(providerDenied);
  return workspace;
}

export async function verifyCoordinator(paseo: LiveSdk, scope: Current, registry: Registry,
  id = scope.coordinator, current?: Agent) {
  if (!scope.providerPolicy) return;
  if (!id) throw new Error(providerDenied);
  const agent = current ?? (await paseo.agents.ref(id).refresh())?.agent;
  if (!agent || agent.id !== id || agent.archivedAt || agent.internal) throw new Error(providerDenied);
  requireMatchingProfile(agent);
  requireProvider(coordinatorGate(scope, registry), agent.provider);
  const created = scope.createdCoordinator;
  if (created?.id === id) {
    if (agent.workspaceId !== created.workspaceId || agent.metadata?.[coordinatorOwnerKey] !== true ||
        agent.provider !== created.config.provider.split("/", 1)[0])
      throw new Error(providerDenied);
    return verifyOperatingWorkspace(paseo, scope, registry, created, agent.cwd);
  }
  // A manually selected session must belong to a real managed project, even when the board links it elsewhere.
  const workspace = await verifiedWorkspace(paseo, agent.workspaceId);
  if (!scope.projects.includes(workspace.projectId)) throw new Error(providerDenied);
  verifySessionLocation(scope, registry, workspace, agent);
}

export async function verifyCurrentCoordinator(paseo: LiveSdk, store: PreferenceStore, id: string) {
  const scope = store.read();
  if (!scope.providerPolicy) return;
  if (scope.coordinator !== id) throw new Error(providerDenied);
  const revision = policyRevision(scope);
  await verifyCoordinator(paseo, scope, await projectRegistry(paseo));
  requireSamePolicy(revision, store.read());
}

// Queue entries, linked rows and saved receipts do not prove the recipient's current provider.
export async function verifyBoardRecipient(paseo: LiveSdk, store: PreferenceStore, id: string,
  target: { coordinator?: boolean; projectId?: string; serverId?: string }) {
  const scope = store.read();
  if (!scope.providerPolicy) return;
  if (target.serverId || scope.dispatchReceipts[id]?.remote) throw new Error(localOnly);
  if (target.projectId && !scope.projects.includes(target.projectId)) throw new Error(providerDenied);
  const revision = policyRevision(scope);
  const [registry, snapshot] = await Promise.all([projectRegistry(paseo), paseo.agents.ref(id).refresh()]);
  const agent = snapshot?.agent;
  if (!agent || agent.id !== id || agent.archivedAt || agent.internal || agent.pendingPermissions?.length ||
      agent.attentionReason === "permission") throw new Error(providerDenied);
  if (target.coordinator || scope.coordinator === id) {
    if (scope.coordinator !== id) throw new Error(providerDenied);
    await verifyCoordinator(paseo, scope, registry, id, agent);
  } else {
    const workspace = await verifiedWorkspace(paseo, agent.workspaceId);
    const projectId = target.projectId ?? workspace.projectId;
    if (!scope.projects.includes(projectId) || !scope.projects.includes(workspace.projectId)) throw new Error(providerDenied);
    if (projectId !== workspace.projectId) {
      const link = store.read().sessionLinks[id];
      if (link?.sourceProjectId !== workspace.projectId || link.targetProjectId !== projectId) throw new Error(providerDenied);
    }
    requireMatchingProfile(agent);
    verifySessionLocation(scope, registry, workspace, agent);
    requireProvider(projectGate(scope, projectId, registry), agent.provider);
  }
  const latest = (await paseo.agents.ref(id).refresh())?.agent;
  const current = store.read();
  if (!latest || latest.id !== id || latest.archivedAt || latest.internal || latest.pendingPermissions?.length ||
      latest.attentionReason === "permission" || latest.provider !== agent.provider || latest.workspaceId !== agent.workspaceId ||
      latest.cwd !== agent.cwd || JSON.stringify(current.createdCoordinator) !== JSON.stringify(scope.createdCoordinator) ||
      current.dispatchReceipts[id]?.remote || JSON.stringify(current.sessionLinks[id]) !== JSON.stringify(scope.sessionLinks[id]))
    throw new Error(providerDenied);
  requireMatchingProfile(latest);
  requireSamePolicy(revision, current);
}
