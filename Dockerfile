# The staging demo in one container: see docs/STAGING.md. Test data only.
FROM node:22-bookworm-slim AS node

FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates postgresql-16 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local /usr/local
RUN npm install -g pnpm@10.28.0
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @canon/core build \
 && pnpm --filter @canon/contracts build \
 && pnpm --filter @canon/api build
WORKDIR /app/apps/api
# Built here and not at every start, because that takes more memory than all the rest. The start puts its own address and keys in.
RUN node --import tsx test/staging-website.ts /app/staging-website
ENV STAGING_WEBSITE=/app/staging-website STAGING_DEMO_AGENTS=true
# Not through pnpm, so that a stop reaches the stack and it can close everything.
CMD ["node", "--import", "tsx", "test/staging-stack.ts"]
