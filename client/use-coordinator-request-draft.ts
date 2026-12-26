import { useSettings } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";
import { requestDraftScope, requestDraftSetting, type RequestDraft } from "./coordinator-request-draft";
import { createCoordinatorRequestDraftStore, type DraftPayloadEdit } from "./coordinator-request-draft-store";

const store = createCoordinatorRequestDraftStore();

export function useCoordinatorRequestDraftPersistence() {
  const settings = useSettings(requestDraftSetting);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => { void store.persist(settings); });
  return { settings, failed: snapshot.failed };
}

export function useCoordinatorRequestDraft(hostId: string, coordinator: string | null) {
  const { settings, failed } = useCoordinatorRequestDraftPersistence();
  const scope = coordinator ? requestDraftScope(hostId, coordinator) : null;
  const readDraft = () => store.readDraft(scope, settings);

  return {
    text: readDraft()?.text ?? "",
    loading: settings.status === "loading",
    saveFailed: !!scope && (failed || settings.status === "error" || settings.status === "invalid"),
    readDraft,
    setText(text: string, restoreId?: string) {
      return store.setText(scope, text, settings, restoreId ? { kind: "restore", id: restoreId } : undefined);
    },
    startSend(draft: RequestDraft | undefined, delivery: { draftId?: string; placement?: string }) {
      return store.startSend(scope, draft, delivery);
    },
    settleSend: store.settleSend,
    wasConfirmed(id: string | undefined) { return store.wasConfirmed(scope, id); },
    preserveChangedPayload(placement: string | undefined, edit: DraftPayloadEdit | undefined) {
      return store.preserveChangedPayload(scope, settings, placement, edit);
    },
    async retrySave() {
      await settings.reload().catch(() => undefined);
      store.retry();
    },
  };
}
