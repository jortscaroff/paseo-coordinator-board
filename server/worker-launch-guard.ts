import type { PluginServerContext } from "@getpaseo/plugin/server";
import { dispatchParentKey } from "./dispatch";

const parentLabel = "paseo.parent-agent-id";
const dispatchThroughBoard = "보드가 배정한 작업자는 코디네이터에게 추가 배정을 요청해야 합니다. / Ask the active coordinator to dispatch it through the Board so it uses the project's model route.";

export function registerWorkerLaunchGuard(server: Pick<PluginServerContext, "addHook">) {
  return server.addHook("agent.open.before", async ({ request }, context) => {
    // The creation hook has no caller labels. They are available before the provider opens.
    if (request.reason !== "create" || request.purpose !== "interactive") return;
    let parentId = request.labels[parentLabel];
    const visited = new Set([request.agentId]);
    while (parentId && !visited.has(parentId)) {
      context.signal.throwIfAborted();
      visited.add(parentId);
      const parent = (await context.paseo.agents.ref(parentId).refresh())?.agent;
      if (!parent || parent.id !== parentId) return;
      if (typeof parent.metadata?.[dispatchParentKey] === "string") throw new Error(dispatchThroughBoard);
      parentId = parent.labels[parentLabel];
    }
  });
}
