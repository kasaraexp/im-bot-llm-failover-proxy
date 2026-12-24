FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY config.example.json ./config.example.json

RUN adduser -D -H proxyuser
USER proxyuser

EXPOSE 4311

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4311/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "./bin/cli.mjs"]
CMD ["--config", "/app/config.json", "--host", "0.0.0.0", "--port", "4311"]
