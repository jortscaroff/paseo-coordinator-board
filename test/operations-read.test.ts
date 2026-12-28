import { expect, test } from "bun:test";
import { canEditOperations, canRetryWithoutOptions, updateOperationsRead, type OperationsScope } from "../client/operations-read";
import type { Operations } from "../shared/operations";

const scope: OperationsScope = { view: "settings", membership: "project" };
const data: Operations = { catalog: [], providers: [], coordinatorMode: null, routing: {}, revision: 1 };

test("a failed refresh keeps settings from the same scope only", () => {
  const first = updateOperationsRead(null, scope, 1, data);
  const pending = updateOperationsRead(first, scope, 2, "loading");
  expect(pending.data).toBe(data);
  const failed = updateOperationsRead(pending, scope, 2, "failed");
  expect(failed.data).toBe(data);
  expect(failed.loading).toBe(false);
  const nextScope = { ...scope, membership: "other" };
  expect(updateOperationsRead(failed, nextScope, 3, "loading").data).toBeNull();
  expect(updateOperationsRead(failed, nextScope, 3, "failed").data).toBeNull();
});

test("old settings actions cannot edit during a refresh, after a newer read, or after a scope switch", () => {
  const read = updateOperationsRead(null, scope, 1, data);
  const active = { readScope: scope, selectedProject: "project" };
  expect(canEditOperations(read, "project", active, 1)).toBe(true);
  expect(canEditOperations(read, "project", active, 2)).toBe(false);
  expect(canEditOperations(updateOperationsRead(read, scope, 2, "loading"), "project", active, 2)).toBe(false);
  expect(canEditOperations(read, "project", { ...active, selectedProject: null }, 1)).toBe(false);
  expect(canEditOperations(read, "project", { ...active, readScope: { ...scope } }, 1)).toBe(false);
});

test("only an unsupported refresh option permits falling back to a cached provider read", () => {
  const refresh = { refreshProviders: true } as const;
  expect(canRetryWithoutOptions(refresh, new Error('Unrecognized key: "refreshProviders"'))).toBe(true);
  expect(canRetryWithoutOptions(refresh, new Error('{"code":"unrecognized_keys","keys":["refreshProviders"]}'))).toBe(true);
  expect(canRetryWithoutOptions(refresh, new Error("Invalid input for provider"))).toBe(false);
  expect(canRetryWithoutOptions(refresh, new Error("Invalid RPC input for refreshProviders"))).toBe(false);
  expect(canRetryWithoutOptions(refresh, new Error("Unexpected key: model"))).toBe(false);
  expect(canRetryWithoutOptions({ view: "setup" }, new Error("Invalid RPC input"))).toBe(true);
  expect(canRetryWithoutOptions({}, new Error("Invalid input"))).toBe(false);
});
