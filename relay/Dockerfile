FROM node:22-alpine

WORKDIR /app
COPY server.mjs ./
COPY public ./public

# Данные релея (сессии, очереди, аудит) — только для пользователя node
RUN mkdir -p /var/lib/la-relay && chown node:node /var/lib/la-relay

ENV PORT=8430 \
    DATA_DIR=/var/lib/la-relay

USER node
VOLUME /var/lib/la-relay
EXPOSE 8430

CMD ["node", "server.mjs"]
