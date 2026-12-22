// Run separately so Bun's module mocks never leak into the server tests.
// After npm ci, run npm install --no-save --ignore-scripts react-test-renderer@19.1.0
// and bun test ./scripts/fresh-coordinator.ui.jsx.
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { create } from "react-test-renderer";
import { operationState, setupCoordinator } from "../shared/operations";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let language, requests, tree, props, completed, reloaded, reply, failNext;
mock.module("react-native", () => ({
  Switch: "Switch",
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  AccessibilityInfo: {},
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  TextInput: "TextInput",
  Modal: "Modal",
}));
mock.module("@getpaseo/plugin/client", () => ({
  useSettings: () => ({ status: "ready", saving: false, values: { language } }),
  useRpc: (definition) => async (input) => {
    if (definition.name === operationState.name) {
      expect(operationState.input.parse(input)).toEqual({});
      reloaded++;
      return operationState.output.parse(data);
    }
    expect(definition.name).toBe(setupCoordinator.name);
    requests.push(input);
    expect(setupCoordinator.input.parse(input)).toEqual(input);
    if (reply) await reply;
    if (failNext) {
      failNext = false;
      throw Error("Test network failure");
    }
    return setupCoordinator.output.parse({ sessionId: "new-session", workspaceId: "workspace", reused: false });
  },
}));
const { BoardLanguageProvider } = await import("../client/language");
const { CoordinatorReplace, CoordinatorReplaceLoader } = await import("../client/coordinator-replace");

const usual = { provider: "fixture", model: "standard", effort: "medium" };
const picked = { ...usual, model: "special", effort: "high" };
const data = {
  providers: [
    { id: usual.provider, label: "Test gateway", included: true, available: true, status: "ready", modelCount: 2 },
  ],
  catalog: [usual, picked].map(({ provider, model }) => ({
    provider,
    model,
    label: model,
    isDefault: model === usual.model,
    efforts: ["medium", "high"],
    coordinatorMode: { id: "guarded", label: "Guarded" },
  })),
  routing: { M: [usual] },
  usage: [],
  usageRouting: false,
  revision: 8,
  coordinatorMode: null,
  currentCoordinator: { ...usual, id: "current" },
};
const freshLabel = "Start fresh without a handoff";
const rememberLabel = "Use this model as the default for later replacements";
const target = {
  replace: true,
  expectedCoordinator: "current",
  expectedModeId: "guarded",
  expectedRoute: usual,
  language: "en",
};
const switches = () => tree.root.findAllByType("Switch");
const control = (type, label) => {
  const items = tree.root.findAllByType(type);
  const hit = items.find(
    (x) => x.props.accessibilityLabel === label || x.props.accessibilityLabel?.startsWith(label + " · "),
  );
  if (!hit) throw Error("Missing " + label + " in " + items.map((x) => x.props.accessibilityLabel).join(" | "));
  return hit;
};
const button = (label) => control("Pressable", label);
const toggle = (label = freshLabel) => control("Switch", label);
const visibleText = () =>
  tree.root
    .findAllByType("Text")
    .map((item) => item.children.join(""))
    .join("\n");
const press = async (label) => {
  const b = button(label);
  expect(b.props.disabled).toBeFalsy();
  await act(async () => {
    b.props.onPress();
  });
};
const flip = async (label = freshLabel) => {
  const s = toggle(label);
  expect(s.props.disabled).toBeFalsy();
  await act(async () => {
    s.props.onValueChange(!s.props.value);
  });
};
const update = async (overrides) => {
  props = { ...props, ...overrides };
  await act(async () => {
    const next = (
      <BoardLanguageProvider>
        <CoordinatorReplace {...props} />
      </BoardLanguageProvider>
    );
    if (tree) tree.update(next);
    else tree = create(next);
  });
};
const render = async (languageChoice = "en", overrides = {}) => {
  language = languageChoice;
  await update({
    coordinator: "current",
    data,
    loading: false,
    theme: { colors: {} },
    reload: () => reloaded++,
    onReplaced: () => completed++,
    ...overrides,
  });
};
const checkSubmission = (expected) => {
  expect(requests).toEqual([expected]);
  expect(completed).toBe(1);
  expect(reloaded).toBe(1);
  expect(switches()).toHaveLength(0);
};
beforeEach(() => {
  requests = [];
  props = {};
  completed = reloaded = 0;
  reply = null;
  failNext = false;
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  tree = null;
});

test("unchanged default sends the original handoff RPC", async () => {
  await render();
  expect(switches()).toHaveLength(0);
  await press("Replace coordinator…");
  expect(requests).toHaveLength(0);
  expect(toggle().props.value).toBe(false);
  expect(visibleText()).toContain("picks up from the previous coordinator");
  await press("Switch to new session");
  checkSubmission(target);
});

test("opting in changes the explanation and sends skipHandoff once, with the saved model", async () => {
  await render();
  await press("Replace coordinator…");
  await flip();
  expect(toggle().props.value).toBe(true);
  expect(visibleText()).not.toContain("picks up from the previous coordinator");
  expect(visibleText()).toContain("starts without a message");
  expect(requests).toHaveLength(0);
  await press("Start fresh");
  checkSubmission({ ...target, skipHandoff: true });
  await press("Replace coordinator…");
  expect(toggle().props.value).toBe(false);
});

test("cancel and coordinator changes clear fresh intent", async () => {
  await render();
  await press("Replace coordinator…");
  await flip();
  await press("Cancel replacement");
  expect(switches()).toHaveLength(0);
  await press("Replace coordinator…");
  expect(toggle().props.value).toBe(false);
  await flip();
  await update({ coordinator: "another" });
  expect(switches()).toHaveLength(0);
  await press("Replace coordinator…");
  expect(toggle().props.value).toBe(false);
  await press("Switch to new session");
  checkSubmission({ ...target, expectedCoordinator: "another" });
});

for (const selection of ["once", "default"]) {
  test(`a fresh start uses the chosen model and effort (selection=${selection})`, async () => {
    await render("en", { openPicker: true });
    await press("fixture / special");
    await press("high");
    expect(switches()).toHaveLength(2);
    expect(toggle(rememberLabel).props.value).toBe(false);
    expect(toggle().props.value).toBe(false);
    await flip();
    expect(toggle(rememberLabel).props.value).toBe(false);
    if (selection === "default") await flip(rememberLabel);
    expect(toggle().props.value).toBe(true);
    await press("Start fresh");
    checkSubmission({ ...target, expectedRoute: picked, selection, skipHandoff: true });
  });
}

test("turning fresh off again preserves the separate remember choice", async () => {
  await render();
  await press("Choose provider and model");
  await press("fixture / special");
  await press("high");
  await flip(rememberLabel);
  await flip();
  await flip();
  expect(toggle(rememberLabel).props.value).toBe(true);
  await press("Replace with this model");
  checkSubmission({ ...target, expectedRoute: picked, selection: "default" });
});

test("Korean replacement offers fresh start and passes the language through", async () => {
  await render("ko");
  await press("새 코디네이터로 교체…");
  await flip("인계 없이 새로 시작");
  await press("새로 시작");
  checkSubmission({ ...target, language: "ko", skipHandoff: true });
});

test("board shortcut loader can start fresh without changing models", async () => {
  language = "en";
  await act(async () => {
    tree = create(
      <BoardLanguageProvider>
        <CoordinatorReplaceLoader
          theme={{ colors: {} }}
          coordinator="current"
          openPicker
          onReplaced={() => completed++}
        />
      </BoardLanguageProvider>,
    );
  });
  expect(reloaded).toBe(1);
  await press("Replace coordinator…");
  await flip();
  await press("Start fresh");
  expect(requests).toEqual([{ ...target, skipHandoff: true }]);
  expect(completed).toBe(1);
  expect(reloaded).toBe(2);
});

test("an interrupted fresh submission can retry without silently reverting to handoff", async () => {
  await render();
  await press("Replace coordinator…");
  await flip();
  failNext = true;
  await press("Start fresh");
  expect(toggle().props.value).toBe(true);
  expect(visibleText()).toContain("Test network failure");
  expect(completed).toBe(0);
  expect(reloaded).toBe(0);
  await press("Start fresh");
  expect(requests).toEqual(Array(2).fill({ ...target, skipHandoff: true }));
  expect(completed).toBe(1);
  expect(reloaded).toBe(1);
});

test("disabled, loading and busy states guard the switch and submission", async () => {
  await render();
  await press("Replace coordinator…");
  await flip();
  for (const blocked of [{ disabled: true }, { loading: true }]) {
    await update(blocked);
    expect(toggle().props.disabled).toBe(true);
    expect(button("Start fresh").props.disabled).toBe(true);
    await update({ disabled: false, loading: false });
  }
  const { promise, resolve: release } = Promise.withResolvers();
  reply = promise;
  const submit = button("Start fresh").props.onPress;
  await act(async () => {
    submit();
    submit();
  });
  expect(toggle().props.disabled).toBe(true);
  expect(button("Start fresh").props.disabled).toBe(true);
  expect(requests).toHaveLength(1);
  await act(async () => {
    release();
  });
  checkSubmission({ ...target, skipHandoff: true });
});
