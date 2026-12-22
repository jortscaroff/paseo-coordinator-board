import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostSdk } from "../server/host-assignment";
import { PreferenceStore } from "../server/preferences";
import { WorkerWatch } from "../server/worker-watch";

const projectId = "project-local", serverId = "server-remote", sourceProjectId = "project-remote", localServerId = "server-local";
const coordinator = "coordinator", worker = "00000000-0000-4000-8000-000000000001", fingerprint = "f".repeat(64);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "worker-watch-test-"));
  dirs.push(dir);
  const store = new PreferenceStore(join(dir, "scope.json"));
  const time = { now: Date.now() };
  store.change(scope => {
    scope.projects = [projectId];
    scope.coordinator = coordinator;
    scope.assignmentHosts[serverId] = { enabled: true, platform: "linux", limit: null, pairs: { [projectId]: sourceProjectId } };
    scope.dispatchReceipts[worker] = {
      delivered: true, fingerprint, projectId, sourceProjectId, workspaceId: "workspace", remote: true,
      location: { serverId, label: "Linux worker", reason: "explicit-host", running: 0 },
    };
  });
  const agent = {
    id: worker, status: "running", pendingPermissions: [], activeTurn: { turnId: "turn", startedAt: new Date(time.now - 300_000).toISOString() },
    cwd: "/home/test/checkout", workspaceId: "workspace", labels: { "paseo.parent-agent-id": coordinator, "paseo.parent-server-id": localServerId },
    metadata: { "coordinator-board/assignment-receipt": fingerprint, "coordinator-board/dispatch-parent": coordinator },
  };
  const owner = { id: coordinator, status: "idle", pendingPermissions: [], activeTurn: null };
  const sent: { text: string; options: unknown }[] = [];
  const state = { online: true, unreachable: false, loseReply: false, toolCalls: 0, refreshes: 0,
    badTimeline: false, missing: false, workerOnPageTwo: false };
  const lists: Parameters<HostSdk["agents"]["list"]>[0][] = [];
  function retry(seqEnd, label, callId = "retry", status = "running") {
    return { turnId: agent.activeTurn?.turnId ?? "turn", seqEnd,
      item: { name: "codex_retry", type: "tool_call", callId, status,
        metadata: { synthetic: true, source: "codex_stream_retry" }, detail: { type: "plain_text", label } } };
  }
  const entries = [retry(1, "Reconnecting... 4/5")];
  const remote = {
    agents: {
      list: async (options: Parameters<HostSdk["agents"]["list"]>[0]) => {
        if (state.unreachable) throw new Error("offline");
        lists.push(options);
        if (state.workerOnPageTwo && !options?.page?.cursor) {
          const unrelated = Array.from({ length: 100 }, (_, index) => ({ agent: { ...agent, id: `unrelated-${index}` }, project: { projectKey: sourceProjectId } }));
          return { entries: unrelated, pageInfo: { hasMore: true, nextCursor: "next" } };
        }
        return { entries: agent.status === "running" ? [{ agent, project: { projectKey: sourceProjectId } }] : [], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: () => ({
        refresh: async () => { state.refreshes++; return state.missing ? null : { agent, project: { projectKey: sourceProjectId } }; },
        timeline: { refetch: async () => { state.toolCalls++; return { agent, entries, gap: state.badTimeline }; } },
      }),
    },
    dispose: async () => {},
  };
  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: localServerId, label: "Local" }, hosts: [
        { serverId, label: "Linux worker", enabled: true, status: state.online ? "online" : "offline", metadata: { platform: "linux" } },
      ] }),
      client: async () => remote,
    },
    agents: { ref: () => ({
      refresh: async () => ({ agent: owner }),
      send: async (text, options) => { sent.push({ text, options }); if (state.loseReply) throw new Error("lost reply"); },
    }) },
  };
  const create = () => new WorkerWatch(store, () => time.now);
  const watch = create();
  const tick = (instance = watch) => instance.tick(paseo, { projectId, serverId });
  const advance = (ms = 61_000) => { time.now += ms; };
  return { store, agent, owner, sent, state, entries, lists, retry, create, tick, advance, time };
}

test("wakes the verified original coordinator once for a sustained native retry and rearms after progress", async () => {
  const f = fixture();
  expect(await f.tick()).toEqual({ state: "ok", checked: 1, notified: 0 });
  f.advance();
  expect(await f.tick(f.create())).toEqual({ state: "ok", checked: 1, notified: 1 });
  expect(f.sent[0]).toMatchObject({ options: { sourceAgentId: "plugin:coordinator-board" } });
  expect(f.sent[0].text).toContain("stream stalled");
  f.advance();
  expect((await f.tick(f.create())).notified).toBe(0);
  f.entries.push({ turnId: "turn", seqEnd: 2, item: { type: "assistant_message", text: "Progress" } });
  expect((await f.tick()).notified).toBe(0);
  f.entries.push(f.retry(3, "Reconnecting... 3/5", "second-retry"));
  expect((await f.tick()).notified).toBe(0);
  f.advance();
  expect((await f.tick()).notified).toBe(1);
  expect(f.sent[0].options.messageId).not.toBe(f.sent[1].options.messageId);
});

test("old, completed, fabricated or interrupted retries, newer progress and human permissions do not alert", async () => {
  for (const veto of ["old", "settled", "model-text", "unknown", "progress", "worker-permission", "coordinator-permission", "owner-changed"]) {
    const f = fixture();
    if (veto === "old") f.entries[0].turnId = "old";
    if (veto === "settled") f.entries[0].item.status = "canceled";
    if (veto === "model-text") f.entries[0].item.metadata.synthetic = false;
    if (veto === "unknown") f.state.badTimeline = true;
    if (veto === "progress") f.entries.push({ turnId: "turn", seqEnd: 2, item: { type: "assistant_message", text: "Progress" } });
    if (veto === "worker-permission") f.agent.pendingPermissions = [{ id: "human" }];
    if (veto === "coordinator-permission") f.owner.pendingPermissions = [{ id: "human" }];
    if (veto === "owner-changed") f.store.change(scope => { scope.coordinator = "new"; });
    await f.tick(); f.advance(); await f.tick(f.create());
    expect(f.sent, veto).toHaveLength(0);
  }
});

test("reports an observed turn becoming idle once, defers a busy coordinator, and ignores old completed workers", async () => {
  const f = fixture();
  f.agent.status = "idle"; f.agent.activeTurn = null;
  expect((await f.tick()).checked).toBe(0);
  expect(f.state.refreshes).toBe(0);
  f.agent.status = "running"; f.agent.activeTurn = { turnId: "turn", startedAt: null };
  await f.tick();
  f.agent.status = "idle"; f.agent.activeTurn = null;
  f.owner.status = "running";
  expect((await f.tick(f.create())).notified).toBe(0);
  f.owner.status = "idle";
  expect((await f.tick(f.create())).notified).toBe(1);
  expect(f.sent[0].text).toContain("became idle");
  expect(f.sent[0].text).toContain("wait for its terminal state or leave an active worker monitoring it");
  expect((await f.tick(f.create())).notified).toBe(0);
});

test("enrolls a pre-existing running worker on the second page without inspecting unrelated workers", async () => {
  const f = fixture();
  f.state.workerOnPageTwo = true;
  f.store.change(scope => { scope.dispatchReceipts[worker].createdAt = new Date(f.time.now - 10_000).toISOString(); });
  expect(await f.tick()).toEqual({ state: "ok", checked: 1, notified: 0 });
  expect(f.lists.map(options => options?.page?.cursor)).toEqual([undefined, "next"]);
  expect(f.lists.every(options => options?.sort?.[0]?.key === "created_at" && options.sort[0].direction === "asc")).toBe(true);
  expect(f.state.toolCalls).toBe(1);
  expect(f.state.refreshes).toBe(0);
});

test("does not resend an attempted notification with an ambiguous result", async () => {
  const f = fixture();
  await f.tick(); f.advance();
  f.state.loseReply = true;
  await f.tick();
  expect(f.sent).toHaveLength(1);
  f.state.loseReply = false;
  f.advance();
  expect((await f.tick(f.create())).notified).toBe(0);
  expect(f.sent).toHaveLength(1);
});

test("scope disablement and runner unavailability remain distinguishable", async () => {
  const f = fixture();
  f.state.online = false;
  expect(await f.tick()).toEqual({ state: "unavailable", checked: 0, notified: 0 });
  f.state.online = true; f.state.unreachable = true;
  expect(await f.tick()).toEqual({ state: "unavailable", checked: 0, notified: 0 });
  f.store.change(scope => { scope.assignmentHosts[serverId].enabled = false; });
  expect(await f.tick()).toEqual({ state: "inactive", checked: 0, notified: 0 });
});

test("a new terminal receipt after arming catches a fast worker, but ignores an idle launch until it finishes", async () => {
  const f = fixture();
  f.agent.status = "idle"; f.agent.activeTurn = null;
  f.store.change(scope => { scope.dispatchReceipts[worker].createdAt = new Date(f.time.now - 1).toISOString(); });
  expect((await f.tick()).checked).toBe(0);
  f.advance();
  f.store.change(scope => { scope.dispatchReceipts[worker].createdAt = new Date(f.time.now).toISOString(); });
  expect((await f.tick(f.create())).notified).toBe(0);
  f.agent.attentionReason = "finished";
  expect((await f.tick(f.create())).notified).toBe(1);
  expect((await f.tick(f.create())).notified).toBe(0);
});

test("a persistent first reconnect wakes the coordinator, and a settled retry starts no alarm", async () => {
  const f = fixture();
  f.entries[0].item.detail.label = "Reconnecting... 1/5";
  expect((await f.tick()).notified).toBe(0);
  f.advance(359_000);
  expect((await f.tick(f.create())).notified).toBe(0);
  f.advance(1000);
  expect((await f.tick(f.create())).notified).toBe(1);

  const g = fixture();
  g.entries[0].item.detail.label = "Reconnecting... 1/5";
  await g.tick();
  g.advance(300_000);
  g.entries[0].item.status = "completed";
  expect((await g.tick()).notified).toBe(0);
  g.entries[0].item.status = "running";
  g.advance(61_000);
  expect((await g.tick(g.create())).notified).toBe(0);
});

test("a newly observed and then finished turn on the same session can wake its owner again", async () => {
  const f = fixture();
  await f.tick();
  f.agent.status = "idle"; f.agent.activeTurn = null;
  expect((await f.tick()).notified).toBe(1);
  f.agent.status = "running"; f.agent.activeTurn = { turnId: "resumed-turn", startedAt: null };
  expect((await f.tick(f.create())).checked).toBe(1);
  f.agent.status = "idle"; f.agent.activeTurn = null;
  expect((await f.tick()).notified).toBe(1);
  expect(f.sent[0].options.messageId).not.toBe(f.sent[1].options.messageId);
});
