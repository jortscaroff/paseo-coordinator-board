import type { SettingsState } from "@getpaseo/plugin/client";
import { applyRequestDraftEdits, newWorkRequestKey, requestDraftAfterEdit, requestDraftSetting, type RequestDraft, type RequestDraftEdit, type RequestDrafts } from "./coordinator-request-draft";

export type RequestDraftSettings = SettingsState<typeof requestDraftSetting.schema>;
type Edits = ReadonlyMap<string, RequestDraftEdit>;

// Keep queued edits when the board closes; the sidebar also drains the store.
export function createCoordinatorRequestDraftStore() {
  let snapshot: { edits: Edits; failed: boolean; cachedDrafts: RequestDrafts } = { edits: new Map(), failed: false, cachedDrafts: {} };
  let writing: Edits | undefined;
  const written = new Map<string, RequestDraft>();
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
  function setText(scope: string | null, text: string, settings: RequestDraftSettings) {
    if (!scope || settings.status === "loading") return;
    const pending = snapshot.edits.get(scope);
    const stored = settings.status === "ready" ? settings.values.drafts[scope] : snapshot.cachedDrafts[scope];
    const current = requestDraftAfterEdit(stored, pending, Date.now());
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
    const draft = {
      text, editedAt: Date.now(),
      id: current?.text.trim() === text.trim() ? current.id : newWorkRequestKey(),
    };
    enqueue(scope, { kind: "replace", draft, replaces: [...replaces] });
  }
  function clearSent(scope: string | null, draft: RequestDraft | undefined) {
    if (!scope || !draft) return;
    const pending = snapshot.edits.get(scope);
    if (pending?.kind === "replace" && pending.draft.id !== draft.id) return;
    const queued = pending?.kind === "remove" ? pending.ids : pending?.replaces ?? [];
    const ids = [...new Set([...queued, draft.id])];
    if (pending?.kind === "remove" && ids.length === queued.length) return;
    // Receipts clear owned IDs, never drafts ordered by wall-clock time.
    enqueue(scope, { kind: "remove", ids });
  }
  function retry() {
    failedWrite = undefined;
    publish(snapshot.edits);
  }

  return { getSnapshot, subscribe, persist, setText, clearSent, retry };
}
