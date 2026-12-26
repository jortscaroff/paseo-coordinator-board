import { expect, spyOn, test } from "bun:test";
import { coordinatorRequestDelivery, editCoordinatorRequestText, type TextDraftRetry } from "../client/coordinator-request-delivery";
import { createCoordinatorRequestDraftStore, type RequestDraftSettings } from "../client/coordinator-request-draft-store";
import { requestDraftAfterEdit, requestDraftScope, type RequestDraft, type RequestDrafts } from "../client/coordinator-request-draft";
import { workPlacementText } from "../shared/operations";

const scope = requestDraftScope("host-a", "coordinator-a");
const otherScope = requestDraftScope("host-b", "coordinator-b");
const original = (): RequestDraft => ({ text: "Stored unfinished request", editedAt: Date.now() - 1000, id: "board-original-request" });

function fixture(initial: RequestDrafts = {}) {
  const store = createCoordinatorRequestDraftStore();
  let disk = { revision: "0", values: { drafts: structuredClone(initial) } };
  let visible = disk;
  let nextWrite: Promise<void> | undefined;
  let failures = 0;
  const events: string[] = [];
  const actions = {
    saving: false, saveError: null,
    async save(values: { drafts: RequestDrafts }, revision: string) {
      events.push("save:" + revision);
      const waiting = nextWrite;
      nextWrite = undefined;
      await waiting;
      if (failures > 0) { failures--; return false; }
      if (revision !== disk.revision) return false;
      disk = { revision: String(Number(disk.revision) + 1), values: structuredClone(values) };
      visible = disk;
      return true;
    },
    async reload() { events.push("reload"); visible = disk; },
    async reset() { return false; },
  };
  function settings(): RequestDraftSettings { return { ...actions, status: "ready", ...visible }; }
  function edit(text: string, state = settings()) {
    store.setText(scope, text, state);
    const pending = store.getSnapshot().edits.get(scope);
    if (pending?.kind !== "replace") throw Error("Expected a text draft");
    return pending.draft;
  }
  function retryEditor(draft: RequestDraft) {
    let retry: TextDraftRetry | undefined = { draftId: draft.id, latestDraftId: draft.id, text: draft.text.trim() };
    return (text: string) => {
      const current = store.readDraft(scope, settings());
      retry = editCoordinatorRequestText(retry, current?.id, text, (value, restoreId) =>
        store.setText(scope, value, settings(), restoreId ? { kind: "restore", id: restoreId } : undefined));
      return store.readDraft(scope, settings());
    };
  }
  function changePlacement(placement: string) {
    const edit = store.preserveChangedPayload(scope, settings(), placement);
    if (!edit || edit === "confirmed") throw Error("Expected a provisional draft");
    return edit;
  }
  return {
    store, events, settings, edit, retryEditor, changePlacement, disk: () => disk.values.drafts,
    loading: (): RequestDraftSettings => ({ ...actions, status: "loading" }),
    error: (): RequestDraftSettings => ({ ...actions, status: "error", error: "Storage unavailable" }),
    fail(count: number) { failures = count; },
    hold() {
      let release!: () => void;
      nextWrite = new Promise<void>(resolve => { release = resolve; });
      return release;
    },
    externalWrite(drafts: RequestDrafts) {
      disk = { revision: String(Number(disk.revision) + 1), values: { drafts: structuredClone(drafts) } };
    },
    flush: () => store.persist(settings()),
  };
}

function attemptFor(draft: RequestDraft, previous?: ReturnType<typeof coordinatorRequestDelivery>) {
  return coordinatorRequestDelivery(previous, {
    coordinator: "coordinator-a", text: draft.text, draftId: draft.id, imageIds: [], platform: "linux",
  });
}

test("undoing an unconfirmed text edit saves the same retry key for reopening", async () => {
  const f = fixture();
  const sent = f.edit("Task");
  await f.flush();
  const delivery = attemptFor(sent);
  const send = f.store.startSend(scope, sent, delivery);
  f.store.settleSend(send, false);
  const edit = f.retryEditor(sent);
  expect(edit("Task?")?.id).not.toBe(sent.id);
  expect(edit("Task")?.id).toBe(sent.id);
  await f.flush();

  const reopened = fixture(f.disk());
  const restored = reopened.store.readDraft(scope, reopened.settings())!;
  expect(attemptFor(restored).key).toBe(delivery.key);
});

test("erasing an unconfirmed draft ends undo ownership before typing the same request again", () => {
  const saved = original();
  const f = fixture({ [scope]: saved });
  const edit = f.retryEditor(saved);
  expect(edit("")).toBeUndefined();
  expect(edit(saved.text)?.id).not.toBe(saved.id);
});

for (const confirmBeforeUndo of [false, true]) {
  test("another editor's undo owns its draft " + (confirmBeforeUndo ? "after confirmation" : "while the original send is in flight"), async () => {
    const saved = original();
    const f = fixture({ [scope]: saved });
    const waiting = f.store.startSend(scope, saved, { draftId: saved.id });
    const retry = f.store.startSend(scope, saved, { draftId: saved.id });
    f.store.settleSend(retry, false);
    const edit = f.retryEditor(saved);
    edit(saved.text + "?");
    if (confirmBeforeUndo) f.store.settleSend(waiting, true);
    const unsent = edit(saved.text)!;
    expect(unsent.id).not.toBe(saved.id);
    await f.flush();
    if (!confirmBeforeUndo) f.store.settleSend(waiting, true);
    await f.flush();
    expect(f.disk()[scope]).toEqual(unsent);
  });
}

test("a late confirmation ends a remounted editor's retry before a new same-text request", async () => {
  const saved = original();
  const f = fixture({ [scope]: saved });
  const first = attemptFor(saved);
  const waiting = f.store.startSend(scope, saved, first);
  const retryAttempt = attemptFor(saved, first);
  const retry = f.store.startSend(scope, saved, retryAttempt);
  expect(first.key).toBe(retryAttempt.key);
  f.store.settleSend(retry, false);
  f.store.settleSend(waiting, true);
  const stale = f.settings();
  await f.flush();
  expect(f.store.readDraft(scope, stale)).toBeUndefined();
  const newDraft = f.edit(saved.text, stale);
  const previous = f.store.wasConfirmed(scope, retryAttempt.draftId) ? undefined : retryAttempt;
  expect(attemptFor(newDraft, previous).key).not.toBe(retryAttempt.key);
  expect(f.store.wasConfirmed(otherScope, retryAttempt.draftId)).toBe(false);
});

for (const beforeSave of [true, false]) {
  test("a different attachment or placement retains its text when the earlier send confirms " + (beforeSave ? "before saving" : "after saving"), async () => {
    const saved = original();
    const f = fixture({ [scope]: saved });
    const waiting = f.store.startSend(scope, saved, { draftId: saved.id });
    f.store.preserveChangedPayload(scope, f.settings());
    const unsent = f.store.readDraft(scope, f.settings())!;
    expect(unsent.text).toBe(saved.text);
    expect(unsent.id).not.toBe(saved.id);
    if (!beforeSave) await f.flush();
    f.store.settleSend(waiting, true);
    await f.flush();
    expect(f.disk()[scope]).toEqual(unsent);
  });
}

test("reselecting the original platform and host keeps the pending request's key", async () => {
  const saved = original();
  const f = fixture({ [scope]: saved });
  const placement = workPlacementText("linux", "Build host");
  const pending = f.store.startSend(scope, saved, { draftId: saved.id, placement });
  expect(f.store.preserveChangedPayload(scope, f.settings(), placement)).toBeUndefined();
  const editing = f.changePlacement(workPlacementText("linux"));
  expect(editing.draftId).not.toBe(saved.id);
  await f.flush();
  expect(f.store.preserveChangedPayload(scope, f.settings(), placement, editing)).toBeUndefined();
  const restored = f.store.readDraft(scope, f.settings())!;
  expect(restored.id).toBe(saved.id);
  const request = { coordinator: "coordinator-a", text: saved.text, imageIds: [], platform: "linux", host: "Build host" } as const;
  expect(coordinatorRequestDelivery(undefined, { ...request, draftId: restored.id }).key)
    .toBe(coordinatorRequestDelivery(undefined, { ...request, draftId: saved.id }).key);
  f.store.settleSend(pending, true);
  await f.flush();
  expect(f.disk()[scope]).toBeUndefined();
});

test("an unconfirmed default-placement send retains its text when the pending placed send confirms", async () => {
  const saved = original();
  const f = fixture({ [scope]: saved });
  const placed = f.store.startSend(scope, saved, { draftId: saved.id, placement: workPlacementText("linux") });
  f.store.preserveChangedPayload(scope, f.settings(), "");
  const unsent = f.store.readDraft(scope, f.settings())!;
  expect(unsent.id).not.toBe(saved.id);
  const latest = f.store.startSend(scope, unsent, { draftId: unsent.id, placement: "" });
  f.store.settleSend(latest, false);
  f.store.settleSend(placed, true);
  await f.flush();
  expect(f.disk()[scope]).toEqual(unsent);
});

for (const saveBeforeConfirmation of [false, true]) {
  test("finishing placement reconstruction after confirmation clears the provisional text " + (saveBeforeConfirmation ? "after saving" : "before saving"), async () => {
    const saved = original();
    const f = fixture({ [scope]: saved });
    const placement = workPlacementText("mac", "Backup");
    const send = f.store.startSend(scope, saved, { draftId: saved.id, placement });
    const editing = f.changePlacement(workPlacementText("mac"));
    const provisional = f.store.readDraft(scope, f.settings())!;
    expect(provisional.id).not.toBe(saved.id);
    if (saveBeforeConfirmation) await f.flush();
    f.store.settleSend(send, true);
    expect(f.store.readDraft(scope, f.settings())).toEqual(provisional);
    if (saveBeforeConfirmation) expect(f.edit(saved.text + " ").id).toBe(provisional.id);
    expect(f.store.preserveChangedPayload(scope, f.settings(), placement, editing)).toBe("confirmed");
    await f.flush();
    expect(f.disk()[scope]).toBeUndefined();
    expect(f.edit(saved.text).id).not.toBe(saved.id);
  });
}

for (const erase of [false, true]) {
  test("placement reconstruction leaves the newly typed request after " + (erase ? "an erase" : "a text edit"), async () => {
    const saved = original();
    const f = fixture({ [scope]: saved });
    const placement = workPlacementText("mac", "Backup");
    const send = f.store.startSend(scope, saved, { draftId: saved.id, placement });
    const editing = f.changePlacement(workPlacementText("mac"));
    f.store.settleSend(send, true);
    f.store.setText(scope, erase ? "" : saved.text + "?", f.settings());
    const retyped = f.edit(saved.text);
    expect(f.store.preserveChangedPayload(scope, f.settings(), placement, editing)).toBeUndefined();
    await f.flush();
    expect(f.disk()[scope]).toEqual(retyped);
  });
}

for (const existing of [false, true]) {
  test("a receipt clears its draft after saving acknowledges it, with " + (existing ? "previous text" : "empty storage"), async () => {
    const f = fixture(existing ? { [scope]: original() } : {});
    const release = f.hold();
    const sent = f.edit("Request sent before saving finishes");
    const writing = f.flush();
    const receipt = () => f.store.clearSent(scope, sent);
    release();
    await writing;
    expect(f.store.getSnapshot().edits.size).toBe(0);
    expect(f.disk()[scope]?.text).toBe(sent.text);
    receipt();
    await f.flush();
    expect(f.disk()[scope]).toBeUndefined();
    expect(f.store.getSnapshot().edits.size).toBe(0);
  });
}

for (const action of ["erase", "receipt"] as const) {
  test(action + " during a pending save persists the final deletion", async () => {
    const f = fixture();
    const release = f.hold();
    const sent = f.edit("Pending request");
    const writing = f.flush();
    if (action === "erase") f.store.setText(scope, "", f.settings());
    else f.store.clearSent(scope, sent);
    await f.flush();
    expect(f.events).toEqual(["save:0"]);
    release();
    await writing;
    expect(f.store.getSnapshot().edits.has(scope)).toBe(true);
    await f.flush();
    expect(f.disk()[scope]).toBeUndefined();
    expect(f.store.getSnapshot().edits.size).toBe(0);
  });
}

test("an older write acknowledgment preserves the latest queued text", async () => {
  const f = fixture();
  const release = f.hold();
  f.edit("First edit");
  const writing = f.flush();
  const latest = f.edit("Latest edit");
  release();
  await writing;
  expect(f.disk()[scope]?.text).toBe("First edit");
  expect(requestDraftAfterEdit(f.disk()[scope], f.store.getSnapshot().edits.get(scope), Date.now())).toEqual(latest);
  await f.flush();
  expect(f.disk()[scope]).toEqual(latest);
});

test("out of order receipts preserve a newer replacement and its pending deletion", async () => {
  const f = fixture();
  const earlier = f.edit("Earlier request");
  await f.flush();
  const newer = f.edit("Newer request");
  f.store.clearSent(scope, earlier);
  await f.flush();
  expect(f.disk()[scope]).toEqual(newer);
  f.store.clearSent(scope, newer);
  f.store.clearSent(scope, earlier);
  await f.flush();
  expect(f.disk()[scope]).toBeUndefined();
});

test("an older receipt preserves newer text that has already been saved", async () => {
  const f = fixture();
  const earlier = f.edit("Earlier request");
  await f.flush();
  const newer = f.edit("Newer request");
  await f.flush();
  f.store.clearSent(scope, earlier);
  await f.flush();
  expect(f.disk()[scope]).toEqual(newer);
  expect(f.store.getSnapshot().edits.size).toBe(0);
});

test("a stale empty snapshot cannot acknowledge deletion of a saved draft", async () => {
  const f = fixture();
  const stale = f.settings();
  const sent = f.edit("Saved after the captured render");
  await f.flush();
  f.store.clearSent(scope, sent);
  await f.store.persist(stale);
  expect(f.store.getSnapshot().edits.has(scope)).toBe(true);
  await f.flush();
  expect(f.disk()[scope]).toBeUndefined();
});

test("typing during initial loading cannot replace a stored draft", async () => {
  const saved = original();
  const f = fixture({ [scope]: saved });
  f.store.setText(scope, "Typing before restoration", f.loading());
  await f.store.persist(f.loading());
  await f.flush();
  expect(f.disk()[scope]).toEqual(saved);
  expect(f.store.getSnapshot().edits.size).toBe(0);
  expect(f.events).toEqual([]);
});

test("a storage error still allows text in memory until storage recovers", async () => {
  const f = fixture();
  const draft = f.edit("Keep writing while storage is unavailable", f.error());
  await f.store.persist(f.error());
  expect(f.events).toEqual([]);
  expect(requestDraftAfterEdit(undefined, f.store.getSnapshot().edits.get(scope), Date.now())).toEqual(draft);
  await f.flush();
  expect(f.disk()[scope]).toEqual(draft);
});

test("a revision conflict reloads before retry and preserves the other scope", async () => {
  const f = fixture();
  const local = f.edit("Local request");
  const other = original();
  f.externalWrite({ [otherScope]: other });
  await f.flush();
  expect(f.events).toEqual(["save:0", "reload"]);
  expect(f.store.getSnapshot().edits.has(scope)).toBe(true);
  await f.flush();
  expect(f.events).toEqual(["save:0", "reload", "save:1"]);
  expect(f.disk()).toEqual({ [scope]: local, [otherScope]: other });
  expect(f.store.getSnapshot().failed).toBe(false);
});

test("an erase retries without deleting an unseen replacement in the same scope", async () => {
  const saved = original();
  const f = fixture({ [scope]: saved });
  f.store.setText(scope, "", f.settings());
  const replacement = { ...saved, id: "board-external-request", text: "Another unfinished request" };
  f.externalWrite({ [scope]: replacement });
  await f.flush();
  await f.flush();
  expect(f.events).toEqual(["save:0", "reload", "save:1"]);
  expect(f.disk()[scope]).toEqual(replacement);
  expect(f.store.getSnapshot().edits.size).toBe(0);
});

test("typing after a conflicting erase can replace the newly visible draft", async () => {
  const saved = original();
  const f = fixture({ [scope]: saved });
  f.store.setText(scope, "", f.settings());
  const replacement = { ...saved, id: "board-external-request", text: "Another unfinished request" };
  f.externalWrite({ [scope]: replacement });
  await f.flush();
  const visible = requestDraftAfterEdit(f.disk()[scope], f.store.getSnapshot().edits.get(scope), Date.now());
  expect(visible).toEqual(replacement);

  const sent = f.edit(replacement.text + " revised");
  f.fail(1);
  await f.flush();
  f.store.clearSent(scope, sent);
  await f.flush();
  expect(f.disk()[scope]).toBeUndefined();
});

test("a transient failure reloads before retrying a confirmed deletion", async () => {
  const sent = original();
  const f = fixture({ [scope]: sent });
  f.store.clearSent(scope, sent);
  f.fail(1);
  await f.flush();
  expect(f.store.getSnapshot().failed).toBe(true);
  expect(requestDraftAfterEdit(f.disk()[scope], f.store.getSnapshot().edits.get(scope), Date.now())).toBeUndefined();
  await f.flush();
  expect(f.events).toEqual(["save:0", "reload", "save:0"]);
  expect(f.disk()[scope]).toBeUndefined();
  expect(f.store.getSnapshot().failed).toBe(false);
});

for (const recovery of ["manual retry", "new edit"] as const) {
  test("persistent failures stop retrying until " + recovery, async () => {
    const f = fixture();
    let draft = f.edit("Unsaved request");
    f.fail(3);
    await f.flush();
    await f.flush();
    await f.flush();
    expect(f.events).toEqual(["save:0", "reload", "save:0", "reload"]);
    expect(f.store.getSnapshot().failed).toBe(true);
    expect(requestDraftAfterEdit(undefined, f.store.getSnapshot().edits.get(scope), Date.now())).toEqual(draft);
    f.fail(0);
    if (recovery === "manual retry") f.store.retry();
    else draft = f.edit("Revised request");
    await f.flush();
    expect(f.disk()[scope]).toEqual(draft);
    expect(f.store.getSnapshot().edits.size).toBe(0);
    expect(f.store.getSnapshot().failed).toBe(false);
  });
}

for (const newerFirst of [false, true]) {
  test("receipts arriving " + (newerFirst ? "newer then earlier" : "earlier then newer") + " clear the sent draft even at equal timestamps", async () => {
    const editedAt = Date.now();
    const earlier: RequestDraft = { text: "Earlier sent request", editedAt, id: "board-earlier-request" };
    const newer: RequestDraft = { text: "Newer sent request", editedAt, id: "board-newer-request" };
    const f = fixture({ [scope]: newer });
    for (const receipt of newerFirst ? [newer, earlier] : [earlier, newer]) f.store.clearSent(scope, receipt);
    await f.flush();
    expect(f.disk()[scope]).toBeUndefined();
    expect(f.store.getSnapshot().edits.size).toBe(0);
  });
}

test("a confirmed replacement clears its saved predecessor even when timestamps are equal", async () => {
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const f = fixture({ [scope]: { ...original(), editedAt: now } });
    const sent = f.edit("Replacement sent before it can be saved");
    f.fail(1);
    await f.flush();
    f.store.clearSent(scope, sent);
    await f.flush();
    expect(f.disk()[scope]).toBeUndefined();
    expect(f.store.getSnapshot().edits.size).toBe(0);
  } finally { clock.mockRestore(); }
});

test("a late receipt preserves a later saved draft after the clock moves backward", async () => {
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const f = fixture();
    const sent = f.edit("Earlier sent request");
    await f.flush();
    clock.mockReturnValue(now - 1000);
    const unsent = f.edit("Later unsent request");
    await f.flush();
    f.store.clearSent(scope, sent);
    await f.flush();
    expect(f.disk()[scope]).toEqual(unsent);
  } finally { clock.mockRestore(); }
});

test("a replacement retains an acknowledged predecessor through a stale settings observation", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const f = fixture({ [scope]: original() });
    const stale = f.settings();
    const saved = f.edit("Acknowledged replacement");
    await f.flush();
    await f.flush();
    await f.store.persist(stale);
    const sent = f.edit("Replacement composed from a stale render", stale);
    f.fail(1);
    await f.flush();
    expect(f.disk()[scope]).toEqual(saved);
    f.store.clearSent(scope, sent);
    await f.flush();
    expect(f.disk()[scope]).toBeUndefined();
  } finally { clock.mockRestore(); }
});

test("a conflict reload does not give a receipt ownership of another writer's draft", async () => {
  const f = fixture({ [scope]: original() });
  const sent = f.edit("Local request");
  const external = { ...original(), id: "board-external-request", text: "Other writer's unsent request" };
  f.externalWrite({ [scope]: external });
  await f.flush();
  f.store.clearSent(scope, sent);
  await f.flush();
  expect(f.disk()[scope]).toEqual(external);
  expect(f.store.getSnapshot().edits.size).toBe(0);
});

test("erasing and retyping while a predecessor is saving retains deletion ownership", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const f = fixture();
    const release = f.hold();
    const saved = f.edit("In-flight predecessor");
    const writing = f.flush();
    f.store.setText(scope, "", f.settings());
    const sent = f.edit("Replacement after erasing");
    release();
    await writing;
    f.fail(1);
    await f.flush();
    expect(f.disk()[scope]).toEqual(saved);
    f.store.clearSent(scope, sent);
    await f.flush();
    expect(f.disk()[scope]).toBeUndefined();
  } finally { clock.mockRestore(); }
});

test("whitespace edits preserve delivery identity while storing the exact text", async () => {
  const f = fixture();
  const first = f.edit("Task");
  await f.flush();
  const whitespace = f.edit(" \nTask \n");
  expect(whitespace.id).toBe(first.id);
  await f.flush();
  expect(f.disk()[scope]?.text).toBe(" \nTask \n");
  const revised = f.edit("Task revised");
  expect(revised.id).not.toBe(first.id);
  f.store.clearSent(scope, first);
  await f.flush();
  expect(f.disk()[scope]).toEqual(revised);
});

for (const failedSave of [false, true]) {
  test("erasing a whitespace edit removes its saved draft " + (failedSave ? "after a failed save" : "before saving"), async () => {
    const saved = original();
    const f = fixture({ [scope]: saved });
    expect(f.edit(saved.text + " ").id).toBe(saved.id);
    if (failedSave) {
      f.fail(1);
      await f.flush();
    }
    f.store.setText(scope, "", f.settings());
    await f.flush();
    expect(f.disk()[scope]).toBeUndefined();
  });
}

test("a receipt clears the saved predecessor after a whitespace edit followed by a changed request", async () => {
  const saved = original();
  const f = fixture({ [scope]: saved });
  expect(f.edit(saved.text + " ").id).toBe(saved.id);
  const sent = f.edit(saved.text + " revised");
  f.store.clearSent(scope, sent);
  await f.flush();
  expect(f.disk()[scope]).toBeUndefined();
});

test("the same text after confirmation starts a new draft before deletion finishes saving", async () => {
  const f = fixture();
  const sent = f.edit("Task");
  await f.flush();
  f.store.clearSent(scope, sent);
  const next = f.edit("Task");
  expect(next.id).not.toBe(sent.id);
  f.store.clearSent(scope, sent);
  await f.flush();
  expect(f.disk()[scope]).toEqual(next);
});

test("a later read error retains the last ready document and its text identity", async () => {
  const saved = original();
  const other = { ...original(), id: "board-other-request", text: "Other scope" };
  const f = fixture({ [scope]: saved, [otherScope]: other });
  await f.flush();
  await f.store.persist(f.error());
  expect(f.store.getSnapshot().cachedDrafts).toEqual({ [scope]: saved, [otherScope]: other });
  const whitespace = f.edit(saved.text + " ", f.error());
  expect(whitespace.id).toBe(saved.id);
  await f.flush();
  expect(f.disk()).toEqual({ [scope]: whitespace, [otherScope]: other });
});

test("expiry cleanup stops after repeated failures and can retry without a queued edit", async () => {
  const saved = original();
  const expired = { ...original(), editedAt: Date.now() - 7 * 24 * 60 * 60 * 1000 };
  const f = fixture({ [scope]: saved, [otherScope]: expired });
  f.fail(2);
  await f.flush();
  await f.flush();
  await f.flush();
  expect(f.events).toEqual(["save:0", "reload", "save:0", "reload"]);
  expect(f.store.getSnapshot().edits.size).toBe(0);
  expect(f.store.getSnapshot().failed).toBe(true);
  f.store.retry();
  await f.flush();
  expect(f.disk()).toEqual({ [scope]: saved });
  expect(f.store.getSnapshot().failed).toBe(false);
});

for (const change of ["semantic", "whitespace"] as const) {
  test("a " + change + " edit after conflict reload does not acquire the hidden draft", async () => {
    const f = fixture({ [scope]: original() });
    const first = f.edit("Local request");
    const external = { ...original(), id: "board-external-request", text: "Other writer's unsent request" };
    f.externalWrite({ [scope]: external });
    await f.flush();
    expect(requestDraftAfterEdit(f.disk()[scope], f.store.getSnapshot().edits.get(scope), Date.now())).toEqual(first);
    const sent = f.edit(change === "semantic" ? first.text + " revised" : first.text + " ");
    f.fail(1);
    await f.flush();
    expect(f.disk()[scope]).toEqual(external);
    f.store.clearSent(scope, sent);
    await f.flush();
    expect(f.disk()[scope]).toEqual(external);
    expect(f.store.getSnapshot().edits.size).toBe(0);
  });
}

test("another scope's acknowledged write does not acquire an unseen draft", async () => {
  const f = fixture({ [scope]: original() });
  const stale = f.settings();
  const external = { ...original(), id: "board-external-request", text: "Unseen request in another scope" };
  f.externalWrite({ [scope]: external });
  f.store.setText(otherScope, "Other scope update", f.settings());
  await f.flush();
  await f.flush();
  expect(f.disk()[scope]).toEqual(external);
  const sent = f.edit("Request composed from the earlier render", stale);
  f.fail(1);
  await f.flush();
  f.store.clearSent(scope, sent);
  await f.flush();
  expect(f.disk()[scope]).toEqual(external);
  expect(f.disk()[otherScope]?.text).toBe("Other scope update");
});

test("another scope's in-flight write does not acquire an unseen draft", async () => {
  const f = fixture({ [scope]: original() });
  const stale = f.settings();
  const external = { ...original(), id: "board-external-request", text: "Unseen request in another scope" };
  f.externalWrite({ [scope]: external });
  f.store.setText(otherScope, "Other scope update", f.settings());
  await f.flush();
  const release = f.hold();
  const writing = f.flush();
  const sent = f.edit("Request composed while another scope saves", stale);
  f.store.clearSent(scope, sent);
  release();
  await writing;
  await f.flush();
  expect(f.disk()[scope]).toEqual(external);
  expect(f.disk()[otherScope]?.text).toBe("Other scope update");
});

test("an explicitly edited visible draft becomes the new replacement baseline after a receipt", async () => {
  const f = fixture({ [scope]: original() });
  const first = f.edit("Local request");
  const external = { ...original(), id: "board-external-request", text: "Other writer's unsent request" };
  f.externalWrite({ [scope]: external });
  await f.flush();
  f.store.clearSent(scope, first);
  expect(requestDraftAfterEdit(f.disk()[scope], f.store.getSnapshot().edits.get(scope), Date.now())).toEqual(external);
  const sent = f.edit(external.text + " revised");
  f.fail(1);
  await f.flush();
  f.store.clearSent(scope, sent);
  await f.flush();
  expect(f.disk()[scope]).toBeUndefined();
});

test("continued typing after failed saves retains the original replacement baseline", async () => {
  const f = fixture({ [scope]: original() });
  f.edit("First unsaved replacement");
  f.fail(1);
  await f.flush();
  const sent = f.edit("Continued unsaved replacement");
  f.fail(1);
  await f.flush();
  f.store.clearSent(scope, sent);
  await f.flush();
  expect(f.disk()[scope]).toBeUndefined();
});
