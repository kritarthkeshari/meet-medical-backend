FROM node:20-alpine AS base

# Install OpenSSL for Prisma client dependency
RUN apk add --no-cache openssl

WORKDIR /app

# Copy package management files
COPY package*.json ./

# Install all dependencies (including devDependencies for TypeScript build)
RUN npm ci

# Copy Prisma schema and generate client
COPY prisma ./prisma/
RUN npx prisma generate

# Development Target
FROM base AS development
EXPOSE 5000
CMD ["sh", "-c", "npx prisma db push && npm run dev"]

# Production Build
FROM base AS build
COPY . .
RUN npm run build

# Production Target
FROM node:20-alpine AS production
RUN apk add --no-cache openssl

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev

# Copy built code and generated Prisma files
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma

RUN npx prisma generate

COPY docker-entrypoint.sh .

RUN chmod +x docker-entrypoint.sh

EXPOSE 5000

CMD ["./docker-entrypoint.sh"]