import { creationUuid } from "./dispatch";
import { countActiveSessions, registeredAssignmentHosts, withAssignmentHost, type HostSdk } from "./host-assignment";
import { isCurrentPlacementRecovery, type PreferenceStore } from "./preferences";
import { planWorkerPlacement, verifyOtherHosts } from "./worker-assignment";

export type NotifyPlacementRecovery = (event: { coordinatorId: string; messageId: string; body: string }) =>
  Promise<"sent" | "unavailable" | "unconfirmed">;

export async function recoverPlacement(paseo: HostSdk, store: PreferenceStore, { projectId, serverId }: {
  projectId: string; serverId: string;
}, notify: NotifyPlacementRecovery) {
  const snapshot = store.readDispatchScope();
  const pending = Object.entries(snapshot.placementRecoveries).filter(([id, denied]) => denied.state === "waiting" &&
    denied.projectId === projectId && denied.serverId === serverId && isCurrentPlacementRecovery(snapshot, id, denied));
  const result = { checked: pending.length, notified: 0 };
  if (!pending.length) return result;

  const registered = await registeredAssignmentHosts(paseo, snapshot);
  const planned = await planWorkerPlacement(paseo, snapshot, projectId, { platform: "linux", expectedHostId: serverId }, registered)
    .catch(() => null);
  if (planned?.serverId !== serverId) return result;

  for (const [id, denied] of pending) {
    if (planned.sourceProjectId !== denied.sourceProjectId || !planned.workspaces.some(workspace => workspace.id === denied.workspaceId)) continue;
    try {
      await verifyOtherHosts(paseo, registered, serverId, id);
      const eligible = await withAssignmentHost(paseo, serverId, async sdk => {
        if ((await sdk.agents.ref(id).refresh())?.agent) return false;
        const limit = snapshot.assignmentHosts[serverId]?.limit ?? null;
        return limit === null || await countActiveSessions(sdk) < limit;
      });
      if (!eligible) continue;
    } catch {
      continue;
    }

    let claimed = false;
    store.change(scope => {
      const current = scope.placementRecoveries[id];
      if (!current || current.state !== "waiting" || current.recordedAt !== denied.recordedAt ||
          current.coordinatorId !== denied.coordinatorId || scope.assignmentRevision !== snapshot.assignmentRevision ||
          !isCurrentPlacementRecovery(scope, id, current)) return;
      // A restart or ambiguous acknowledgment after claiming must not send the same wake twice.
      current.state = "claimed";
      claimed = true;
    });
    if (!claimed) continue;

    const body = [
      "The Board observed a free slot for a previously denied assignment. Re-plan the original authorized assignment before retrying with its original request key.",
      JSON.stringify({ type: "coordinator-board.assignment-capacity-available", authority: "information-only",
        projectId, serverId, workspaceId: denied.workspaceId, requestKey: denied.requestKey }),
    ].join("\n");
    const outcome = await notify({ coordinatorId: denied.coordinatorId, messageId: creationUuid(`capacity-available/${id}`, "prompt"), body })
      .catch(() => "unconfirmed");
    if (outcome === "unavailable") {
      store.change(scope => {
        const current = scope.placementRecoveries[id];
        if (current?.recordedAt === denied.recordedAt && current.coordinatorId === denied.coordinatorId && current.state === "claimed") {
          current.state = "waiting";
        }
      });
    } else if (outcome === "sent") {
      result.notified++;
    }
    return result;
  }
  return result;
}
