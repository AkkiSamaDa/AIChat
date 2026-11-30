FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json .
COPY --chown=node:node src ./src
COPY --chown=node:node web ./web
RUN mkdir data && chown node:node data
USER node
ENV AI_CHAT_HOST=0.0.0.0 AI_CHAT_PORT=3210 AI_CHAT_DB=/app/data/aichat.sqlite
EXPOSE 3210
CMD ["node", "src/server.mjs"]
