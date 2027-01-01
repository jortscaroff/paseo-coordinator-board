import { createHash } from "node:crypto";
import { inferHostPlatform } from "../shared/host-assignment";
import { readPages } from "../shared/pages";
import type { WorkerWatchInput, WorkerWatchResult } from "../shared/worker-watch";
import { withRemoteReadHost } from "./board-sessions";
import { assignmentReceiptKey, creationUuid, dispatchParentKey } from "./dispatch";
import { canReceiveBoardInput } from "./discovery";
import { registeredAssignmentHosts, type HostSdk } from "./host-assignment";
import type { DispatchReceipt, Preferences, PreferenceStore } from "./preferences";

type AgentHandle = ReturnType<HostSdk["agents"]["ref"]>;
type AgentEntry = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>;
type Timeline = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;
type Read = <T>(task: () => Promise<T>) => Promise<T>;
type Watch = Preferences["workerWatches"][string];
type WatchScope = WorkerWatchInput & { sourceProjectId: string; coordinatorId: string };
type RemoteScope = WatchScope & { localServerId: string; hostLabel: string; metadata: Record<string, string> };
type Worker = { id: string; receipt: DispatchReceipt };
type Notice = { coordinatorId: string; messageId: string; body: string };
type Notify = (event: Notice) => Promise<"sent" | "unavailable" | "unconfirmed">;
type Recovery = (paseo: HostSdk, store: PreferenceStore, input: WorkerWatchInput, notify: Notify) => Promise<{ checked: number; notified: number }>;
type Wake = { kind: "stall"; turnId: string; callId: string; attempts: number }
  | { kind: "terminal"; status: "idle" | "closed" | "error"; turnId: string | undefined };

const retryWaitMs = 60_000;
const sustainedRetryMs = 6 * 60_000;
const healthyTimelineIntervalMs = 3 * 60_000;
const maxWorkersPerTick = 4;
const maxWatchScopes = 256;
const sender = "plugin:coordinator-board";
const parentLabel = "paseo.parent-agent-id";
const parentHostLabel = "paseo.parent-server-id";
const empty = (state: WorkerWatchResult["state"]): WorkerWatchResult => ({ state, checked: 0, notified: 0 });

function watchedScope(scope: Preferences, input: WorkerWatchInput): WatchScope | null {
  // This monitor and its capacity recovery callback handle paired remote hosts only.
  if (scope.providerPolicy) return null;
  const host = scope.assignmentHosts[input.serverId];
  const coordinatorId = scope.coordinator;
  const sourceProjectId = host?.pairs[input.projectId];
  return coordinatorId && scope.projects.includes(input.projectId) && host?.enabled && host.platform === "linux" && sourceProjectId
    ? { ...input, coordinatorId, sourceProjectId } : null;
}

function sameScope(current: Preferences, expected: WatchScope) {
  const active = watchedScope(current, expected);
  return active?.coordinatorId === expected.coordinatorId && active.sourceProjectId === expected.sourceProjectId;
}

function receiptInScope(receipt: DispatchReceipt | undefined, scope: WatchScope): receipt is DispatchReceipt {
  return !!receipt?.remote && receipt.delivered === true && receipt.location.serverId === scope.serverId &&
    receipt.projectId === scope.projectId && receipt.sourceProjectId === scope.sourceProjectId;
}

function matchesWorker({ agent, project }: AgentEntry, worker: Worker, scope: RemoteScope) {
  return agent.id === worker.id && !agent.internal && agent.workspaceId === worker.receipt.workspaceId &&
    project?.projectKey === scope.sourceProjectId && inferHostPlatform(scope.metadata, [agent.cwd]) === "linux" &&
    agent.metadata?.[assignmentReceiptKey] === worker.receipt.fingerprint &&
    agent.metadata[dispatchParentKey] === scope.coordinatorId && agent.labels[parentLabel] === scope.coordinatorId &&
    agent.labels[parentHostLabel] === scope.localServerId;
}

function hasHumanRequest(agent: AgentEntry["agent"]) {
  return agent.pendingPermissions.length > 0 || agent.attentionReason === "permission";
}

function validTimeline(page: Timeline) {
  return !page.error && !page.gap && !page.staleCursor;
}

function progress({ item }: Timeline["entries"][number]) {
  return item.type === "assistant_message" || item.type === "reasoning" ||
    (item.type === "tool_call" && !item.agentMessage && item.metadata?.synthetic !== true);
}

export function liveRetry(page: Timeline, turnId: string) {
  if (!validTimeline(page)) return null;
  // Native Codex coalesces retries by call id. A later update replaces the attempt label in the same row.
  const entry = page.entries.findLast(({ item, turnId: turn }) => turn === turnId && item.type === "tool_call" &&
    item.name === "codex_retry" && item.metadata?.synthetic === true && item.metadata.source === "codex_stream_retry");
  const item = entry?.item;
  if (!entry || item?.type !== "tool_call" || item.status !== "running" || item.detail?.type !== "plain_text") return null;
  const label = /^Reconnecting(?:\.\.\.|…)\s+(\d+)\/(\d+)$/i.exec(item.detail.label?.trim() ?? "");
  if (!label || page.entries.some(next => next.turnId === turnId && next.seqEnd > entry.seqEnd && progress(next))) return null;
  const attempts = Number(label[1]);
  return Number.isSafeInteger(attempts) && attempts >= 1 && attempts <= Number(label[2]) ? { callId: item.callId, attempts } : null;
}

function stalled(attempts: number, elapsed: number) {
  return elapsed >= sustainedRetryMs || (attempts >= 3 && elapsed >= retryWaitMs);
}

function terminalStatus(agent: AgentEntry["agent"]) {
  if (agent.activeTurn || agent.backgroundWork?.count || hasHumanRequest(agent)) return null;
  return agent.status === "idle" || agent.status === "closed" || agent.status === "error" ? agent.status : null;
}

function isNewReceipt(receipt: DispatchReceipt, armedAt: number) {
  return !!receipt.createdAt && Date.parse(receipt.createdAt) >= armedAt;
}

function finishedFast(agent: AgentEntry["agent"], worker: Worker, page: Timeline) {
  if (!validTimeline(page)) return false;
  if (agent.attentionReason === "finished") return true;
  const createdAt = Date.parse(worker.receipt.createdAt ?? "");
  return page.entries.some(entry => entry.turnId && Date.parse(entry.timestamp) >= createdAt && progress(entry));
}

function bodyFor(scope: RemoteScope, worker: Worker, wake: Wake) {
  const title = wake.kind === "stall" ? "Worker stream stalled" : `Worker became ${wake.status}`;
  const details = {
    event: wake.kind === "stall" ? "worker.stream-stalled" : "worker.terminal",
    projectId: scope.projectId, serverId: scope.serverId, host: scope.hostLabel, workerId: worker.id,
    ...(wake.kind === "stall" ? { turnId: wake.turnId, reconnectAttempts: wake.attempts } : { turnId: wake.turnId, status: wake.status }),
  };
  const followUp = wake.kind === "stall"
    ? "Check the worker, its latest checkpoint, and any detached QA or build run. Use the authorized runner recovery workflow for the same worker first. If that worker cannot resume and no duplicate job is running, start a fresh, bounded same-grade equivalent from the checkpoint under the existing authorization. Use the project’s existing queue for shared build resources."
    : "Read the worker's terminal evidence. For any detached QA run, wait for its terminal state or leave an active worker monitoring it. Verify its result before continuing the next authorized stage. Reuse an existing run or checkpoint where applicable.";
  return [`[Coordinator Board · ${title}]`, JSON.stringify(details), followUp, "This observation grants no new approval."].join("\n");
}

export class WorkerWatch {
  private active: { key: string; result: Promise<WorkerWatchResult> } | undefined;
  private offset = 0;
  private healthy = new Map<string, { turnId: string; updatedAt: string; checkedAt: number }>();

  constructor(private store: PreferenceStore, private now = Date.now, private recover?: Recovery) {}

  async tick(paseo: HostSdk, input: WorkerWatchInput): Promise<WorkerWatchResult> {
    const key = JSON.stringify([input.serverId, input.projectId]);
    if (this.active) return this.active.key === key ? this.active.result : empty("unavailable");
    const result = this.check(paseo, input).catch(() => empty("unavailable"));
    this.active = { key, result };
    try { return await result; }
    finally { this.active = undefined; }
  }

  private async check(paseo: HostSdk, input: WorkerWatchInput): Promise<WorkerWatchResult> {
    const initial = this.store.read();
    const scope = watchedScope(initial, input);
    if (!scope) return empty("inactive");
    const [local, ...remoteHosts] = await registeredAssignmentHosts(paseo, initial);
    const host = remoteHosts.find(entry => entry.id === scope.serverId && entry.online && entry.resolved && entry.enabled);
    if (!local || !host) return empty("unavailable");
    const detected = inferHostPlatform(host.metadata, []);
    if (detected && detected !== "linux") return empty("unavailable");
    if (!sameScope(this.store.read(), scope)) return empty("inactive");

    const remoteScope = { ...scope, localServerId: local.id, hostLabel: host.label, metadata: host.metadata };
    const key = createHash("sha256").update(JSON.stringify([scope.serverId, scope.projectId, scope.sourceProjectId, scope.coordinatorId])).digest("hex");
    const previous = this.store.read().workerWatchScopes[key];
    const armedAt = previous ?? this.now();
    if (previous === undefined) this.store.change(saved => {
      const keys = Object.keys(saved.workerWatchScopes);
      if (keys.length >= maxWatchScopes) {
        keys.sort((a, b) => saved.workerWatchScopes[a] - saved.workerWatchScopes[b]);
        delete saved.workerWatchScopes[keys[0]];
      }
      saved.workerWatchScopes[key] = armedAt;
    });

    const result = await withRemoteReadHost(paseo, scope.serverId, (sdk, read) => this.scan(paseo, sdk, read, remoteScope, armedAt));
    if (!this.recover || result.state !== "ok" || !sameScope(this.store.read(), scope)) return result;
    try {
      const recovery = await this.recover(paseo, this.store, input, event => this.notify(paseo, scope, event));
      return { state: "ok", checked: result.checked + recovery.checked, notified: result.notified + recovery.notified };
    } catch { return { ...result, state: "unavailable" }; }
  }

  private async scan(paseo: HostSdk, remote: HostSdk, read: Read, scope: RemoteScope, armedAt: number): Promise<WorkerWatchResult> {
    const saved = this.store.read();
    const candidates = Object.entries(saved.dispatchReceipts).flatMap(([id, receipt]) =>
      receiptInScope(receipt, scope) ? [{ id, receipt }] : []);
    const result = empty("ok");
    if (!candidates.length) return result;
    const active = await readPages(page => read(() => remote.agents.list({
      filter: {
        projectKeys: [scope.sourceProjectId], statuses: ["running"], includeArchived: false, includeInternal: false,
        labels: { [parentLabel]: scope.coordinatorId, [parentHostLabel]: scope.localServerId },
      },
      sort: [{ key: "created_at", direction: "asc" }], page,
    })));
    const running = new Map(active.map(entry => [entry.agent.id, entry]));
    for (const id of this.healthy.keys()) if (!running.has(id)) this.healthy.delete(id);
    const selected = candidates.filter(worker => {
      const watch = this.watchOf(saved, worker, scope);
      const agent = running.get(worker.id)?.agent;
      if (watch?.terminalAttempted) return !!agent?.activeTurn && agent.activeTurn.turnId !== watch.turnId;
      return !!agent || !!watch || isNewReceipt(worker.receipt, armedAt);
    });
    selected.sort((a, b) => a.id.localeCompare(b.id));
    const offset = selected.length ? this.offset % selected.length : 0;
    this.offset = offset + maxWorkersPerTick;
    const batch = [...selected.slice(offset), ...selected.slice(0, offset)].slice(0, maxWorkersPerTick);

    const observed = await Promise.allSettled(batch.map(async worker => {
      const handle = remote.agents.ref(worker.id);
      const current = running.get(worker.id) ?? await read(() => handle.refresh());
      return current && matchesWorker(current, worker, scope)
        ? { worker, handle, wake: await this.observe(handle, read, current, worker, scope, armedAt) } : null;
    }));
    for (const observation of observed) {
      if (observation.status === "rejected") { result.state = "unavailable"; continue; }
      if (!observation.value) continue;
      result.checked++;
      const { worker, handle, wake } = observation.value;
      if (!wake) continue;
      const id = creationUuid(JSON.stringify([sender, worker.id, worker.receipt.fingerprint, scope.coordinatorId,
        wake.kind === "stall" ? [wake.turnId, wake.callId] : ["terminal", wake.turnId ?? worker.receipt.createdAt]]), "prompt");
      const delivery = await this.notify(paseo, scope, { coordinatorId: scope.coordinatorId, messageId: id, body: bodyFor(scope, worker, wake) },
        async () => this.stillObserved(handle, read, worker, scope, wake, armedAt), () => this.reserve(worker, scope, wake));
      if (delivery === "sent") result.notified++;
      if (delivery === "unconfirmed") result.state = "unavailable";
    }
    return result;
  }

  private watchOf(saved: Preferences, worker: Worker, scope: WatchScope): Watch | undefined {
    const watch = saved.workerWatches[worker.id];
    return watch?.coordinator === scope.coordinatorId && watch.fingerprint === worker.receipt.fingerprint ? watch : undefined;
  }

  private update(worker: Worker, scope: WatchScope, update: (watch: Watch) => boolean) {
    let changed = false;
    this.store.change(saved => {
      const receipt = saved.dispatchReceipts[worker.id];
      if (!sameScope(saved, scope) || !receiptInScope(receipt, scope) || receipt.fingerprint !== worker.receipt.fingerprint) return;
      const watch = this.watchOf(saved, worker, scope) ?? { coordinator: scope.coordinatorId, fingerprint: worker.receipt.fingerprint };
      if (update(watch)) {
        saved.workerWatches[worker.id] = watch;
        changed = true;
      }
    });
    return changed;
  }

  private async observe(handle: AgentHandle, read: Read, entry: AgentEntry, worker: Worker, scope: RemoteScope, armedAt: number): Promise<Wake | null> {
    const agent = entry.agent;
    const watch = this.watchOf(this.store.read(), worker, scope);
    const active = agent.status === "running" && !agent.archivedAt ? agent.activeTurn : null;
    if (!active) {
      const status = terminalStatus(agent);
      if (!status || watch?.terminalAttempted) return null;
      if (watch?.turnId) return { kind: "terminal", status, turnId: watch.turnId };
      return isNewReceipt(worker.receipt, armedAt) && await this.confirmFast(handle, read, agent, worker)
        ? { kind: "terminal", status, turnId: undefined } : null;
    }
    const turnId = active.turnId;
    if (watch?.turnId !== turnId) this.update(worker, scope, saved => {
      if (saved.turnId === turnId) return false;
      saved.turnId = turnId;
      delete saved.retry;
      delete saved.terminalAttempted;
      return true;
    });
    if (hasHumanRequest(agent) || agent.backgroundWork?.count) {
      this.clearRetry(worker, scope, turnId);
      return null;
    }
    const healthy = this.healthy.get(worker.id);
    if (healthy?.turnId === turnId && healthy.updatedAt === agent.updatedAt &&
        this.now() - healthy.checkedAt < healthyTimelineIntervalMs) return null;
    const page = await this.timeline(handle, read);
    const live = page.agent;
    if (!live || !validTimeline(page) || !matchesWorker({ ...entry, agent: live }, worker, scope) || live.activeTurn?.turnId !== turnId) return null;
    const retry = !hasHumanRequest(live) && !live.backgroundWork?.count && liveRetry(page, turnId);
    if (!retry) {
      this.clearRetry(worker, scope, turnId);
      if (live.updatedAt) this.healthy.set(worker.id, { turnId, updatedAt: live.updatedAt, checkedAt: this.now() });
      return null;
    }
    this.healthy.delete(worker.id);
    const previous = this.watchOf(this.store.read(), worker, scope)?.retry;
    if (previous?.callId !== retry.callId) {
      this.update(worker, scope, saved => {
        if (saved.turnId !== turnId || saved.terminalAttempted) return false;
        saved.retry = { callId: retry.callId, since: this.now(), attempted: false };
        return true;
      });
      return null;
    }
    return !previous.attempted && stalled(retry.attempts, this.now() - previous.since)
      ? { kind: "stall", turnId, ...retry } : null;
  }

  private clearRetry(worker: Worker, scope: WatchScope, turnId: string) {
    const watch = this.watchOf(this.store.read(), worker, scope);
    if (!watch?.retry || watch.retry.attempted || watch.turnId !== turnId) return;
    this.update(worker, scope, saved => {
      if (saved.turnId !== turnId || saved.retry?.attempted) return false;
      delete saved.retry;
      return true;
    });
  }

  private timeline(handle: AgentHandle, read: Read) {
    return read(() => handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 12 }));
  }

  private async confirmFast(handle: AgentHandle, read: Read, agent: AgentEntry["agent"], worker: Worker) {
    if (agent.status === "closed" || agent.status === "error" || agent.attentionReason === "finished") return true;
    const page = await this.timeline(handle, read);
    return !!page.agent && page.agent.id === agent.id && terminalStatus(page.agent) === "idle" && finishedFast(page.agent, worker, page);
  }

  private async stillObserved(handle: AgentHandle, read: Read, worker: Worker, scope: RemoteScope, wake: Wake, armedAt: number) {
    const entry = await read(() => handle.refresh());
    if (!entry || !matchesWorker(entry, worker, scope) || hasHumanRequest(entry.agent)) return false;
    if (wake.kind === "terminal") return terminalStatus(entry.agent) === wake.status &&
      (wake.turnId ? this.watchOf(this.store.read(), worker, scope)?.turnId === wake.turnId :
        isNewReceipt(worker.receipt, armedAt) && await this.confirmFast(handle, read, entry.agent, worker));
    if (entry.agent.status !== "running" || entry.agent.backgroundWork?.count || entry.agent.activeTurn?.turnId !== wake.turnId) return false;
    const page = await this.timeline(handle, read);
    if (!page.agent || page.agent.activeTurn?.turnId !== wake.turnId || hasHumanRequest(page.agent) || page.agent.backgroundWork?.count) return false;
    const retry = liveRetry(page, wake.turnId);
    const saved = this.watchOf(this.store.read(), worker, scope)?.retry;
    return retry?.callId === wake.callId && saved?.callId === wake.callId && stalled(retry.attempts, this.now() - saved.since);
  }

  private reserve(worker: Worker, scope: WatchScope, wake: Wake) {
    return this.update(worker, scope, watch => {
      if (watch.terminalAttempted || watch.turnId !== wake.turnId) return false;
      if (wake.kind === "terminal") watch.terminalAttempted = true;
      else if (watch.turnId === wake.turnId && watch.retry?.callId === wake.callId && !watch.retry.attempted) watch.retry.attempted = true;
      else return false;
      return true;
    });
  }

  private async notify(paseo: HostSdk, scope: WatchScope, event: Notice, confirm?: () => Promise<boolean>, reserve?: () => boolean): ReturnType<Notify> {
    if (scope.coordinatorId !== event.coordinatorId || !sameScope(this.store.read(), scope)) return "unavailable";
    const recipient = paseo.agents.ref(event.coordinatorId);
    const ready = async () => {
      const agent = (await recipient.refresh())?.agent;
      return agent?.id === event.coordinatorId && !agent.archivedAt && !agent.internal && canReceiveBoardInput(agent, false);
    };
    try {
      if (!(await ready()) || (confirm && (!(await confirm()) || !(await ready()))) ||
          !sameScope(this.store.read(), scope) || (reserve && !reserve())) return "unavailable";
    } catch { return "unavailable"; }
    try {
      // Reserve before attempting the sourced message. A failed acknowledgement cannot trigger a second send.
      await recipient.send(event.body, { sourceAgentId: sender, messageId: event.messageId, activeTurnBehavior: "steer" });
      return "sent";
    } catch { return "unconfirmed"; }
  }
}
