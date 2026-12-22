import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { boardGateway, coordinatorRequest } from "./board-gateway.mjs";

const paseoHome = process.env.PASEO_HOME || join(homedir(), ".paseo");

const route="https://example.invalid/v1/responses";
const fn=name=>({type:"function",name});
const base=["plan_board_assignment","assign_board_worker","read_board_conversation","board_action"];
const ns={type:"namespace",name:"mcp__paseo",tools:[...base,"create_agent","create_terminal","send_terminal_keys","create_schedule"].map(fn)};
const options=(id="owner",tools=[ns])=>({headers:new Headers({"thread-id":id}),
  body:JSON.stringify({input:[{role:"user",type:"message",content:"test"}],tools})});
const stream=items=>{
 const data=items.map(item=>"data: "+JSON.stringify({type:"response.output_item.done",item})+"\r\n\r\n").join("")+
 'data: '+JSON.stringify({type:"response.completed",response:{output:items}})+'\n\n';
 return new Response(new ReadableStream({start(c){for(const b of Buffer.from(data))c.enqueue(Uint8Array.of(b));c.close()}}),
 {headers:{"content-type":"text/event-stream","content-length":"123"}});
};
test("worker requests stay byte for byte identical even on a shared transport",async()=>{
 const worker=options("worker",[fn("exec_command"),{...ns,tools:[fn("report_to_board")]}]);
 const api=boardGateway((url,args)=>{assert.equal(args,worker);return "unchanged"});
 api.observe({method:"turn/start",params:{threadId:"owner",cwd:"/test/Coordinator operations (do not delete)"}});
 assert.equal(await api.forward(route,worker),"unchanged");
});
test("missing coordinator tools block the model request without affecting workers",async()=>{
 const api=boardGateway(()=>assert.fail("should not be called"));
 api.observe({method:"turn/start",params:{threadId:"owner",cwd:"/test/Coordinator operations (do not delete)"}});
 assert.equal((await api.forward(route,options("owner",[fn("exec_command")]))).status,400);
 assert.equal((await api.forward(route,options("other",[{...ns,tools:[fn(base[0])]}]))).status,400);
});
test("only coordination tools cross the gateway and Board calls round trip across split UTF-8 SSE",async()=>{
 const args=options("one",[fn("exec_command"),fn("apply_patch"),fn("web_search"),{type:"namespace",name:"multi_agent_v1",tools:[fn("spawn_agent")]},ns]);
 const body=JSON.parse(args.body);
 body.input.push({type:"function_call",name:"exec_command",call_id:"shell"},{type:"function_call_output",call_id:"shell",output:"private output"},{type:"function_call",namespace:ns.name,name:base[0],call_id:"plan"});
 args.body=JSON.stringify(body);
 const api=boardGateway((url,init)=>{
   const actual=JSON.parse(init.body);
   assert.deepEqual(actual.tools.map(t=>t.name),base);
   assert.equal(actual.input.at(-1).namespace,undefined);
   assert.equal(actual.input.at(-1).name,base[0]);
   assert(!init.body.includes("private output"));
   const guide=actual.input.find(i=>i.role==="developer").content[0].text;
   for(const phrase of ["sessionView:'compact'","closedForReview","sessionView:'all'","incremental.baseRevision","job.wait.deadline","Never redispatch","workspace-job","--detach","required artifacts"]) {
     assert(guide.includes(phrase));
   }
   return stream([{type:"function_call",name:base[1],arguments:"작업"}]);
 });
 const res=await api.forward(route,args);
 assert.equal(res.headers.get("content-length"),null);
 const events=(await res.text()).trim().split("\n\n").map(x=>JSON.parse(x.slice(6)));
 assert.equal(events[0].item.namespace,ns.name);
 assert.equal(events[1].response.output[0].namespace,ns.name);
 assert.equal(events[0].item.arguments,"작업");
 assert.equal((await api.forward(route,options("one",[]))).status,400);
});
for(const item of [{type:"function_call",name:"exec_command"},{type:"function_call",name:"create_agent"},{type:"custom_tool_call",name:"apply_patch"},{type:"function_call",namespace:"other",name:base[0]},{type:"local_shell_call"}]) {
 test("blocks forged output "+(item.name??item.type),async()=>{
  const api=boardGateway(()=>stream([item]));
  await assert.rejects((await api.forward(route,options())).text(),/rejected/);
 });
}

const checkpoint = "Summarize the current task for resumption.";
function compactRequest() {
  const request = options("owner", []);
  request.body = JSON.stringify({
    client_metadata: {"x-codex-turn-metadata": JSON.stringify({request_kind:"compaction",compaction:{implementation:"responses"}})},
    stream: true, tools: [], parallel_tool_calls: false, tool_choice: "auto",
    input: [
      {type:"function_call",namespace:ns.name,name:base[0],call_id:"plan"},
      {type:"function_call_output",call_id:"plan",output:"project plan"},
      {type:"function_call",name:"exec_command",call_id:"shell"},
      {type:"function_call_output",call_id:"shell",output:"private output"},
      {type:"message",role:"user",content:[{type:"input_text",text:checkpoint+"\n\nInclude:\n- Current progress"}]},
    ]
  });
  return request;
}
test("a tool-free context checkpoint preserves Board history and cannot execute calls", async () => {
  let forged = false;
  const api = boardGateway((url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.tools, []);
    assert(!init.body.includes("private output"));
    assert(init.body.includes("project plan"));
    assert(!init.body.includes("Delegate every project task"));
    return stream([forged ? {type:"function_call",name:base[1]} : {type:"message",role:"assistant"}]);
  });
  api.observe({method:"turn/start",params:{threadId:"owner",cwd:"/test/Coordinator operations (do not delete)"}});
  const result = await api.forward(route,compactRequest());
  assert.equal(result.status,200);
  await result.text();
  forged = true;
  await assert.rejects((await api.forward(route,compactRequest())).text(),/rejected/);
  for (const edit of [b=>b.tools.push(fn("exec_command")),b=>delete b.client_metadata,b=>b.client_metadata["x-codex-turn-metadata"]="invalid",b=>b.client_metadata["x-codex-turn-metadata"]=JSON.stringify({request_kind:"turn"})]) {
    const req=compactRequest();
    const body=JSON.parse(req.body);
    edit(body);
    req.body=JSON.stringify(body);
    assert.equal((await api.forward(route,req)).status,400);
  }
});

const startup = {
  cwd: join(paseoHome, "plugin-workspaces", "Coordinator operations (do not delete)"),
  developerInstructions: "Before dispatching work, read the current turn's plan and its grading and host instructions.",
  config: { model_provider: "llmgateway", mcp_servers: { paseo: {} } }
};
test("compact long Board sessions earlier without replacing other config or changing workers", () => {
  for (const method of ["thread/start", "thread/resume"]) {
    const original = {id:1, method, params:startup};
    const configured = coordinatorRequest(original);
    assert.deepEqual(configured.params.config,{...startup.config,model_auto_compact_token_limit:128000});
    assert.equal(startup.config.model_auto_compact_token_limit,undefined);
    for (const overrides of [
      {cwd:"/other/Coordinator operations (do not delete)"}, {developerInstructions:undefined},
      {config:{model_auto_compact_token_limit:90000}}, {config:"invalid"}
    ]) {
      const request={...original,params:{...startup,...overrides}};
      assert.equal(coordinatorRequest(request),request);
    }
  }
  for (const method of ["turn/start","thread/fork","initialize"]) {
    const request={id:1,method,params:startup};
    assert.equal(coordinatorRequest(request),request);
  }
});
test("dispatch instructions preserve nullable effort, exact routes, ownership and event waits",async()=>{
  const api=boardGateway((url,init)=>{
    const body=JSON.parse(init.body);
    const message=body.input.find(i=>i.role==="developer").content[0].text;
    for(const part of ["effort", "null", "taskKind", "requestKey", "expectedHostId", "wait_for_board_event", "fresh", "receipt"]) assert.ok(message.includes(part),part);
    assert.equal(body.parallel_tool_calls,false);
    return stream([]);
  });
  await (await api.forward(route,options())).text();
});
test("cold starts in every Board folder enforce tools and filter first compactions",async()=>{
  for(const dir of ["Coordinator operations (do not delete)","코디네이터 운영 (삭제 금지)","coordinator-board"]) {
    const api=boardGateway((url,init)=>{
      assert.ok(!init.body.includes("private output"));
      return stream([]);
    });
    api.observe({method:"turn/start", params:{threadId:"owner",cwd:join(paseoHome,"plugin-workspaces",dir)}});
    await (await api.forward(route,compactRequest())).text();
    assert.equal((await api.forward(route,options("owner",[]))).status,400);
  }
});

test("the loopback proxy authenticates locally and streams only Board calls for the coordinator", async t => {
  const { startLocalGateway } = await import("./llmgateway-deepseek-routing.mjs");
  const sent = [];
  const board = boardGateway((url, init) => {
    sent.push({ url, auth: init.headers.get("authorization"), body: JSON.parse(init.body) });
    return stream([{ type: "function_call", name: base[0], arguments: "{}" }]);
  });
  const proxy = await startLocalGateway({ token: "local-test", apiKey: "upstream-test", send: board.forward });
  t.after(() => proxy.close());
  const send = token => fetch(proxy.baseUrl + "/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "thread-id": "owner" },
    body: options().body,
  });
  const denied = await send("unknown");
  assert.equal(denied.status, 401);
  await denied.text();
  assert.equal(sent.length, 0);
  const response = await send("local-test");
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"namespace":"mcp__paseo"/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].auth, "Bearer upstream-test");
  assert.deepEqual(sent[0].body.tools.map(tool => tool.name), base);
});
