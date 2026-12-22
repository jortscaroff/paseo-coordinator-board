import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { validConversationId } from "../shared/coordinator-tools";
import type { SessionRow } from "../shared/contract";
import { BoardWaitStore, pending } from "./board-wait-store";
import { closedPlanState } from "./discovery";
import { NoteStore } from "./notes";
import type { Preferences } from "./preferences";
import { pendingDecisionSessions } from "./session-decisions";
import type { TrackedDecisionStore } from "./tracked-decisions";

type ReviewReference = { id: string; title: string; projectId?: string };

// The caller applies project and membership checks before counting anything.
export function compactAssignmentSessions(
  rows: SessionRow[], scope: Preferences, directory: string,
  tracked?: Pick<TrackedDecisionStore, "pendingSessionIds">, selectedProject?: string,
) {
  const complete = { sessions: rows, omittedClosed: 0, closedForReview: [] as ReviewReference[] };
  const candidates = new Set(rows.filter(closedPlanState).map(row => row.id));
  if (!candidates.size) return complete;
  try {
    const keep = pendingDecisionSessions(scope);
    if (tracked) {
      const owners = tracked.pendingSessionIds(new Set(selectedProject ? [selectedProject] : scope.projects));
      if (!owners) return complete;
      for (const id of owners) keep.add(id);
    }
    for (const {input} of Object.values(scope.queuedDecisions)) {
      keep.add(input.sessionId);
      keep.add(input.recipientId);
    }
    for (const {ownerSessionId} of Object.values(scope.pullJudgments)) if (ownerSessionId) keep.add(ownerSessionId);
    for (const {recipientId} of Object.values(scope.pullChangeRequests)) keep.add(recipientId);
    for (const wait of new BoardWaitStore(directory).all()) {
      if ((pending(wait) || wait.status === "unconfirmed") && "workerId" in wait.target) keep.add(wait.target.workerId);
    }
    const notes = new NoteStore(join(directory, "notes.json")).visible(candidates);
    const sessions: SessionRow[] = [];
    const closedForReview: ReviewReference[] = [];
    let omittedClosed = 0;
    for (const row of rows) {
      const {id, title, projectId} = row;
      const state = closedPlanState(row);
      const receipt = scope.dispatchReceipts[id];
      const judgment = scope.judgments[id];
      const note = notes[id];
      if (!state || keep.has(id) || id === scope.coordinator || row.serverId || row.sourceProjectId || scope.sessionLinks[id] ||
          row.nativePending || row.stoppedOnError || row.decision || row.keptQuestion || row.needsCoordinator ||
          scope.workerWatches[id] || scope.raisedQuestions[id]?.questions.length || scope.factCycle?.candidates[id] ||
          (receipt && !receipt.delivered) || (judgment && (judgment.kind !== "idle" || judgment.projectId !== projectId)) ||
          (note && (note.kind === "review" || note.kind === "question" || (note.kind === "done" && note.origin === "agent")))) {
        sessions.push(row);
      } else if (state === "finished") {
        // An old idle judgment may refer to a different turn. Keep the latest result discoverable.
        closedForReview.push(selectedProject ? { id, title } : { id, title, projectId });
      } else {
        omittedClosed++;
      }
    }
    return { sessions, omittedClosed, closedForReview };
  } catch {
    // An unreadable ledger cannot establish that an owner is safe to omit.
    return complete;
  }
}

type Plan = Readonly<Record<string, unknown>>;
type PlanTrace = { session: string; epoch: string; start: number; end: number; compactedAt: number };
type Part = { copy: [number, number] } | { rows: unknown[] };
type Change = { set: unknown } | { parts: Part[] };

export async function assignmentPlanTrace(paseo: PluginHandlerContext["paseo"], coordinator: string): Promise<PlanTrace | null> {
  try {
    const page = await paseo.agents.ref(coordinator).timeline.refetch({ direction: "tail", projection: "projected", limit: 64 });
    const native = page.agent?.persistence?.sessionId;
    if (page.agent?.id !== coordinator || !validConversationId(native) || !page.epoch || page.error || page.reset || page.staleCursor || page.gap || page.hasNewer ||
        page.startCursor?.epoch !== page.epoch || page.endCursor?.epoch !== page.epoch) return null;
    // The projected timeline keeps both the loading and completed rows for the same compaction.
    const lastCompaction = page.entries.findLast(entry => entry.item.type === "compaction");
    if (lastCompaction?.item.type === "compaction" && lastCompaction.item.status !== "completed") return null;
    const compactedAt = lastCompaction?.seqEnd ?? -1;
    return { session: native, epoch: page.epoch, start: page.startCursor.seq, end: page.endCursor.seq, compactedAt };
  } catch {
    return null;
  }
}

// Reuse equal rows by their complete serialized value; IDs alone can survive edits, moves and duplicates.
function arrayChange(previous: readonly unknown[], current: readonly unknown[]): Change {
  const keys = previous.map(row => JSON.stringify(row));
  const indices = new Map<string, number>();
  keys.forEach((key, index) => indices.set(key, index));
  const parts: Part[] = [];
  for (const row of current) {
    const key = JSON.stringify(row);
    const last = parts.at(-1);
    if (last && "copy" in last && keys[last.copy[0] + last.copy[1]] === key) {
      last.copy[1]++;
      continue;
    }
    const index = indices.get(key);
    if (index !== undefined) parts.push({ copy: [index, 1] });
    else if (last && "rows" in last) last.rows.push(row);
    else parts.push({ rows: [row] });
  }
  const compact = { parts };
  const full = { set: current };
  return Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(full)) ? compact : full;
}

function changesBetween(previous: Plan, current: Plan): Record<string, Change> | null {
  // A full result also restores the insertion order of optional top-level fields.
  if (JSON.stringify(Object.keys(previous)) !== JSON.stringify(Object.keys(current))) return null;
  const changes: Record<string, Change> = {};
  for (const [field, next] of Object.entries(current)) {
    const last = previous[field];
    if (JSON.stringify(last) !== JSON.stringify(next)) {
      changes[field] = Array.isArray(last) && Array.isArray(next) ? arrayChange(last, next) : { set: next };
    }
  }
  return changes;
}

const maxBases = 12;
const maxBaseBytes = 512 * 1024;
type Base = { scope: string; order: number; trace: PlanTrace; revision: string; plan: Plan };
type View = { selector: string; scope: string; order: number; trace: PlanTrace | null; baseRevision?: string; plan: Plan };

export class AssignmentPlanViews {
  private bases = new Map<string, Base>();
  private sequence = 0;

  nextOrder() { return ++this.sequence; }

  render({ selector, scope, order, trace, baseRevision, plan }: View): string {
    const previous = this.bases.get(selector);
    const planJson = JSON.stringify(plan);
    const revision = randomUUID();
    const full = JSON.stringify({ kind: "full", revision, plan });
    if (previous && previous.order > order) return full;
    this.bases.delete(selector);
    if (!trace || Buffer.byteLength(planJson) > maxBaseBytes) return full;
    const valid = previous && previous.revision === baseRevision && previous.scope === scope &&
      previous.trace.session === trace.session && previous.trace.epoch === trace.epoch &&
      trace.start <= previous.trace.end + 1 && trace.end >= previous.trace.end && trace.compactedAt <= previous.trace.end;
    let result = full;
    if (valid) {
      const changes = changesBetween(previous.plan, plan);
      if (changes) {
        const delta = JSON.stringify({ kind: "delta", baseRevision, revision, changes });
        if (Buffer.byteLength(delta) < Buffer.byteLength(planJson)) result = delta;
      }
    }
    const oldest = this.bases.keys().next();
    if (this.bases.size >= maxBases && !oldest.done) this.bases.delete(oldest.value);
    this.bases.set(selector, { scope, order, trace, revision, plan: structuredClone(plan) });
    return result;
  }
}
