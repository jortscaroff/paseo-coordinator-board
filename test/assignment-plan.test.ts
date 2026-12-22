import { expect, test } from "bun:test";
import { AssignmentPlanViews } from "../server/assignment-plan";

const trace = { session: "demo-conversation", epoch: "history", start: 5, end: 12, compactedAt: -1 };
const row = (id: string, value = id) => ({ id, title: value.repeat(30) });
const original = { rules: "A stable policy. ".repeat(120), rows: [row("a"), row("b"), row("c"), row("d"), row("e")], location: { running: 1 } };
type View = Parameters<AssignmentPlanViews["render"]>[0];
type WireChange = { set: unknown } | { parts: ({ copy: [number, number] } | { rows: unknown[] })[] };

function reconstruct(base: View["plan"], delta: { changes: Record<string, WireChange> }) {
  const result = { ...base };
  for (const [field, change] of Object.entries(delta.changes)) {
    if ("set" in change) result[field] = change.set;
    else {
      const previous = base[field];
      if (!Array.isArray(previous)) throw new Error("A list change must refer to an earlier list");
      result[field] = change.parts.flatMap(part => "rows" in part ? part.rows : previous.slice(part.copy[0], part.copy[0] + part.copy[1]));
    }
  }
  return result;
}

test("delta segments reconstruct changed, repeated, deleted and reordered rows including the empty list", () => {
  const views = new AssignmentPlanViews();
  const render = (plan: View["plan"], baseRevision?: string, extra: Partial<View> = {}) => JSON.parse(views.render({
    selector: "worker", scope: "scope", order: views.nextOrder(), trace, baseRevision, plan, ...extra,
  }));
  let before = original;
  let revision = render(before).revision;
  for (const rows of [[row("b"), row("x"), row("a"), row("b"), row("d", "updated")], [], original.rows, [...original.rows].reverse()]) {
    const current = { ...original, rows, location: { running: 2 } };
    const delta = render(current, revision);
    expect(delta.kind).toBe("delta");
    expect(delta.baseRevision).toBe(revision);
    expect(JSON.stringify(reconstruct(before, delta))).toBe(JSON.stringify(current));
    revision = delta.revision;
    before = current;
  }
});

test("cold, unknown, evicted, stale and discontinuous plan views return full", () => {
  const views = new AssignmentPlanViews();
  const render = (options: Partial<View> = {}) => JSON.parse(views.render({
    selector: "worker", scope: "scope", order: views.nextOrder(), plan: original, trace, ...options,
  }));
  const first = render();
  for (const overrides of [
    { scope: "new scope" }, { trace: { ...trace, epoch: "another" } }, { trace: { ...trace, session: "new native session" } },
    { trace: { ...trace, start: 17, end: 30 } }, { trace: { ...trace, compactedAt: 13, end: 18 } },
    { trace: null }, { baseRevision: "wrong" }, { selector: "other project" },
  ]) {
    const base = render();
    expect(render({ baseRevision: base.revision, ...overrides }).kind).toBe("full");
  }
  for (let i = 0; i < 32; i++) render({ selector: "project-" + i });
  expect(render({ baseRevision: first.revision }).kind).toBe("full");
});

test("an older concurrent read cannot displace the newer base and an oversized patch uses a full reply", () => {
  const views = new AssignmentPlanViews();
  const render = (order: number, plan: View["plan"], baseRevision?: string) =>
    JSON.parse(views.render({ selector: "worker", scope: "scope", trace, order, plan, baseRevision }));
  const first = render(1, original);
  const updated = { ...original, rows: [row("next")] };
  const later = render(3, updated, first.revision);
  expect(render(2, original, first.revision).kind).toBe("full");
  expect(render(4, updated, later.revision).changes).toEqual({});
  const tiny = render(5, { rows: [] });
  expect(render(6, { rows: [1] }, tiny.revision).kind).toBe("full");
});
