# syntax=docker/dockerfile:1
# Мультиплатформний образ: linux/amd64 і linux/arm64 (наприклад, Raspberry Pi 5).

FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# postinstall запускає prisma generate, тож схема потрібна до install.
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN pnpm build

# build лишається з devDependencies: його використовує сервіс migrate (prisma CLI) у docker-compose.prod.yml.
FROM build AS prod-deps
RUN pnpm prune --prod --ignore-scripts

# Одноразова оцінка класифікатора (pnpm eval:classifier) справжньою моделлю. Ні бот, ні CI
# цей stage не використовують: docker build --target eval . && docker run -e ANTHROPIC_API_KEY=… <image>.
FROM build AS eval
COPY tsconfig.eval.json ./
COPY scripts/eval-classifier.ts ./scripts/
COPY config ./config
COPY prompts ./prompts
COPY test/fixtures/classifier-golden.json ./test/fixtures/
# tsc компілює під час збірки: у контейнері з mem_limit йому не вистачило б пам'яті.
RUN pnpm exec tsc -p tsconfig.eval.json
CMD ["node", "dist-eval/scripts/eval-classifier.js"]

FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --chown=node:node config ./config
COPY --chown=node:node prompts ./prompts
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
