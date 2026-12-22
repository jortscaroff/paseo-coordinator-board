import type { PluginServerContext } from "@getpaseo/plugin/server";
import { coordinatorWorkspace } from "../shared/coordinator-workspace";
import type { PreferenceStore, Preferences } from "./preferences";

export function registerCoordinatorWorkspace(server: Pick<PluginServerContext, "handle">, store: PreferenceStore) {
  server.handle(coordinatorWorkspace, (_input, { paseo, push, signal }) => {
    if (signal.aborted) return;
    let revision = 0;
    async function publish({ coordinator, createdCoordinator }: Preferences) {
      const requested = ++revision;
      const workspaceId = !coordinator ? null : createdCoordinator?.id === coordinator ? createdCoordinator.workspaceId
        : (await paseo.agents.ref(coordinator).refresh().catch(() => null))?.agent?.workspaceId;
      if (requested !== revision || signal.aborted) return;
      await push(coordinator && workspaceId ? { sessionId: coordinator, workspaceId } : null);
    }
    const initial = store.read();
    const update = (scope: Preferences) => { void publish(scope).catch(() => {}); };
    const release = store.onCoordinatorChange(update);
    signal.addEventListener("abort", release, { once: true });
    update(initial);
  });
}
