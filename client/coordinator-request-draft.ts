import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { messageKey } from "../shared/chat-question";

export const requestDraftRetentionMs = 7 * 24 * 60 * 60 * 1000;
const draftSchema = z.object({
  text: z.string().min(1).max(24000), editedAt: z.number().int().nonnegative(), id: z.string().min(12).max(64),
});
const draftsSchema = z.record(z.string(), draftSchema);
export const requestDraftSetting = defineSettings({
  id: "coordinator-request-drafts", scope: "device", version: 1,
  schema: z.object({ drafts: draftsSchema.default({}) }),
});
export type RequestDraft = z.infer<typeof draftSchema>;
export type RequestDrafts = z.infer<typeof draftsSchema>;
export type RequestDraftEdit =
  | { kind: "replace"; draft: RequestDraft; replaces?: readonly string[] }
  | { kind: "remove"; ids: readonly string[] };

export const requestDraftScope = (hostId: string, coordinatorId: string) => JSON.stringify([hostId, coordinatorId]);
export const newWorkRequestKey = () => "board-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
export function textDraftRequestKey(draftId: string, placement: string) {
  return `${draftId}-${messageKey(placement)}`;
}

export function requestDraftAfterEdit(stored: RequestDraft | undefined, edit: RequestDraftEdit | undefined, now: number) {
  const draft = edit?.kind === "replace" ? edit.draft : stored;
  if (!draft || now - draft.editedAt >= requestDraftRetentionMs) return undefined;
  if (edit?.kind === "remove" && edit.ids.includes(draft.id)) return undefined;
  return draft;
}

export function applyRequestDraftEdits(stored: RequestDrafts, edits: ReadonlyMap<string, RequestDraftEdit>, now: number): RequestDrafts {
  const keys = new Set([...Object.keys(stored), ...edits.keys()]);
  const entries: [string, RequestDraft][] = [];
  let changed = false;
  for (const key of keys) {
    const draft = requestDraftAfterEdit(stored[key], edits.get(key), now);
    if (draft) entries.push([key, draft]);
    changed ||= draft !== stored[key];
  }
  return changed ? Object.fromEntries(entries) : stored;
}
