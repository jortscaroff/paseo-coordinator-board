import { createHash } from "node:crypto";
import type { DispatchInput } from "../shared/dispatch";
import { assignmentHost, assignmentReasons, inferHostPlatform, pairedProject, type TaskPlatform } from "../shared/host-assignment";
import { discoverBoardSessions, withRemoteReadHost } from "./board-sessions";
import {
  countActiveSessions, PlacementError, readHostInventory, registeredAssignmentHosts, withAssignmentHost, type HostSdk,
} from "./host-assignment";
import { localOnly, policyRevision, requireSamePolicy } from "./provider-policy";
import { creationUuid, dispatchWorker, sendWorkerAssignment } from "./dispatch";
import {
  isCurrentPlacementRecovery, maxDispatchReceipts, pruneDispatchReceipts, prunePlacementRecoveries,
  type DispatchReceipt, type PlacementRecovery, type Preferences, type PreferenceStore,
} from "./preferences";

type PlacementRequest = { platform?: TaskPlatform; host?: string; expectedHostId?: string };
type RegisteredHosts = Awaited<ReturnType<typeof registeredAssignmentHosts>>;
const projectRequired = "이 호스트에서 관리할 프로젝트를 먼저 선택해 주세요. / Select a project managed by this board first.";
const keyConflict = "이미 다른 작업에 사용한 요청입니다. 새 작업으로 시작해 주세요. / This request key belongs to a different task. Start a new request.";

class PinnedCapacityError extends PlacementError {
  constructor(readonly serverId: string, readonly sourceProjectId: string, readonly workspaces: readonly string[]) {
    super("at-capacity");
  }
}

function recordCapacityRejection(scope: Preferences, error: PinnedCapacityError, job: DispatchInput, coordinatorId: string) {
  if (!error.workspaces.includes(job.workspaceId)) return;
  const id = creationUuid(job.requestKey, "agent");
  const denied: PlacementRecovery = {
    coordinatorId, projectId: job.projectId, serverId: error.serverId, sourceProjectId: error.sourceProjectId,
    workspaceId: job.workspaceId, requestKey: job.requestKey, recordedAt: new Date().toISOString(), state: "waiting",
  };
  if (!isCurrentPlacementRecovery(scope, id, denied)) return;
  prunePlacementRecoveries(scope);
  if (!scope.placementRecoveries[id] && Object.keys(scope.placementRecoveries).length < maxDispatchReceipts) {
    scope.placementRecoveries[id] = denied;
  }
}

function localServerId(paseo: HostSdk, coordinator: string | null) {
  try { return coordinator ? paseo.agents.ref(coordinator).address.serverId : undefined; }
  catch { return undefined; }
}

function localPolicy(scope: Preferences, id: string | undefined) {
  return id && Object.hasOwn(scope.assignmentHosts, id) ? scope.assignmentHosts[id] : undefined;
}

export async function planWorkerPlacement(paseo: HostSdk, scope: Preferences, projectId: string, request: PlacementRequest,
  registered?: RegisteredHosts) {
  if (!scope.projects.includes(projectId)) throw new Error(projectRequired);
  registered ??= await registeredAssignmentHosts(paseo, scope);
  // The host file binds local project roots. Display names and remote pairing hints confer no authority.
  if (scope.providerPolicy) registered = registered.filter(host => host.local);
  if (!registered.length) {
    const id = localServerId(paseo, scope.coordinator);
    if (request.host || (request.expectedHostId && request.expectedHostId !== id)) throw new PlacementError("host-unknown");
    const policy = localPolicy(scope, id);
    if (policy?.enabled === false) throw new PlacementError("host-offline");
    const platform = policy?.platform ?? inferHostPlatform({ platform: process.platform }, []);
    if (request.platform && request.platform !== "any" && request.platform !== platform) throw new PlacementError("platform-offline");
    if (policy?.limit != null) {
      const load = await countActiveSessions(paseo).catch(() => { throw new PlacementError("load-unavailable"); });
      if (load >= policy.limit) throw new PlacementError("at-capacity");
    }
    return null;
  }
  const [local] = registered;
  const inventories = await Promise.all(registered.map(host => readHostInventory(paseo, host, scope, true)));
  const source = inventories[0].projects.find(project => project.id === projectId);
  const candidates = registered.map((host, index) => {
    const inventory = inventories[index];
    const pinned = Object.hasOwn(host.policy.pairs, projectId) ? host.policy.pairs[projectId] : undefined;
    const project = host.local ? source : source && pairedProject(source, inventory.projects, pinned);
    const spaces = inventory.available.filter(w => w.projectId === project?.id);
    return { ...host, platform: inventory.platform, running: inventory.running, workspaces: spaces.map(w => w.id),
      spaces, projectId: project?.id };
  });
  const byPreference = assignmentHost(candidates, { platform: request.platform ?? "any", host: request.host });
  const picked = request.expectedHostId
    ? assignmentHost(candidates, { ...request, platform: request.platform ?? "any" })
    : byPreference;
  if ("failure" in picked) {
    if (picked.failure === "at-capacity" && (request.expectedHostId || request.host)) {
      const uncapped = assignmentHost(candidates.map(host => ({ ...host, limit: null })),
        { ...request, platform: request.platform ?? "any" });
      if ("host" in uncapped && !uncapped.host.local && uncapped.host.projectId) {
        throw new PinnedCapacityError(uncapped.host.id, uncapped.host.projectId, uncapped.host.workspaces);
      }
    }
    throw new PlacementError(picked.failure);
  }
  const { host } = picked;
  const reason = "host" in byPreference && byPreference.host.id === host.id ? byPreference.reason : "previewed-host";
  return {
    serverId: host.local ? undefined : host.id,
    localOnly: host.local && registered.length === 1,
    originServerId: local.id,
    sourceProjectId: host.projectId!,
    location: { serverId: host.id, label: host.label, reason, running: host.running },
    explanation: assignmentReasons[reason].join(" / "),
    workspaces: host.spaces.map(w => ({ id: w.id, projectId, title: w.title?.trim() || w.name })),
  };
}

function dispatchScope(scope: Preferences, coordinator: string) {
  return { providerPolicy: scope.providerPolicy, requireProviderPolicy: scope.requireProviderPolicy, createdCoordinator: scope.createdCoordinator,
    operatingRoot: scope.operatingRoot, projects: scope.projects, routing: scope.routing,
    projectRouting: scope.projectRouting, projectExcludedProviders: scope.projectExcludedProviders,
    projectConfigurations: scope.projectConfigurations,
    enforceWorkerRoutes: scope.enforceWorkerRoutes,
    coordinator, excludedProviders: scope.excludedProviders,
    usageRouting: scope.usageRouting, workerModeOverrides: scope.workerModeOverrides, requireFullWorkerAccess: scope.requireFullWorkerAccess };
}

export async function verifyOtherHosts(paseo: HostSdk, registered: RegisteredHosts, destinationId: string | undefined, sessionId: string) {
  const peers = registered.filter(host => host.online && (destinationId ? host.id !== destinationId : !host.local));
  if (!peers.length) return;
  const results = await Promise.allSettled(peers.map(async host => host.local
    ? paseo.agents.ref(sessionId).refresh()
    : withRemoteReadHost(paseo, host.id, (sdk, read) => read(() => sdk.agents.ref(sessionId).refresh()))));
  if (results.some(result => result.status === "fulfilled" && result.value?.agent)) throw new Error(keyConflict);
  if (results.some(result => result.status === "rejected")) throw new PlacementError("receipt-check-unavailable");
}

export class WorkerAssignment {
  private queue = Promise.resolve();
  constructor(private readonly store: PreferenceStore, private readonly invalidate: () => void) {}

  plan(paseo: HostSdk, scope: Preferences, projectId: string, request: PlacementRequest) {
    return this.recordFailure(projectId, request, () => planWorkerPlacement(paseo, scope, projectId, request));
  }

  assign(paseo: HostSdk, job: DispatchInput, coordinator: string, ownerScope: () => Preferences) {
    // A fresh load measurement and the creation occupy the same queue. A second
    // board request sees the first session even when the destination has a limit of one.
    const next = this.queue.then(() => this.recordFailure(job.projectId, job,
      () => this.create(paseo, job, coordinator, ownerScope), { job, coordinator }));
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  private async recordFailure<T>(projectId: string, request: PlacementRequest, run: () => Promise<T>,
    assignment?: { job: DispatchInput; coordinator: string }) {
    try { return await run(); }
    catch (error) {
      if (error instanceof PlacementError) {
        this.store.change(scope => {
          if (scope.projects.includes(projectId)) scope.assignmentNotice = {
            projectId, platform: request.platform ?? "any", failure: error.failure, ...(request.host && { host: request.host }),
          };
          if (assignment && error instanceof PinnedCapacityError && (assignment.job.expectedHostId || assignment.job.host)) {
            recordCapacityRejection(scope, error, assignment.job, assignment.coordinator);
          }
        });
        this.invalidate();
      }
      throw error;
    }
  }

  private async create(paseo: HostSdk, job: DispatchInput, coordinator: string, ownerScope: () => Preferences) {
    ownerScope();
    const initial = this.store.readDispatchScope();
    if (!initial.projects.includes(job.projectId)) throw new Error(projectRequired);
    const sessionId = creationUuid(job.requestKey, "agent");
    // A wait has its own idempotency key. It does not change the worker's task.
    const { wait, ...task } = job;
    const fingerprint = createHash("sha256").update(JSON.stringify({ ...task, platform: job.platform ?? "any" })).digest("hex");
    const previous = initial.dispatchReceipts[sessionId];
    const retired = !previous ? initial.dispatchTombstones[sessionId] : undefined;
    const revision = policyRevision(initial);
    const scope = () => {
      const current = ownerScope();
      requireSamePolicy(revision, current);
      return dispatchScope(current, coordinator);
    };
    const checkScope = (current: Preferences) => {
      requireSamePolicy(revision, current);
      if (current.coordinator !== coordinator || !current.projects.includes(job.projectId) ||
          current.assignmentRevision !== initial.assignmentRevision || current.routingRevision !== initial.routingRevision)
        throw new PlacementError("placement-changed");
    };
    if ((previous && previous.fingerprint !== fingerprint) || (retired &&
        ((retired.requestKey && retired.requestKey !== job.requestKey) ||
          (job.expectedHostId && job.expectedHostId !== retired.serverId)))) throw new Error(keyConflict);
    const registered = await registeredAssignmentHosts(paseo, initial);
    if (initial.providerPolicy) {
      const id = registered.find(host => host.local)?.id ?? localServerId(paseo, coordinator);
      if (previous && (previous.remote || previous.location.serverId !== id || previous.projectId !== job.projectId ||
          previous.sourceProjectId !== job.projectId || previous.workspaceId !== job.workspaceId ||
          (previous.requestKey && previous.requestKey !== job.requestKey))) throw new Error(localOnly);
      if ((retired && retired.serverId !== id) || (job.expectedHostId && job.expectedHostId !== id)) throw new Error(localOnly);
      checkScope(ownerScope());
    }
    const localTarget = {
      projectId: job.projectId,
      beforeCreate: async () => {
        await verifyOtherHosts(paseo, registered, undefined, sessionId);
        // An older call without placement fields still obeys this host's assignment switch and session limit.
        const id = registered[0]?.id ?? localServerId(paseo, coordinator);
        const policy = registered[0] ? { enabled: registered[0].enabled, limit: registered[0].limit } : localPolicy(ownerScope(), id);
        if (policy?.enabled === false) throw new PlacementError("host-offline");
        if (policy?.limit != null && !(await paseo.agents.ref(sessionId).refresh().catch(() => null))?.agent) {
          const running = await countActiveSessions(paseo).catch(() => { throw new PlacementError("load-unavailable"); });
          if (running >= policy.limit) throw new PlacementError("at-capacity");
        }
        checkScope(ownerScope());
      },
    };

    let receipt: DispatchReceipt;
    let originServerId: string;
    let limit: number | null;
    let retain = true;
    if (previous) {
      const [local, ...remotes] = registered;
      const destination = previous.remote ? remotes.find(host => host.id === previous.location.serverId) : local;
      if (!local || !destination?.online || !destination.enabled) throw new PlacementError("host-offline");
      const paired = destination.policy.pairs[job.projectId];
      if (!previous.delivered && paired && paired !== previous.sourceProjectId) throw new PlacementError("placement-changed");
      receipt = previous;
      originServerId = local.id;
      limit = destination.limit;
    } else {
      // Keep the original local interface for older callers. Its workspace id
      // belongs to this daemon. Multi-host callers select a project and pin the plan's host.
      if (!retired && !job.expectedHostId && !job.host && !job.platform) return dispatchWorker(paseo, job, scope, localTarget);
      if (retired && retired.serverId !== localServerId(paseo, coordinator) &&
          !registered.some(host => host.id === retired.serverId && host.online && host.enabled)) {
        throw new PlacementError("host-offline");
      }
      const request = retired ? { ...job, expectedHostId: retired.serverId } : job;
      const planned = await planWorkerPlacement(paseo, initial, job.projectId, request, registered);
      if (!planned) return dispatchWorker(paseo, job, scope, localTarget);
      if (!planned.workspaces.some(workspace => workspace.id === job.workspaceId)) throw new PlacementError("placement-changed");
      retain = !planned.localOnly;
      receipt = { fingerprint, projectId: job.projectId, sourceProjectId: planned.sourceProjectId, workspaceId: job.workspaceId,
        remote: !!planned.serverId, location: planned.location, createdAt: new Date().toISOString(), requestKey: job.requestKey,
        routeSource: job.routeSource ?? "board", ...(job.taskKind && { taskKind: job.taskKind, grade: job.grade }) };
      originServerId = planned.originServerId;
      limit = initial.assignmentHosts[planned.location.serverId]?.limit ?? null;
    }

    if (initial.providerPolicy && receipt.remote) throw new Error(localOnly);
    if (wait && receipt.remote)
      throw new Error("배정과 함께 대기하려면 로컬 작업자를 선택하세요. / Assignment waits require a local worker.");
    try {
      const result = await withAssignmentHost(paseo, receipt.remote ? receipt.location.serverId : undefined, async sdk => {
        return dispatchWorker(sdk, job, scope, {
          projectId: receipt.sourceProjectId,
          ...(receipt.remote && {
            parentServerId: originServerId,
            receiptFingerprint: receipt.fingerprint,
            deliver: async (_worker, parent, id, text, requiredMode) => {
              if (this.store.read().dispatchReceipts[sessionId]?.delivered) return;
              if (parent !== coordinator) throw new PlacementError("placement-changed");
              await sendWorkerAssignment(sdk, sessionId, parent, originServerId, id, text, () => checkScope(ownerScope()), requiredMode);
              this.markDelivered(sessionId, fingerprint);
            },
          }),
          beforeCreate: async () => {
            if (!previous) await verifyOtherHosts(paseo, registered, receipt.location.serverId, sessionId);
            if (limit !== null && !(await sdk.agents.ref(sessionId).refresh())?.agent) {
              const running = await countActiveSessions(sdk).catch(() => { throw new PlacementError("load-unavailable"); });
              if (running >= limit) {
                if (receipt.remote && (job.expectedHostId || job.host)) {
                  throw new PinnedCapacityError(receipt.location.serverId, receipt.sourceProjectId, [receipt.workspaceId]);
                }
                throw new PlacementError("at-capacity");
              }
            }
            if (!retain) { checkScope(ownerScope()); return; }
            const current = ownerScope();
            checkScope(current);
            if (!current.dispatchReceipts[sessionId] && Object.keys(current.dispatchReceipts).length >= maxDispatchReceipts) {
              await discoverBoardSessions(paseo, this.store, undefined, { reserveSlot: true });
            }
            this.store.change(current => {
              checkScope(current);
              pruneDispatchReceipts(current);
              const reserved = current.dispatchReceipts[sessionId];
              if (reserved && (reserved.fingerprint !== fingerprint || reserved.location.serverId !== receipt.location.serverId))
                throw new PlacementError("placement-changed");
              if (!reserved) {
                if (Object.keys(current.dispatchReceipts).length >= maxDispatchReceipts) throw new PlacementError("receipt-capacity");
                current.dispatchReceipts[sessionId] = receipt;
                delete current.dispatchTombstones[sessionId];
              }
            });
          },
        });
      });
      if (retain && !receipt.remote) this.markDelivered(sessionId, fingerprint);
      if (this.store.read().assignmentNotice?.projectId === job.projectId) this.store.change(current => {
        if (current.assignmentNotice?.projectId === job.projectId) delete current.assignmentNotice;
      });
      this.invalidate();
      return { ...result, location: receipt.location };
    } catch (error) {
      if (["host_offline", "host_disabled", "host_unknown"].includes((error as { code?: string }).code ?? "")) throw new PlacementError("host-offline");
      throw error;
    }
  }

  private markDelivered(sessionId: string, fingerprint: string) {
    const receipt = this.store.read().dispatchReceipts[sessionId];
    if (!receipt || receipt.delivered || receipt.fingerprint !== fingerprint) return;
    this.store.change(scope => { scope.dispatchReceipts[sessionId].delivered = true; });
  }
}
