# Build stage
ARG NODE_IMAGE=node:26.15.1-alpine3.24
FROM ${NODE_IMAGE} AS builder

ARG NPM_VERSION=12.2.3
WORKDIR /app

RUN npm install -g npm@${NPM_VERSION}

# Copy package files
COPY package*.json ./

# Install all dependencies (including devDependencies) from the lockfile.
# npm ci is ~3x faster than npm install and errors if package.json / package-lock.json
# disagree — so Cloud Run builds always match what was developed and tested.
RUN npm ci && \
    npm cache clean --force

# Copy source files
COPY . .

# Build the application
RUN npm run build

# Production dependency stage (keeps npm CLI out of the final runtime image)
FROM ${NODE_IMAGE} AS prod-deps

ARG NPM_VERSION=12.2.3
WORKDIR /app

RUN npm install -g npm@${NPM_VERSION}

COPY package*.json ./

RUN npm ci --omit=dev && \
    npm cache clean --force

# Production stage
FROM ${NODE_IMAGE}

WORKDIR /app

# Install dumb-init for proper signal handling and archive extraction tools
RUN apk add --no-cache --upgrade dumb-init 7zip libarchive-tools

# Create non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001

# Copy production dependencies and package manifest
COPY --from=prod-deps --chown=nodejs:nodejs /app/node_modules ./node_modules
COPY --chown=nodejs:nodejs package.json ./

# Copy built assets from builder stage
COPY --from=builder --chown=nodejs:nodejs /app/dist ./dist

# Copy only server-side files needed at runtime
COPY --chown=nodejs:nodejs server.js ./
COPY --chown=nodejs:nodejs serverConfig.js ./
COPY --chown=nodejs:nodejs model.cfg ./
COPY --chown=nodejs:nodejs redis.cfg ./
COPY --chown=nodejs:nodejs server ./server
COPY --chown=nodejs:nodejs services/*.js ./services/
COPY --chown=nodejs:nodejs shared ./shared

# Switch to non-root user
USER nodejs

# Expose port 8080 (Cloud Run requirement)
EXPOSE 8080

# Set production environment
ENV NODE_ENV=production

# Start the server with dumb-init
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "server.js"]
