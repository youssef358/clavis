# syntax=docker/dockerfile:1
#
# The api-service image: one image, three commands (compose's migrate, api and worker).
# Build it from the repository root:
#
#   docker build -f apps/api-service/Dockerfile -t clavis/api-service:local .
#
# The TypeScript runs through tsx, as dev:api and dev:worker run it: @clavis/shared is
# TypeScript source, and Temporal bundles the workflows directory itself, so nothing is
# compiled. Dependencies are installed here, inside Linux, never copied from another OS:
# ripgrep, esbuild and Temporal's bridge ship one native binary per platform.

ARG NODE_IMAGE=node:22.23.4-trixie-slim

FROM ${NODE_IMAGE} AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
# pnpm at the version package.json's packageManager names.
RUN corepack enable pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api-service/package.json apps/api-service/
COPY packages/shared/package.json packages/shared/
# api-service's production dependencies and the workspace packages it uses. No root tooling
# and no devDependency: that is why tsx is one of api-service's dependencies.
RUN --mount=type=cache,id=clavis-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@clavis/api-service..." --store-dir /pnpm/store

FROM ${NODE_IMAGE}
# git for clones, CA certificates for GitHub and the model providers, and tini as PID 1:
# it forwards docker stop's SIGTERM to node, which drains the worker, and reaps the git
# processes a killed clone leaves behind.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git tini \
  && rm -rf /var/lib/apt/lists/*
# A fixed, unprivileged user that owns only the repo cache, so a hostile repository cannot
# write anywhere else. /repo-cache exists in the image with that owner, so a named volume
# mounted there starts owned by it too.
RUN groupadd --gid 10001 clavis \
  && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin clavis \
  && mkdir /repo-cache \
  && chown 10001:10001 /repo-cache
WORKDIR /app
# The code stays owned by root: the process can read it, never change it.
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/apps/api-service/node_modules apps/api-service/node_modules
COPY --from=deps /app/packages/shared/node_modules packages/shared/node_modules
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/shared/src packages/shared/src
COPY apps/api-service/package.json apps/api-service/tsconfig.json apps/api-service/
COPY apps/api-service/drizzle apps/api-service/drizzle
COPY apps/api-service/scripts apps/api-service/scripts
COPY apps/api-service/src apps/api-service/src
WORKDIR /app/apps/api-service
# The same layout as a checkout, so src/paths.ts finds the repository root at /app and
# loadEnv() finds no .env there (variables come from the container's environment; quiet,
# so dotenv does not announce the file it did not load).
ENV REPO_CACHE_DIR=/repo-cache \
  DOTENV_CONFIG_QUIET=true
USER 10001:10001
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--import", "tsx", "src/http/server.ts"]
