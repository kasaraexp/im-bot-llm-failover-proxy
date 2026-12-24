# im-bot-llm-failover-proxy

Локальный **multi-gateway LLM failover-прокси** без внешних зависимостей (Node.js 18+), созданный для продакшн-ботов в **Telegram и WhatsApp** (`aiogram`, `Telegraf`, `grammY`, `Evolution API`, `n8n`, `Make.com`).

Если основной AI API-шлюз возвращает `429 Rate Limit`, `500/502/503/504`, рвёт TLS-соединение или зависает до первого байта SSE-ответа — прокси мгновенно переключает запрос на резервного провайдера с автоматическим переименованием ID модели (`modelMap`) и circuit-breaker охлаждением сбойного апстрима.

---

## Архитектура

```text
  Telegram (aiogram / Telegraf / grammY)
  WhatsApp (Evolution API / GREEN-API / n8n)
                     │
                     ▼  POST /v1/chat/completions  или  POST /v1/messages
        ┌────────────────────────────────────────────┐
        │   im-bot-llm-failover-proxy (:4311)        │
        │   • Circuit Breaker (closed/open/half_open)│
        │   • SSE failover до первого байта          │
        │   • Ремаппинг modelMap под каждого вендора │
        │   • GET /healthz  &  GET /metrics          │
        └─────────┬──────────────────┬───────────────┘
                  │ 1. primary       │ 2. fallback_1 -> fallback_2
                  ▼                  ▼
       [ Основной шлюз A ]   [ Резервный шлюз B / C ]
```

---

## Быстрый старт (Node.js 18+ или Docker)

```bash
git clone https://github.com/kasaraexp/im-bot-llm-failover-proxy.git
cd im-bot-llm-failover-proxy

cp config.example.json config.json
# Укажите URL ваших провайдеров и имена переменных окружения с ключами

PRIMARY_API_KEY="sk-..." \
FALLBACK_1_API_KEY="sk-..." \
FALLBACK_2_API_KEY="sk-..." \
node ./bin/cli.mjs --config ./config.json --port 4311
```

### Запуск через Docker Compose

```bash
cp config.example.json config.json
docker compose up -d
curl http://127.0.0.1:4311/healthz
curl http://127.0.0.1:4311/metrics
```

---

## Примеры подключения ботов

### 1. Python (`aiogram` + `openai` SDK)

```python
from openai import AsyncOpenAI

client = AsyncOpenAI(
    base_url="http://127.0.0.1:4311/v1",
    api_key="local-proxy",  # реальные ключи подставляет прокси
)

resp = await client.chat.completions.create(
    model="bot-fast",  # прокси сам заменит alias на modelMap выбранного шлюза
    messages=[{"role": "user", "content": "Здравствуйте, расскажите о доставке"}],
)
```

### 2. Evolution API / n8n / Make.com

- В **n8n** (узел *OpenAI Chat Model* или *HTTP Request*) укажите `Base URL`: `http://im-llm-failover:4311/v1` (в одной Docker-сети) и имя модели `bot-fast` или `bot-smart`.
- В **Evolution API** (AI / OpenAI bot integration) замените базовый URL OpenAI на адрес локального прокси.
- Для клиентов **Anthropic SDK** укажите `base_url = "http://127.0.0.1:4311"` — прокси автоматически подставит `x-api-key` и `anthropic-version: 2023-06-01` при запросах на `/v1/messages`.

---

## Диагностические заголовки и мониторинг

Каждый успешный ответ содержит служебные заголовки:
- `x-failover-upstream`: имя апстрима, который обработал запрос (`primary`, `fallback_1` и т.д.).
- `x-failover-attempts`: сколько попыток потребовалось (`1` = сработал первый доступный шлюз).
- `x-failover-model`: итоговый ID модели после ремаппинга `modelMap`.

Эндпоинты мониторинга:
- `GET /healthz` — возвращает `200` (`ok` / `degraded`) или `503` (`down`), если все апстримы в состоянии `open`.
- `GET /metrics` — счётчики запросов, переключений failover, средней задержки и состояния каждого circuit breaker.

---

## Полезные нейтральные ресурсы сообщества

- [Конфигуратор связок и резервных маршрутов AI API](https://rullm.org/configurator/)
- [Гайды по стабильной настройке ботов и интеграций](https://rullm.org/guides/)
- [Онлайн-проверка доступности и задержек шлюзов](https://rullm.org/check/)
- [Независимый рейтинг шлюзов РФ и Казахстана](https://rullm.org/ranking/)

---

## English Summary

`im-bot-llm-failover-proxy` is a zero-dependency Node.js 18+ local failover reverse proxy designed for Telegram and WhatsApp AI bots (`aiogram`, `Telegraf`, `grammY`, `Evolution API`, `n8n`, `Make.com`):
- Supports both OpenAI (`/v1/chat/completions`) and Anthropic (`/v1/messages`) routes with automatic `Authorization: Bearer` vs `x-api-key` header injection.
- Fails over transparently on `408`/`429`/`5xx`, timeouts, and zero-byte stalled SSE streams **before committing the first byte to the client**.
- Includes per-upstream `CircuitBreaker` (`closed` / `open` / `half_open`), per-provider `modelMap` alias remapping, `/healthz`, `/metrics`, `Dockerfile`, and `docker-compose.yml`.

### Running Tests

```bash
npm test
```

## License

MIT
