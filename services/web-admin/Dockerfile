# ZenConnect web-admin: API + built single-page app in one small image.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY server ./server
COPY web ./web
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production PORT=8090
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir -p /app/mobile && chown node:node /app/mobile
USER node
EXPOSE 8090
HEALTHCHECK --interval=15s --timeout=3s CMD wget -qO- http://127.0.0.1:8090/healthz || exit 1
CMD ["node", "--max-old-space-size=160", "dist/server/index.js"]
