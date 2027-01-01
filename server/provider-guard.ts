import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { coordinatorOwnerKey } from "./coordinator-bootstrap";
import type { Preferences, PreferenceStore } from "./preferences";
import { coordinatorGate, localOnly, policyRevision, projectGate, projectRegistry, providerDenied,
  requireProvider, requireSamePolicy, type PolicyScope, type Registry } from "./provider-policy";

type Sdk = PluginHandlerContext["paseo"];
type LiveSdk = Pick<Sdk, "agents" | "workspaces"> & Partial<Pick<Sdk, "projects">>;
type Agent = NonNullable<Awaited<ReturnType<ReturnType<Sdk["agents"]["ref"]>["refresh"]>>>["agent"];
type Current = PolicyScope & Pick<Preferences, "createdCoordinator">;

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
  requireProvider(coordinatorGate(scope, registry), agent.provider);
  const created = scope.createdCoordinator;
  if (created?.id === id) {
    if (agent.workspaceId !== created.workspaceId || agent.metadata?.[coordinatorOwnerKey] !== true ||
        agent.provider !== created.config.provider.split("/", 1)[0])
      throw new Error(providerDenied);
    return;
  }
  // A manually selected session must belong to a real managed project, even when the board links it elsewhere.
  const workspace = await verifiedWorkspace(paseo, agent.workspaceId);
  if (!scope.projects.includes(workspace.projectId)) throw new Error(providerDenied);
  requireProvider(projectGate(scope, workspace.projectId, registry, workspace.projectRootPath, workspace.workspaceDirectory ?? undefined), agent.provider);
}

export async function verifyCurrentCoordinator(paseo: LiveSdk, store: PreferenceStore, id: string) {
  const scope = store.read();
  if (!scope.providerPolicy) return;
  if (scope.coordinator !== id) throw new Error(providerDenied);
  const revision = policyRevision(scope);
  await verifyCoordinator(paseo, scope, await projectRegistry(paseo));
  requireSamePolicy(revision, store.read());
}
