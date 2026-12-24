# The Vigyl relay. Build from the repository root:
#   docker build -f packages/relay/Dockerfile -t vigyl-relay .
# Run behind a TLS-terminating proxy (the daemon only dials wss://):
#   docker run -e RELAY_SIGNING_KEY=... -e TRUST_PROXY=1 -p 8080:8080 vigyl-relay
FROM node:22-alpine AS build
WORKDIR /build
COPY tsconfig.base.json ./
COPY packages/relay/tsconfig.json packages/relay/
COPY packages/relay/src packages/relay/src
WORKDIR /build/packages/relay
RUN npm install --no-save --no-audit --no-fund --ignore-scripts ws@8.22.0 @types/ws@8.18.2 @types/node@22 typescript@5.5 \
 && npx tsc -p tsconfig.json

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
RUN npm install --no-save --no-audit --no-fund --ignore-scripts ws@8.22.0
COPY --from=build /build/packages/relay/dist ./dist
USER node
EXPOSE 8080
HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node", "dist/index.js"]
