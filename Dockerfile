# Multi-stage Dockerfile for Local Business Prospector
# Stage 1: Build TypeScript and Vite Assets
FROM node:22-alpine AS builder

WORKDIR /app

# Copy package manifests
COPY package.json package-lock.json* ./

# Install ALL dependencies (including devDependencies)
RUN npm ci

# Copy configuration files and source code
COPY tsconfig.json vite.config.mjs postcss.config.mjs tailwind.config.mjs components.json ./
COPY bin/ ./bin
COPY src/ ./src
COPY public/ ./public
COPY web/ ./web

# Build TypeScript backend and Vite frontend (which builds into public/)
RUN npm run build

# Prune development dependencies to keep production stage minimal
RUN npm prune --production

# Stage 2: Final Production Runner
FROM node:22-alpine AS runner

WORKDIR /app

# Default environment configurations
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787

# Copy only production dependencies and compiled build outputs from builder
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public

# Pre-create output/cache directories and restrict write access to 'out' directory
RUN mkdir -p out/cache out/searches out/sites && chown -R node:node out

# Set the active container user to the non-root node user
USER node

# Health check using native fetch to confirm local API availability
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '8787') + '/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

# Expose server port
EXPOSE 8787

# Set the entrypoint to run the web server
ENTRYPOINT ["node", "dist/bin/local-business-prospector-web.js"]
