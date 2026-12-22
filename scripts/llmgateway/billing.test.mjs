import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { billingMeter, localBilling, summary } from "./billing.mjs";
import { boardGateway } from "./board-gateway.mjs";
import { createDeepSeekFetch, startLocalGateway } from "./llmgateway-deepseek-routing.mjs";

const url = "https://example.invalid/v1/responses";
const sse = { headers: { "content-type": "text/event-stream; charset=utf-8" } };
const canary = "sensitive-fixture-value";
const request = (thread = canary, body = {}) => ({
  method: "POST", headers: new Headers({ "thread-id": thread, authorization: "Bearer " + canary }),
  body: JSON.stringify({ model: "provider/test", reasoning: { effort: "medium" }, input: [{ role: "user", content: canary }],
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ turn_id: canary + "-t" }) }, ...body }),
});
const terminal = (usage, output = []) => "data: " +
  JSON.stringify({ type: "response.completed", response: { output, usage } }) + "\r\n\r\n";
const ns = { type: "namespace", name: "mcp__paseo",
  tools: ["assign_board_worker", "plan_board_assignment", "read_board_conversation"]
    .map(name => ({ type: "function", name })) };

async function fixture(t, send) {
  const dir = await mkdtemp(join(tmpdir(), "gateway-billing-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "usage.jsonl");
  const meter = billingMeter(send, file);
  async function rows() {
    await meter.flush();
    const data = await readFile(file, "utf8");
    assert.ok(!data.includes(canary));
    return data.trimEnd().split("\n").map(line => JSON.parse(line));
  }
  return { ...meter, file, rows };
}

test("split UTF-8 and multiline SSE streams immediately, preserving bytes and counting terminal usage once", async t => {
  let source;
  const input = new ReadableStream({ start(c) { source = c; } });
  const meter = await fixture(t, () => new Response(input, sse));
  const result = await meter.forward(url, request());
  const reader = result.body.getReader();
  const progress = ": pong\r\n\r\ndata: " + JSON.stringify({type:"response.created",response:{usage:{cost:99}}}) + "\n\n";
  source.enqueue(Buffer.from(progress));
  assert.equal(Buffer.from((await reader.read()).value).toString(), progress);
  const usage = {
    cost: 0, cost_details: { cached_input_cost: 0, cache_write_input_cost: 0 }, input_tokens: 123, output_tokens: 20, input_tokens_details: { cached_tokens: 99, cache_write_tokens: 17 },
    output_tokens_details: { reasoning_tokens: 8 }, extra: canary,
  };
  const text = terminal(usage, [{text: "한국어 " + canary}]).replace(',"response"', ',\r\ndata: "response"') +
    terminal({cost: 7}) + "data: [DONE]\n\n";
  for (const b of Buffer.from(text)) source.enqueue(Uint8Array.of(b));
  source.close();
  const bytes = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    bytes.push(next.value);
  }
  assert.equal(Buffer.concat(bytes).toString(), text);
  const rows = await meter.rows();
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.deepEqual([r.usd, r.input, r.output, r.cached, r.written, r.reasoning], [0, 123, 20, 99, 17, 8]);
  assert.equal(r.role, "worker");
  assert.equal(r.effort, "medium");
  assert.deepEqual([r.cacheReadUsd, r.cacheWriteUsd], [0, 0]);
  assert.match(r.session, /^[a-f0-9]{24}$/);
  assert.match(r.turn, /^[a-f0-9]{24}$/);
  assert.ok(r.elapsedMs >= 0);
  assert.equal((await summary(meter.file)).knownUsd, 0);
  if (process.platform !== "win32") assert.equal((await stat(meter.file)).mode & 0o777, 0o600);
});

test("mixed roles and both compaction paths stay separate, including unknown bills and zero", async t => {
  const meter = await fixture(t, (path, init) => {
    if (path.endsWith("/compact")) return Response.json({usage:{cost_details:{total_cost:0.15}}});
    if (init.headers.get("thread-id") === "other") return Response.json({ usage: { cost: -1 }, message: canary });
    return new Response(terminal({cost:0.01}), sse);
  });
  const board = boardGateway(meter.forward);
  await (await board.forward(url, request(canary, { tools: [ns] }))).text();
  await (await board.forward(url, request("other"))).text();
  await (await board.forward(url, request(canary, {
    tools: [], stream: true, client_metadata: { "x-codex-turn-metadata": JSON.stringify({
      request_kind: "compaction", compaction: { implementation: "responses" },
    }) },
  }))).text();
  await (await board.forward(url + "/compact", request("other"))).text();
  await (await board.forward(url + "/compact", request("cold"))).text();
  const rows = await meter.rows();
  assert.deepEqual(rows.map(r=>[r.role,r.compaction,r.usd]),[
    ["coordinator",false,0.01],["worker",false,null],["coordinator",true,0.01],["worker",true,0.15],["unknown",true,0.15],
  ]);
  assert.equal(rows[0].session, rows[2].session);
  assert.notEqual(rows[0].session, rows[1].session);
  assert.equal(rows[0].gapMs, null);
  assert.ok(rows[2].gapMs >= 0);
  const report = await summary(meter.file);
  assert.equal(report.groups.length, 3);
  assert.ok(report.groups.every(g => g.effort === "medium"));
  assert.equal(report.unknownCost, 1);
  assert.equal(report.requests, 5);
  assert.ok(Math.abs(report.knownUsd - 0.32) < 1e-9);
});

test("an upstream retry records two pinned attempts, excluding catalog discovery", async t => {
  const meter = await fixture(t, (path, init) => {
    if (init.method === "GET") return Response.json({data:["first","second"].map(providerId=>({
      id: providerId + "/deepseek-test", providers:[{providerId}],
    }))});
    if (JSON.parse(init.body).model.startsWith("first/")) return new Response(canary, {status:429});
    return Response.json({ usage:{cost:0.02}, result:canary });
  });
  const result = await createDeepSeekFetch(meter.forward)(url, request(canary,{model:"deepseek-test"}));
  assert.equal((await result.json()).result, canary);
  const rows = await meter.rows();
  assert.deepEqual(rows.map(r=>[r.status,r.model,r.usd]),[
    [429,"first/deepseek-test",null], [200,"second/deepseek-test",0.02],
  ]);
});

test("transport and decoding failures retain unknown costs without changing the error or response", async t => {
  const replies = [
    () => {throw Error(canary);},
    () => new Response("data: invalid\n\n",sse),
    () => Response.json({usage:{cost:null}}),
    () => Response.json({usage:{cost:"0.30"}}),
    () => new Response(new ReadableStream({pull(c) {c.error(Error(canary));}}),sse),
    () => new Response(null,{status:204}),
    () => new Response("data: " + "x".repeat(3 * 1024 * 1024) + "\n\n",sse),
  ];
  const meter = await fixture(t, () => replies.shift()());
  await assert.rejects(meter.forward(url, request()), {message:canary});
  assert.equal(await (await meter.forward(url, request())).text(),"data: invalid\n\n");
  await (await meter.forward(url,request())).text();
  await (await meter.forward(url,request())).text();
  await assert.rejects((await meter.forward(url,request())).text(), {message:canary});
  assert.equal((await meter.forward(url,request())).status,204);
  assert.ok((await (await meter.forward(url,request())).text()).length > 3 * 1024 * 1024);
  const rows = await meter.rows();
  assert.equal(rows.length, 7);
  assert.ok(rows.every(r=>r.usd===null));
  const report = await summary(meter.file);
  assert.equal(report.knownUsd, null);
  assert.equal(report.unknownCost, 7);
});

test("a downstream Board rejection still records the upstream bill without exposing rejected tools", async t => {
  const meter = await fixture(t, () => new Response(terminal({cost:0.02},[
    {type:"function_call",name:"exec_command",arguments:canary},
  ]),sse));
  const board = boardGateway(meter.forward);
  await assert.rejects((await board.forward(url,request(canary,{tools:[ns]}))).text(), /rejected/);
  assert.deepEqual((await meter.rows()).map(r=>r.usd), [0.02]);
});

test("unsafe ledger paths fail closed without a second model request", { skip:process.platform === "win32" }, async t => {
  let calls = 0;
  const meter = await fixture(t, () => {calls++;return Response.json({usage:{cost:1}});});
  const target = meter.file + ".private";
  await writeFile(target, canary, {mode:0o600});
  await symlink(target,meter.file);
  const warn = t.mock.method(console,"error",()=>{});
  assert.equal((await (await meter.forward(url,request())).json()).usage.cost,1);
  await meter.flush();
  assert.equal(calls,1);
  assert.equal(await readFile(target,"utf8"),canary);
  assert.equal(warn.mock.callCount(),1);
});

test("the wrapper default meters authenticated loopback calls under CODEX_HOME and supports disabling", async t => {
  const home = await mkdtemp(join(tmpdir(), "gateway-wrapper-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "paseo-usage.jsonl");
  const upstream = () => new Response(terminal({ cost: 0.04 }), sse);
  for (const env of [{}, { CODEX_HOME: home, PASEO_GATEWAY_BILLING: "0" }]) {
    const disabled = localBilling(upstream, env);
    await (await disabled.forward(url, request())).text();
    await disabled.flush();
    await assert.rejects(stat(file), { code: "ENOENT" });
  }
  const meter = localBilling(upstream, { CODEX_HOME: home });
  const board = boardGateway(meter.forward);
  const proxy = await startLocalGateway({ token: "local", apiKey: canary, send: board.forward });
  t.after(() => proxy.close());
  const send = async (thread, tools, token = "local") => {
    const init = request(thread, { tools });
    init.headers.set("authorization", "Bearer " + token);
    const response = await fetch(proxy.baseUrl + "/responses", init);
    await response.text();
    return response.status;
  };
  assert.equal(await send("coordinator", [ns], "denied"), 401);
  assert.equal(await send("coordinator", [ns]), 200);
  assert.equal(await send("coordinator", []), 400);
  assert.equal(await send("worker", []), 200);
  await meter.flush();
  const report = await summary(file);
  assert.equal(report.requests, 2);
  assert.equal(report.knownUsd, 0.08);
  assert.deepEqual(report.groups.map(g => g.role), ["coordinator", "worker"]);
  assert.ok(!(await readFile(file, "utf8")).includes(canary));
});
