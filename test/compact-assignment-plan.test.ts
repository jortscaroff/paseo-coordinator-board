import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compactAssignmentSessions } from "../server/assignment-plan";
import { sessionRow } from "../server/discovery";
import { PreferenceStore } from "../server/preferences";
import { TrackedDecisionStore } from "../server/tracked-decisions";
import { NoteStore } from "../server/notes";
import { BoardWaitStore } from "../server/board-wait-store";
import { randomUUID } from "node:crypto";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const projectId = "project";
function closed(id: string, changes = {}) {
  return sessionRow({ id, status: "closed", title: id, pendingPermissions: [], ...changes } as never,
    { projectKey: projectId } as never);
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "assignment-view-"));
  roots.push(dir);
  const scope = new PreferenceStore(join(dir, "scope.json")).read();
  scope.projects = [projectId];
  const path = join(dir,"tracked-decisions.json");
  const tracked = new TrackedDecisionStore(path);
  const view = (rows: ReturnType<typeof closed>[]) => compactAssignmentSessions(rows, scope, dir, tracked);
  return {scope, dir, path, view};
}

test("a prior idle assessment cannot hide a later finish, active turn or error", () => {
  const {scope, view} = fixture();
  scope.judgments.latest = {projectId, kind:"idle", text:"Earlier turn", evidenceId:"earlier"};
  const rows = [
    closed("quiet"), closed("latest", {attentionReason:"finished"}),
    closed("working", {activeTurn:{}}), closed("failure", {lastError:"earlier error", attentionReason:"finished"}),
    closed("attention", {requiresAttention:true}), closed("busy", {backgroundWork:{count:2}, attentionReason:"finished"}),
    closed("prompt", {attentionReason:"permission"}), closed("waiting", {waitingOn:"other"}),
    {...closed("unknown")}, closed("error", {status:"error"}), closed("future", {status:"future-status"}),
  ];
  expect(view(rows)).toEqual({
    sessions: rows.slice(2), omittedClosed: 1, closedForReview: [{id:"latest", title:"latest", projectId}],
  });
});

test("the compact view keeps owner, decision, wait and delivery records without exposing their contents", () => {
  const {scope,dir,path,view} = fixture();
  scope.judgments.ask = {projectId, kind:"question", text:"Question", evidenceId:"evidence"};
  scope.raisedQuestions.raised = {questions:[{}]} as never;
  scope.queuedDecisions.message = { input:{sessionId:"source",recipientId:"destination"} } as never;
  scope.decisionReceipts.pending = {sessionId:"sending",status:"pending"} as never;
  scope.clarifications.request = {recipientId:"clarify",sourceSessionId:"original",status:"pending"} as never;
  scope.pullJudgments.pr = {ownerSessionId:"owner"} as never;
  scope.pullChangeRequests.pr = {recipientId:"recipient"} as never;
  scope.sessionLinks.linked = {targetProjectId:projectId} as never;
  scope.workerWatches.watched = {coordinator:"coordinator"} as never;
  scope.dispatchReceipts.incomplete = {delivered:false} as never;
  const notes = new NoteStore(join(dir, "notes.json"));
  notes.update({sessionId:"note",kind:"question",text:"Private content",expectedRevision:0});
  const store = new BoardWaitStore(dir);
  store.save({
    id:randomUUID(), requestKey:"wait-request", owner:"coordinator", projectId,
    status:"watching", deadline:new Date(Date.now()+60000).toISOString(), startedAt:new Date().toISOString(),
    target:{kind:"worker",workerId:"waiting"},baseline:{kind:"worker",workspaceId:"room",intent:"work",turnId:null},
  });
  writeFileSync(path,JSON.stringify([{source:"review",projectId,id:"card",title:"Private content",sessionId:"record",
    sessionMatch:{projectId,sessionId:"match",question:"Private content"}}]));
  const ids = ["ask","raised","source","destination","sending","clarify","original","owner","recipient","linked",
    "watched","incomplete","note","waiting","record","match"];
  const rows = ids.map(id=>closed(id));
  const result=view([...rows,closed("quiet")]);
  expect(result).toEqual({sessions:rows, omittedClosed:1,closedForReview:[]});
  expect(JSON.stringify(result)).not.toContain("Private content");
});

test("unreadable optional records keep every session visible", () => {
  for (const name of ["notes.json","waits.json","tracked-decisions.json","tracked-decisions.resolved.json"]) {
    const {dir,view} = fixture();
    const rows=[closed("quiet"),closed("unread",{attentionReason:"finished"})];
    writeFileSync(join(dir,name),"invalid");
    expect(view(rows)).toEqual({sessions:rows,omittedClosed:0,closedForReview:[]});
  }
});
