import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CircuitBreaker } from '../src/circuit-breaker.mjs';
import { createFailoverProxy } from '../src/proxy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/cli.mjs');

function startMockUpstream(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {}
    await handler(req, res, body);
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise(done => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

test('CircuitBreaker transitions closed -> open -> half_open -> closed accurately', () => {
  let nowMs = 1000;
  const cb = new CircuitBreaker({
    name: 'primary',
    failureThreshold: 2,
    cooldownMs: 5000,
    now: () => nowMs,
  });

  assert.equal(cb.getState(), 'closed');
  assert.equal(cb.canAttempt(), true);

  cb.recordFailure('HTTP_429');
  assert.equal(cb.getState(), 'closed');

  cb.recordFailure('HTTP_503');
  assert.equal(cb.getState(), 'open');
  assert.equal(cb.canAttempt(), false);
  assert.equal(cb.cooldownRemainingMs(), 5000);

  nowMs += 5000;
  assert.equal(cb.getState(), 'half_open');
  assert.equal(cb.canAttempt(), true);
  // Second concurrent attempt blocked while probe is in flight
  assert.equal(cb.canAttempt(), false);

  cb.recordSuccess();
  assert.equal(cb.getState(), 'closed');
  assert.equal(cb.consecutiveFailures, 0);
});

test('proxy handles happy path, 429 failover, model remapping, Anthropic headers, timeout circuit breaker, SSE failover, and /healthz + /metrics', async () => {
  let primaryMode = 'ok';
  let primaryCalls = 0;
  let backupCalls = 0;
  const receivedPrimary = [];
  const receivedBackup = [];

  const primary = await startMockUpstream(async (req, res, body) => {
    primaryCalls += 1;
    receivedPrimary.push({ url: req.url, headers: { ...req.headers }, body });

    if (primaryMode === '429') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      return;
    }
    if (primaryMode === 'timeout') {
      await new Promise(r => setTimeout(r, 400));
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
      return;
    }
    if (primaryMode === 'sse_empty_stall') {
      // Simulates a broken proxy sending 200 text/event-stream with zero bytes before closing
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ provider: 'primary', model: body?.model, ok: true }));
  });

  const backup = await startMockUpstream(async (req, res, body) => {
    backupCalls += 1;
    receivedBackup.push({ url: req.url, headers: { ...req.headers }, body });

    if (body?.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Привет из backup!"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ provider: 'backup', model: body?.model, ok: true }));
  });

  const proxy = createFailoverProxy({
    timeoutMs: 120,
    circuitBreaker: { failureThreshold: 1, cooldownMs: 60000 },
    upstreams: [
      {
        name: 'primary',
        baseUrl: primary.baseUrl,
        apiKey: 'sk-primary-secret',
        authType: 'auto',
        modelMap: { 'bot-fast': 'primary-deepseek-v4' },
      },
      {
        name: 'backup',
        baseUrl: backup.baseUrl,
        apiKey: 'sk-backup-secret',
        authType: 'auto',
        modelMap: { 'bot-fast': 'backup-deepseek-chat' },
      },
    ],
  });

  const { url } = await proxy.listen(0, '127.0.0.1');

  try {
    // 1. Primary 200 happy path + OpenAI Bearer auth + model remapping
    const r1 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer client-dummy' },
      body: JSON.stringify({ model: 'bot-fast', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-failover-upstream'), 'primary');
    assert.equal(r1.headers.get('x-failover-attempts'), '1');
    assert.equal(r1.headers.get('x-failover-model'), 'primary-deepseek-v4');
    const j1 = await r1.json();
    assert.equal(j1.provider, 'primary');
    assert.equal(j1.model, 'primary-deepseek-v4');
    assert.equal(receivedPrimary[0].headers.authorization, 'Bearer sk-primary-secret');

    // 2. Anthropic /v1/messages header translation (x-api-key + anthropic-version, strips Bearer)
    const rAnt = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer should-be-stripped' },
      body: JSON.stringify({ model: 'bot-fast', messages: [{ role: 'user', content: 'Привет' }] }),
    });
    assert.equal(rAnt.status, 200);
    assert.equal(receivedPrimary[1].headers['x-api-key'], 'sk-primary-secret');
    assert.equal(receivedPrimary[1].headers['anthropic-version'], '2023-06-01');
    assert.equal(receivedPrimary[1].headers.authorization, undefined);

    // 3. SSE streaming failover before first byte (primary sends empty 200 SSE -> backup streams tokens)
    primaryMode = 'sse_empty_stall';
    const rSse = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bot-fast', stream: true, messages: [{ role: 'user', content: 'Stream' }] }),
    });
    assert.equal(rSse.status, 200);
    assert.equal(rSse.headers.get('x-failover-upstream'), 'backup');
    assert.equal(rSse.headers.get('x-failover-attempts'), '2');
    const sseText = await rSse.text();
    assert.match(sseText, /Привет из backup!/);

    // Reset primary circuit breaker manually to test 429 failover cleanly
    proxy.breakers.primary.recordSuccess();
    primaryMode = '429';
    const r429 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bot-fast', messages: [{ role: 'user', content: 'Retry me' }] }),
    });
    assert.equal(r429.status, 200);
    assert.equal(r429.headers.get('x-failover-upstream'), 'backup');
    assert.equal(r429.headers.get('x-failover-model'), 'backup-deepseek-chat');
    const j429 = await r429.json();
    assert.equal(j429.provider, 'backup');
    assert.equal(j429.model, 'backup-deepseek-chat');
    assert.equal(receivedBackup.at(-1).headers.authorization, 'Bearer sk-backup-secret');

    // 4. Primary timeout -> failover + circuit breaker opens -> next request skips primary immediately
    proxy.breakers.primary.recordSuccess();
    primaryMode = 'timeout';
    const callsBeforeTimeout = primaryCalls;
    const rTimeout = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bot-fast', messages: [{ role: 'user', content: 'Slow primary' }] }),
    });
    assert.equal(rTimeout.status, 200);
    assert.equal(rTimeout.headers.get('x-failover-upstream'), 'backup');
    assert.equal(primaryCalls, callsBeforeTimeout + 1);
    assert.equal(proxy.breakers.primary.getState(), 'open');

    // Next request must bypass primary while breaker is open
    const rBypass = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bot-fast', messages: [{ role: 'user', content: 'Direct to backup' }] }),
    });
    assert.equal(rBypass.status, 200);
    assert.equal(rBypass.headers.get('x-failover-upstream'), 'backup');
    assert.equal(rBypass.headers.get('x-failover-attempts'), '1');
    assert.equal(primaryCalls, callsBeforeTimeout + 1);

    // 5. /healthz and /metrics JSON endpoints
    const healthRes = await fetch(`${url}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'degraded');
    assert.equal(health.healthyUpstreams, 1);
    assert.equal(health.upstreams[0].state, 'open');
    assert.equal(health.upstreams[1].state, 'closed');

    const metricsRes = await fetch(`${url}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metrics = await metricsRes.json();
    assert.equal(metrics.totalRequests, 6);
    assert.equal(metrics.totalFailovers, 3);
    assert.equal(metrics.totalErrors, 0);
    assert.ok(backupCalls >= 4);
  } finally {
    await proxy.close();
    await primary.close();
    await backup.close();
  }
});

test('proxy returns non-retriable 400 immediately without tripping breaker and /healthz returns 503 when all upstreams are open', async () => {
  let primaryHits = 0;
  let backupHits = 0;
  let primaryStatus = 400;

  const primary = await startMockUpstream(async (_req, res) => {
    primaryHits += 1;
    res.writeHead(primaryStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `status ${primaryStatus}` } }));
  });
  const backup = await startMockUpstream(async (_req, res) => {
    backupHits += 1;
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'backup unavailable' } }));
  });

  const proxy = createFailoverProxy({
    timeoutMs: 500,
    circuitBreaker: { failureThreshold: 1, cooldownMs: 60000 },
    upstreams: [
      { name: 'primary', baseUrl: primary.baseUrl, apiKey: 'sk-1' },
      { name: 'backup', baseUrl: backup.baseUrl, apiKey: 'sk-2' },
    ],
  });
  const { url } = await proxy.listen(0, '127.0.0.1');

  try {
    // 400 client error must NOT fail over to backup or open circuit breaker
    const r400 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x' }),
    });
    assert.equal(r400.status, 400);
    assert.equal(primaryHits, 1);
    assert.equal(backupHits, 0);
    assert.equal(proxy.breakers.primary.getState(), 'closed');

    // Now make primary return 502; both upstreams fail -> returns 503 and both circuits open
    primaryStatus = 502;
    const rFail = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x' }),
    });
    assert.equal(rFail.status, 503);
    assert.equal(primaryHits, 2);
    assert.equal(backupHits, 1);
    assert.equal(proxy.breakers.primary.getState(), 'open');
    assert.equal(proxy.breakers.backup.getState(), 'open');

    const healthRes = await fetch(`${url}/healthz`);
    assert.equal(healthRes.status, 503);
    const health = await healthRes.json();
    assert.equal(health.status, 'down');
    assert.equal(health.healthyUpstreams, 0);
  } finally {
    await proxy.close();
    await primary.close();
    await backup.close();
  }
});

test('CLI --help prints usage and exits 0', () => {
  const out = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  assert.match(out, /im-llm-failover/);
  assert.match(out, /\/healthz/);
  assert.match(out, /\/metrics/);
});
