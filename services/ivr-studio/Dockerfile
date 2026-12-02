# Build: docker build -t zenconnect/ivr-studio services/ivr-studio
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npx tsc -p . && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8092
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY schema ./schema
COPY web ./web
USER node
EXPOSE 8092
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8092/healthz || exit 1
CMD ["node", "dist/src/main.js"]
