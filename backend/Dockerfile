FROM node:24-bookworm-slim AS node
FROM python:3.13-slim-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/lib/*-linux-gnu/libstdc++.so.6* /usr/local/lib/
RUN ldconfig && useradd --create-home node && pip install --only-binary=:all: av==19.1.0
ENV SIRIUS_PYTHON=/usr/local/bin/python
WORKDIR /app
RUN mkdir data && chown node:node data
COPY *.mjs check_media.py ./
COPY fixtures/recommendation-profiles.json ./fixtures/
COPY demo/ ./demo/
USER node
EXPOSE 8080 8081
CMD ["node", "server.mjs"]
