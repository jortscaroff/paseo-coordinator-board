import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const defaultFile = home => home && join(home, "paseo-usage.jsonl");
const effort = v => ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(v) ? v : null;
const amount = v => Number.isFinite(v) && v >= 0 ? v : null;
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const opaque = v => typeof v === "string" && v ? createHash("sha256").update(v).digest("hex").slice(0, 24) : null;
const route = v => typeof v === "string" && /^[\w.:-]+(?:\/[\w.:-]+)?$/.test(v) &&
  v.length <= 160 && !/(?:^|\/)(?:sk-|llmgtwy_)/i.test(v) ? v : null;

function json(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function requestInfo(url, init, sessions, start) {
  const body = json(init.body) ?? {};
  const headers = new Headers(init.headers);
  const client = body.client_metadata;
  const name = "x-codex-turn-metadata";
  const meta = { ...json(headers.get(name)), ...json(client?.[name]), ...client };
  const session = opaque(headers.get("thread-id") ?? meta.thread_id ?? meta.session_id ??
    headers.get("session_id") ?? headers.get("x-session-id") ?? headers.get("session-id") ?? body.prompt_cache_key);
  const previous = sessions.get(session);
  const compact = url.pathname.endsWith("/compact") || meta.request_kind === "compaction";
  // The Board has already flattened and restricted the coordinator's tools.
  const coordinator = Array.isArray(body.tools) && body.tools.some(t =>
    t?.name === "plan_board_assignment" || t?.name === "assign_board_worker");
  const role = coordinator ? "coordinator" : compact ? previous?.role ?? "unknown" : "worker";
  return {
    at: new Date(start).toISOString(), session, turn: opaque(meta.turn_id), role,
    gapMs: previous ? Math.max(0, start - previous.end) : null,
    model: route(body.model), effort: effort(body.reasoning?.effort ?? body.reasoning_effort), compaction: compact,
  };
}

function usageFields(usage) {
  const input = usage?.input_tokens_details ?? usage?.prompt_tokens_details;
  return {
    usd: amount(usage?.cost) ?? amount(usage?.cost_details?.total_cost),
    cacheReadUsd: amount(usage?.cost_details?.cached_input_cost),
    cacheWriteUsd: amount(usage?.cost_details?.cache_write_input_cost),
    input: count(usage?.input_tokens),
    cached: count(input?.cached_tokens ?? usage?.cached_input_tokens),
    written: count(input?.cache_write_tokens ?? input?.cache_creation_tokens ?? usage?.cache_write_input_tokens),
    output: count(usage?.output_tokens),
    reasoning: count(usage?.output_tokens_details?.reasoning_tokens),
  };
}

async function append(file, record) {
  const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const handle = await open(file, O_APPEND | O_CREAT | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && (stat.mode & 0o077))) {
      throw Error("Unsafe billing file");
    }
    await handle.appendFile(JSON.stringify(record) + "\n");
  } finally {
    await handle.close();
  }
}

// Inspect one bounded event at a time, passing the original bytes through immediately.
// A canceled stream, malformed reply or oversized terminal event has unknown cost.
function observe(response, finish) {
  const sse = response.headers.get("content-type")?.includes("text/event-stream");
  const decoder = new TextDecoder();
  const max = 2 * 1024 * 1024;
  let pending = "";
  let skipping = false;
  function event(packet) {
    if (!/response\.(completed|failed|incomplete)/.test(packet)) return;
    const data = packet.split("\n").filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trimStart()).join("\n");
    const message = json(data);
    if (["response.completed", "response.failed", "response.incomplete"].includes(message?.type)) {
      finish(message.type.slice(9), message.response);
    }
  }
  const tap = new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      const text = decoder.decode(chunk, { stream: true });
      if (!sse) {
        if (!skipping && pending.length + text.length <= max) pending += text;
        else skipping = true;
        return;
      }
      let from = Math.max(0, pending.length - 1);
      pending += text.replaceAll("\r", "");
      let end;
      while ((end = pending.indexOf("\n\n", from)) >= 0) {
        if (!skipping && end <= max) event(pending.slice(0, end));
        pending = pending.slice(end + 2);
        skipping = false;
        from = 0;
      }
      if (pending.length > max) {
        skipping = true;
        pending = pending.slice(-1);
      }
    },
    flush() {
      pending += decoder.decode();
      if (sse && !skipping) event(pending);
      const reply = sse || skipping ? null : json(pending);
      finish(!response.ok ? "failed" : reply ? "completed" : "unknown", reply);
    },
    cancel() { finish("interrupted"); },
  });
  return new Response(response.body.pipeThrough(tap), response);
}

// Wrap the actual upstream fetch. A provider retry is a separate attempt. Catalog
// discovery, proxy authentication and Board rejections never start a ledger entry.
export function billingMeter(send, file) {
  const sessions = new Map();
  let writes = Promise.resolve();
  let warned = false;
  async function forward(url, init) {
    if (!file || init?.method !== "POST") return send(url, init);
    const target = new URL(url);
    if (!["/v1/responses", "/v1/responses/compact"].includes(target.pathname)) return send(url, init);
    const start = Date.now();
    const info = requestInfo(target, init, sessions, start);
    let recorded = false;
    let response;
    function finish(outcome, reply) {
      if (recorded) return;
      recorded = true;
      const end = Date.now();
      if (info.session) {
        sessions.delete(info.session);
        sessions.set(info.session, { role: info.role, end });
        if (sessions.size > 512) sessions.delete(sessions.keys().next().value);
      }
      const record = {
        ...info, elapsedMs: Math.max(0, end - start), status: response?.status ?? null, outcome,
        ...usageFields(reply?.usage),
      };
      writes = writes.then(() => append(file, record)).catch(() => {
        if (!warned) console.error("게이트웨이 비용 기록 실패 / Could not write private Gateway usage ledger.");
        warned = true;
      });
    }
    try {
      response = await send(url, init);
    } catch (error) {
      finish("interrupted");
      throw error;
    }
    if (!response.body) {
      finish(response.ok ? "unknown" : "failed");
      return response;
    }
    return observe(response, finish);
  }
  return { forward, flush: () => writes };
}

export function localBilling(send = fetch, env = process.env) {
  return billingMeter(send, env.PASEO_GATEWAY_BILLING === "0" ? null : defaultFile(env.CODEX_HOME));
}

export async function summary(file) {
  const groups = new Map();
  let invalid = 0;
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    const r = json(line);
    if (!["coordinator", "worker", "unknown"].includes(r?.role) || !Object.hasOwn(r, "usd")) {
      invalid++;
      continue;
    }
    const model = route(r.model);
    const level = effort(r.effort);
    const key = JSON.stringify([r.role, model, level]);
    if (!groups.has(key)) groups.set(key, {
      role: r.role, model, effort: level, requests: 0, compactions: 0, unknownCost: 0, knownUsd: null,
      cached: null, written: null,
    });
    const g = groups.get(key);
    g.requests++;
    if (r.compaction === true) g.compactions++;
    if (amount(r.usd) === null) g.unknownCost++;
    else g.knownUsd = (g.knownUsd ?? 0) + r.usd;
    for (const name of ["cached", "written"]) {
      if (count(r[name]) !== null) g[name] = (g[name] ?? 0) + r[name];
    }
  }
  const all = [...groups.values()];
  return {
    requests: all.reduce((sum, g) => sum + g.requests, 0),
    knownUsd: all.reduce((sum, g) => g.knownUsd === null ? sum : (sum ?? 0) + g.knownUsd, null),
    unknownCost: all.reduce((sum, g) => sum + g.unknownCost, 0),
    invalid, groups: all,
  };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await summary(process.argv[2] || defaultFile(process.env.CODEX_HOME)), null, 2));
  } catch {
    console.error("비용 기록을 읽을 수 없습니다. / Cannot read ledger. node billing.mjs <paseo-usage.jsonl>");
    process.exitCode = 1;
  }
}
