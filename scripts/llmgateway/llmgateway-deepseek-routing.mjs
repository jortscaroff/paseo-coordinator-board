import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const gatewayOrigin = 'https://api.llmgateway.io';
const catalogUrl = `${gatewayOrigin}/v1/models?mapped=true`;
const blockedProvider = 'together-ai';
const responsePaths = new Set(['/v1/responses', '/v1/responses/compact']);
const hopHeaders = new Set([
    'accept-encoding', 'connection', 'content-encoding', 'content-length', 'expect', 'host', 'keep-alive',
    'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function deepSeekModel(value) {
    if (typeof value !== 'string') return null;
    const id = value.trim().toLowerCase();
    const separator = id.indexOf('/');
    const model = id.slice(separator + 1);
    return /^deepseek(?:[-_.]|$)/.test(model) ? { model, provider: id.slice(0, Math.max(0, separator)) } : null;
}

function routingError(status, message) {
    return Response.json({ error: { message, type: 'paseo_gateway_routing_error' } }, { status });
}

function headerCopy(entries) {
    const headers = new Headers();
    for (const [name, value] of entries) {
        if (typeof value === 'string' && !hopHeaders.has(name.toLowerCase())) headers.set(name, value);
    }
    return headers;
}

export function createDeepSeekFetch(send = fetch) {
    let catalog;
    let catalogExpires = 0;
    let loadingCatalog;
    const providerBySession = new Map();

    async function readCatalog(authorization) {
        if (catalog && Date.now() < catalogExpires) return catalog;
        loadingCatalog ??= (async () => {
            try {
                const result = await send(catalogUrl, {
                    method: 'GET', headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(10000),
                });
                if (!result.ok) throw new Error(`Catalog HTTP ${result.status}`);
                const { data } = await result.json();
                if (!Array.isArray(data)) throw new Error('Invalid gateway catalog');
                catalog = data;
                catalogExpires = Date.now() + 60000;
                return catalog;
            } finally {
                loadingCatalog = undefined;
            }
        })();
        return loadingCatalog;
    }

    return async (url, init) => {
        const body = init.body && JSON.parse(init.body);
        const requested = deepSeekModel(body?.model);
        if (!requested) return send(url, init);
        if (requested.provider === blockedProvider) {
            return routingError(400, 'Together AI is disabled for DeepSeek in Paseo. Choose Automatic or another provider.');
        }

        const headers = new Headers(init.headers);
        const allowRetry = headers.get('x-no-fallback') !== 'true';
        // Every submitted DeepSeek request is pinned so the gateway cannot retry on Together AI.
        headers.set('x-no-fallback', 'true');
        if (requested.provider) return send(url, { ...init, headers });

        let rows;
        try {
            rows = await readCatalog(headers.get('authorization'));
        } catch {
            return routingError(503, 'Paseo could not load eligible DeepSeek providers from LLM Gateway.');
        }
        const effort = body.reasoning?.effort ?? body.reasoning_effort;
        const tools = Array.isArray(body.tools) && body.tools.length > 0;
        const session = headers.get('x-session-id') ?? headers.get('session_id') ?? headers.get('session-id')
            ?? body.client_metadata?.thread_id ?? body.prompt_cache_key;
        const sessionKey = typeof session === 'string' && JSON.stringify([session, requested.model]);
        const prior = sessionKey && providerBySession.get(sessionKey);
        const candidates = rows.flatMap(row => {
            const route = deepSeekModel(row?.id);
            const mapping = row?.providers?.[0];
            if (!route?.provider || route.provider === blockedProvider || route.model !== requested.model
                || mapping?.providerId !== route.provider || (tools && !mapping.tools)) return [];
            const efforts = mapping.reasoning_efforts;
            if (effort && Array.isArray(efforts) && !efforts.includes(effort)) return [];
            return [{ id: row.id, rank: row.id === prior ? 0 : effort && !Array.isArray(efforts) ? 2 : 1 }];
        }).sort((a, b) => a.rank - b.rank);
        if (!candidates.length) return routingError(400, 'No eligible DeepSeek provider is available for this request.');

        const attempts = candidates.slice(0, allowRetry ? 3 : 1);
        for (const [index, { id }] of attempts.entries()) {
            let result;
            try {
                result = await send(url, { ...init, headers, body: JSON.stringify({ ...body, model: id }) });
            } catch (error) {
                if (init.signal?.aborted || index === attempts.length - 1) throw error;
                continue;
            }
            if (result.ok && sessionKey) {
                providerBySession.delete(sessionKey);
                providerBySession.set(sessionKey, id);
                if (providerBySession.size > 128) providerBySession.delete(providerBySession.keys().next().value);
            }
            const retryable = [408, 410, 429].includes(result.status) || result.status >= 500;
            if (!retryable || index === attempts.length - 1) return result;
            await result.body?.cancel().catch(() => {});
        }
    };
}

export async function startLocalGateway({ token, apiKey, send = fetch }) {
    const localAuthorization = Buffer.from(`Bearer ${token}`);
    const sendWithPolicy = createDeepSeekFetch(send);
    const server = createServer(async (request, response) => {
        const abort = new AbortController();
        response.once('close', () => abort.abort());
        let result;
        try {
            const received = Buffer.from(request.headers.authorization ?? '');
            const { pathname, search } = new URL(request.url, gatewayOrigin);
            if (received.length !== localAuthorization.length || !timingSafeEqual(received, localAuthorization)) {
                result = routingError(401, 'Paseo LLM Gateway authorization failed.');
            } else if (request.method === 'GET' && pathname === '/v1/models') {
                result = await send(`${gatewayOrigin}${pathname}${search}`, {
                    headers: { authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: abort.signal,
                });
            } else if (request.method === 'POST' && responsePaths.has(pathname)) {
                const chunks = [];
                for await (const chunk of request) chunks.push(chunk);
                const headers = headerCopy(Object.entries(request.headers));
                headers.set('authorization', `Bearer ${apiKey}`);
                result = await sendWithPolicy(`${gatewayOrigin}${pathname}${search}`, {
                    method: 'POST', headers, body: Buffer.concat(chunks).toString('utf8'),
                    redirect: 'error', signal: abort.signal,
                });
            } else {
                result = routingError(404, 'Paseo LLM Gateway supports model discovery and the Responses API.');
            }
        } catch (error) {
            if (abort.signal.aborted) return;
            result = error instanceof SyntaxError ? routingError(400, 'Invalid Responses request JSON.')
                : routingError(502, 'Paseo could not reach LLM Gateway.');
        }

        if (abort.signal.aborted) return;
        response.writeHead(result.status, Object.fromEntries(headerCopy(result.headers)));
        if (result.body) await pipeline(Readable.fromWeb(result.body), response).catch(() => response.destroy());
        else response.end();
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        close: () => new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
        }),
    };
}
