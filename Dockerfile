FROM node:24-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --ignore-scripts
COPY shared shared
COPY web web
RUN npm run build -w web

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --ignore-scripts -w server && mkdir -p /backups && chown node:node /backups
COPY shared shared
COPY server/src server/src
COPY --from=web /app/web/dist web/dist
USER node
EXPOSE 4100
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:4100/api/health || exit 1
CMD ["node", "server/src/index.js"]
