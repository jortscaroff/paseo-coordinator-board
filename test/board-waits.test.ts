import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { PreferenceStore } from "../server/preferences";
import { BoardWaits } from "../server/board-waits";

const clean: (() => void)[] = [];
afterEach(() => {
  while (clean.length) clean.pop()?.();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "board-wait-"));
  clean.push(() => rmSync(root, { recursive: true, force: true }));
  const prefs = new PreferenceStore(join(root, "scope.json"));
  prefs.change(s => {
    s.coordinator = "owner";
    s.projects = ["project"];
  });
  const owner = { id: "owner", status: "idle", pendingPermissions: [], activeTurn: null, attentionReason: null };
  const worker = {
    id: "worker",
    status: "running",
    activeTurn: { turnId: "turn" },
    labels: { "paseo.parent-agent-id": "owner" },
    metadata: { "coordinator-board/dispatch-parent": "owner", "coordinator-board/dispatch-intent": "fingerprint" },
    workspaceId: "workspace",
    backgroundWork: { count: 0 },
    pendingPermissions: [],
    updatedAt: new Date().toISOString(),
  };
  const workspace = { id: "workspace", projectId: "project", workspaceDirectory: root };
  const state = {
    now: Date.now(),
    throwSend: false,
    items: [{ id: "build", startedAt: new Date().toISOString() }],
    pull: {
      repo: "sample/repo",
      number: 3,
      headSha: "a".repeat(40),
      reason: "checks-pending",
      projectIds: ["project"],
    },
  };
  const sent: any[] = [];
  const listeners = new Set<() => void>();
  const sdk = {
    agents: {
      ref(id: string) {
        return {
          refresh: async () => ({ agent: id === "owner" ? owner : worker, project: { projectKey: "project" } }),
          send: async (body: string, options: any) => {
            sent.push({ body, options });
            if (state.throwSend) throw Error("lost acknowledgement");
          },
          backgroundWork: {
            list: async () => state.items,
            subscribe(listener: () => void) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
          timeline: { refetch: async () => ({ entries: [] }) },
        };
      },
    },
    workspaces: { ref: () => ({ refresh: async () => workspace }) },
  };
  const prs = {
    read: async () => ({
      projects: [{ projectId: "project", repo: "sample/repo", status: "ok" }],
      items: [state.pull],
    }),
  };
  function create() {
    const waits = new BoardWaits(prefs, prs, () => state.now);
    clean.push(() => waits.stop());
    return waits;
  }
  const waits = create();
  const arm = (target: unknown, key = "key") => ({
    operation: "arm",
    requestKey: key,
    projectId: "project",
    deadline: new Date(state.now + 10 * 60_000).toISOString(),
    target,
  });
  const exec = (input: any, service = waits) => service.execute(input, { paseo: sdk, agent: { id: "owner" } });
  return { root, owner, worker, workspace, state, sdk, prefs, sent, listeners, waits, create, arm, exec };
}

test("unchanged work spends no turns; concurrent registration and finishes yield one sourced notification", async () => {
  const f = fixture(),
    input = f.arm({ kind: "worker", workerId: "worker" });
  const [a, b] = await Promise.all([f.exec(input), f.exec(input)]);
  expect(a.id).toBe(b.id);
  for (let i = 0; i < 5; i++) await f.waits.resume(f.sdk);
  expect(f.sent).toHaveLength(0);
  f.worker.status = "idle";
  f.worker.activeTurn = null;
  await Promise.all([f.waits.resume(f.sdk), f.waits.resume(f.sdk)]);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0].options.sourceAgentId).toBe("plugin:coordinator-board");
  expect(JSON.parse(f.sent[0].body.split("\n")[1])).toMatchObject({ waitId: a.id, event: "worker-idle" });
  expect((await f.exec(input)).status).toBe("sent");
});

test("permissions defer delivery through reload; ambiguous send is never repeated", async () => {
  const f = fixture();
  const r = await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
  f.owner.pendingPermissions = [{ id: "needs-human" }];
  f.worker.status = "error";
  f.worker.activeTurn = null;
  await f.waits.resume(f.sdk);
  f.waits.stop();
  const w = f.create();
  await w.resume(f.sdk);
  expect(f.sent).toHaveLength(0);
  f.owner.pendingPermissions = [];
  f.state.throwSend = true;
  await w.resume(f.sdk);
  expect((await f.exec({ operation: "status", id: r.id }, w)).status).toBe("unconfirmed");
  await f.create().resume(f.sdk);
  expect(f.sent).toHaveLength(1);
});

test("scope loss, ownership transfer, and a reused key cannot wake another coordinator", async () => {
  const f = fixture();
  const r = await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
  await expect(f.exec(f.arm({ kind: "worker", workerId: "different" }))).rejects.toThrow();
  f.prefs.change(s => {
    s.coordinator = "other";
  });
  f.state.now += 120 * 60_000;
  await f.waits.resume(f.sdk);
  expect(f.sent).toHaveLength(0);
  await expect(f.exec({ operation: "status", id: r.id })).rejects.toThrow();
});

test("a background item is pinned to its start and reports disappearance without an exit code", async () => {
  const f = fixture();
  await f.exec(f.arm({ kind: "background", workerId: "worker", itemId: "build" }));
  f.state.items = [{ id: "build", startedAt: new Date(f.state.now + 90_000).toISOString() }];
  await f.waits.resume(f.sdk);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0].body).toContain("background-ended");
  expect(f.sent[0].body).not.toContain("exitCode");
});

test("PR checks remain attached to the original head; deadlines survive a restart", async () => {
  const f = fixture();
  const h = f.state.pull.headSha;
  await f.exec(f.arm({ kind: "pull", repo: "sample/repo", number: 3, headSha: h }));
  await f.waits.resume(f.sdk);
  expect(f.sent).toHaveLength(0);
  f.state.pull.headSha = "b".repeat(40);
  await f.waits.resume(f.sdk);
  expect(f.sent[0].body).toContain("head-changed");
  await f.exec(f.arm({ kind: "worker", workerId: "worker" }, "deadline"));
  f.waits.stop();
  f.state.now += 12 * 60_000;
  await f.create().resume(f.sdk);
  expect(f.sent[1].body).toContain("deadline");
});

test("a workspace job records its real exit code, refuses duplicate execution and rejects other workspaces", async () => {
  const f = fixture();
  const r = await f.exec(f.arm({ kind: "workspace-job", workspaceId: "workspace" }));
  const run = (cwd: string) =>
    spawnSync("node", [r.job.runner, r.job.ticket, "--", "node", "-e", "process.exit(7)"], { cwd, encoding: "utf8" });
  expect(run(tmpdir()).status).not.toBe(7);
  expect(run(f.root).status).toBe(7);
  expect(run(f.root).status).not.toBe(7);
  await f.waits.resume(f.sdk);
  expect(f.sent).toHaveLength(1);
  expect(JSON.parse(f.sent[0].body.split("\n")[1])).toMatchObject({ event: "job-exited", exitCode: 7 });
});

test("the turn failure hook carries the pinned outcome through a still-running daemon projection", async () => {
  const f = fixture(),
    hooks = new Map();
  const off = f.waits.register({
    handle() {},
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  });
  try {
    await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
    await hooks.get("agent.turn.after")(
      { agent: f.worker, turnId: "unrelated", outcome: { kind: "failed", error: { message: "private" } } },
      { paseo: f.sdk },
    );
    expect(f.sent).toHaveLength(0);
    await hooks.get("agent.turn.after")(
      { agent: f.worker, turnId: "turn", outcome: { kind: "failed", error: { message: "private" } } },
      { paseo: f.sdk },
    );
    await f.waits.resume(f.sdk);
    expect(f.sent[0].body).toContain("worker-error");
    expect(f.sent[0].body).not.toContain("private");
  } finally {
    off();
  }
});

test("a real timer reaches the deadline without an open Board, an agent event or an explicit tick", async () => {
  const f = fixture(),
    service = new BoardWaits(f.prefs, { read: async () => ({ items: [], projects: [] }) }, Date.now);
  clean.push(() => service.stop());
  const input = {
    ...f.arm({ kind: "worker", workerId: "worker" }),
    deadline: new Date(Date.now() + 220).toISOString(),
  };
  await f.exec(input, service);
  await Bun.sleep(400);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0].body).toContain("deadline");
});

test("newly created idle workers remain armed until a turn has actually started", async () => {
  const f = fixture();
  f.worker.status = "idle";
  f.worker.activeTurn = null;
  const r = await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
  expect(r.status).toBe("watching");
  await f.waits.resume(f.sdk);
  expect(f.sent).toHaveLength(0);
  f.worker.status = "running";
  f.worker.activeTurn = { turnId: "first" };
  await f.waits.resume(f.sdk);
  f.waits.stop();
  const w = f.create();
  f.worker.status = "idle";
  f.worker.activeTurn = null;
  await w.resume(f.sdk);
  expect(f.sent).toHaveLength(1);
});

test("a rebound workspace and an unowned worker cannot arm or deliver a stale result", async () => {
  const f = fixture();
  f.worker.metadata["coordinator-board/dispatch-parent"] = "other";
  await expect(f.exec(f.arm({ kind: "worker", workerId: "worker" }))).rejects.toThrow();
  f.worker.metadata["coordinator-board/dispatch-parent"] = "owner";
  const r = await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
  f.worker.workspaceId = "different";
  f.worker.status = "idle";
  f.worker.activeTurn = null;
  await f.waits.resume(f.sdk);
  expect((await f.exec({ operation: "status", id: r.id })).status).toBe("out-of-scope");
  expect(f.sent).toHaveLength(0);
});

test("a previously unconfirmed delivery can be proven by exact receipt without sending a second message", async () => {
  const f = fixture();
  const r = await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
  f.worker.status = "idle";
  f.worker.activeTurn = null;
  f.state.throwSend = true;
  await f.waits.resume(f.sdk);
  const oldRef = f.sdk.agents.ref.bind(f.sdk.agents);
  const receipt = {
    type: "tool_call", callId: "paseo-agent-message:" + r.id, name: "agent_message", status: "completed",
    agentMessage: { event: "message", sender: { id: "another-plugin" }, text: f.sent[0].body },
  };
  f.sdk.agents.ref = id => ({
    ...oldRef(id),
    timeline: { refetch: async () => ({ entries: [{ item: receipt }] }) },
  });
  const status = () => f.exec({ operation: "status", id: r.id });
  expect((await status()).status).toBe("unconfirmed");
  receipt.agentMessage.sender.id = "plugin:coordinator-board";
  expect((await status()).status).toBe("sent");
  expect(f.sent).toHaveLength(1);
});

test("cancelled work stays cancelled across a reload and a reused key cannot launch a second job", async () => {
  const f = fixture();
  const arm = f.arm({ kind: "worker", workerId: "worker" }),
    r = await f.exec(arm);
  expect((await f.exec({ operation: "cancel", id: r.id })).status).toBe("cancelled");
  f.waits.stop();
  const next = f.create();
  f.worker.status = "idle";
  f.worker.activeTurn = null;
  await next.resume(f.sdk);
  expect((await f.exec(arm, next)).status).toBe("cancelled");
  expect(f.sent).toHaveLength(0);
});

test("returning a send that awaits its own inline lifecycle hook cannot block the queue", async () => {
  const f = fixture(),
    hooks = new Map();
  const off = f.waits.register({
    handle() {},
    addHook(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  });
  const ref = f.sdk.agents.ref.bind(f.sdk.agents);
  f.sdk.agents.ref = id => {
    const handle = ref(id);
    return {
      ...handle,
      send: async (body, options) => {
        await hooks.get("agent.turn.before")({ agent: { id: "owner" }, turnId: "wake" }, { paseo: f.sdk });
        await handle.send(body, options);
      },
    };
  };
  try {
    await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
    f.worker.status = "idle";
    f.worker.activeTurn = null;
    await f.waits.resume(f.sdk);
    expect(f.sent).toHaveLength(1);
  } finally {
    off();
  }
}, 1500);

test("cancelled and expired tickets cannot start a real command", async () => {
  for (const reason of ["cancelled", "expired", "changed-owner"]) {
    const f = fixture(),
      input = f.arm({ kind: "workspace-job", workspaceId: "workspace" });
    if (reason === "expired") input.deadline = new Date(Date.now() + 220).toISOString();
    const r = await f.exec(input);
    if (reason === "cancelled") await f.exec({ operation: "cancel", id: r.id });
    if (reason === "expired") await Bun.sleep(240);
    if (reason === "changed-owner")
      f.prefs.change(s => {
        s.coordinator = "next";
      });
    const result = spawnSync("node", [r.job.runner, r.job.ticket, "--", "node", "-e", "process.exit(7)"], {
      cwd: f.root,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
  }
});

test("periodic recovery RPCs do not reread remote PR or worker state once the timer is attached", async () => {
  const f = fixture(),
    methods = new Map();
  let reads = 0;
  const oldRef = f.sdk.agents.ref.bind(f.sdk.agents);
  f.sdk.agents.ref = id => {
    const h = oldRef(id);
    return {
      ...h,
      refresh: async () => {
        reads++;
        return h.refresh();
      },
    };
  };
  const off = f.waits.register({
    handle(contract, fn) {
      methods.set(contract.name, fn);
    },
    addHook() {
      return () => {};
    },
  });
  try {
    await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
    await f.waits.resume(f.sdk);
    const before = reads;
    for (let i = 0; i < 5; i++)
      expect(await methods.get("board.resume-waits")({}, { paseo: f.sdk })).toEqual({ active: 1 });
    expect(reads).toBe(before);
  } finally {
    off();
  }
});

test("a missing provider response still reaches the deadline", async () => {
  const f = fixture();
  await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
  await f.waits.resume(f.sdk);
  f.state.now += 20 * 60_000;
  const ref = f.sdk.agents.ref.bind(f.sdk.agents);
  f.sdk.agents.ref = id => (id === "worker" ? { ...ref(id), refresh: () => new Promise(() => {}) } : ref(id));
  await f.waits.resume(f.sdk);
  expect(f.sent[0].body).toContain("deadline");
}, 1500);

test("switching away and back cannot revive a previous appointment's waits", async () => {
  const f = fixture();
  const off = f.waits.register({
    handle() {},
    addHook() {
      return () => {};
    },
  });
  try {
    const row = await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
    f.prefs.change(s => {
      s.coordinator = "other";
    });
    f.prefs.change(s => {
      s.coordinator = "owner";
    });
    f.worker.status = "idle";
    f.worker.activeTurn = null;
    await f.waits.resume(f.sdk);
    expect((await f.exec({ operation: "status", id: row.id })).status).toBe("out-of-scope");
    expect(f.sent).toHaveLength(0);
  } finally {
    off();
  }
});

test("native background list changes wake the coordinator with the Board closed", async () => {
  const f = fixture();
  await f.exec(f.arm({ kind: "background", workerId: "worker", itemId: "build" }));
  await f.waits.resume(f.sdk);
  f.state.items = [];
  for (const notify of [...f.listeners]) notify([]);
  await Bun.sleep(20);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0].body).toContain("background-ended");
});

test("only a sustained provider retry marks a local worker stalled", async () => {
  const f = fixture();
  await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
  await f.waits.resume(f.sdk);
  f.state.now += 120_000;
  const ref = f.sdk.agents.ref.bind(f.sdk.agents);
  const retry = {
    type: "tool_call",
    name: "codex_retry",
    callId: "retry",
    status: "running",
    metadata: { synthetic: false, source: "codex_stream_retry" },
    detail: { type: "plain_text", label: "Reconnecting... 3/5" },
  };
  f.sdk.agents.ref = id =>
    id !== "worker"
      ? ref(id)
      : {
          ...ref(id),
          timeline: {
            refetch: async () => ({
              agent: f.worker,
              entries: [
                { turnId: "turn", seqEnd: 1, timestamp: new Date(f.state.now - 120_000).toISOString(), item: retry },
              ],
            }),
          },
        };
  await f.waits.resume(f.sdk);
  expect(f.sent).toHaveLength(0);
  retry.metadata.synthetic = true;
  await f.waits.resume(f.sdk);
  expect(f.sent[0].body).toContain("worker-stalled");
});

test("a resting coordinator keeps its pending observation across restart and receives it once reopened", async () => {
  const f = fixture();
  const wait = await f.exec(f.arm({ kind: "worker", workerId: "worker" }));
  f.waits.stop();
  f.owner.status = "closed";
  f.worker.status = "error";
  f.worker.activeTurn = null;
  const restarted = f.create();
  await restarted.resume(f.sdk);
  expect(f.sent).toHaveLength(0);
  expect((await f.exec({ operation: "status", id: wait.id }, restarted)).status).toBe("ready");
  f.owner.status = "idle";
  await restarted.resume(f.sdk);
  await restarted.resume(f.sdk);
  expect(f.sent).toHaveLength(1);
  expect((await f.exec({ operation: "status", id: wait.id }, restarted)).status).toBe("sent");
});

test("a detached job releases the worker and reports a later exit exactly once after restart", async () => {
  const f = fixture();
  const r = await f.exec(f.arm({ kind: "workspace-job", workspaceId: "workspace" }));
  const { existsSync, readFileSync, writeFileSync, statSync } = await import("node:fs");
  const run = () => spawnSync("node", [r.job.runner, r.job.ticket, "--detach", "--", "node", "-e",
    'const fs=require("node:fs"); console.log("queued"); const loop=setInterval(()=>{if(fs.existsSync("release")){clearInterval(loop);process.exit(9)}},20);setTimeout(()=>process.exit(3),6000).unref()'],
    { cwd: f.root, timeout: 3000, encoding: "utf8" });
  const launched=run();
  try {
    expect(launched.status).toBe(0);
    expect(JSON.parse(launched.stdout)).toMatchObject({id:r.id,status:"started",log:r.job.log});
    expect(existsSync(r.job.ticket+".result")).toBe(false);
    expect(run().status).not.toBe(0);
    await f.waits.resume(f.sdk);
    expect(f.sent).toHaveLength(0);
    f.waits.stop();
  } finally {
    writeFileSync(join(f.root,"release"),"");
  }
  const service=f.create();
  for(let i=0;i<100 && !existsSync(r.job.ticket+".result");i++) await Bun.sleep(20);
  await service.resume(f.sdk);
  await service.resume(f.sdk);
  expect(f.sent).toHaveLength(1);
  expect(JSON.parse(f.sent[0].body.split("\n")[1])).toMatchObject({waitId:r.id,event:"job-exited",exitCode:9});
  expect(readFileSync(r.job.log,"utf8")).toContain("queued");
  if(process.platform!=="win32") expect(statSync(r.job.log).mode & 0o777).toBe(0o600);
});

test("a missing executable fails the detached launch and produces a failure receipt", async () => {
  const f=fixture();
  const r=await f.exec(f.arm({kind:"workspace-job",workspaceId:"workspace"}));
  const launched=spawnSync("node",[r.job.runner,r.job.ticket,"--detach","--",join(f.root,"does-not-exist")],
    {cwd:f.root,encoding:"utf8",timeout:3000});
  expect(launched.status).toBe(1);
  expect(launched.stdout).toBe("");
  await f.waits.resume(f.sdk);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0].body).toContain("job-start-failed");
});
