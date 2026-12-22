import { createHash } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { gradleEvidence } from "./gradle-evidence";
import { atomicPrivate, missing, readSmallJson, readSmallText, type Signal, type WaitRecord } from "./board-wait-store";

// The plugin is evaluated as an in-memory bundle. Install this fixed command runner beside its
// tickets; only the invoking worker supplies argv. The plugin server never executes the command.
const program = String.raw`import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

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
${gradleEvidence}

function save(path, value) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value), {flag:"wx", mode:0o600});
  renameSync(temp,path);
}

const gitEnv = {...process.env,GIT_TERMINAL_PROMPT:"0",GIT_OPTIONAL_LOCKS:"0"};
for (const key of ["GIT_DIR","GIT_WORK_TREE","GIT_COMMON_DIR","GIT_INDEX_FILE"]) delete gitEnv[key];
function git(cwd,...args) {
  return execFileSync("git",args,{cwd,env:gitEnv,timeout:10000,maxBuffer:8*1024*1024,
    windowsHide:true,stdio:["ignore","pipe","ignore"],shell:false});
}
function revision(cwd,...args) {
  return git(cwd,"rev-parse",...args).toString().trimEnd();
}
function linkedRoot(root, path) {
  if (!isAbsolute(path)) throw Error("Expected absolute worktree path");
  const target=realpathSync(path);
  const roots=git(root,"worktree","list","--porcelain","-z").toString().split("\0\0");
  const common=cwd=>realpathSync(revision(cwd,"--path-format=absolute","--git-common-dir"));
  if (!roots.some(row=>row.split("\0",1)[0]==="worktree "+target) ||
      common(root)!==common(target) || realpathSync(revision(target,"--show-toplevel"))!==target)
    throw Error("Expected registered Git worktree");
  return target;
}
function snapshot(cwd) {
  let head=null;
  try {
    head=revision(cwd,"HEAD");
    const hash=createHash("sha256").update(head);
    hash.update(git(cwd,"diff","--binary","--no-ext-diff","--no-textconv","HEAD","--"));
    const names=git(cwd,"ls-files","--others","--exclude-standard","-z").toString().split("\0").filter(Boolean);
    if (names.length>512) throw Error("Untracked file limit");
    let left=16*1024*1024;
    for (const name of names.sort()) {
      const path=join(cwd,name);
      const stat=lstatSync(path);
      if (!stat.isFile() || (left-=stat.size)<0) throw Error("Untracked file limit");
      hash.update(JSON.stringify([name,stat.mode,stat.size])).update(readFileSync(path));
    }
    return {head,tree:hash.digest("hex")};
  } catch {return {head,tree:null};}
}

// Only the supervisor can acquire the ticket. A disconnected caller can inspect
// the same ticket without having to guess whether the build started.
async function detach() {
  const monitor=spawn(process.execPath,process.argv.slice(1),{
    detached:true,windowsHide:true,shell:false,stdio:["ignore","ignore","ignore","ipc"]
  });
  const info=await new Promise((resolve,reject)=>{
    monitor.once("message",resolve);
    monitor.once("error",reject);
    monitor.once("exit",()=>reject(Error("Could not confirm launch. Inspect the ticket before retrying.")));
  });
  monitor.unref();
  if (info.status!=="started") throw Error(info.error);
  process.stdout.write(JSON.stringify(info)+"\n");
}
function notify(info) {
  if (!process.connected) return;
  process.send(info,()=>{ if (process.connected) process.disconnect(); });
}

async function run() {
  const [path,...argv]=process.argv.slice(2);
  const detached=argv[0]==="--detach";
  if (detached) argv.shift();
  let worktree;
  if (detached && argv[0]==="--worktree") {
    argv.shift();
    worktree=argv.shift();
  }
  const [separator,command,...args]=argv;
  if (!path || separator!=="--" || !command) throw Error("Expected TICKET [--detach] -- PROGRAM [ARGS]");
  const gradle=detached && basename(command)==="gradle-queue";
  if (worktree!==undefined && !gradle) throw Error("Linked checks require gradle-queue");
  if (gradle && (!args.length || args.some(arg=>/^--(watch|status|history|cancel|queue-help|stop)(=|$)/.test(arg))))
    throw Error("Expected queue tasks");
  if (gradle && args.some(arg=>/^(?:-[pbc]|--(?:project-dir|settings-file|build-file|include-build)(?:=|$))/.test(arg)))
    throw Error("Choose the checkout with --worktree instead of changing the Gradle project");
  if (detached && !process.send) return detach();
  const ticket=readRecord(path,16384);
  if (ticket.version!==1 || !/^[a-f0-9-]{36}$/.test(ticket.id) || basename(path)!=="job-"+ticket.id+".json" ||
      realpathSync(process.cwd())!==ticket.root) throw Error("Wrong workspace or ticket");
  function checkScope() {
    const folder=dirname(path), ledger=readRecord(join(folder,"waits.json"),2*1024*1024);
    const scope=readRecord(join(folder,"scope.json"),4*1024*1024);
    const wait=ledger.version===1 && ledger.waits.find(w=>w.id===ticket.id);
    if (!wait || wait.status!=="watching" || wait.target.kind!=="workspace-job" || wait.baseline.root!==ticket.root ||
        scope.coordinator!==wait.owner || !scope.projects.includes(wait.projectId) || wait.deadline!==ticket.deadline ||
        !(Date.parse(ticket.deadline)>Date.now())) throw Error("Cancelled, expired or out-of-scope ticket");
  }
  checkScope();
  const cwd=worktree===undefined ? ticket.root : linkedRoot(ticket.root,worktree);
  const before=gradle ? snapshot(cwd) : null;
  // Cancellation may have won while checking the worktree.
  closeSync(openSync(path+".claim","wx",0o600));
  checkScope();

  const startedAt=Date.now(), log=path+".log", evidence=path+".evidence.json";
  let result={event:"job-start-failed"}, fd;
  try {
    if (detached) fd=openSync(log,"wx",0o600);
    const child=spawn(command,args,{cwd,shell:false,stdio:detached?["ignore",fd,fd]:"inherit",windowsHide:true,
      env:gradle?gitEnv:process.env});
    const terminate=()=>child.kill("SIGTERM"), interrupt=()=>child.kill("SIGINT");
    process.on("SIGTERM",terminate);
    process.on("SIGINT",interrupt);
    result=await new Promise(resolve=>{
      if (detached) child.once("spawn",()=>notify({id:ticket.id,status:"started",log,evidence}));
      child.once("error",()=>resolve({event:"job-start-failed"}));
      child.once("exit",(code)=>resolve(code===null ? {event:"job-signalled"} : {event:"job-exited",exitCode:code}));
    });
    process.off("SIGTERM",terminate);
    process.off("SIGINT",interrupt);
  } finally {
    if (fd!==undefined) closeSync(fd);
    if (detached) {
      const info={id:ticket.id,...result,cwd,startedAt,finishedAt:Date.now(),log,
        commandHash:createHash("sha256").update(JSON.stringify([command,...args])).digest("hex")};
      if (gradle) {
        const after=snapshot(cwd);
        Object.assign(info,{headBefore:before.head,headAfter:after.head,treeBefore:before.tree,treeAfter:after.tree});
        // A previous check can write reports while this one waits for the queue.
        try { info.tests={attribution:"unverified",...collectGradleEvidence(cwd,startedAt)}; }
        catch { info.tests={attribution:"unverified",status:"unavailable"}; }
      }
      try { save(evidence,info); } catch { /* An exit receipt remains distinct from missing evidence. */ }
    }
    save(path+".result",{id:ticket.id,...result});
  }
  if (detached && result.event==="job-start-failed") throw Error("Command could not start");
  process.exitCode=result.exitCode ?? 1;
}
try { await run(); }
catch (error) {
  const message="보드 작업 실패 / Board job failed. "+error.message;
  if (process.connected) notify({status:"failed",error:message});
  else process.stderr.write(message+"\n");
  process.exitCode=1;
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
  return { runner: script, ticket: path, cwd: row.baseline.root, log: path + ".log", evidence: path + ".evidence.json" };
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
  for (const suffix of ["", ".claim", ".result", ".log", ".evidence.json"]) {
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
