import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const name = z.string().trim().min(1).max(60).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u);
const method = z.enum(["device", "browser"]);
const signIn = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("device"), url: z.url(), code: z.string().min(1).max(32) }),
  z.object({ kind: z.literal("browser"), url: z.url() }),
  z.object({ kind: z.literal("signed-in") }),
]);
export type CodexSignIn = z.output<typeof signIn>;
export type CodexSignInMethod = z.output<typeof method>;

export const startCodexSignIn = defineRpc({
  name: "board.start-codex-sign-in",
  input: z.strictObject({ name, method }),
  output: signIn,
});
export const finishCodexSignIn = defineRpc({
  name: "board.finish-codex-sign-in",
  input: z.strictObject({ name }),
  output: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("waiting") }),
    z.object({ kind: z.literal("added"), provider: z.string() }),
  ]),
});
export const cancelCodexSignIn = defineRpc({
  name: "board.cancel-codex-sign-in",
  input: z.strictObject({ name }),
  output: z.strictObject({}),
});
