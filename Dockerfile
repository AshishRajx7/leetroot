# ==============================================================================
# LeetRoot Production Multi-Stage Dockerfile
# Lean, Minimal, Non-Root Runtime with Signal Handling (tini)
# ==============================================================================

# ------------------------------------------------------------------------------
# Stage 1: Build & Prune Dependencies
# ------------------------------------------------------------------------------
FROM node:22-alpine AS builder

WORKDIR /app

# Copy dependency manifests
COPY package*.json tsconfig.json ./

# Install all dependencies (including devDependencies needed for build)
RUN npm ci

# Copy source code and database assets
COPY src/ ./src/

# Compile TypeScript to JavaScript in /app/dist
RUN npm run build

# Prune devDependencies to keep runtime node_modules minimal
RUN npm prune --omit=dev

# ------------------------------------------------------------------------------
# Stage 2: Minimal Production Runtime (Node 22 Active LTS)
# ------------------------------------------------------------------------------
FROM node:22-alpine AS runner

WORKDIR /app

# Ensure production environment
ENV NODE_ENV=production
ENV PORT=4000
ENV MODE=all

# Install tini for clean signal forwarding (SIGTERM / SIGINT) and PID 1 zombie reaping
RUN apk add --no-cache tini

# Copy package metadata and pruned production node_modules
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# Copy database schema definition for runtime migrations
COPY --from=builder /app/src/db/schema.sql ./dist/db/schema.sql

# Set ownership to unprivileged built-in node user
RUN chown -R node:node /app

# Switch to non-root user for container security
USER node

# Expose default API port
EXPOSE 4000

# Mode-aware container healthcheck (verifies HTTP liveness for API, heartbeat for workers)
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "dist/scripts/healthcheck.js"]

# Use tini as init process to properly forward signals to Node.js
ENTRYPOINT ["/sbin/tini", "--"]

# Default command starts the application (MODE can be set to 'api', 'worker', or 'all')
CMD ["node", "dist/index.js"]
