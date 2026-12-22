import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCoordinatorWorkspace } from "../server/coordinator-workspace";
import { PreferenceStore, setCoordinator } from "../server/preferences";

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, {recursive:true,force:true}); });

test("workspace controls follow the board role and discard a superseded lookup", async () => {
  const directory = mkdtempSync(join(tmpdir(), "board-coordinator-workspace-"));
  temporary.push(directory);
  const store = new PreferenceStore(join(directory, "scope.json"));
  store.change(scope => { setCoordinator(scope, "old-session"); });
  const slow = Promise.withResolvers<{agent: {id: string; workspaceId: string}}>();
  const events: unknown[] = [];
  const abort = new AbortController();
  registerCoordinatorWorkspace({handle: (_contract, handle) => {
    void handle({}, {
      paseo: {agents: {ref: () => ({refresh: () => slow.promise})}},
      signal: abort.signal,
      push: async event => { events.push(event); },
    });
  }}, store);
  store.change(scope => {
    setCoordinator(scope, "new-session");
    scope.createdCoordinator = {
      id: "new-session", previous: "old-session", workspaceId: "active-workspace", config: {provider:"codex/model"},
    };
  });
  slow.resolve({agent:{id:"old-session",workspaceId:"legacy-workspace"}});
  await Bun.sleep(0);
  expect(events).toEqual([{sessionId:"new-session",workspaceId:"active-workspace"}]);
  store.change(scope => { setCoordinator(scope, null); });
  await Bun.sleep(0);
  expect(events.at(-1)).toBeNull();
  expect(events).toHaveLength(2);
  abort.abort();
  store.change(scope => { setCoordinator(scope, "new-session"); });
  await Bun.sleep(0);
  expect(events).toHaveLength(2);
});
