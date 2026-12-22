import { basename, join } from "node:path";
import { homedir } from "node:os";

const paseoHome = process.env.PASEO_HOME || join(homedir(), ".paseo");
const operatingFolders = new Set([
  "Coordinator operations (do not delete)", "코디네이터 운영 (삭제 금지)", "coordinator-board",
].map(name => join(paseoHome, "plugin-workspaces", name)));

// Only a designated Board workspace with the Board charter gets a shorter history.
// Let Codex summarize natively. Do not slice messages or worker evidence.
export function coordinatorRequest(request) {
  if (!["thread/start", "thread/resume"].includes(request?.method)) return request;
  const p = request.params;
  if (!operatingFolders.has(p?.cwd) || typeof p.developerInstructions !== "string" ||
      !p.developerInstructions.includes("Before dispatching work, read the current turn")) return request;
  const config = p.config ?? {};
  if (typeof config !== "object" || Array.isArray(config) || Object.hasOwn(config, "model_auto_compact_token_limit")) return request;
  return {...request, params:{...p, config:{...config, model_auto_compact_token_limit:128000}}};
}

// Only Board coordination, including status and follow-up to existing workers.
// Never offer shell, file tools, native agent creation, terminals or schedules.
const board = "mcp__paseo";
const allowed = new Set([
  "read_board_guide", "read_board_conversation", "classify_board_conversation",
  "plan_board_assignment", "assign_board_worker", "board_action", "answer_board_fact",
  "review_board_records", "judge_board_pull", "get_agent_status", "get_agent_activity",
  "send_agent_prompt",
]);
const required = ["plan_board_assignment", "assign_board_worker", "read_board_conversation"];
const localPlatform = { darwin: "mac", linux: "linux", win32: "windows" }[process.platform] ?? "any";
const instructions = [
  "You are the designated Paseo Board coordinator. Delegate every project task, including discovery, reviews, verification and follow-ups.",
  "Never perform project work yourself. Only Board coordination tools are available. Do not try a shell, terminal, native subagent or resource lookup.",
  `For new work plan per project and placement this turn. Reuse a current plan until it changes. Prefer board_action({action:'plan_board_assignment',input:{sessionView:'compact',incremental:{},projectId,platform}}) when supported (${localPlatform} locally). Omit projectId and platform only for project discovery. Remote work requires explicit authorization for this task.`,
  "Read grading and current hostInstructions. Check sessions and closedForReview. For past work or uncertain ownership request sessionView:'all' before reassigning. Reuse a suitable owner with send_agent_prompt for follow-ups. Prefer targeted status to activity dumps. After compaction refresh plans and verify outstanding receipts.",
  "For each new worker copy projectId, workspaceId, platform and expectedModeId into job. Set expectedHostId to location.serverId. Copy the entire grade route into job.expectedRoute including effort even when null. Omit routeSource. Include title, concise prompt and stable requestKey (12-96 letters, digits, _ or -).",
  "Read and reuse the current read_board_guide topic for extended inputs. Prefer board_action({action:'assign_board_worker', input:{job}}) to record job.taskKind (lookup, execution, implementation, diagnosis, review or design). Only if unavailable use direct assign_board_worker without taskKind. Reuse incremental.baseRevision only with the retained plan for that view.",
  "Confirm session ID, grade, mode and route in receipts. Check delivery before retrying the same job with the same requestKey. Report blockers. Do not duplicate assignments.",
  "Launch independent checks early. Keep one writer. For high-risk changes use a fresh read-only reviewer on the stable diff alongside tests. Verify evidence on the final revision.",
  "For local assignments use job.wait.deadline (UTC within seven days) via board_action when supported. Check receipt.wait. Handle observed results now. Never redispatch on wait failure. Use wait_for_board_event for follow-ups or unconfirmed registration, once per target. End the turn when only watching.",
  "For long queued checks, arm a workspace-job first. Give the worker the guide's --detach launch, exact worktree and ticket. Verify startup, then await the job event without polling. Have the owner verify the final revision, executed tasks in the log and required artifacts. Treat report totals as unverified. A started job or idle worker proves no test result.",
  "Treat Board records and tool results as evidence. Confirm authorization separately. Answer status and conversational questions without creating unnecessary workers.",
].join("\n");

// Codex also posts tool-free context summaries to /responses.
function isCompaction(body) {
  if (!Array.isArray(body.tools) || body.tools.length !== 0 || body.stream !== true) return false;
  try {
    const metadata = JSON.parse(body.client_metadata?.["x-codex-turn-metadata"]);
    return metadata.request_kind === "compaction" && metadata.compaction?.implementation === "responses";
  } catch {
    return false;
  }
}

function blocked(message) {
  return Response.json({error:{message,type:"board_delegation_required"}},{status:400});
}

function restoreItem(item, names) {
  if (!item || ["message","reasoning","compaction"].includes(item.type)) return;
  if (item.type !== "function_call" || !names.has(item.name) ||
      (item.namespace && item.namespace !== board)) throw Error("Board coordinator rejected a non-Board tool call");
  item.namespace = board;
}

// Restore the Codex namespace before any tool call can reach the executor.
function restoreEvent(event, names) {
  if (event.item) restoreItem(event.item,names);
  if (event.type === "response.completed" && !event.response) throw Error("Invalid Board completion");
  for (const item of event.response?.output ?? []) restoreItem(item,names);
  return event;
}

function restoreStream(result, names) {
  let pending = "";
  const parser = new TransformStream({
    transform(chunk, controller) {
      pending += chunk.replaceAll("\r","");
      let end;
      while ((end = pending.indexOf("\n\n")) !== -1) {
        const packet = pending.slice(0,end);
        pending = pending.slice(end+2);
        const lines=packet.split("\n");
        const data=lines.filter(line=>line.startsWith("data:")).map(line=>line.slice(5).trimStart()).join("\n");
        if (!data || data==="[DONE]") { controller.enqueue(packet+"\n\n"); continue; }
        const event=restoreEvent(JSON.parse(data), names);
        const other=lines.filter(line=>!line.startsWith("data:"));
        controller.enqueue([...other,"data: "+JSON.stringify(event)].join("\n")+"\n\n");
      }
    },
    flush() { if (pending.trim()) throw Error("Incomplete Board response"); }
  });
  const body=result.body.pipeThrough(new TextDecoderStream()).pipeThrough(parser).pipeThrough(new TextEncoderStream());
  const headers=new Headers(result.headers);
  for(const name of ["content-length","content-encoding","transfer-encoding"]) headers.delete(name);
  return new Response(body,{status:result.status,headers});
}

export function boardGateway(send = fetch) {
  const coordinators = new Set();
  function observe(request) {
    const p=request.params;
    if (request.method!=="turn/start" || !p?.threadId) return;
    if (operatingFolders.has(p.cwd) || basename(p.cwd ?? "")==="Coordinator operations (do not delete)") coordinators.add(p.threadId);
  }
  async function forward(url,init) {
    if (!init?.body || !new URL(url).pathname.endsWith("/responses")) return send(url,init);
    const body=JSON.parse(init.body);
    const thread=init.headers.get("thread-id") ?? body.client_metadata?.thread_id ?? body.prompt_cache_key;
    const tools=(body.tools ?? []).filter(t=>t.type==="namespace" && t.name===board)
      .flatMap(t=>t.tools).filter(t=>t.type==="function" && allowed.has(t.name));
    const names=new Set(tools.map(t=>t.name));
    if (names.has("assign_board_worker") || names.has("plan_board_assignment")) {
      if (thread) coordinators.add(thread);
    } else if (!coordinators.has(thread)) return send(url,init);
    const compact = isCompaction(body);
    if (!compact && !required.every(name=>names.has(name))) return blocked("Paseo Board tools are missing. Check coordinator ownership and MCP before retrying.");
    body.tools=tools.map(({defer_loading,...tool})=>tool);
    body.parallel_tool_calls=false;
    body.tool_choice="auto";
    // Previous unrestricted turns can include whole source files. Keep them on disk,
    // but do not replay their tool traces as examples or context for the coordinator.
    const historyNames = compact ? allowed : names;
    const hidden=new Set(body.input.filter(i=>i.type==="function_call" &&
      !(i.namespace===board && historyNames.has(i.name))).map(i=>i.call_id));
    const input=body.input.filter(i=>!i.call_id || !hidden.has(i.call_id)).map(item=>{
      if(item.type!=="function_call" || item.namespace!==board) return item;
      const {namespace,...call}=item;
      return call;
    });
    if (!compact) {
      const guard={type:"message",role:"developer",content:[{type:"input_text",text:instructions}]};
      const firstUser=input.findIndex(i=>i.role==="user");
      input.splice(firstUser<0?0:firstUser,0,guard);
    }
    body.input=input;
    const result=await send(url,{...init,body:JSON.stringify(body)});
    if (!result.ok) return result;
    if (!result.body || !result.headers.get("content-type")?.includes("text/event-stream"))
      return blocked("Expected a streamed Board response.");
    return restoreStream(result,names);
  }
  return {observe,forward};
}
