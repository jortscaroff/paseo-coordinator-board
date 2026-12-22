import { steerProvider, supportsSteer } from "../shared/busy-delivery";
import { createHash } from "node:crypto";
import { readPages } from "../shared/pages";
export { readPages } from "../shared/pages";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { reportingKey, type SessionRow } from "../shared/contract";

import { workspacePull } from "../shared/workspace-pull";

type Sdk = PluginHandlerContext["paseo"];
type AgentPage = Awaited<ReturnType<Sdk["agents"]["list"]>>;
type Entry = AgentPage["entries"][number];
type WorkspacePage = Awaited<ReturnType<Sdk["workspaces"]["list"]>>;
type Workspace = WorkspacePage["entries"][number];

// Callers opt in to active-turn delivery only for operations that permit it.
export function canReceiveBoardInput(agent:Pick<Entry["agent"],"status"|"activeTurn"|"pendingPermissions"|"attentionReason"|"provider"> & {persistence?:Entry["agent"]["persistence"]}, allowActive:boolean) {
  if (agent.pendingPermissions.length || agent.attentionReason==="permission" || agent.attentionReason==="error") return false;
  if (agent.status==="idle" && !agent.activeTurn) return true;
  return allowActive && agent.status==="running" && !!agent.activeTurn && supportsSteer(steerProvider(agent));
}

// A closed session is resting, not gone: Paseo resumes it when a message arrives. Only a reply the person wrote on a card
// may wake it (board-generated messages do not), and not while it waits on a permission or stopped on an error.
export function canWakeForReply(agent:Pick<Entry["agent"],"status"|"pendingPermissions"|"attentionReason"> & {archivedAt?:string|null}) {
  return agent.status==="closed" && !agent.archivedAt && !agent.pendingPermissions.length &&
    agent.attentionReason!=="permission" && agent.attentionReason!=="error";
}

// What the person sends from the board: a session that takes board input now, or a resting one a message wakes.
export function canTakePersonInput(agent:Pick<Entry["agent"],"status"|"activeTurn"|"pendingPermissions"|"attentionReason"|"provider"> &
  {persistence?:Entry["agent"]["persistence"]; archivedAt?:string|null}, allowActive:boolean) {
  return canReceiveBoardInput(agent, allowActive) || canWakeForReply(agent);
}

export function permissionVersion(agent: Entry["agent"]) {
  const requests = agent.pendingPermissions.map(p => [p.id, p.title, p.name, p.description, p.kind,
    p.detail?.type === "shell" ? [p.detail.command, p.detail.cwd] : p.input?.command,
    p.detail && "filePath" in p.detail ? p.detail.filePath : p.input?.file_path ?? p.input?.path]);
  if (!requests.length && (agent.attentionReason !== "permission" || !agent.updatedAt)) return undefined;
  return createHash("sha256").update(JSON.stringify(requests.length ? requests : agent.updatedAt)).digest("hex");
}

function observedState(agent: Entry["agent"], includeToolTitles: boolean): Pick<SessionRow, "lane" | "detail" | "nativePending"> {
  const pending = agent.pendingPermissions.length;
  if (pending) {
    // Providers may put the full command in a tool request's title. The card reads the
    // request itself to show the summary and keeps the original out of the headline.
    const labels = agent.pendingPermissions.filter(p => includeToolTitles || p.kind !== "tool")
      .map(p => (p.title?.trim() || p.name || "").replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const detail = [`응답을 기다리는 요청 ${pending}건`, ...labels].join(" · ").slice(0, 2000);
    return { lane: "human", nativePending: true, detail };
  }
  if (agent.attentionReason === "permission") return { lane: "human", nativePending: true, detail: "세션에서 응답 요청 확인" };
  if (agent.status === "error" || agent.attentionReason === "error") {
    return { lane: "review", detail: "오류 확인 필요" };
  }
  if (agent.status === "running" || agent.activeTurn) return { lane: "running", detail: "작업 중" };
  if (agent.status === "initializing") return { lane: "unknown", detail: "세션을 여는 중" };
  if (agent.lastError) return { lane: "review", detail: "마지막 오류 확인 필요" };
  if (agent.requiresAttention || agent.attentionReason === "finished") {
    return { lane: "review", detail: "세션 결과 확인 필요" };
  }
  if (agent.status === "idle" || agent.status === "closed") {
    const count = agent.backgroundWork?.count ?? 0;
    return { lane: "idle", detail: count ? `대화 대기 · 백그라운드 작업 ${count}개` : agent.status === "idle" ? "다음 요청 대기" : "대화 종료" };
  }
  return { lane: "unknown", detail: "세션 상태 미확인" };
}

// This hint belongs only to the exact local observation. A linked or remote copy
// without it stays visible. Neither the wire contract nor the UI needs the hint.
const resting = new WeakMap<SessionRow, "quiet" | "finished">();
export function closedPlanState(row: SessionRow) {
  return row.status === "closed" ? resting.get(row) : undefined;
}

export function sessionRow(agent: Entry["agent"], project: Entry["project"] | null, workspace?: Workspace, { includeToolTitles = false } = {}): SessionRow {
  const work = workspace && !workspace.internal ? workspacePull(workspace) : undefined;
  const permission = permissionVersion(agent);
  const state = observedState(agent, includeToolTitles);
  const waitingSince = state.lane === "review" ? agent.attentionTimestamp || agent.updatedAt
    : state.lane === "idle" ? agent.updatedAt : undefined;
  const row: SessionRow = {
    ...(work ? { workspacePull: work } : {}),
    id: agent.id,
    title: agent.title?.trim() || `세션 ${agent.id.slice(0, 8)}`,
    projectId: workspace?.projectId || project?.projectKey || "unassigned",
    projectTitle: workspace?.projectCustomName?.trim() || workspace?.projectDisplayName || project?.projectName || "프로젝트 미확인",
    workspaceTitle: workspace?.title?.trim() || workspace?.name || project?.workspaceName || "워크스페이스 미확인",
    provider: agent.provider?.trim() || null,
    // The implementation a profile runs on, when it differs from the provider name (for replies during a turn).
    ...(steerProvider(agent) && steerProvider(agent) !== (agent.provider?.trim() || null) ? { runtime: steerProvider(agent)! } : {}),
    model: agent.model?.trim() || null,
    ...(agent.metadata?.[reportingKey] === true ? { reporting: true } : {}),
    status: agent.status, activityAt: agent.updatedAt,
    ...state,
    ...(waitingSince ? { waitingSince } : {}),
    ...(agent.attentionReason === "permission" && agent.attentionTimestamp ? {decisionRequestedAt:agent.attentionTimestamp} : {}),
    ...(permission ? { permissionVersion: permission } : {}),
    ...(agent.status === "error" || agent.attentionReason === "error" ? { stoppedOnError: true as const } : {}),
  };
  if (agent.status === "closed" && !agent.activeTurn && !agent.backgroundWork?.count && !("waitingOn" in agent && agent.waitingOn) &&
      !agent.lastError && !state.nativePending && !agent.pendingPermissions.length) {
    if (state.lane === "idle" && !agent.attentionReason) resting.set(row, "quiet");
    if (state.lane === "review" && agent.attentionReason === "finished") resting.set(row, "finished");
  }
  return row;
}

export async function discoverSessions(paseo: Pick<Sdk, "agents" | "workspaces">): Promise<SessionRow[]> {
  const [entries, workspaces] = await Promise.all([
    readPages<Entry>((page) => paseo.agents.list({
      filter: { includeArchived: false, includeBackground: true },
      sort: [{ key: "created_at", direction: "asc" }], page,
    })),
    readPages<Workspace>((page) => paseo.workspaces.list({
      filter: { includeBackground: true }, sort: [{ key: "project_id", direction: "asc" }], page,
    })),
  ]);
  const byWorkspace = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const rows = new Map<string, SessionRow>();
  for (const { agent, project } of entries) {
    const workspace = agent.workspaceId ? byWorkspace.get(agent.workspaceId) : undefined;
    if (agent.archivedAt || agent.internal || workspace?.archivingAt) {
      rows.delete(agent.id);
      continue;
    }
    rows.set(agent.id, sessionRow(agent, project, workspace));
  }
  return [...rows.values()];
}
