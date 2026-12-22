FROM node:22-alpine

WORKDIR /app

# No dependencies to install; copy only what the service needs.
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src

ENV NODE_ENV=production \
    PORT=8080

USER node

EXPOSE 8080

# Run node directly (not via npm) so SIGTERM reaches the server process.
CMD ["node", "src/server.js"]
