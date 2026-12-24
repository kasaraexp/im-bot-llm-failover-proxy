#!/usr/bin/env node
import fs from 'node:fs';
import { createFailoverProxy } from '../src/proxy.mjs';

const VERSION = '1.0.0';

function printHelp() {
  console.log(`im-llm-failover v${VERSION} — Multi-gateway LLM failover proxy for Telegram & WhatsApp bots

Usage:
  im-llm-failover --config <path> [--port 4311] [--host 127.0.0.1]

Options:
  --config <path>    Path to JSON configuration file (see config.example.json)
  --port <n>         Override listening port (default from config or 4311)
  --host <ip>        Override bind host (default from config or 127.0.0.1)
  --timeout <ms>     Override default upstream timeout in ms
  --version, -v      Print version
  --help, -h         Show this help

Endpoints exposed by the proxy:
  POST /v1/chat/completions   OpenAI-compatible endpoint (with model remapping & SSE failover)
  POST /v1/messages           Anthropic-compatible endpoint (auto x-api-key + anthropic-version)
  GET  /healthz               JSON upstream & circuit-breaker health status
  GET  /metrics               JSON request, failover, latency, and breaker metrics

Guides & gateway configurator: https://rullm.org/configurator/`);
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version' || a === '-v') opts.version = true;
    else if (a === '--config') opts.configPath = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--timeout') opts.timeoutMs = Number(argv[++i]);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.version) {
    console.log(VERSION);
    process.exit(0);
  }
  if (!opts.configPath) {
    throw new Error('Missing --config <path>. Copy config.example.json to config.json and configure your upstreams.');
  }

  const raw = fs.readFileSync(opts.configPath, 'utf8');
  const config = JSON.parse(raw);
  if (Number.isFinite(opts.port)) config.port = opts.port;
  if (opts.host) config.host = opts.host;
  if (Number.isFinite(opts.timeoutMs)) config.timeoutMs = opts.timeoutMs;

  const proxy = createFailoverProxy({
    ...config,
    logger: {
      info: msg => console.log(msg),
      warn: msg => console.warn(msg),
      error: msg => console.error(msg),
    },
  });

  const { url } = await proxy.listen(config.port ?? 4311, config.host ?? '127.0.0.1');
  console.log(`im-llm-failover v${VERSION} listening on ${url}`);
  console.log(`Upstreams: ${config.upstreams.map(u => `${u.name} (${u.baseUrl})`).join(' -> ')}`);
  console.log(`Health: ${url}/healthz | Metrics: ${url}/metrics`);

  const shutdown = async () => {
    await proxy.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(err => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
