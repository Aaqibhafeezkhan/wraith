# ── Stage 1: Install all deps + build TypeScript ─────────────────────────────
FROM node:22-alpine AS builder

# Prisma's engines need OpenSSL on Alpine (musl); without it engine loading
# fails with "Error loading shared library" / libssl detection warnings.
RUN apk add --no-cache openssl

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY prisma ./prisma
RUN npm run db:generate
COPY . .
# Build with the production tsconfig so __tests__ folders are not compiled
# into dist/ and shipped in the runtime image. `npm run build` (tsconfig.json)
# is unchanged and still covers everything for local typecheck.
RUN npx --no-install tsc -p tsconfig.prod.json

# ── Stage 2: Production-only image ────────────────────────────────────────────
FROM node:22-alpine AS runner

# OpenSSL for the Prisma query/schema engines at runtime (see builder stage).
RUN apk add --no-cache openssl wget

WORKDIR /app

ENV NODE_ENV=production

# The app runs Prisma schema sync on startup, so the runtime image needs the
# Prisma CLI available without downloading it via npx at container boot.
# prisma is a runtime dependency (it moves from devDependencies to
# dependencies in package.json) precisely so `npm ci --omit=dev` still
# installs it here.
COPY package*.json ./
RUN npm ci --omit=dev

# Copy built output + Prisma schema from builder
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma

# Copy the persisted-query allow-list: in production the GraphQL endpoint
# only runs queries whose hash is in persisted-queries.json, resolved from
# the working directory — without this a Docker deploy would refuse every
# query even though the loader logic is correct.
COPY --from=builder /app/persisted-queries.json ./persisted-queries.json

# Generate the Prisma client into this stage's node_modules — the fresh
# `npm ci --omit=dev` above installs @prisma/client but not the generated
# client, so the app crashed on boot with "@prisma/client did not initialize
# yet". Done as root while we can still write to node_modules.
RUN npm run db:generate

# Run as a non-root user. The node image ships a `node` user for this; the
# Prisma CLI only needs to read the schema and talk to the database at
# runtime, so nothing it needs at start-up is write-only for root.
USER node

# Healthcheck so orchestrators can tell the container is serving traffic.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:${PORT:-3000}/healthz >/dev/null 2>&1 || exit 1

CMD ["node", "dist/index.js"]
