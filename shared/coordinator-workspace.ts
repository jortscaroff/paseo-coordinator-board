import { defineSubscription, type SubscriptionEvent } from "@getpaseo/plugin";
import { z } from "zod";

export const coordinatorWorkspace = defineSubscription({
  name: "board.coordinator-workspace",
  input: z.strictObject({}),
  event: z.object({ workspaceId: z.string(), sessionId: z.string() }).nullable(),
});

export type CoordinatorWorkspace = SubscriptionEvent<typeof coordinatorWorkspace>;
