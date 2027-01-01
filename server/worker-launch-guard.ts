import type { PluginServerContext, PluginSessionOpenRequest, PluginHookContext } from "@getpaseo/plugin/server";
import { coordinatorOwnerKey } from "./coordinator-bootstrap";
import { dispatchParentKey } from "./dispatch";
import type { Preferences, PreferenceStore } from "./preferences";
import { verifiedWorkspace, verifyOperatingWorkspace, verifySessionLocation } from "./provider-guard";
import { coordinatorGate, policyRevision, projectGate, projectRegistry, providerDenied, requireProvider,
  requireSamePolicy } from "./provider-policy";

const parentLabel = "paseo.parent-agent-id";
const dispatchThroughBoard = "보드가 배정한 작업자는 코디네이터에게 추가 배정을 요청해야 합니다. / Ask the active coordinator to dispatch it through the Board so it uses the project's model route.";

async function verifyOpen(request: PluginSessionOpenRequest, { paseo }: PluginHookContext, scope: Preferences) {
  // Paseo overlays these values on the host profile after the hook. Even an allowed alias
  // could otherwise launch with a different account home or endpoint.
  if (!request.env || Object.keys(request.env).length) throw new Error(providerDenied);
  const registry = await projectRegistry(paseo);
  const pending = scope.pendingCoordinator?.id === request.agentId ? scope.pendingCoordinator : undefined;
  const current = scope.coordinator === request.agentId;
  if (pending || current) requireProvider(coordinatorGate(scope, registry), request.provider);
  const owner = pending ?? (current && scope.createdCoordinator?.id === request.agentId ? scope.createdCoordinator : undefined);
  if (owner || request.metadata[coordinatorOwnerKey] === true) {
    // Board-created coordinators have a dedicated operating workspace outside the managed projects.
    if (!owner || request.metadata[coordinatorOwnerKey] !== true || !owner.workspaceId || owner.workspaceId !== request.workspaceId ||
        owner.config.provider.split("/", 1)[0] !== request.provider) throw new Error(providerDenied);
    return verifyOperatingWorkspace(paseo, scope, registry, owner, request.cwd);
  }
  const workspace = await verifiedWorkspace(paseo, request.workspaceId);
  const id = workspace.projectId;
  verifySessionLocation(scope, registry, workspace, request);
  if ((current || pending || request.metadata[dispatchParentKey] !== undefined) && !scope.projects.includes(id))
    throw new Error(providerDenied);
  const link = scope.sessionLinks[request.agentId];
  if (link) {
    if (link.sourceProjectId !== id || !scope.projects.includes(link.targetProjectId)) throw new Error(providerDenied);
    requireProvider(projectGate(scope, link.targetProjectId, registry), request.provider);
  }
}

export function registerWorkerLaunchGuard(server: Pick<PluginServerContext, "addHook">, store: PreferenceStore) {
  return server.addHook("agent.open.before", async ({ request }, context) => {
    // History is read-only. An interactive resume, import or refresh may start a provider.
    if (request.purpose === "history") return;
    const scope = store.read();
    if (request.purpose !== "interactive") {
      if (scope.providerPolicy) throw new Error(providerDenied);
      return;
    }
    const revision = policyRevision(scope);
    if (scope.providerPolicy) await verifyOpen(request, context, scope);
    if (request.reason === "create") {
      let parentId = request.labels[parentLabel];
      const visited = new Set([request.agentId]);
      while (parentId && !visited.has(parentId)) {
        context.signal.throwIfAborted();
        visited.add(parentId);
        if (scope.providerPolicy && (parentId === scope.coordinator || parentId === scope.pendingCoordinator?.id)) {
          if (parentId !== scope.coordinator || parentId !== request.labels[parentLabel] ||
              request.metadata[dispatchParentKey] !== parentId) throw new Error(dispatchThroughBoard);
          break;
        }
        const parent = (await context.paseo.agents.ref(parentId).refresh())?.agent;
        if (!parent || parent.id !== parentId) {
          if (scope.providerPolicy) throw new Error(providerDenied);
          break;
        }
        if (typeof parent.metadata?.[dispatchParentKey] === "string") throw new Error(dispatchThroughBoard);
        parentId = parent.labels[parentLabel];
      }
    }
    const latest = store.read();
    requireSamePolicy(revision, latest);
    if (scope.providerPolicy) {
      const bindings = (s: Preferences) => JSON.stringify([s.pendingCoordinator, s.createdCoordinator, s.sessionLinks[request.agentId]]);
      if (bindings(latest) !== bindings(scope)) throw new Error(providerDenied);
    }
  });
}
