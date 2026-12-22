import { realpathSync } from "node:fs";
import type { PluginHandlerContext, PluginHookEvents } from "@getpaseo/plugin/server";
import type { WaitArm } from "../shared/board-waits";
import { readJob } from "./board-job";
import { type Baseline, type Signal, type WaitRecord } from "./board-wait-store";
import { dispatchParentKey } from "./dispatch";
import { assignmentWorkspace } from "./host-assignment";
import type { ProjectPullRequests } from "./prs";
import { liveRetry } from "./worker-watch";

type Sdk = PluginHandlerContext["paseo"];
type Pulls = Pick<ProjectPullRequests, "read" | "lifecycle">;
type Source = Pick<WaitArm, "projectId" | "target"> & { owner: string };
type Entry = NonNullable<Awaited<ReturnType<ReturnType<Sdk["agents"]["ref"]>["refresh"]>>>;
export type TurnEvent = Pick<PluginHookEvents["agent.turn.after"], "turnId" | "outcome"> & { workerId: string };
export class OutsideWaitScope extends Error {
  constructor() {
    super("관리 프로젝트의 같은 소유자와 대상을 확인하세요. / Check the wait's owner, project and target.");
  }
}

async function worker(sdk: Sdk, source: Source, id: string) {
  const handle = sdk.agents.ref(id),
    live = await handle.refresh();
  if (!live) throw new Error("작업자 상태를 읽을 수 없습니다. / Worker state is unavailable.");
  const a = live.agent,
    intent = a.metadata?.["coordinator-board/dispatch-intent"];
  if (
    a.id !== id ||
    a.internal ||
    !a.workspaceId ||
    !intent ||
    typeof intent !== "string" ||
    a.metadata?.[dispatchParentKey] !== source.owner ||
    a.labels?.["paseo.parent-agent-id"] !== source.owner ||
    a.labels?.["paseo.parent-server-id"] ||
    live.project?.projectKey !== source.projectId
  )
    throw new OutsideWaitScope();
  return { handle, agent: a, workspaceId: a.workspaceId, intent };
}
async function workspaceRoot(sdk: Sdk, source: Source, id: string) {
  const workspace = await sdk.workspaces.ref(id).refresh();
  if (!workspace || workspace.id !== id || workspace.projectId !== source.projectId || !assignmentWorkspace(workspace))
    throw new OutsideWaitScope();
  return realpathSync(workspace.workspaceDirectory);
}
function workerCondition(a: Entry["agent"], turnId: string | null, ended?: TurnEvent): Signal {
  if (a.pendingPermissions?.length || a.attentionReason === "permission") return { event: "needs-input" };
  if (a.status === "error" || a.attentionReason === "error") return { event: "worker-error" };
  if (a.archivedAt) return { event: "worker-archived" };
  if (a.status === "closed") return { event: "worker-closed" };
  if (ended && turnId && ended.turnId === turnId) {
    if (ended.outcome.kind === "failed") return { event: "worker-error" };
    if (ended.outcome.kind === "canceled") return { event: "worker-cancelled" };
  }
  if (a.activeTurn && turnId && a.activeTurn.turnId !== turnId) return { event: "turn-changed" };
  if (!a.activeTurn && a.status === "idle" && !a.backgroundWork?.count) return { event: "worker-idle" };
  return { event: "waiting" };
}
export class WaitSources {
  constructor(
    private pulls: Pulls,
    private directory: string,
    private now: () => number,
  ) {}
  async read(
    sdk: Sdk,
    source: Source,
    existing?: WaitRecord,
    ended?: TurnEvent,
  ): Promise<{ baseline: Baseline; result: Signal }> {
    const t = source.target,
      before = existing?.baseline;
    if (t.kind === "workspace-job") {
      const root = await workspaceRoot(sdk, source, t.workspaceId);
      if (before && (before.kind !== "workspace-job" || before.root !== root)) throw new OutsideWaitScope();
      return {
        baseline: { kind: "workspace-job", root },
        result: existing ? readJob(this.directory, existing.id) : { event: "waiting" },
      };
    }
    if (t.kind === "pull") {
      const view = await this.pulls.read(sdk);
      const project = view.projects.find(p => p.projectId === source.projectId);
      if (!project || project.status === "off" || (project.repo && project.repo !== t.repo))
        throw new OutsideWaitScope();
      if (project.repo !== t.repo || !["ok", "truncated"].includes(project.status))
        throw Error("PR을 확인할 수 없습니다. / Pull state is unavailable.");
      const p = view.items.find(
        p => p.repo === t.repo && p.number === t.number && p.projectIds.includes(source.projectId),
      );
      if (!p) {
        if (before?.kind !== "pull") throw new OutsideWaitScope();
        const state = await this.pulls.lifecycle(sdk, {
          projectId: source.projectId,
          repo: t.repo,
          number: t.number,
          reference: true,
        });
        return {
          baseline: before,
          result: { event: state === "MERGED" ? "pull-merged" : state === "CLOSED" ? "pull-closed" : "waiting" },
        };
      }
      if (!p.headSha) throw Error("PR 커밋을 확인할 수 없습니다. / Pull head is unavailable.");
      const base = before?.kind === "pull" ? before : { kind: "pull" as const, reason: p.reason };
      if (p.headSha !== t.headSha) return { baseline: base, result: { event: "head-changed" } };
      const status: Signal["event"] =
        p.reason === "checks-failed"
          ? "pull-checks-failed"
          : p.reason === "ready"
            ? "pull-ready"
            : ["conflict", "changes-requested", "review-required", "blocked"].includes(p.reason)
              ? "pull-blocked"
              : "waiting";
      return { baseline: base, result: { event: status } };
    }
    const { handle, agent, workspaceId, intent } = await worker(sdk, source, t.workerId);
    if (before && (before.kind !== t.kind || before.workspaceId !== workspaceId || before.intent !== intent))
      throw new OutsideWaitScope();
    if (t.kind === "background") {
      const item = (await handle.backgroundWork.list()).find(item => item.id === t.itemId);
      if (!item && before?.kind !== "background")
        throw Error(
          "현재 실행기 목록에 있는 항목을 선택하세요. / Select an item in the provider's current background list.",
        );
      const startedAt = before?.kind === "background" ? before.startedAt : item?.startedAt;
      if (!startedAt) throw new OutsideWaitScope();
      const state = workerCondition(agent, null);
      return {
        baseline: { kind: "background", workspaceId, intent, startedAt },
        result:
          state.event === "needs-input" || state.event === "worker-error"
            ? state
            : { event: item?.startedAt === startedAt ? "waiting" : "background-ended" },
      };
    }
    const turnId =
      (before?.kind === "worker" ? before.turnId : null) ??
      agent.activeTurn?.turnId ??
      (ended?.workerId === t.workerId ? ended.turnId : null) ??
      null;
    const base: Baseline = { kind: "worker", workspaceId, intent, turnId };
    let result = workerCondition(agent, turnId, ended?.workerId === t.workerId ? ended : undefined);
    // New assignments can appear idle between creation and the provider starting the first turn.
    if (result.event === "worker-idle" && !turnId && agent.attentionReason !== "finished") {
      const page = await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 12 });
      const since = existing ? Date.parse(existing.startedAt) : -Infinity;
      const finished =
        !page.error &&
        !page.gap &&
        !page.staleCursor &&
        page.entries.some(e => e.turnId && e.item.type === "assistant_message" && Date.parse(e.timestamp) >= since);
      if (!finished) result = { event: "waiting" };
    }
    // Look for a provider's synthetic reconnect record, never infer a stall from a long build.
    if (
      result.event === "waiting" &&
      turnId &&
      !agent.backgroundWork?.count &&
      this.now() - Date.parse(agent.updatedAt ?? "") >= 90_000
    ) {
      const page = await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 12 });
      if (page.agent?.id === t.workerId && page.agent.activeTurn?.turnId === turnId) {
        const retry = liveRetry(page, turnId);
        const row =
          retry &&
          page.entries.find(e => e.turnId === turnId && e.item.type === "tool_call" && e.item.callId === retry.callId);
        if (retry && row && retry.attempts >= 3 && this.now() - Date.parse(row.timestamp) >= 90_000)
          return { baseline: base, result: { event: "worker-stalled" } };
      }
    }
    return { baseline: base, result };
  }
}
