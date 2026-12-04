import { useSettings } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";
import { requestDraftAfterEdit, requestDraftScope, requestDraftSetting } from "./coordinator-request-draft";
import { createCoordinatorRequestDraftStore } from "./coordinator-request-draft-store";

const store = createCoordinatorRequestDraftStore();

export function useCoordinatorRequestDraftPersistence() {
  const settings = useSettings(requestDraftSetting);
  const { edits, failed, cachedDrafts } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => { void store.persist(settings); });
  return { settings, edits, failed, cachedDrafts };
}

export function useCoordinatorRequestDraft(hostId: string, coordinator: string | null) {
  const { settings, edits, failed, cachedDrafts } = useCoordinatorRequestDraftPersistence();
  const scope = coordinator ? requestDraftScope(hostId, coordinator) : null;
  const stored = scope ? (settings.status === "ready" ? settings.values.drafts : cachedDrafts)[scope] : undefined;
  const draft = scope ? requestDraftAfterEdit(stored, edits.get(scope), Date.now()) : undefined;

  return {
    text: draft?.text ?? "",
    draftId: draft?.id,
    loading: settings.status === "loading",
    saveFailed: !!scope && (failed || settings.status === "error" || settings.status === "invalid"),
    setText(text: string) { store.setText(scope, text, settings); },
    clearSent() { store.clearSent(scope, draft); },
    async retrySave() {
      await settings.reload().catch(() => undefined);
      store.retry();
    },
  };
}
