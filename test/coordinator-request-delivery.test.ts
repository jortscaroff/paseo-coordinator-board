import { expect, test } from "bun:test";
import { coordinatorRequestDelivery, updateCoordinatorRequestOwner, type CoordinatorRequestInput } from "../client/coordinator-request-delivery";
import { textDraftRequestKey } from "../client/coordinator-request-draft";
import { workPlacementText } from "../shared/operations";

const empty = { payload: "", key: "" };
const request: CoordinatorRequestInput = {
  coordinator: "coordinator-a", text: "Task", imageIds: [], draftId: "board-original-request",
};

test("temporary loading keeps the same request owner when the coordinator returns", () => {
  const owner = { hostId: "host-a", coordinator: "coordinator-a" };
  const loading = updateCoordinatorRequestOwner(owner, "host-a", undefined);
  expect(loading).toBe(owner);
  expect(updateCoordinatorRequestOwner(loading, "host-a", "coordinator-a")).toBe(owner);
});

test("a replaced or detached coordinator invalidates the owner of a late receipt", () => {
  const sentBy = { hostId: "host-a", coordinator: "coordinator-a" };
  const replacement = updateCoordinatorRequestOwner(sentBy, "host-a", "coordinator-b");
  expect(replacement).toEqual({ hostId: "host-a", coordinator: "coordinator-b" });
  expect(replacement).not.toBe(sentBy);
  const returned = updateCoordinatorRequestOwner(replacement, "host-a", "coordinator-a");
  expect(returned).toEqual(sentBy);
  expect(returned).not.toBe(sentBy);
  const detached = updateCoordinatorRequestOwner(returned, "host-a", null);
  expect(detached.coordinator).toBeNull();
  expect(updateCoordinatorRequestOwner(detached, "host-a", "coordinator-a")).not.toBe(returned);
});

test("changing hosts invalidates the request owner during loading, even for a matching coordinator ID", () => {
  const old = { hostId: "host-a", coordinator: "coordinator-a" };
  const loading = updateCoordinatorRequestOwner(old, "host-b", undefined);
  expect(loading).toEqual({ hostId: "host-b", coordinator: undefined });
  const current = updateCoordinatorRequestOwner(loading, "host-b", "coordinator-a");
  expect(current).toEqual({ hostId: "host-b", coordinator: "coordinator-a" });
  expect(current).not.toBe(old);
});

test("whitespace-only edits retain an unconfirmed request key even if the draft id changes", () => {
  const first = coordinatorRequestDelivery(empty, request);
  const retry = coordinatorRequestDelivery(first, { ...request, text: "  Task \n", draftId: "board-whitespace-edit" });
  expect(retry).toBe(first);
});

test("an existing attempt keeps its key when a saved draft identity becomes available", () => {
  const first = coordinatorRequestDelivery(empty, { ...request, draftId: undefined }, () => "board-original-attempt");
  const retry = coordinatorRequestDelivery(first, request);
  expect(retry.key).toBe("board-original-attempt");
  expect(retry).toBe(first);
});

test("a restored text draft and placement recover the same request key", () => {
  const input = { ...request, platform: "mac" as const, host: "Build host" };
  const expected = textDraftRequestKey(request.draftId!, workPlacementText("mac", "Build host"));
  expect(coordinatorRequestDelivery(empty, input).key).toBe(expected);
  expect(coordinatorRequestDelivery(empty, { ...input, text: "Task " }).key).toBe(expected);
});

test("a changed transmitted message uses its new saved draft identity", () => {
  const first = coordinatorRequestDelivery(empty, request);
  const next = coordinatorRequestDelivery(first, { ...request, text: "Another task", draftId: "board-another-request" });
  expect(next.key).toBe(textDraftRequestKey("board-another-request", ""));
  expect(next.key).not.toBe(first.key);
  expect(next.payload).not.toBe(first.payload);
});

test("changed content cannot reuse a previous key through a stale draft identity", () => {
  const first = coordinatorRequestDelivery(empty, request);
  const next = coordinatorRequestDelivery(first, { ...request, text: "Another task" }, () => "board-new-content-key");
  expect(next.key).toBe("board-new-content-key");
  expect(coordinatorRequestDelivery(next, { ...request, text: "Another task" })).toBe(next);
});

test("changing coordinator creates a new attempt even if its draft identity is stale", () => {
  const first = coordinatorRequestDelivery(empty, request);
  const next = coordinatorRequestDelivery(first, { ...request, coordinator: "coordinator-b" }, () => "board-new-coordinator-key");
  expect(next.key).toBe("board-new-coordinator-key");
  expect(next.payload).not.toBe(first.payload);
});

test("platform and host changes select distinct saved keys", () => {
  const first = coordinatorRequestDelivery(empty, { ...request, platform: "mac", host: "Build host" });
  const platform = coordinatorRequestDelivery(first, { ...request, platform: "linux", host: "Build host" });
  const host = coordinatorRequestDelivery(platform, { ...request, platform: "linux", host: "Other host" });
  expect(platform.key).not.toBe(first.key);
  expect(host.key).not.toBe(platform.key);
  expect(host.key).toBe(textDraftRequestKey(request.draftId!, workPlacementText("linux", "Other host")));
});

test("host whitespace follows the RPC normalization when recognizing a retry", () => {
  const first = coordinatorRequestDelivery(empty, { ...request, host: "Build host" });
  const retry = coordinatorRequestDelivery(first, { ...request, host: " Build host " });
  expect(retry).toBe(first);
});

test("image requests use a separate key and retain it across identical retries", () => {
  const input = { ...request, imageIds: [101] };
  const first = coordinatorRequestDelivery(empty, input, () => "board-image-request");
  expect(first.key).toBe("board-image-request");
  expect(first.key).not.toBe(textDraftRequestKey(request.draftId!, ""));
  expect(coordinatorRequestDelivery(first, { ...input, draftId: "board-another-draft" })).toBe(first);
});

test("adding, replacing, reordering and removing images change the attempt", () => {
  const text = coordinatorRequestDelivery(empty, request);
  const added = coordinatorRequestDelivery(text, { ...request, imageIds: [101, 102] }, () => "board-added-images");
  const replaced = coordinatorRequestDelivery(added, { ...request, imageIds: [101, 103] }, () => "board-replaced-images");
  const reordered = coordinatorRequestDelivery(replaced, { ...request, imageIds: [103, 101] }, () => "board-reordered-images");
  const removed = coordinatorRequestDelivery(reordered, request);
  expect([added.key, replaced.key, reordered.key]).toEqual(["board-added-images", "board-replaced-images", "board-reordered-images"]);
  expect(new Set([text.payload, added.payload, replaced.payload, reordered.payload]).size).toBe(4);
  expect(removed.key).toBe(text.key);
  expect(removed.key).not.toBe(reordered.key);
});

test("a new same-text draft after confirmed-send reset receives a new key", () => {
  const sent = coordinatorRequestDelivery(empty, request);
  const next = coordinatorRequestDelivery(undefined, { ...request, draftId: "board-fresh-request" });
  expect(next.payload).toBe(sent.payload);
  expect(next.key).not.toBe(sent.key);
});

test("requests without saved drafts create a fresh key for changed content", () => {
  const first = coordinatorRequestDelivery(empty, { ...request, draftId: undefined }, () => "board-first-attempt");
  const next = coordinatorRequestDelivery(first, { ...request, text: "Another task", draftId: undefined }, () => "board-next-attempt");
  expect(next.key).toBe("board-next-attempt");
});
