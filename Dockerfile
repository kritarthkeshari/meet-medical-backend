FROM node:22-alpine AS base

# Install OpenSSL for Prisma client dependency
RUN apk add --no-cache openssl

WORKDIR /app

# The postinstall hook (scripts/ensure-prisma-client.js) generates the Prisma
# client, so the schema and that script must be present before `npm ci`.
COPY package*.json ./
COPY prisma ./prisma/
COPY scripts ./scripts/

# Install all dependencies (including devDependencies for TypeScript build)
RUN npm ci

# Development Target
FROM base AS development
EXPOSE 5000
CMD ["sh", "-c", "npx prisma db push && npm run dev"]

# Production Build
FROM base AS build
COPY . .
RUN npm run build

# Production Target
FROM node:22-alpine AS production
RUN apk add --no-cache openssl

WORKDIR /app

ENV NODE_ENV=production

# Reuse the build stage's node_modules: it already holds the generated Prisma
# client and the pinned Prisma CLI that the entrypoint needs for
# `prisma migrate deploy` (an --omit=dev install would drop the CLI and make
# npx fetch whatever Prisma version is latest).
COPY --from=build /app/package*.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma

COPY docker-entrypoint.sh .

# Strip CRLF line endings (files checked out on Windows) so /bin/sh can run it
RUN sed -i 's/\r$//' docker-entrypoint.sh && chmod +x docker-entrypoint.sh

EXPOSE 5000

CMD ["./docker-entrypoint.sh"]
