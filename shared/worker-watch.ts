import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { hostIdentity, pairedProjectId } from "./host-assignment";

export const workerWatchTick = defineRpc({
  name: "board.worker-watch-tick",
  input: z.strictObject({ projectId: pairedProjectId, serverId: hostIdentity }),
  output: z.object({
    state: z.enum(["ok", "unavailable", "inactive"]),
    checked: z.number().int().nonnegative(),
    notified: z.number().int().nonnegative(),
  }),
});

export type WorkerWatchInput = z.output<typeof workerWatchTick.input>;
export type WorkerWatchResult = z.output<typeof workerWatchTick.output>;
