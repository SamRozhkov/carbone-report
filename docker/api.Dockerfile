# syntax=docker/dockerfile:1.7

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
RUN corepack enable && corepack prepare pnpm@10.34.6 --activate
RUN pnpm config set store-dir /pnpm/store

# --- Разработка: исходники монтируются томом, зависимости ставятся при старте контейнера ---
FROM base AS dev
WORKDIR /repo
# qpdf — шифрование PDF: пароль и запреты (§37.2).
RUN apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends qpdf \
 && rm -rf /var/lib/apt/lists/*
EXPOSE 3000
CMD ["sh", "-c", "pnpm install --frozen-lockfile --filter @carbone-reports/api... && pnpm --filter @carbone-reports/api dev"]

# --- Сборка ---
FROM base AS build
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches patches
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/carbone/package.json packages/carbone/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter @carbone-reports/api...
COPY packages/shared packages/shared
COPY packages/carbone packages/carbone
COPY apps/api apps/api
RUN pnpm --filter @carbone-reports/api build
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm --filter @carbone-reports/api deploy --prod --legacy /out
RUN cp -r apps/api/dist apps/api/drizzle /out/
RUN rm -rf /out/src /out/test

# --- Прод ---
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS prod
ENV NODE_ENV=production
WORKDIR /app
# qpdf — шифрование PDF: пароль и запреты (§37.2).
RUN apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends qpdf \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=node:node /out ./
RUN mkdir -p /data && chown node:node /data
COPY LICENSE.md NOTICE.md /app/
# Версия сборки: CI передаёт build-args; без них образ — dev. В конце стадии, чтобы новый коммит не сбрасывал кэш слоёв выше.
ARG APP_VERSION=dev
ARG APP_COMMIT=unknown
ARG APP_BUILD_DATE=unknown
ENV APP_VERSION=$APP_VERSION \
    APP_COMMIT=$APP_COMMIT \
    APP_BUILD_DATE=$APP_BUILD_DATE
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
