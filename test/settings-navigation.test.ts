import { expect, test } from "bun:test";
import { findSettings, navigationKey, sectionInView, settingsIndex } from "../client/settings-navigation";

test("empty and partially configured boards keep the same numeric destinations", () => {
  expect(settingsIndex(new Set()).menu).toHaveLength(0);
  const index = settingsIndex(new Set(["assign", "language", "accounts", "hosts", "manage"]));
  expect(index.menu.map(group => [group.digit, group.id])).toEqual([
    ["1", "language"], ["2", "manage"], ["4", "accounts"], ["6", "assign"],
  ]);
  expect(findSettings(index, "사용량").map(item => item[0])).toEqual(["accounts"]);
  expect(findSettings(index, "handoff")).toHaveLength(0);
});

test("search accepts mixed languages, scope terms and aliases without a hidden destination", () => {
  const index = settingsIndex(new Set(["repositories", "merge", "pin", "models", "replace", "usage"]));
  expect(findSettings(index, "  GiTHub   저장소 ").map(item => item[0])).toEqual(["repositories"]);
  expect(findSettings(index, "pin")[0][0]).toBe("pin");
  expect(findSettings(index, "handoff")[0][0]).toBe("replace");
  expect(findSettings(index, "등급")[0][0]).toBe("models");
  const labels = settingsIndex(new Set(["replies", "review"]));
  expect(findSettings(labels, "사실 질문 자동 답장")[0][0]).toBe("replies");
  expect(findSettings(labels, "Flag unattended reviews after")[0][0]).toBe("review");
  expect(findSettings(index, "missing")).toEqual([]);
});

test("scrolling tracks the leading section after a layout change", () => {
  const tops = [{ section: "preferences", y: 18 }, { section: "routing", y: 400 }, { section: "coordinator", y: 720 }] as const;
  expect(sectionInView(tops, 0)).toBe("preferences");
  expect(sectionInView(tops, 399.5)).toBe("routing");
  expect(sectionInView(tops, 720)).toBe("coordinator");
  expect(sectionInView([], 0)).toBeUndefined();
});

test("navigation keys leave typing, IME, repeats and system shortcuts alone", () => {
  const event = { key: "5", keyCode: 53, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, defaultPrevented: false, repeat: false };
  expect(navigationKey(event, false)).toBe("5");
  expect(navigationKey({ ...event, key: "/" }, false)).toBe("/");
  for (const key of ["5", "/"]) {
    expect(navigationKey({ ...event, key, shiftKey: true }, false)).toBe(key);
    expect(navigationKey({ ...event, key }, true)).toBeUndefined();
    for (const override of [{ altKey: true }, { metaKey: true }, { ctrlKey: true }, { repeat: true },
      { defaultPrevented: true }, { isComposing: true }, { keyCode: 229 }, { key: "0" }, { key: "7" }]) {
      expect(navigationKey({ ...event, key, ...override }, false)).toBeUndefined();
    }
  }
});
