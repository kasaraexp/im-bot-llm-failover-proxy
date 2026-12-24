import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { CircuitBreaker } from './circuit-breaker.mjs';

const DEFAULT_RETRY_STATUSES = [408, 429, 500, 502, 503, 504];

const HOP_BY_HOP_REQUEST = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'authorization',
  'x-api-key',
  'accept-encoding',
]);

const HOP_BY_HOP_RESPONSE = new Set([
  'connection',
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'keep-alive',
]);

export function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function buildTargetUrl(baseUrl, reqPath) {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const pathPart = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;
  if (/\/v1$/i.test(cleanBase) && /^\/v1(\/|$|\?)/i.test(pathPart)) {
    return `${cleanBase}${pathPart.slice(3)}`;
  }
  return `${cleanBase}${pathPart}`;
}

export function buildUpstreamHeaders(inHeaders, upstream, reqPath) {
  const out = {};
  for (const [k, v] of Object.entries(inHeaders || {})) {
    const lower = k.toLowerCase();
    if (!HOP_BY_HOP_REQUEST.has(lower) && v !== undefined) {
      out[lower] = Array.isArray(v) ? v.join(', ') : v;
    }
  }

  const apiKey = upstream.apiKey || (upstream.apiKeyEnv ? process.env[upstream.apiKeyEnv] || '' : '');
  const authType = String(upstream.authType || 'auto').toLowerCase();
  const isAnthropicPath = reqPath.includes('/messages') || Boolean(inHeaders?.['anthropic-version']);

  const useAnthropicAuth =
    authType === 'x-api-key' || (authType === 'auto' && isAnthropicPath);

  if (useAnthropicAuth) {
    if (apiKey) out['x-api-key'] = apiKey;
    if (!out['anthropic-version']) {
      out['anthropic-version'] = upstream.anthropicVersion || '2023-06-01';
    }
  } else {
    if (apiKey) out.authorization = `Bearer ${apiKey}`;
  }

  if (upstream.extraHeaders && typeof upstream.extraHeaders === 'object') {
    for (const [k, v] of Object.entries(upstream.extraHeaders)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

export function remapModelPayload(rawBuffer, contentType, upstream) {
  const isJson = String(contentType || '').toLowerCase().includes('application/json');
  if (!rawBuffer || rawBuffer.length === 0 || !isJson) {
    return { body: rawBuffer, requestedModel: null, mappedModel: null };
  }
  try {
    const parsed = JSON.parse(rawBuffer.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.model !== 'string') {
      return { body: rawBuffer, requestedModel: null, mappedModel: null };
    }
    const requestedModel = parsed.model;
    const mappedModel = upstream.modelMap?.[requestedModel] || requestedModel;
    if (mappedModel === requestedModel) {
      return { body: rawBuffer, requestedModel, mappedModel };
    }
    const cloned = { ...parsed, model: mappedModel };
    return {
      body: Buffer.from(JSON.stringify(cloned), 'utf8'),
      requestedModel,
      mappedModel,
    };
  } catch {
    return { body: rawBuffer, requestedModel: null, mappedModel: null };
  }
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export function createFailoverProxy(config = {}) {
  const upstreamsInput = Array.isArray(config.upstreams) ? config.upstreams : [];
  if (upstreamsInput.length === 0) {
    throw new Error('At least one upstream must be configured in "upstreams".');
  }

  const timeoutMs = Number(config.timeoutMs ?? 20000);
  const retryStatuses = new Set(config.retryStatuses || DEFAULT_RETRY_STATUSES);
  const cbDefaults = config.circuitBreaker || {};
  const logger = config.logger || {
    info: () => {},
    warn: () => {},
    error: () => {},
  };

  const startedAt = Date.now();
  const upstreams = upstreamsInput.map((u, idx) => ({
    name: u.name || `upstream_${idx + 1}`,
    baseUrl: normalizeBaseUrl(u.baseUrl),
    apiKey: u.apiKey || '',
    apiKeyEnv: u.apiKeyEnv || '',
    authType: u.authType || 'auto',
    anthropicVersion: u.anthropicVersion || '2023-06-01',
    timeoutMs: u.timeoutMs || timeoutMs,
    modelMap: u.modelMap || {},
    extraHeaders: u.extraHeaders || {},
    breaker: new CircuitBreaker({
      name: u.name || `upstream_${idx + 1}`,
      failureThreshold: u.failureThreshold ?? cbDefaults.failureThreshold ?? 2,
      cooldownMs: u.cooldownMs ?? cbDefaults.cooldownMs ?? 45000,
      now: config.now,
    }),
    stats: {
      requests: 0,
      successes: 0,
      failures: 0,
      failoversFrom: 0,
      totalLatencyMs: 0,
    },
  }));

  const metrics = {
    totalRequests: 0,
    totalSuccesses: 0,
    totalFailovers: 0,
    totalErrors: 0,
    activeStreams: 0,
  };

  function selectUpstreamOrder() {
    const available = [];
    const cooling = [];
    for (const up of upstreams) {
      if (up.breaker.canAttempt()) {
        available.push(up);
      } else {
        cooling.push(up);
      }
    }
    if (available.length > 0) return available;
    // All circuits are open: fall back to the one closest to cooldown expiry so traffic can still recover.
    return cooling.sort((a, b) => a.breaker.cooldownRemainingMs() - b.breaker.cooldownRemainingMs());
  }

  function getHealth() {
    const upstreamStates = upstreams.map(u => {
      const snap = u.breaker.snapshot();
      let host = u.baseUrl;
      try {
        host = new URL(u.baseUrl).host;
      } catch {}
      return {
        name: u.name,
        host,
        state: snap.state,
        healthy: snap.state !== 'open',
        cooldownRemainingMs: snap.cooldownRemainingMs,
        lastError: snap.lastError,
      };
    });
    const healthyCount = upstreamStates.filter(u => u.healthy).length;
    const status =
      healthyCount === upstreamStates.length
        ? 'ok'
        : healthyCount > 0
          ? 'degraded'
          : 'down';
    return {
      status,
      ok: healthyCount > 0,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      healthyUpstreams: healthyCount,
      totalUpstreams: upstreamStates.length,
      upstreams: upstreamStates,
    };
  }

  function getMetrics() {
    return {
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      ...metrics,
      upstreams: upstreams.map(u => ({
        name: u.name,
        requests: u.stats.requests,
        successes: u.stats.successes,
        failures: u.stats.failures,
        failoversFrom: u.stats.failoversFrom,
        avgLatencyMs:
          u.stats.successes > 0 ? Math.round(u.stats.totalLatencyMs / u.stats.successes) : null,
        circuitBreaker: u.breaker.snapshot(),
      })),
    };
  }

  const server = http.createServer(async (req, res) => {
    const reqPath = req.url || '/';

    if (req.method === 'GET' && (reqPath === '/healthz' || reqPath === '/health')) {
      const health = getHealth();
      res.writeHead(health.ok ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify(health, null, 2));
      return;
    }

    if (req.method === 'GET' && reqPath === '/metrics') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(getMetrics(), null, 2));
      return;
    }

    metrics.totalRequests += 1;
    const rawBody =
      req.method === 'GET' || req.method === 'HEAD' ? undefined : await readRequestBody(req);
    const order = selectUpstreamOrder();
    const attemptErrors = [];

    for (let i = 0; i < order.length; i++) {
      const up = order[i];
      const hasNext = i < order.length - 1;
      const targetUrl = buildTargetUrl(up.baseUrl, reqPath);
      const { body, mappedModel } = remapModelPayload(rawBody, req.headers['content-type'], up);
      const headers = buildUpstreamHeaders(req.headers, up, reqPath);
      const ac = new AbortController();
      const t0 = performance.now();
      const timer = setTimeout(() => ac.abort(new Error('UPSTREAM_TIMEOUT')), up.timeoutMs);

      up.stats.requests += 1;

      try {
        const upstreamRes = await fetch(targetUrl, {
          method: req.method,
          headers,
          body,
          signal: ac.signal,
        });

        if (retryStatuses.has(upstreamRes.status)) {
          clearTimeout(timer);
          await upstreamRes.body?.cancel().catch(() => {});
          const reason = `HTTP_${upstreamRes.status}`;
          up.stats.failures += 1;
          up.breaker.recordFailure(reason);
          attemptErrors.push({ upstream: up.name, reason });

          if (hasNext) {
            up.stats.failoversFrom += 1;
            metrics.totalFailovers += 1;
            logger.warn(
              `[failover] ${up.name} returned ${reason} -> trying ${order[i + 1].name}`,
            );
            continue;
          }
          metrics.totalErrors += 1;
          res.writeHead(upstreamRes.status, {
            'content-type': 'application/json',
            'x-failover-upstream': up.name,
            'x-failover-attempts': String(i + 1),
          });
          res.end(
            JSON.stringify({
              error: {
                message: `All upstreams failed; last status ${upstreamRes.status}`,
                attempts: attemptErrors,
              },
            }),
          );
          return;
        }

        const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
        const isSse = contentType.includes('text/event-stream');

        // Read the first chunk BEFORE committing HTTP status to the client.
        // If an SSE or JSON upstream stalls or resets before sending byte 1, we can still fail over cleanly.
        let reader = null;
        let firstChunk = null;
        if (upstreamRes.body) {
          reader = upstreamRes.body.getReader();
          const first = await reader.read();
          if (first.done && isSse) {
            throw new Error('EMPTY_SSE_STREAM');
          }
          if (!first.done) firstChunk = first.value;
        }

        clearTimeout(timer);
        const latencyMs = Math.round(performance.now() - t0);
        up.stats.successes += 1;
        up.stats.totalLatencyMs += latencyMs;
        up.breaker.recordSuccess();
        metrics.totalSuccesses += 1;

        const outHeaders = {
          'x-failover-upstream': up.name,
          'x-failover-attempts': String(i + 1),
        };
        if (mappedModel) outHeaders['x-failover-model'] = mappedModel;
        for (const [k, v] of upstreamRes.headers.entries()) {
          if (!HOP_BY_HOP_RESPONSE.has(k.toLowerCase())) {
            outHeaders[k.toLowerCase()] = v;
          }
        }

        res.writeHead(upstreamRes.status, outHeaders);
        if (firstChunk) {
          res.write(Buffer.from(firstChunk));
        }

        if (reader) {
          if (isSse) metrics.activeStreams += 1;
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              res.write(Buffer.from(value));
            }
          } finally {
            if (isSse) metrics.activeStreams = Math.max(0, metrics.activeStreams - 1);
          }
        }
        res.end();
        logger.info(`[ok] ${up.name} ${req.method} ${reqPath} -> ${upstreamRes.status} (${latencyMs}ms)`);
        return;
      } catch (err) {
        clearTimeout(timer);
        const reason =
          err?.name === 'AbortError' || String(err?.message || '').includes('UPSTREAM_TIMEOUT')
            ? `TIMEOUT_${up.timeoutMs}MS`
            : String(err?.message || err);
        up.stats.failures += 1;
        up.breaker.recordFailure(reason);
        attemptErrors.push({ upstream: up.name, reason });

        if (hasNext) {
          up.stats.failoversFrom += 1;
          metrics.totalFailovers += 1;
          logger.warn(`[failover] ${up.name} failed (${reason}) -> trying ${order[i + 1].name}`);
          continue;
        }
      }
    }

    metrics.totalErrors += 1;
    res.writeHead(502, {
      'content-type': 'application/json',
      'x-failover-attempts': String(order.length),
    });
    res.end(
      JSON.stringify({
        error: {
          message: 'All configured LLM upstreams failed.',
          attempts: attemptErrors,
        },
      }),
    );
  });

  function listen(port = config.port ?? 4311, host = config.host ?? '127.0.0.1') {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        resolve({ host: addr.address, port: addr.port, url: `http://${addr.address}:${addr.port}` });
      });
    });
  }

  function close() {
    return new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }

  return {
    server,
    listen,
    close,
    getHealth,
    getMetrics,
    breakers: Object.fromEntries(upstreams.map(u => [u.name, u.breaker])),
  };
}
