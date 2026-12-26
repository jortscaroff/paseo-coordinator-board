import type { TaskPlatform } from "../shared/host-assignment";
import { workPlacementText } from "../shared/operations";
import { newWorkRequestKey, textDraftRequestKey } from "./coordinator-request-draft";

export type CoordinatorRequestDelivery = { payload: string; key: string };
export type CoordinatorRequestOwner = { hostId: string; coordinator: string | null | undefined };
export type CoordinatorRequestInput = {
  coordinator: string; text: string; imageIds: readonly number[];
  platform?: TaskPlatform; host?: string; draftId?: string;
};

export function updateCoordinatorRequestOwner(previous: CoordinatorRequestOwner, hostId: string, coordinator: CoordinatorRequestOwner["coordinator"]): CoordinatorRequestOwner {
  // An unknown coordinator on the same host keeps the last owner during loading.
  if (previous.hostId === hostId && (coordinator === undefined || previous.coordinator === coordinator)) return previous;
  return { hostId, coordinator };
}

export function coordinatorRequestDelivery(
  previous: CoordinatorRequestDelivery,
  input: CoordinatorRequestInput,
  newKey: () => string = newWorkRequestKey,
): CoordinatorRequestDelivery {
  const host = input.host?.trim();
  const payload = JSON.stringify([input.coordinator, input.text.trim(), input.imageIds, input.platform, host]);
  // Retry the same payload with its original key, even if the draft ID changed.
  if (previous.payload === payload && previous.key) return previous;
  const savedKey = input.draftId && !input.imageIds.length
    ? textDraftRequestKey(input.draftId, workPlacementText(input.platform, host)) : undefined;
  return { payload, key: savedKey && savedKey !== previous.key ? savedKey : newKey() };
}
