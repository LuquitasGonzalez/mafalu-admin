FROM node:24-alpine

WORKDIR /app

COPY package.json server.js db.js ./
COPY public ./public

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3840 \
    MAFALU_DB_PATH=/app/data/mafalu.db

RUN mkdir -p /app/data

EXPOSE 3840

CMD ["node", "server.js"]
