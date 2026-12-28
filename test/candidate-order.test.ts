import { expect, test } from "bun:test";
import { completeDragOrder, moveItem, nearestOrderIndex, sameOrder } from "../client/candidate-order";

const key = (item: string) => item;

test("moveItem reorders both directions without changing the original list", () => {
  const original = ["A", "B", "C", "D"];
  expect(moveItem(original, 3, 1)).toEqual(["A", "D", "B", "C"]);
  expect(moveItem(original, 0, 2)).toEqual(["B", "C", "A", "D"]);
  expect(moveItem(moveItem(original, 0, 3), 3, 0)).toEqual(original);
  expect(original).toEqual(["A", "B", "C", "D"]);
});

test("moveItem leaves invalid and same-position moves unchanged", () => {
  expect(moveItem(["A", "B"], -1, 1)).toEqual(["A", "B"]);
  expect(moveItem(["A", "B"], 0, 2)).toEqual(["A", "B"]);
  expect(moveItem(["A", "B"], 1, 1)).toEqual(["A", "B"]);
});

test("nearestOrderIndex chooses the row center nearest the dragged position", () => {
  expect(nearestOrderIndex([12, 42, 90], 63)).toBe(1);
  expect(nearestOrderIndex([12, 42, 90], 77)).toBe(2);
  expect(nearestOrderIndex([], 20)).toBe(-1);
});

test("drag completion commits a changed order and drops unchanged, locked, or cancelled drags", () => {
  const original = ["A", "B", "C"];
  const moved = ["B", "A", "C"];
  expect(sameOrder(original, moved, key)).toBe(false);
  expect(completeDragOrder(original, moved, key)).toEqual(moved);
  expect(completeDragOrder(original, original, key)).toBeNull();
  expect(completeDragOrder(original, moved, key, { disabled: true })).toBeNull();
  expect(completeDragOrder(original, moved, key, { cancelled: true })).toBeNull();
});
