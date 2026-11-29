# Tail Server: one container, data in the /data volume.
FROM node:24-alpine
WORKDIR /opt/tail

COPY package.json ./
COPY server/package.json server/package-lock.json ./server/
RUN npm ci --omit=dev --prefix server && npm cache clean --force

# rest-server, pinned and checked against its SHA-256 (same list the devices use).
COPY shared ./shared
COPY client/binaries.js ./client/binaries.js
COPY scripts/fetch-binaries.js ./scripts/fetch-binaries.js
RUN node scripts/fetch-binaries.js --only rest-server --dir /opt/tail/bin

COPY server ./server

ENV TAIL_DATA=/data TAIL_HOST=0.0.0.0 TAIL_PORT=8080 TAIL_BIN_DIR=/opt/tail/bin NODE_ENV=production
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
CMD ["node", "server/src/main.js"]
