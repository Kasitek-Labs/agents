ARG NODE_IMAGE=node:24-alpine
FROM ${NODE_IMAGE} AS base
ENV CI=true
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml tsconfig.json /app/
COPY apps /app/apps
COPY packages /app/packages
COPY scripts /app/scripts
COPY vendor /app/vendor
RUN pnpm install --frozen-lockfile && pnpm build

FROM ${NODE_IMAGE} AS runtime
ARG NEXUS_BUILD_ID=""
ARG NEXUS_SERVER_VERSION=""
RUN corepack enable
WORKDIR /app
COPY --from=base /app /app
LABEL org.opencontainers.image.source="https://github.com/Kasitek-Labs/agents" \
      org.opencontainers.image.licenses="SUL-1.0" \
      org.opencontainers.image.description="Nexus — self-hostable platform for deploying, managing, and operating AI agents" \
      org.opencontainers.image.revision="${NEXUS_BUILD_ID}" \
      org.opencontainers.image.version="${NEXUS_SERVER_VERSION}"
ENV NODE_ENV=production
# Embed build identity at image build time. Readiness omits fields that are
# not provided rather than inventing identity or echoing a requested pin.
ENV NEXUS_BUILD_ID=${NEXUS_BUILD_ID} \
    NEXUS_SERVER_VERSION=${NEXUS_SERVER_VERSION}
EXPOSE 3100
CMD ["node", "dist/apps/api/src/api-main.js"]
