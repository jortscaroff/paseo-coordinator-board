import { expect, test } from "bun:test";
import type { PluginHookContext, PluginHookPayload, PluginHookResult, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contribute from "../index.server";
import { dispatchParentKey } from "../server/dispatch";

const parentLabel = "paseo.parent-agent-id";
type OpenHook = (payload: PluginHookPayload<"agent.open.before">, context: PluginHookContext) =>
  Promise<PluginHookResult<"agent.open.before">>;
type Parent = { id: string; labels: Record<string, string>; metadata: Record<string, string> };

const managedWorker: Parent = {
  id: "managed-worker",
  labels: { [parentLabel]: "coordinator" },
  metadata: { [dispatchParentKey]: "coordinator" },
};

async function openAgent(overrides: Partial<PluginSessionOpenRequest>, parents: Parent[] = []) {
  const root = mkdtempSync(join(tmpdir(), "board-worker-launch-"));
  const hooks: OpenHook[] = [];
  const server = {
    handle() {},
    registerSettings() {},
    addHook(name: string, hook: OpenHook) {
      if (name === "agent.open.before") hooks.push(hook);
      return () => {};
    },
  };
  const originalHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  let stop: (() => void) | undefined;
  try {
    stop = contribute(server as never);
    const request: PluginSessionOpenRequest = {
      agentId: "new-agent", workspaceId: "workspace", provider: "fixture", cwd: root,
      title: null, reason: "create", purpose: "interactive", background: false,
      labels: {}, metadata: {}, tools: [], env: {}, mcpServers: {}, ...overrides,
    };
    const context: PluginHookContext = {
      paseo: { agents: { ref: (id: string) => ({
        async refresh() {
          const agent = parents.find(parent => parent.id === id);
          return agent ? { agent } : null;
        },
      }) } } as never,
      signal: new AbortController().signal,
    };
    for (const hook of hooks) await hook({ request }, context);
  } finally {
    stop?.();
    if (originalHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = originalHome;
    rmSync(root, { recursive: true, force: true });
  }
}

test("a Board worker must ask the coordinator to dispatch a new child", async () => {
  await expect(openAgent({ labels: { [parentLabel]: managedWorker.id } }, [managedWorker]))
    .rejects.toThrow("Ask the active coordinator to dispatch it through the Board");
});

test("the guard follows a previous direct launch to its Board worker ancestor", async () => {
  const reviewer = { id: "reviewer", labels: { [parentLabel]: managedWorker.id }, metadata: {} };
  await expect(openAgent({ labels: { [parentLabel]: reviewer.id } }, [reviewer, managedWorker]))
    .rejects.toThrow("Ask the active coordinator to dispatch it through the Board");
});

test("the coordinator can still launch a Board worker", async () => {
  const coordinator = { id: "coordinator", labels: {}, metadata: {} };
  await openAgent({ labels: { [parentLabel]: coordinator.id }, metadata: managedWorker.metadata }, [coordinator]);
});

test("ordinary agents can still launch a child", async () => {
  const ordinary = { id: "ordinary", labels: {}, metadata: {} };
  await openAgent({ labels: { [parentLabel]: ordinary.id } }, [ordinary]);
  await openAgent({});
});

test("opening history and refreshing an existing review still work", async () => {
  const labels = { [parentLabel]: managedWorker.id };
  await openAgent({ labels, purpose: "history" }, [managedWorker]);
  await openAgent({ labels, reason: "refresh" }, [managedWorker]);
});
