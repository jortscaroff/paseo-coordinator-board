import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { dispatchProjectId } from "./dispatch";
import { commitSha, repositorySlug } from "./prs";

const id = z.string().min(1).max(256);
export const waitTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("worker"), workerId: id }),
  z.strictObject({ kind: z.literal("background"), workerId: id, itemId: id }),
  z.strictObject({
    kind: z.literal("pull"),
    repo: repositorySlug,
    number: z.number().int().positive().max(2147483647),
    headSha: commitSha,
  }),
  z.strictObject({ kind: z.literal("workspace-job"), workspaceId: id }),
]);
export const waitInput = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("arm"),
    projectId: dispatchProjectId,
    requestKey: id,
    deadline: z.iso.datetime({ offset: true }),
    target: waitTarget,
  }),
  z.strictObject({ operation: z.literal("status"), id: z.uuid() }),
  z.strictObject({ operation: z.literal("cancel"), id: z.uuid() }),
]);
export type WaitInput = z.output<typeof waitInput>;
export type WaitArm = Extract<WaitInput, { operation: "arm" }>;
export const resumeBoardWaits = defineRpc({
  name: "board.resume-waits",
  input: z.strictObject({}),
  output: z.object({ active: z.number().int().nonnegative() }),
});
