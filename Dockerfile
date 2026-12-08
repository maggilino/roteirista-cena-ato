FROM node:22-alpine
WORKDIR /app
COPY package.json server.mjs ./
COPY core ./core
COPY public ./public
ENV NODE_ENV=production
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:${PORT:-3000}/healthz || exit 1
CMD ["node", "server.mjs"]
