import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { waitTarget } from "../shared/board-waits";
import { openNoFollowSync } from "./safe-open";

const id = z.string().min(1).max(4096);
export const signal = z.object({
  event: z.enum([
    "waiting",
    "needs-input",
    "worker-error",
    "worker-cancelled",
    "worker-idle",
    "worker-closed",
    "worker-archived",
    "turn-changed",
    "worker-stalled",
    "background-ended",
    "head-changed",
    "pull-ready",
    "pull-checks-failed",
    "pull-blocked",
    "pull-closed",
    "pull-merged",
    "job-exited",
    "job-signalled",
    "job-start-failed",
    "deadline",
  ]),
  exitCode: z.number().int().optional(),
});
export type Signal = z.infer<typeof signal>;
export const baseline = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("worker"), workspaceId: id, intent: id, turnId: id.nullable() }),
  z.object({ kind: z.literal("background"), workspaceId: id, intent: id, startedAt: id }),
  z.object({ kind: z.literal("pull"), reason: id }),
  z.object({ kind: z.literal("workspace-job"), root: id }),
]);
export type Baseline = z.infer<typeof baseline>;
const record = z.object({
  id: z.uuid(),
  owner: id,
  requestKey: id,
  projectId: id,
  target: waitTarget,
  deadline: z.iso.datetime(),
  startedAt: z.iso.datetime(),
  baseline,
  status: z.enum(["watching", "ready", "sent", "observed", "unconfirmed", "cancelled", "out-of-scope", "unavailable"]),
  result: signal.optional(),
});
export type WaitRecord = z.infer<typeof record>;
const maxRecords = 192;
const data = z.object({ version: z.literal(1), waits: z.array(record).max(maxRecords) });
export const pending = (r: WaitRecord) => r.status === "watching" || r.status === "ready";
export const missing = (err: unknown) => err instanceof Error && "code" in err && err.code === "ENOENT";

export function readSmallText(path: string, maximum: number): string {
  const fd = openNoFollowSync(path);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximum) throw Error("Invalid Board record");
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const n = readSync(fd, buffer, used, buffer.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== stat.size) throw Error("Board record changed during read");
    return buffer.toString("utf8", 0, used);
  } finally {
    closeSync(fd);
  }
}

export function readSmallJson(path: string, maximum: number): unknown {
  return JSON.parse(readSmallText(path, maximum));
}

export function atomicPrivate(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export class BoardWaitStore {
  private cached?: WaitRecord[];
  constructor(
    readonly directory: string,
    private retired?: (row: WaitRecord) => void,
  ) {}
  all() {
    if (!this.cached) {
      try {
        this.cached = data.parse(readSmallJson(join(this.directory, "waits.json"), 2 * 1024 * 1024)).waits;
      } catch (error) {
        if (!missing(error)) throw error;
        this.cached = [];
      }
    }
    return this.cached;
  }
  save(next: WaitRecord, expected?: WaitRecord) {
    const rows = [...this.all()];
    let removed: WaitRecord | undefined;
    const index = rows.findIndex(r => r.id === next.id);
    if (rows[index] !== expected) return false;
    if (index >= 0) rows[index] = next;
    else {
      if (rows.filter(pending).length >= 24)
        throw Error("대기 한도에 도달했습니다. / The Board already has 24 active waits.");
      if (rows.length >= maxRecords) {
        const oldest = rows.findIndex(r => !pending(r));
        if (oldest >= 0) [removed] = rows.splice(oldest, 1);
      }
      rows.push(next);
    }
    const text = JSON.stringify({ version: 1, waits: rows });
    if (Buffer.byteLength(text) > 2 * 1024 * 1024)
      throw Error("대기 기록 한도에 도달했습니다. / The wait ledger has reached its size limit.");
    atomicPrivate(join(this.directory, "waits.json"), text);
    this.cached = rows;
    if (removed) this.retired?.(removed);
    return true;
  }
}
