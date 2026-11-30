FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /spool
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --fetch-timeout=15000 --fetch-retries=1
COPY --chown=node:node tsconfig.json schema.sql ./
COPY --chown=node:node src src
COPY --chown=node:node migrations migrations
USER node
