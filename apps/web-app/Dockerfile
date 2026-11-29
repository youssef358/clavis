# syntax=docker/dockerfile:1
#
# The web-app image: Next's standalone server (next.config.ts, `output: "standalone"`).
# Build it from the repository root:
#
#   docker build -f apps/web-app/Dockerfile -t clavis/web-app:local .
#
# API_INTERNAL_URL and CHAT_INTERNAL_URL are fixed into the rewrites at `next build`
# (routes-manifest.json): setting them only when the container starts changes nothing there.
# Pass the services' addresses on the container network as build arguments; compose's are
# http://api:3001 and http://chat:3002.

ARG NODE_IMAGE=node:22.23.4-trixie-slim
ARG API_INTERNAL_URL=http://api:3001
ARG CHAT_INTERNAL_URL=http://chat:3002

FROM ${NODE_IMAGE} AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
# pnpm at the version package.json's packageManager names.
RUN corepack enable pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web-app/package.json apps/web-app/
COPY packages/shared/package.json packages/shared/
# The web-app and the workspace packages it uses, devDependencies included: `next build`
# needs TypeScript, Tailwind and PostCSS. Installed here, inside Linux:
# Next's SWC, Tailwind's oxide and lightningcss ship one native binary per platform.
RUN --mount=type=cache,id=clavis-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@clavis/web-app..." --store-dir /pnpm/store
COPY tsconfig.base.json ./
COPY packages/shared/src packages/shared/src
COPY apps/web-app apps/web-app
ARG API_INTERNAL_URL
ARG CHAT_INTERNAL_URL
# `next build` downloads the brand's fonts (Instrument Serif, Geist, Geist Mono) from Google Fonts
# (next/font/google), so this stage needs the network. public/ is optional in Next: make sure
# the COPY below has one.
RUN API_INTERNAL_URL="${API_INTERNAL_URL}" CHAT_INTERNAL_URL="${CHAT_INTERNAL_URL}" \
    pnpm --filter @clavis/web-app build \
  && mkdir -p apps/web-app/public

FROM ${NODE_IMAGE}
# A fixed, unprivileged user, the api-service image's uid and gid. It owns nothing here:
# the server only reads its files, and the container runs read-only.
RUN groupadd --gid 10001 clavis \
  && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin clavis
WORKDIR /app
# The standalone tree mirrors the repository (apps/web-app/server.js beside the
# node_modules files it traced); static assets and public/ are not in it, so they are
# copied next to the server. All of it stays owned by root.
COPY --from=build /app/apps/web-app/.next/standalone ./
COPY --from=build /app/apps/web-app/.next/static apps/web-app/.next/static
COPY --from=build /app/apps/web-app/public apps/web-app/public
WORKDIR /app/apps/web-app
ARG API_INTERNAL_URL
# Server Components read API_INTERNAL_URL at run time (lib/env.ts): the build's value,
# so the rewrite and their own calls reach the same api. Nothing reads CHAT_INTERNAL_URL
# at run time (only the rewrite reaches the chat service), so it is not set here. server.js
# sets NODE_ENV to production itself, and stops on SIGTERM itself, so node can be PID 1
# without tini.
ENV API_INTERNAL_URL=${API_INTERNAL_URL} \
  NEXT_TELEMETRY_DISABLED=1 \
  PORT=3000 \
  HOSTNAME=0.0.0.0
USER 10001:10001
EXPOSE 3000
CMD ["node", "server.js"]
