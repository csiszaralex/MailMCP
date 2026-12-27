# D39. The one place for the base image, pinned by digest (the multi-arch index), and for the exact
# Node version: CI reads it from this line, .node-version holds only the major. It stays a literal
# FROM line because Dependabot reads only those, not an ARG default (dependabot-core issue 2057).
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS node-image

FROM node-image AS base
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# The Node 26 image has no corepack: install the pnpm that package.json pins, and only after its
# tarball matches the sha512 in packageManager ("pnpm@<version>+sha512.<hex>"). A missing or
# different hash stops the build.
RUN set -eu; \
    spec="$(node -p "require('./package.json').packageManager")"; \
    version="${spec#pnpm@}"; version="${version%%+*}"; \
    expected="${spec##*+sha512.}"; \
    cd /tmp; \
    tarball="$(npm pack "pnpm@${version}" --silent)"; \
    echo "${expected}  ${tarball}" | sha512sum -c -; \
    npm install -g "./${tarball}"; \
    rm "${tarball}"

FROM base AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --ignore-scripts --prod

# The runtime stage starts from the plain image, so pnpm and npm's global packages stay out.
FROM node-image
ENV NODE_ENV=production \
    MAILMCP_HOST=0.0.0.0 \
    MAILMCP_DATA_DIR=/data \
    MAILMCP_ACCOUNTS_FILE=/config/accounts.yaml
WORKDIR /app
# A fresh named volume copies this directory's owner, so the node user can write the store.
RUN mkdir /data && chown node:node /data
# package.json carries "type": "module".
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8787 8788
# --timeout must stay above the probe's own 3 s deadline (realIo in src/cli.ts), so the probe
# reports its reason instead of being killed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "dist/cli.js", "health"]
CMD ["node", "dist/main.js"]
