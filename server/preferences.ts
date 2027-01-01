import { readProviderPolicy, type ProviderPolicy } from "./provider-policy";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { sessionLinkSchema } from "../shared/session-links";
import {clarificationCard, clarificationEntry} from "../shared/clarifications";
import { decisionSchema, decisionFields, decisionRequest } from "../shared/decision-actions";
import { dispatchInputSchema, projectConfigurationsSchema, projectExcludedProvidersSchema, projectRoutingSchema, routePolicySchema, taskKindSchema, workerGradeSchema, workerModeProvider } from "../shared/dispatch";
import { pullMergeActivity, repositoryOverride } from "../shared/prs";
import { replyDetails } from "../shared/reply-history";
import { factSchema } from "../shared/board-facts";
import { assignmentPolicy, hostIdentity } from "../shared/host-assignment";
import { assignmentLocation, assignmentNotice } from "../shared/dispatch-hosts";
import { pullJudgmentSchema } from "../shared/pull-judgments";
import { pullChangeRequestSchema } from "../shared/pull-change-requests";
import { parallelState } from "../shared/busy-delivery";
import { WORK_IMAGE_MIME_TYPES } from "../shared/work-images";
import { conversationIdPattern } from "../shared/coordinator-tools";

// A record the board cannot read is dropped by itself, so one bad entry never loses the others.
function tolerantRecord<T extends z.ZodType>(entry: T, keySchema?: z.ZodString) {
  return z.record(z.string(), z.unknown()).default({}).catch({}).transform(saved => {
    const records: Record<string, z.output<T>> = {};
    for (const [key, value] of Object.entries(saved)) {
      if (keySchema && !keySchema.safeParse(key).success) continue;
      const parsed = entry.safeParse(value);
      if (parsed.success) records[key] = parsed.data;
    }
    return records;
  });
}
export const raisedQuestionSchema = z.object({
  key: z.string().min(1).max(64), epoch: z.string().max(4096), seq: z.number(),
  question: z.string().min(1).max(2000), markdown: z.string().max(2000).optional(), context: z.string().max(2000).optional(),
  choices: decisionSchema.shape.choices, block: decisionSchema.shape.block,
  askedAt: z.string().max(64).optional(), raisedAt: z.iso.datetime(),
  // How many times the session spoke after the question, counted up to `countedSeq`.
  later: z.number().int().nonnegative(), countedSeq: z.number().optional(),
  maybeAnswered: z.literal(true).optional(), moved: z.literal(true).optional(),
  // The ledger card the question moved to.
  movedTo: z.string().max(6000).optional(),
  // A ledger card for the same session and the same question holds it: only the ledger card shows it.
  heldByLedger: z.literal(true).optional(),
  // Why the coordinator should judge whether it was handled, while it has not.
  judge: z.enum(["others-open", "spoke-after", "person-wrote", "session-ended"]).optional(),
  // The coordinator's judgment that it still needs the person.
  verdict: z.object({ kind: z.literal("needed"), evidence: z.string().max(2000).optional(), todo: z.string().max(80).optional(), at: z.iso.datetime(), by: z.string().max(256) }).optional(),
  // The coordinator that was told to judge it, and when the board last tried to tell it (sent or failed).
  notified: z.string().max(256).optional(), notifiedAt: z.iso.datetime().optional(),
  // How many notices the coordinator got about it. Each reminder waits twice as long as the one before.
  notices: z.number().int().min(1).max(1000).optional(),
});
export type RaisedQuestion = z.output<typeof raisedQuestionSchema>;
const raisedSession = z.object({
  projectId: z.string(), serverId: z.string().optional(), title: z.string().max(400), projectTitle: z.string().max(400), workspaceTitle: z.string().max(400),
  // When the session's questions were last in a judgment notice. A session waits 30 minutes before the next one.
  noticedAt: z.iso.datetime().optional(),
  // Read question by question: one that cannot be read is left out, the others stay. Open questions are not cut by count.
  questions: z.array(z.unknown()).transform(saved => saved.flatMap(entry => {
    const parsed = raisedQuestionSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  })),
});
export type RaisedSession = z.output<typeof raisedSession>;
const closedQuestion = z.object({
  sessionId: z.string(), at: z.iso.datetime(), reason: z.enum(["board", "session", "choice", "ledger", "person", "coordinator", "relayed"]),
  // A relayed answer: the message that carried it (its sender is in `by`).
  messageId: z.string().max(512).optional(),
  // A coordinator's judgment: its evidence, who judged, and the question for recent decisions.
  evidence: z.string().max(2000).optional(), by: z.string().max(256).optional(),
  question: z.string().max(340).optional(), projectId: z.string().max(4096).optional(),
  // Where the question was in its timeline, so a later settling line still finds it after the record is gone.
  epoch: z.string().max(4096).optional(), seq: z.number().optional(),
  // The person's done note that closed it. One note closes one question.
  noteRevision: z.number().optional(),
});
export type ClosedReason = z.output<typeof closedQuestion>["reason"];

export const judgment = z.object({
  content: decisionFields.optional(),
  evidenceId: z.string(), kind: z.enum(["question", "review", "idle"]), text: z.string().trim().min(1).max(1200),
});
const savedChangeRequest = pullChangeRequestSchema.extend({ response: z.string().optional() });
const coordinatorConfig = z.object({ provider: z.string(), thinkingOptionId: z.string().optional(), modeId: z.string().optional() });
const coordinatorStart = z.object({
  id: z.string(), previous: z.string().nullable(), config: coordinatorConfig,
  language: z.enum(["ko", "en"]).optional(),
  skipHandoff: z.boolean().optional(),
});
const schema = z.object({
  projects: z.array(z.string()), coordinator: z.string().nullable(),
  requireProviderPolicy: z.literal(true).optional(),
  enforceWorkerRoutes: z.boolean().default(false),
  requireFullWorkerAccess: z.boolean().default(false),
  workerModeOverrides: z.record(workerModeProvider, z.string().min(1).max(256)).default({}),
  pullMergeHistory: z.record(z.string(), pullMergeActivity.extend({
    notificationCoordinator: z.string().nullable().optional(),
  })).default({}),
  projectRepositories: z.record(z.string(), repositoryOverride).default({}),
  autoPinCoordinatorWorkspace: z.boolean().default(true),
  autoReplyToBoardFacts: z.boolean().default(true),
  // Merge cards need a coordinator verdict on the PR head unless the person turns this off.
  judgedMergeCards: z.boolean().default(true),
  pullJudgments: z.record(z.string(), pullJudgmentSchema).default({}),
  // Change requests the person sent from merge cards, the newest one for each PR.
  // A record the board cannot read is dropped by itself, so one bad entry never stops the board.
  pullChangeRequests: z.record(z.string(), z.unknown()).default({}).catch({}).transform(saved => {
    const records: Record<string, z.output<typeof savedChangeRequest>> = {};
    for (const [key, entry] of Object.entries(saved)) {
      const parsed = savedChangeRequest.safeParse(entry);
      if (parsed.success) records[key] = parsed.data;
    }
    return records;
  }),
  lastDigest: z.object({ at: z.iso.datetime(), coordinator: z.string(), turnId: z.string() }).optional(),
  factHistory: z.record(z.string(), factSchema).default({}),
  workRequestIds: z.record(z.string(), z.string().uuid()).default({}),
  factCycleKeys: z.record(z.string(), z.literal(true)).default({}),
  factCycle: z.object({
    id: z.string(), coordinator: z.string(), expires: z.number(), messageId: z.string().optional(),
    candidates: z.record(z.string(), z.string()),
  }).optional(),
  judgments: z.record(z.string(), judgment.extend({ projectId: z.string(), requestedAt:z.string().optional() })),
  sessionLinks: z.record(z.string(), sessionLinkSchema).default({}),
  routing: routePolicySchema.default({}),
  projectRouting: tolerantRecord(projectRoutingSchema.valueType, projectRoutingSchema.keyType),
  projectExcludedProviders: tolerantRecord(projectExcludedProvidersSchema.valueType, projectExcludedProvidersSchema.keyType),
  projectConfigurations: projectConfigurationsSchema.default({}),
  excludedProviders: z.array(z.string().min(1).max(256)).default([]),
  usageRouting: z.boolean().default(true),
  routingRevision: z.number().int().nonnegative().default(0),
  assignmentHosts: z.record(hostIdentity, assignmentPolicy).default({}),
  assignmentRevision: z.number().int().nonnegative().default(0),
  assignmentNotice: assignmentNotice.optional(),
  workerWatchScopes: tolerantRecord(z.number().nonnegative()),
  workerWatches: tolerantRecord(z.object({
    fingerprint: z.string(), coordinator: z.string(),
    turnId: z.string().optional(),
    retry: z.object({ callId: z.string(), since: z.number(), attempted: z.boolean() }).optional(),
    terminalAttempted: z.literal(true).optional(),
  })),
  dispatchReceipts: z.record(z.string().uuid(), z.object({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    projectId: z.string(),
    sourceProjectId: z.string(),
    workspaceId: z.string(),
    location: assignmentLocation,
    remote: z.boolean(),
    delivered: z.boolean().optional(),
    createdAt: z.iso.datetime().optional(),
    requestKey: dispatchInputSchema.shape.requestKey.optional(),
    routeSource: z.enum(["board", "coordinator"]).optional(),
    taskKind: taskKindSchema.optional(), grade: workerGradeSchema.optional(),
  })).default({}),
  dispatchTombstones: z.record(z.string().uuid(), z.object({
    serverId: hostIdentity,
    // For earlier receipts, the session ID already derives from the request key.
    requestKey: dispatchInputSchema.shape.requestKey.optional(),
    retiredAt: z.iso.datetime(),
  })).default({}),
  placementRecoveries: z.record(z.string().uuid(), z.object({
    coordinatorId: hostIdentity,
    projectId: dispatchInputSchema.shape.projectId,
    serverId: hostIdentity,
    sourceProjectId: dispatchInputSchema.shape.projectId,
    workspaceId: dispatchInputSchema.shape.workspaceId,
    requestKey: dispatchInputSchema.shape.requestKey,
    recordedAt: z.iso.datetime(),
    state: z.enum(["waiting", "claimed"]),
  })).default({}).catch({}),
  answers: z.record(z.string(), z.object({ version: z.string(), noteRevision: z.number().optional() })).default({}),
  clarifications:z.record(z.string(),clarificationEntry.extend({
    card:clarificationCard,fingerprint:z.string(),bodyHash:z.string(),sourceSessionId:z.string().nullable(),
    savedDecision:decisionSchema.optional(),noteRevision:z.number().optional(),sourceEvidenceId:z.string().optional(), sourceRequestedAt:z.string().optional(),
  })).default({}),
  queuedDecisions: z.record(z.string(), z.object({
    input:decisionRequest.omit({images:true}), at:z.string().datetime(), title:z.string(), fingerprint:z.string(),
    serverId:z.string().nullable(), stopped:z.boolean(), parallel:parallelState.optional(),
    photos:z.array(z.object({mimeType:z.enum(WORK_IMAGE_MIME_TYPES),digest:z.string()})),
    // The conversation question the reply answers, so it folds away if that question closes another way.
    question:z.string().max(64).optional(),
  })).default({}),
  // Queued replies not sent because their question was handled meanwhile.
  skippedReplies: tolerantRecord(z.object({
    title: z.string().max(2000), projectId: z.string(), sessionId: z.string(), recipientId: z.string(), answer: z.string().max(24000),
    queuedAt: z.string(), at: z.iso.datetime(), reason: z.string().max(32), imageCount: z.number().int().positive().optional(),
  })),
  decisionReceipts: z.record(z.string(), z.object({
    activity: replyDetails.optional(), response: z.string().optional(),
    messageHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
    fingerprint: z.string(), sessionId: z.string(), version: z.string(), status: z.enum(["pending", "sent"]),
    evidenceId: z.string().optional(),
    noteRevision: z.number().optional(), beforeAnswer: z.string().optional(), messageId: z.string().optional(),
    // The conversation question this reply answers, so its arrival closes that question and no other.
    question: z.string().max(64).optional(),
  })).default({}),
  pendingCoordinator: coordinatorStart.extend({ workspaceId: z.string().optional() }).optional(),
  createdCoordinator: coordinatorStart.extend({ workspaceId: z.string() }).optional(),
  // For each coordinator, the tool contract its current conversation holds: the fingerprint and contract number
  // from its first board tool call, and the guide revision it read and was told to read.
  // A stamp the board cannot read is dropped rather than stopping the board.
  toolStamps: z.record(z.string(), z.object({
    session: z.string().regex(conversationIdPattern), fingerprint: z.string().max(128), at: z.iso.datetime(),
    contract: z.number().int().positive().max(1_000_000).optional(), early: z.boolean().optional(),
    guide: z.string().max(64).optional(), noted: z.string().max(64).optional(),
  })).catch({}),
  // When this board began serving the tool contract with this fingerprint. A compaction counts as
  // evidence that a conversation loaded these definitions only when it came after.
  toolsServed: z.object({ fingerprint: z.string().max(128), at: z.iso.datetime() }).optional().catch(undefined),
  // Questions the board raised from a session's conversation, kept until something shows they were handled.
  raisedQuestions: tolerantRecord(raisedSession),
  // The last judgment notice the board sent to the coordinator. Notices go at least 5 minutes apart.
  judgmentNotice: z.object({ coordinator: z.string().max(256), at: z.iso.datetime() }).optional().catch(undefined),
  // Questions closed with evidence, by question key. A closed question never opens again.
  closedQuestions: tolerantRecord(closedQuestion),
});
export type Preferences = z.infer<typeof schema> & { readonly providerPolicy?: ProviderPolicy; readonly operatingRoot?: string };


export type DispatchReceipt = Preferences["dispatchReceipts"][string];
export type PlacementRecovery = Preferences["placementRecoveries"][string];

export const maxDispatchReceipts = 256;
export const maxDispatchTombstones = 1024;
const dispatchRetentionMs = 30 * 24 * 60 * 60 * 1000;

export function isCurrentPlacementRecovery(scope: Preferences, id: string, denied: PlacementRecovery, now = Date.now()) {
  const host = scope.assignmentHosts[denied.serverId];
  const receipt = scope.dispatchReceipts[id];
  return scope.coordinator === denied.coordinatorId && scope.projects.includes(denied.projectId) &&
    host?.enabled && host.pairs[denied.projectId] === denied.sourceProjectId &&
    Date.parse(denied.recordedAt) > now - dispatchRetentionMs && !scope.dispatchTombstones[id] &&
    (!receipt || (!receipt.delivered && receipt.remote && receipt.location.serverId === denied.serverId &&
      receipt.projectId === denied.projectId && receipt.sourceProjectId === denied.sourceProjectId && receipt.workspaceId === denied.workspaceId));
}

export function prunePlacementRecoveries(scope: Preferences, now = Date.now()) {
  let changed = false;
  for (const [id, denied] of Object.entries(scope.placementRecoveries)) {
    if (isCurrentPlacementRecovery(scope, id, denied, now)) continue;
    delete scope.placementRecoveries[id];
    changed = true;
  }
  return changed;
}

export function retireDispatchReceipt(scope: Preferences, id: string, now = Date.now()) {
  const { location, requestKey } = scope.dispatchReceipts[id];
  scope.dispatchTombstones[id] = { serverId: location.serverId, requestKey, retiredAt: new Date(now).toISOString() };
  delete scope.dispatchReceipts[id];
  delete scope.workerWatches[id];
}

export function pruneDispatchTombstones(scope: Preferences, now = Date.now()) {
  const retained: [string, Preferences["dispatchTombstones"][string]][] = [];
  let changed = false;
  for (const [id, record] of Object.entries(scope.dispatchTombstones)) {
    if (Date.parse(record.retiredAt) <= now - dispatchRetentionMs) {
      delete scope.dispatchTombstones[id];
      changed = true;
    } else retained.push([id, record]);
  }
  if (retained.length > maxDispatchTombstones) {
    retained.sort(([, a], [, b]) => a.retiredAt.localeCompare(b.retiredAt));
    for (const [id] of retained.slice(0, retained.length - maxDispatchTombstones)) delete scope.dispatchTombstones[id];
    changed = true;
  }
  return changed;
}

export function pruneDispatchReceipts(scope: Preferences, now = Date.now()) {
  const projects = new Set(scope.projects);
  let changed = false;
  for (const [id, receipt] of Object.entries(scope.dispatchReceipts)) {
    if (!projects.has(receipt.projectId) || (receipt.createdAt && Date.parse(receipt.createdAt) <= now - dispatchRetentionMs)) {
      retireDispatchReceipt(scope, id, now);
      changed = true;
      continue;
    }
    if (!receipt.createdAt) {
      receipt.createdAt = new Date(now).toISOString();
      changed = true;
    }
  }
  return pruneDispatchTombstones(scope, now) || changed;
}

export function isManagedCoordinator(scope: Preferences, id: string | null) {
  return id !== null && scope.createdCoordinator?.id === id;
}

export function setCoordinator(scope: Preferences, id: string | null) {
  if (scope.coordinator !== id) {
    delete scope.factCycle;
    scope.placementRecoveries = {};
  }
  scope.coordinator = id;
  // A person's new selection supersedes any creation still in progress.
  delete scope.pendingCoordinator;
  // Judgments belong to the observed project/session and evidence, not the writer.
}

export class PreferenceStore {
  private readonly coordinatorListeners = new Set<(scope: Preferences) => void>();

  private policyRequired = false;
  constructor(private readonly path: string, readonly operatingRoot = join(dirname(path), "..", "..", "plugin-workspaces")) {}
  onCoordinatorChange(listener: (scope: Preferences) => void) {
    this.coordinatorListeners.add(listener);
    return () => { this.coordinatorListeners.delete(listener); };
  }
  get directory() { return dirname(this.path); }
  read(): Preferences {
    let value: Preferences;
    try { value = schema.parse(JSON.parse(readFileSync(this.path, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      value = schema.parse({ projects: [], coordinator: null, judgments: {} });
    }
    this.policyRequired ||= value.requireProviderPolicy === true;
    const policy = readProviderPolicy(this.directory, this.policyRequired);
    if (policy) {
      // Latch the requirement in memory and on the next normal preferences write.
      this.policyRequired = true;
      value.requireProviderPolicy = true;
      Object.defineProperty(value, "providerPolicy", { value: policy });
      Object.defineProperty(value, "operatingRoot", { value: this.operatingRoot });
    }
    return value;
  }
  readDispatchScope() {
    const scope = this.read();
    const pruned = pruneDispatchReceipts(scope);
    if (prunePlacementRecoveries(scope) || pruned) this.change(current => {
      pruneDispatchReceipts(current);
      prunePlacementRecoveries(current);
    });
    return scope;
  }
  change(edit: (value: Preferences) => void) {
    const value = this.read();
    const previous = value.coordinator;
    edit(value);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = this.path + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      renameSync(temp, this.path);
    } finally { rmSync(temp, { force: true }); }
    if (value.coordinator !== previous) for (const listener of this.coordinatorListeners) listener(value);
  }
}
