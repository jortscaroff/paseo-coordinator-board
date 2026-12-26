import type { TaskPlatform } from "../shared/host-assignment";
import { workPlacementText } from "../shared/operations";
import { newWorkRequestKey, textDraftRequestKey, type RequestDraft } from "./coordinator-request-draft";

export type CoordinatorRequestDelivery = { payload: string; key: string; draftId?: string };
export type CoordinatorRequestOwner = { hostId: string; coordinator: string | null | undefined };
export type TextDraftRetry = { draftId: string; text: string; latestDraftId: string };
export type CoordinatorRequestInput = {
  coordinator: string; text: string; imageIds: readonly number[];
  platform?: TaskPlatform; host?: string; draftId?: string;
};

export function updateCoordinatorRequestOwner(previous: CoordinatorRequestOwner, hostId: string, coordinator: CoordinatorRequestOwner["coordinator"]): CoordinatorRequestOwner {
  // An unknown coordinator on the same host keeps the last owner during loading.
  if (previous.hostId === hostId && (coordinator === undefined || previous.coordinator === coordinator)) return previous;
  return { hostId, coordinator };
}

export function editCoordinatorRequestText(
  retry: TextDraftRetry | undefined,
  currentId: string | undefined,
  text: string,
  save: (text: string, restoreId?: string) => RequestDraft | undefined,
): TextDraftRetry | undefined {
  const active = retry?.latestDraftId === currentId ? retry : undefined;
  const draft = save(text, active?.text === text.trim() ? active.draftId : undefined);
  return active && draft ? { ...active, latestDraftId: draft.id } : undefined;
}

export function coordinatorRequestDelivery(
  previous: CoordinatorRequestDelivery | undefined,
  input: CoordinatorRequestInput,
  newKey: () => string = newWorkRequestKey,
): CoordinatorRequestDelivery {
  const host = input.host?.trim();
  const payload = JSON.stringify([input.coordinator, input.text.trim(), input.imageIds, input.platform, host]);
  // An unconfirmed attempt owns its key for the same payload, including edits that are later undone.
  if (previous?.payload === payload && previous.key) return previous;
  const savedKey = input.draftId && !input.imageIds.length
    ? textDraftRequestKey(input.draftId, workPlacementText(input.platform, host)) : undefined;
  return { payload, key: savedKey && savedKey !== previous?.key ? savedKey : newKey(), draftId: input.draftId };
}
