FROM node:24-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci

FROM dependencies AS production-dependencies
RUN npm prune --omit=dev

FROM dependencies AS crawler-build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build:worker

FROM dependencies AS api-build
COPY tsconfig.json ./
COPY api ./api
RUN npm run build:api

FROM dependencies AS frontend-build
COPY frontend ./frontend
COPY api/contracts.ts ./api/contracts.ts
RUN npm run build:frontend

FROM node:24-slim AS api
ARG VCS_REF=unknown
LABEL org.opencontainers.image.revision=$VCS_REF
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=api-build /app/dist/api ./dist/api
USER node
CMD ["node", "dist/api/main.js"]

FROM nginx:1.27-alpine AS frontend
ARG VCS_REF=unknown
LABEL org.opencontainers.image.revision=$VCS_REF
COPY --from=frontend-build /app/dist/frontend /usr/share/nginx/html

FROM node:24-slim AS crawler
ARG VCS_REF=unknown
LABEL org.opencontainers.image.revision=$VCS_REF
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
COPY migrations ./migrations
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=crawler-build /app/dist ./dist
USER node
CMD ["node", "dist/main.js"]
