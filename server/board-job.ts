import { createHash } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { atomicPrivate, missing, readSmallJson, readSmallText, type Signal, type WaitRecord } from "./board-wait-store";

// The plugin is evaluated as an in-memory bundle. Install this fixed command runner beside its
// tickets; only the invoking worker supplies argv. The plugin server never executes the command.
const program = String.raw`import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

function readRecord(path,limit) {
  const statBefore=lstatSync(path,{bigint:true});
  if (!statBefore.isFile()) throw Error("Invalid Board record");
  const fd=openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat=fstatSync(fd,{bigint:true});
    if (stat.ino!==statBefore.ino || !stat.isFile() || stat.size>BigInt(limit)) throw Error("Invalid Board record");
    const size=Number(stat.size), buffer=Buffer.alloc(size+1);
    let used=0;
    while (used<buffer.length) {
      const n=readSync(fd,buffer,used,buffer.length-used,null);
      if (!n) break;
      used+=n;
    }
    if (used!==size) throw Error("Board record changed");
    return JSON.parse(buffer.toString("utf8",0,used));
  } finally { closeSync(fd); }
}
try {
  const [path,separator,command,...args]=process.argv.slice(2);
  if (!path || separator!=="--" || !command) throw Error("Expected TICKET -- PROGRAM [ARGS]");
  const ticket=readRecord(path,16384);
  if (ticket.version!==1 || !/^[a-f0-9-]{36}$/.test(ticket.id) || basename(path)!=="job-"+ticket.id+".json" ||
      realpathSync(process.cwd())!==ticket.root) throw Error("Wrong workspace or ticket");
  // Exclusive claims serialize simultaneous launches and cancellation. A retried command cannot run twice.
  closeSync(openSync(path+".claim","wx",0o600));
  const folder=dirname(path), ledger=readRecord(join(folder,"waits.json"),2*1024*1024);
  const scope=readRecord(join(folder,"scope.json"),4*1024*1024);
  const wait=ledger.version===1 && ledger.waits.find(w=>w.id===ticket.id);
  if (!wait || wait.status!=="watching" || wait.target.kind!=="workspace-job" || wait.baseline.root!==ticket.root ||
      scope.coordinator!==wait.owner || !scope.projects.includes(wait.projectId) || wait.deadline!==ticket.deadline ||
      !(Date.parse(ticket.deadline)>Date.now())) throw Error("Cancelled, expired or out-of-scope ticket");
  const child = spawn(command,args,{cwd:ticket.root,shell:false,stdio:"inherit"});
  const forward = signal => { if (!child.killed) child.kill(signal); };
  const terminate = () => forward("SIGTERM");
  const interrupt = () => forward("SIGINT");
  process.on("SIGTERM",terminate);
  process.on("SIGINT",interrupt);
  const result = await new Promise(resolve => {
    child.once("error", () => resolve({event:"job-start-failed"}));
    child.once("exit", (code) => resolve(code === null ? {event:"job-signalled"} : {event:"job-exited",exitCode:code}));
  });
  process.off("SIGTERM",terminate);
  process.off("SIGINT",interrupt);
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify({id:ticket.id,...result}),{flag:"wx",mode:0o600});
  renameSync(temp,path + ".result");
  process.exitCode = result.exitCode ?? 1;
} catch (error) {
  process.stderr.write("보드 작업 실패 / Board job failed. " + error.message + "\n");
  process.exitCode = 1;
}
`;
const runner = "run-job-" + createHash("sha256").update(program).digest("hex").slice(0, 12) + ".mjs";
export const jobTicket = (directory: string, id: string) => join(directory, "job-" + id + ".json");
export function prepareJob(directory: string, row: WaitRecord) {
  if (row.baseline.kind !== "workspace-job") return undefined;
  const path = jobTicket(directory, row.id),
    script = join(directory, runner);
  let matches = false;
  try {
    matches = readSmallText(script, 16384) === program;
  } catch {
    /* Missing or replaced helper. */
  }
  if (!matches) atomicPrivate(script, program);
  if (!existsSync(path))
    atomicPrivate(path, JSON.stringify({ version: 1, id: row.id, root: row.baseline.root, deadline: row.deadline }));
  return { runner: script, ticket: path, cwd: row.baseline.root };
}
export function revokeUnstartedJob(directory: string, row: WaitRecord) {
  if (row.target.kind !== "workspace-job") return;
  try {
    writeFileSync(jobTicket(directory, row.id) + ".claim", "cancelled", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}
export function retireJob(directory: string, row: WaitRecord) {
  if (row.target.kind !== "workspace-job") return;
  const path = jobTicket(directory, row.id);
  for (const suffix of ["", ".claim", ".result"]) {
    try {
      rmSync(path + suffix, { force: true });
    } catch {
      /* File retention does not change delivery. */
    }
  }
}

const result = z.discriminatedUnion("event", [
  z.strictObject({ id: z.uuid(), event: z.literal("job-exited"), exitCode: z.number().int() }),
  z.strictObject({ id: z.uuid(), event: z.literal("job-signalled") }),
  z.strictObject({ id: z.uuid(), event: z.literal("job-start-failed") }),
]);
export function readJob(directory: string, id: string): Signal {
  try {
    const raw = result.parse(readSmallJson(jobTicket(directory, id) + ".result", 4096));
    if (raw.id !== id) throw Error("Wrong job receipt");
    return raw.event === "job-exited" ? { event: raw.event, exitCode: raw.exitCode } : { event: raw.event };
  } catch (error) {
    if (!missing(error)) throw error;
    return { event: "waiting" };
  }
}
