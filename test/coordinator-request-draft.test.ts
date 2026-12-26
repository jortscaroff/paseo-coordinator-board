import { expect, test } from "bun:test";
import * as drafts from "../client/coordinator-request-draft";

const editedAt = Date.UTC(2026, 0, 1);
const week = 7 * 24 * 60 * 60 * 1000;
const scope = drafts.requestDraftScope("host-a", "coordinator-a");
const original = { text: "  Check the build\nthen queue the report.  ", editedAt, id: "board-original-request" };

function change(current: drafts.RequestDrafts, edit: drafts.RequestDraftEdit, now = editedAt) {
  return drafts.applyRequestDraftEdits(current, new Map([[scope, edit]]), now);
}

test("restores the original text only for the host and coordinator that own it", () => {
  const stored = change({}, { kind: "replace", draft: original });
  const restored = drafts.requestDraftSetting.schema.parse(JSON.parse(JSON.stringify({ drafts: stored }))).drafts;
  expect(restored[scope]).toEqual(original);
  expect(restored[drafts.requestDraftScope("host-b", "coordinator-a")]).toBeUndefined();
  expect(restored[drafts.requestDraftScope("host-a", "coordinator-b")]).toBeUndefined();
  expect(drafts.requestDraftSetting.scope).toBe("device");
});

test("expires a draft seven days after its last edit", () => {
  const stored = change({}, { kind: "replace", draft: original });
  expect(drafts.applyRequestDraftEdits(stored, new Map(), editedAt + week - 1)).toEqual(stored);
  expect(drafts.applyRequestDraftEdits(stored, new Map(), editedAt + week)).toEqual({});
});

test("erasing a draft removes that entry and keeps other scopes", () => {
  const otherScope = drafts.requestDraftScope("host-a", "coordinator-b");
  const stored = { [scope]: original, [otherScope]: { text: "Another draft", editedAt, id: "board-other-request" } };
  expect(change(stored, { kind: "remove", ids: [original.id] })).toEqual({ [otherScope]: stored[otherScope] });
});

test("a confirmed send clears the sent draft without deleting newer text", () => {
  const sent = { kind: "remove", ids: [original.id] } as const;
  expect(change({ [scope]: original }, sent)).toEqual({});
  const newer = { [scope]: { text: "Another request", editedAt: editedAt + 1, id: "board-newer-request" } };
  expect(change(newer, sent, editedAt + 1)).toEqual(newer);
});

test("the same text draft and placement reuse the request key after reopening", () => {
  const restored = drafts.requestDraftSetting.schema.parse({ drafts: { [scope]: original } }).drafts[scope];
  const key = drafts.textDraftRequestKey(original.id, "platform: mac");
  expect(drafts.textDraftRequestKey(restored.id, "platform: mac")).toBe(key);
  expect(drafts.textDraftRequestKey(restored.id, "platform: linux")).not.toBe(key);
  expect(drafts.textDraftRequestKey("board-newer-request", "platform: mac")).not.toBe(key);
});
