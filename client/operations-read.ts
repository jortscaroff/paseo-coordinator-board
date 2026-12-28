import type { Operations } from "../shared/operations";

export type OperationsScope = { view: "settings" | "setup"; membership: string | null };
type Selection = { readScope: OperationsScope | null; selectedProject: string | null };

export type OperationsRead = {
  scope: OperationsScope;
  request: number;
  data: Operations | null;
  loading: boolean;
};

export function updateOperationsRead(
  previous: OperationsRead | null, scope: OperationsScope, request: number, result: Operations | "loading" | "failed",
): OperationsRead {
  const data = typeof result === "object" ? result : previous?.scope === scope ? previous.data : null;
  return { scope, request, data, loading: result === "loading" };
}

export function canEditOperations(read: OperationsRead | null, selectedProject: string | null, active: Selection, request: number) {
  return !!read?.data && !read.loading && read.request === request && read.scope === active.readScope
    && selectedProject === active.selectedProject;
}

// A provider can itself report invalid input. Only retry a refresh when the host rejected the option.
export function canRetryWithoutOptions(input: { view?: "setup"; refreshProviders?: true }, error: unknown) {
  const message = String(error);
  const unknownKey = /unrecognized[_ ]keys?|unexpected key/i.test(message);
  if (input.refreshProviders) return unknownKey && /\brefreshProviders\b/i.test(message);
  return input.view === "setup" && (unknownKey || /invalid (?:rpc )?input/i.test(message));
}
