import type { SettingsState } from "@getpaseo/plugin/client";
import { applyRequestDraftEdits, newWorkRequestKey, requestDraftAfterEdit, requestDraftRetentionMs, requestDraftSetting, type RequestDraft, type RequestDraftEdit, type RequestDrafts } from "./coordinator-request-draft";

export type RequestDraftSettings = SettingsState<typeof requestDraftSetting.schema>;
type DraftIdentityEdit = { kind: "restore" | "matchPending"; id: string } | { kind: "renew" };
type Edits = ReadonlyMap<string, RequestDraftEdit>;
type DraftSend = { scope: string; draft: RequestDraft; deliveryDraftId?: string; placement?: string; accepted: boolean };
export type DraftPayloadEdit = { send: DraftSend; draftId: string };
const receiptKey = (scope: string, id: string) => JSON.stringify([scope, id]);

// Keep queued edits when the board closes; the sidebar also drains the store.
export function createCoordinatorRequestDraftStore() {
  let snapshot: { edits: Edits; failed: boolean; cachedDrafts: RequestDrafts } = { edits: new Map(), failed: false, cachedDrafts: {} };
  let writing: Edits | undefined;
  const written = new Map<string, RequestDraft>();
  const sending = new Set<DraftSend>();
  const confirmed = new Map<string, number>();
  let readyRevision: string | undefined;
  let observations = 0;
  let failedWrite: { revision: string; edits: Edits; attempts: number } | undefined;
  const listeners = new Set<() => void>();
  const getSnapshot = () => snapshot;

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  function publish(edits: Edits, failed = false, cachedDrafts = snapshot.cachedDrafts) {
    snapshot = { edits, failed, cachedDrafts };
    for (const listener of listeners) listener();
  }
  function acknowledge(batch: Edits, cachedDrafts: RequestDrafts) {
    const remaining = new Map(snapshot.edits);
    for (const [scope, edit] of batch) if (remaining.get(scope) === edit) remaining.delete(scope);
    publish(remaining, false, cachedDrafts);
  }

  async function persist(settings: RequestDraftSettings) {
    if (settings.status !== "ready") return;
    if (readyRevision !== settings.revision) {
      readyRevision = settings.revision;
      observations++;
      publish(snapshot.edits, snapshot.failed, settings.values.drafts);
    }
    if (writing) return;
    const batch = snapshot.edits;
    const attempts = failedWrite?.edits === batch && failedWrite.revision === settings.revision ? failedWrite.attempts : 0;
    if (attempts >= 2) return;
    const drafts = applyRequestDraftEdits(settings.values.drafts, batch, Date.now());
    // Even an apparently empty draft needs a revision check before deletion.
    if (!batch.size && drafts === settings.values.drafts) return;
    writing = batch;
    const observed = observations;
    const saved = await settings.save({ drafts }, settings.revision);
    if (saved) {
      // A render can still hold the old revision after a save.
      // Track only local replacements, not drafts carried through from other scopes.
      for (const [scope, draft] of written) if (drafts[scope]?.id !== draft.id) written.delete(scope);
      for (const [scope, edit] of batch) if (edit.kind === "replace" && drafts[scope]) written.set(scope, drafts[scope]);
      failedWrite = undefined;
      writing = undefined;
      acknowledge(batch, observations === observed ? drafts : snapshot.cachedDrafts);
    } else {
      failedWrite = { revision: settings.revision, edits: batch, attempts: attempts + 1 };
      await settings.reload().catch(() => undefined);
      writing = undefined;
      publish(snapshot.edits, true);
    }
  }

  function enqueue(scope: string, edit: RequestDraftEdit) {
    // Persist from current settings effects, not a send callback's captured revision.
    publish(new Map(snapshot.edits).set(scope, edit));
  }
  function readDraft(scope: string | null, settings: RequestDraftSettings) {
    if (!scope) return undefined;
    const drafts = settings.status === "ready" && settings.revision !== readyRevision ? settings.values.drafts : snapshot.cachedDrafts;
    return requestDraftAfterEdit(drafts[scope], snapshot.edits.get(scope), Date.now());
  }
  function inFlightSend(scope: string, id: string) {
    for (const send of sending) if (send.scope === scope && (send.draft.id === id || send.deliveryDraftId === id)) return true;
    return false;
  }
  function wasConfirmed(scope: string | null, id: string | undefined, now = Date.now()) {
    if (!scope || !id) return false;
    const at = confirmed.get(receiptKey(scope, id));
    return at !== undefined && now - at < requestDraftRetentionMs;
  }
  function setText(scope: string | null, text: string, settings: RequestDraftSettings, identity?: DraftIdentityEdit) {
    if (!scope || settings.status === "loading") return;
    const pending = snapshot.edits.get(scope);
    const current = readDraft(scope, settings);
    const replaces = new Set(pending?.kind === "remove" ? pending.ids : pending?.replaces);
    const inFlight = writing?.get(scope);
    // Keep the original baseline across whitespace edits and conflict reloads.
    const baseline = pending?.kind === "replace" ? undefined : current;
    for (const previous of [baseline, written.get(scope), inFlight?.kind === "replace" ? inFlight.draft : undefined]) {
      if (previous) replaces.add(previous.id);
    }
    if (!text) {
      // An erase only removes drafts this editor has seen or queued for saving.
      enqueue(scope, { kind: "remove", ids: [...replaces] });
      return;
    }
    const now = Date.now();
    let id = identity?.kind !== "renew" && current?.text.trim() === text.trim() ? current.id : undefined;
    // Undo can restore an unconfirmed attempt's identity if no other send still owns it.
    if (identity?.kind === "restore" && !inFlightSend(scope, identity.id) && !wasConfirmed(scope, identity.id, now)) id = identity.id;
    if (identity?.kind === "matchPending") id = identity.id;
    const draft = { text, editedAt: now, id: id ?? newWorkRequestKey() };
    enqueue(scope, { kind: "replace", draft, replaces: [...replaces] });
    return draft;
  }
  function clearSent(scope: string | null, draft: RequestDraft | undefined, deliveryDraftId?: string) {
    if (!scope || !draft) return;
    const now = Date.now();
    for (const [key, at] of confirmed) if (now - at >= requestDraftRetentionMs) confirmed.delete(key);
    confirmed.set(receiptKey(scope, draft.id), now);
    if (deliveryDraftId && deliveryDraftId !== draft.id) confirmed.set(receiptKey(scope, deliveryDraftId), now);
    const pending = snapshot.edits.get(scope);
    if (pending?.kind === "replace" && pending.draft.id !== draft.id) return;
    const queued = pending?.kind === "remove" ? pending.ids : pending?.replaces ?? [];
    const ids = [...new Set([...queued, draft.id])];
    if (pending?.kind === "remove" && ids.length === queued.length) return;
    // Receipts clear owned IDs, never drafts ordered by wall-clock time.
    enqueue(scope, { kind: "remove", ids });
  }
  function startSend(scope: string | null, draft: RequestDraft | undefined, delivery?: { draftId?: string; placement?: string }) {
    if (!scope || !draft) return undefined;
    const send: DraftSend = { scope, draft, deliveryDraftId: delivery?.draftId, placement: delivery?.placement, accepted: false };
    sending.add(send);
    return send;
  }
  function settleSend(send: DraftSend | undefined, accepted: boolean) {
    if (!send || !sending.delete(send) || !accepted) return;
    send.accepted = true;
    clearSent(send.scope, send.draft, send.deliveryDraftId);
  }
  function preserveChangedPayload(scope: string | null, settings: RequestDraftSettings, placement?: string, edit?: DraftPayloadEdit): DraftPayloadEdit | "confirmed" | undefined {
    const draft = readDraft(scope, settings);
    if (!scope || !draft) return undefined;
    if (edit?.draftId === draft.id && edit.send.scope === scope) {
      if (placement === undefined || placement !== edit.send.placement) return edit;
      // Reselecting the original text-only placement completes the same attempt.
      if (edit.send.accepted) {
        clearSent(scope, draft);
        return "confirmed";
      }
      setText(scope, draft.text, settings, { kind: "matchPending", id: edit.send.deliveryDraftId ?? edit.send.draft.id });
      return undefined;
    }
    for (const send of sending) {
      if (send.scope !== scope || send.draft.id !== draft.id) continue;
      if (placement !== undefined && placement === send.placement) return undefined;
      const copy = setText(scope, draft.text, settings, { kind: "renew" });
      return copy ? { send, draftId: copy.id } : undefined;
    }
    return undefined;
  }
  function retry() {
    failedWrite = undefined;
    publish(snapshot.edits);
  }

  return { getSnapshot, subscribe, persist, readDraft, setText, clearSent, startSend, settleSend, wasConfirmed, preserveChangedPayload, retry };
}
