import type { Operations } from "../shared/operations";

export type OperationsScope = { view: "settings" | "setup"; membership: string | null };
type Selection = { readScope: OperationsScope | null; selectedProject: string | null };

export type OperationsRead = {
  scope: OperationsScope;
  request: number;
  data: Operations | null;
  loading: boolean;
  failed?: boolean;
};

export function updateOperationsRead(
  previous: OperationsRead | null, scope: OperationsScope, request: number, result: Operations | "loading" | "failed",
): OperationsRead {
  const data = typeof result === "object" ? result : previous?.scope === scope ? previous.data : null;
  return { scope, request, data, loading: result === "loading", failed: result === "failed" };
}

export function canEditOperations(read: OperationsRead | null, selectedProject: string | null, active: Selection, request: number) {
  return !!read?.data && !read.loading && !read.failed && read.request === request && read.scope === active.readScope
    && selectedProject === active.selectedProject;
}
