FROM node:24-bookworm-slim
WORKDIR /app
RUN mkdir data && chown node:node data
COPY *.mjs ./
COPY fixtures/recommendation-profiles.json ./fixtures/
COPY demo/ ./demo/
USER node
EXPOSE 8080 8081
CMD ["node", "server.mjs"]
